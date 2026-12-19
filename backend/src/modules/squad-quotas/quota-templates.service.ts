import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '@common/database/prisma.service';

export type QuotaTarget = { nodeUuid:string; inboundUuid:string };
export type QuotaTemplateInput = { name:string; targets:QuotaTarget[] };
export type QuotaTemplateEdit = { name:string; targets?:QuotaTarget[]; previewToken?:string };
type ChangeStats = {
    assignedCount: number;
    blockedCount: number;
    conflictCount: number;
    assignmentHash: string;
};
export type AssignmentQuery = {
    search?:string;
    page?:string|number;
    pageSize?:string|number;
    templateUuid?:string;
    nodeUuid?:string;
    inboundUuid?:string;
    status?:'blocked'|'active';
    scope?:'node'|'inbound'|'template';
};
export type Assignment = {
    userUuid:string; username:string; telegramId:string|null; groupUuid:string; name:string;
    scope:'node'|'inbound'|'template'; templateUuid:string|null; templateName:string|null;
    inboundUuid:string|null; inboundTag:string|null; nodeUuids:string[]; targets:QuotaTarget[];
    limitBytes:string; usedBytes:string; remainingBytes:string; blocked:boolean; resetAt:string|null;
};
export type Template = QuotaTemplateInput & { id:string };
type MigrationBatch = {
    eligibleCount:number;
    conflictCount:number;
    batch:{id:string;name:string;limit_bytes:string}[];
};
// One transaction lock per subscriber. Bound both locks and the number of aliases
// inserted per confirmation even when tens of thousands of subscriptions match.
const migrationBatchSize=500;

const uuidPattern=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const templateTargets=Prisma.sql`(
    SELECT jsonb_agg(jsonb_build_object('nodeUuid',p.node_uuid,'inboundUuid',p.inbound_uuid)
                     ORDER BY p.node_uuid,p.inbound_uuid)
    FROM quota_template_targets p WHERE p.template_uuid=t.id
)`;

// Keep member selection consistent across subscription details, events and the admin list.
export const groupNodeUuids=Prisma.sql`CASE WHEN g.inbound_uuid IS NULL AND g.template_uuid IS NULL THEN
    ARRAY(SELECT q.node_uuid FROM user_node_quotas q WHERE q.group_uuid=g.id ORDER BY q.node_uuid)
    ELSE ARRAY(SELECT DISTINCT m.node_uuid FROM user_inbound_quota_members m WHERE m.group_uuid=g.id ORDER BY m.node_uuid)
    END`;
export const groupTargets=Prisma.sql`COALESCE((
    SELECT jsonb_agg(jsonb_build_object('nodeUuid',m.node_uuid,'inboundUuid',m.inbound_uuid)
                     ORDER BY m.node_uuid,m.inbound_uuid)
    FROM user_inbound_quota_members m WHERE m.group_uuid=g.id
),'[]'::jsonb)`;

function pageNumber(value:string|number|undefined,fallback:number,max:number) {
    if(value===undefined)return fallback;
    if((typeof value!=='string'&&typeof value!=='number')||!/^\d+$/.test(String(value))||Number(value)<1||Number(value)>max)
        throw new BadRequestException('Invalid pagination');
    return Number(value);
}

function cleanName(value:string) {
    if(typeof value!=='string'||!value.trim()||value.trim().length>80)
        throw new BadRequestException('Template name must be 1–80 characters');
    return value.trim();
}

function targetKeys(targets:QuotaTarget[]) {
    if(!Array.isArray(targets)||!targets.length||targets.length>100)
        throw new BadRequestException('Select 1–100 unique node and inbound pairs');
    const keys=targets.map(target=>{
        if(typeof target?.nodeUuid!=='string'||!uuidPattern.test(target.nodeUuid)
            ||typeof target?.inboundUuid!=='string'||!uuidPattern.test(target.inboundUuid))
            throw new BadRequestException('Invalid node or inbound UUID');
        return `${target.nodeUuid}:${target.inboundUuid}`.toLowerCase();
    });
    if(new Set(keys).size!==keys.length)throw new BadRequestException('Duplicate node and inbound pair');
    return keys.sort();
}

function pairsFromKeys(keys: string[]): QuotaTarget[] {
    return keys.map(key => {
        const [nodeUuid, inboundUuid] = key.split(':');
        return { nodeUuid, inboundUuid };
    });
}

function pairValues(pairs: QuotaTarget[]) {
    return Prisma.join(pairs.map(p => Prisma.sql`(${p.nodeUuid}::uuid, ${p.inboundUuid}::uuid)`));
}

export async function validateActiveTargets(tx:Prisma.TransactionClient,targets:QuotaTarget[]) {
    targetKeys(targets);
    const pairs=pairValues(targets);
    const active=await tx.$queryRaw<{uuid:string}[]>(Prisma.sql`
        SELECT n.uuid FROM config_profile_inbounds_to_nodes link
        JOIN nodes n ON n.uuid=link.node_uuid
        JOIN config_profile_inbounds i ON i.uuid=link.config_profile_inbound_uuid AND i.profile_uuid=n.active_config_profile_uuid
        WHERE (n.uuid,i.uuid) IN (${pairs}) FOR SHARE OF link,n,i`);
    if(active.length!==targets.length)throw new BadRequestException('The inbound must be active on every selected node');
}

export async function readQuotaTemplate(tx:Prisma.TransactionClient,templateUuid:string,exclusive=false) {
    if(typeof templateUuid!=='string'||!uuidPattern.test(templateUuid))throw new BadRequestException('Invalid templateUuid');
    // Lock first, then read the targets with a fresh READ COMMITTED snapshot.
    // Otherwise an assignment waiting on an edit can see the previous target list.
    const [template]=await tx.$queryRaw<{id:string;name:string;revision:string}[]>(Prisma.sql`
        SELECT t.id,t.name,t.revision::text FROM quota_templates t
        WHERE t.id=${templateUuid}::uuid ${exclusive?Prisma.sql`FOR UPDATE`:Prisma.sql`FOR SHARE`}`);
    if(!template)throw new NotFoundException('Quota template not found');
    const targets=await tx.$queryRaw<QuotaTarget[]>`
        SELECT node_uuid AS "nodeUuid",inbound_uuid AS "inboundUuid" FROM quota_template_targets
        WHERE template_uuid=${template.id}::uuid ORDER BY node_uuid,inbound_uuid`;
    return { ...template, targets };
}

@Injectable()
export class QuotaTemplatesService {
    constructor(private readonly db:PrismaService) {}

    async assignments(query:AssignmentQuery={}) {
        const page=pageNumber(query.page,1,2147483647);
        const pageSize=pageNumber(query.pageSize,25,100);
        for(const id of [query.templateUuid,query.nodeUuid,query.inboundUuid]){
            if(id!==undefined&&(typeof id!=='string'||!uuidPattern.test(id)))
                throw new BadRequestException('Invalid filter UUID');
        }
        if(query.search!==undefined&&(typeof query.search!=='string'||query.search.length>200))
            throw new BadRequestException('Invalid search');
        const search=query.search?.trim();
        const filters:Prisma.Sql[]=[];
        if(search)filters.push(Prisma.sql`(
            strpos(lower(u.username),lower(${search}))>0 OR strpos(lower(g.name),lower(${search}))>0
            OR EXISTS (SELECT 1 FROM quota_templates qt WHERE qt.id=g.template_uuid
                       AND strpos(lower(qt.name),lower(${search}))>0)
            OR u.uuid::text=lower(${search}) OR u.telegram_id::text=${search}
        )`);
        if(query.status!==undefined){
            if(query.status!=='blocked'&&query.status!=='active')throw new BadRequestException('Invalid quota status');
            filters.push(Prisma.sql`g.blocked=${query.status==='blocked'}`);
        }
        if(query.scope==='node')filters.push(Prisma.sql`g.template_uuid IS NULL AND g.inbound_uuid IS NULL`);
        else if(query.scope==='inbound')filters.push(Prisma.sql`g.inbound_uuid IS NOT NULL`);
        else if(query.scope==='template')filters.push(Prisma.sql`g.template_uuid IS NOT NULL`);
        else if(query.scope!==undefined)throw new BadRequestException('Invalid quota scope');
        if(query.templateUuid)filters.push(Prisma.sql`g.template_uuid=${query.templateUuid}::uuid`);
        // Both filters must match the same pair, even on a multi-inbound template.
        if(query.inboundUuid)filters.push(Prisma.sql`EXISTS (
            SELECT 1 FROM user_inbound_quota_members m WHERE m.group_uuid=g.id AND m.inbound_uuid=${query.inboundUuid}::uuid
            ${query.nodeUuid?Prisma.sql`AND m.node_uuid=${query.nodeUuid}::uuid`:Prisma.empty}
        )`);
        else if(query.nodeUuid)filters.push(Prisma.sql`(
            EXISTS (SELECT 1 FROM user_node_quotas q WHERE q.group_uuid=g.id AND q.node_uuid=${query.nodeUuid}::uuid)
            OR EXISTS (SELECT 1 FROM user_inbound_quota_members m WHERE m.group_uuid=g.id AND m.node_uuid=${query.nodeUuid}::uuid)
        )`);
        // A single snapshot includes the total even for an empty page. Resolve target lists
        // only after pagination, and serialize bytes before JSON to keep bigint precision.
        const [result]=await this.db.$queryRaw<{total:number;items:Assignment[]}[]>(Prisma.sql`
            WITH filtered AS (
                SELECT g.id,g.name,u.username FROM user_node_quota_groups g JOIN users u ON u.uuid=g.user_uuid
                ${filters.length?Prisma.sql`WHERE ${Prisma.join(filters,' AND ')}`:Prisma.empty}
            ), selected AS (
                SELECT id FROM filtered ORDER BY username,name,id LIMIT ${pageSize} OFFSET ${(page-1)*pageSize}
            ), details AS (
                SELECT u.uuid AS "userUuid",u.username,u.telegram_id::text AS "telegramId",
                       g.id AS "groupUuid",g.name,g.template_uuid AS "templateUuid",t.name AS "templateName",
                       g.inbound_uuid AS "inboundUuid",i.tag AS "inboundTag",g.blocked,
                       CASE WHEN g.template_uuid IS NOT NULL THEN 'template'
                            WHEN g.inbound_uuid IS NOT NULL THEN 'inbound' ELSE 'node' END AS scope,
                       ${groupNodeUuids} AS "nodeUuids",${groupTargets} AS targets,
                       g.limit_bytes::text AS "limitBytes",g.used_bytes::text AS "usedBytes",
                       greatest(g.limit_bytes-g.used_bytes,0)::text AS "remainingBytes",
                       CASE WHEN p.user_uuid IS NOT NULL THEN p.reset_at ELSE g.reset_at END AS "resetAt"
                FROM selected s JOIN user_node_quota_groups g ON g.id=s.id JOIN users u ON u.uuid=g.user_uuid
                LEFT JOIN quota_templates t ON t.id=g.template_uuid
                LEFT JOIN config_profile_inbounds i ON i.uuid=g.inbound_uuid
                LEFT JOIN user_node_quota_preferences p ON p.user_uuid=g.user_uuid
            )
            SELECT (SELECT count(*)::int FROM filtered) AS total,
                   COALESCE(jsonb_agg(details ORDER BY username,name,"groupUuid"),'[]'::jsonb) AS items
            FROM details`);
        return {...result,page,pageSize};
    }

    async list() {
        return this.db.$queryRaw<(Template & {assignedCount:number})[]>(Prisma.sql`
            SELECT t.id,t.name,${templateTargets} AS targets,
                (SELECT count(*)::int FROM user_node_quota_groups g WHERE g.template_uuid=t.id) AS "assignedCount"
            FROM quota_templates t ORDER BY t.name`);
    }

    async create(input:QuotaTemplateInput) {
        const name=cleanName(input?.name);
        return this.db.$transaction(async tx=>{
            await validateActiveTargets(tx,input.targets);
            const [template]=await tx.$queryRaw<{id:string}[]>`
                INSERT INTO quota_templates(name) VALUES(${name}) ON CONFLICT(name) DO NOTHING RETURNING id`;
            if(!template)throw new ConflictException('Template name already exists');
            const pairs=input.targets.map(p=>Prisma.sql`(${template.id}::uuid,${p.nodeUuid}::uuid,${p.inboundUuid}::uuid)`);
            await tx.$executeRaw(Prisma.sql`
                INSERT INTO quota_template_targets(template_uuid,node_uuid,inbound_uuid) VALUES ${Prisma.join(pairs)}`);
            return {id:template.id};
        });
    }

    private async changes(
        tx: Prisma.TransactionClient,
        template: Template & { revision: string },
        input: QuotaTemplateInput,
        lockAssignments: boolean,
    ) {
        const previous = new Set(targetKeys(template.targets));
        const next = new Set(targetKeys(input.targets));
        const addedTargets = pairsFromKeys([...next].filter(key => !previous.has(key)));
        const removedTargets = pairsFromKeys([...previous].filter(key => !next.has(key)));
        await validateActiveTargets(tx, input.targets);

        // The parent template lock excludes new assignments. A row-level KEY SHARE
        // protects each existing assignment from deletion without taking an advisory
        // lock per user or blocking traffic updates to non-key fields.
        const conflict = addedTargets.length ? Prisma.sql`EXISTS (
            SELECT 1 FROM user_inbound_quota_members m
            WHERE m.user_uuid=g.user_uuid AND m.group_uuid<>g.id
              AND (m.node_uuid,m.inbound_uuid) IN (${pairValues(addedTargets)})
        )` : Prisma.sql`false`;
        const [stats] = await tx.$queryRaw<ChangeStats[]>(Prisma.sql`
            SELECT count(*)::int AS "assignedCount",
                   count(*) FILTER (WHERE blocked)::int AS "blockedCount",
                   count(*) FILTER (WHERE conflict)::int AS "conflictCount",
                   md5(coalesce(string_agg(id::text, ',' ORDER BY id), '')) AS "assignmentHash"
            FROM (
                SELECT g.id,g.blocked,${conflict} AS conflict
                FROM user_node_quota_groups g WHERE g.template_uuid=${template.id}::uuid
                ${lockAssignments ? Prisma.sql`ORDER BY g.id FOR KEY SHARE OF g` : Prisma.empty}
            ) assignments`);
        const { assignmentHash, ...counts } = stats;
        // Live usage may change during confirmation. Never restore a previewed
        // balance or block flag. Bind the confirmation to the exact recipients.
        const previewToken = createHash('sha256').update(JSON.stringify([
            'edit', template.id, template.revision, input.name, [...next], assignmentHash, counts.conflictCount,
        ])).digest('hex');
        return { ...counts, addedTargets, removedTargets, previewToken };
    }

    async previewChanges(templateUuid: string, input: QuotaTemplateInput) {
        const name = cleanName(input?.name);
        return this.db.$transaction(async tx => {
            const template = await readQuotaTemplate(tx, templateUuid);
            return this.changes(tx, template, { name, targets: input.targets }, false);
        }, { timeout: 30000 });
    }

    async update(templateUuid: string, input: QuotaTemplateEdit) {
        const name = cleanName(input?.name);
        return this.db.$transaction(async tx => {
            const template = await readQuotaTemplate(tx, templateUuid, true);
            let queuedCount = 0;
            if (input.targets !== undefined &&
                targetKeys(template.targets).join() !== targetKeys(input.targets).join()) {
                if (typeof input.previewToken !== 'string' || !/^[a-f0-9]{64}$/.test(input.previewToken)) {
                    throw new BadRequestException('Preview the target changes first');
                }
                const plan = await this.changes(tx, template, {name, targets: input.targets}, true);
                if (plan.previewToken !== input.previewToken || plan.conflictCount) {
                    throw new ConflictException('Quota assignments changed or overlap. Preview the changes again.');
                }
                queuedCount = await this.applyChanges(tx, template.id, plan);
            } else if (input.previewToken !== undefined) {
                throw new ConflictException('The template has already changed. Preview the changes again.');
            }
            const changed = await tx.$executeRaw`UPDATE quota_templates SET name=${name}, revision=revision+1
                WHERE id=${template.id}::uuid AND NOT EXISTS (
                    SELECT 1 FROM quota_templates WHERE name=${name} AND id<>${template.id}::uuid
                )`;
            if (!changed) throw new ConflictException('Template name already exists');
            return { id: template.id, success: true, queuedCount };
        }, { timeout: 60000 });
    }

    private async applyChanges(
        tx: Prisma.TransactionClient,
        id: string,
        plan: { assignedCount: number; addedTargets: QuotaTarget[]; removedTargets: QuotaTarget[] },
    ) {
        const { assignedCount, addedTargets, removedTargets } = plan;
        // Keep the group itself and all retained counters intact. In particular,
        // never recompute its historical usage from the new set of members.
        if (addedTargets.length) {
            const added = pairValues(addedTargets);
            await tx.$executeRaw(Prisma.sql`
                INSERT INTO quota_template_targets(template_uuid,node_uuid,inbound_uuid)
                SELECT ${id}::uuid,node_uuid,inbound_uuid FROM (VALUES ${added}) p(node_uuid,inbound_uuid)`);
            const inserted = await tx.$executeRaw(Prisma.sql`
                INSERT INTO user_inbound_quota_members(user_uuid,node_uuid,inbound_uuid,group_uuid)
                SELECT g.user_uuid,p.node_uuid,p.inbound_uuid,g.id
                FROM user_node_quota_groups g CROSS JOIN (VALUES ${added}) p(node_uuid,inbound_uuid)
                WHERE g.template_uuid=${id}::uuid
                ON CONFLICT (user_uuid,node_uuid,inbound_uuid) DO NOTHING`);
            // A concurrent manual assignment can claim a pair after the conflict check.
            if (inserted !== assignedCount * addedTargets.length) {
                throw new ConflictException('A selected inbound has been assigned to another quota');
            }
        }
        if (removedTargets.length) {
            const removed = pairValues(removedTargets);
            // Retired labels remain resolvable for node cleanup and delayed samples.
            await tx.$executeRaw(Prisma.sql`
                DELETE FROM user_inbound_quota_members m USING user_node_quota_groups g
                WHERE m.group_uuid=g.id AND g.template_uuid=${id}::uuid
                  AND (m.node_uuid,m.inbound_uuid) IN (${removed})`);
            await tx.$executeRaw(Prisma.sql`
                DELETE FROM quota_template_targets WHERE template_uuid=${id}::uuid
                  AND (node_uuid,inbound_uuid) IN (${removed})`);
        }
        const nodes = [...new Set([...addedTargets, ...removedTargets].map(pair => pair.nodeUuid))].sort();
        // Coalesce consecutive changes, including nodes removed by the first edit.
        // An existing full refresh must never be downgraded to a partial one.
        return tx.$executeRaw`
            INSERT INTO quota_sync(user_uuid,target_nodes,priority)
            SELECT user_uuid,${nodes}::uuid[],CASE WHEN blocked THEN 1 ELSE 2 END
            FROM user_node_quota_groups WHERE template_uuid=${id}::uuid ORDER BY user_uuid
            ON CONFLICT(user_uuid) DO UPDATE SET revision=quota_sync.revision+1,
                priority=least(quota_sync.priority,EXCLUDED.priority),
                target_nodes=CASE WHEN cardinality(quota_sync.target_nodes)=0 THEN '{}'::uuid[] ELSE
                    ARRAY(SELECT DISTINCT n FROM unnest(quota_sync.target_nodes || EXCLUDED.target_nodes) n ORDER BY n)
                END`;
    }

    async remove(templateUuid:string) {
        return this.db.$transaction(async tx=>{
            const template=await readQuotaTemplate(tx,templateUuid,true);
            const deleted=await tx.$executeRaw`DELETE FROM quota_templates
                WHERE id=${template.id}::uuid AND NOT EXISTS(
                    SELECT 1 FROM user_node_quota_groups WHERE template_uuid=${template.id}::uuid
                )`;
            if(!deleted)throw new ConflictException('Cannot delete an assigned template');
            return {success:true};
        });
    }

    // Match exactly the distinct node set. A subset, a superset or an already scoped
    // group is never converted. No identities or individual balances leave this service.
    private async candidates(tx:Prisma.TransactionClient,template:Template) {
        const [selection]=await tx.$queryRaw<MigrationBatch[]>`
            WITH targets AS (
                SELECT node_uuid,inbound_uuid FROM quota_template_targets WHERE template_uuid=${template.id}::uuid
            ), matches AS (
                SELECT g.id,g.name,g.limit_bytes::text,
                    (EXISTS (SELECT 1 FROM user_inbound_quota_members m JOIN targets t USING(node_uuid,inbound_uuid)
                              WHERE m.user_uuid=g.user_uuid)
                     OR EXISTS (SELECT 1 FROM user_node_quota_groups other
                                WHERE other.user_uuid=g.user_uuid AND other.template_uuid=${template.id}::uuid)) AS conflict
                FROM user_node_quota_groups g WHERE g.inbound_uuid IS NULL AND g.template_uuid IS NULL
                  AND ARRAY(SELECT q.node_uuid FROM user_node_quotas q WHERE q.group_uuid=g.id ORDER BY q.node_uuid)
                      = ARRAY(SELECT DISTINCT node_uuid FROM targets ORDER BY node_uuid)
            ), next_batch AS (
                SELECT id,name,limit_bytes FROM matches WHERE NOT conflict ORDER BY id LIMIT ${migrationBatchSize}
            )
            SELECT count(*) FILTER(WHERE NOT conflict)::int AS "eligibleCount",
                   count(*) FILTER(WHERE conflict)::int AS "conflictCount",
                   (SELECT COALESCE(jsonb_agg(next_batch ORDER BY id),'[]'::jsonb) FROM next_batch) AS batch
            FROM matches`;
        const {batch,eligibleCount,conflictCount}=selection;
        const previewToken=createHash('sha256').update(JSON.stringify([template,selection])).digest('hex');
        return {
            ids:batch.map(row=>row.id),
            summary:{previewToken,eligibleCount,conflictCount,batchCount:batch.length,remainingCount:eligibleCount-batch.length},
        };
    }

    async preview(templateUuid:string) {
        return this.db.$transaction(async tx=>{
            const template=await readQuotaTemplate(tx,templateUuid);
            await validateActiveTargets(tx,template.targets);
            return (await this.candidates(tx,template)).summary;
        },{timeout:60000});
    }

    async migrate(templateUuid:string,previewToken:string) {
        if(typeof previewToken!=='string'||!/^[a-f0-9]{64}$/.test(previewToken))
            throw new BadRequestException('Preview the migration first');
        return this.db.$transaction(async tx=>{
            const template=await readQuotaTemplate(tx,templateUuid,true);
            await validateActiveTargets(tx,template.targets);
            const {ids,summary}=await this.candidates(tx,template);
            if(previewToken!==summary.previewToken||!ids.length)throw new ConflictException('No matching groups or outdated preview');
            // Same order as accounting. Recheck the selection after waiting on concurrent
            // assignments/edits. Live traffic can change without invalidating the preview.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(locked.t_id) FROM (
                SELECT u.t_id FROM users u JOIN user_node_quota_groups g ON g.user_uuid=u.uuid
                WHERE g.id=ANY(${ids}::uuid[]) ORDER BY u.t_id
            ) locked`;
            if((await this.candidates(tx,template)).summary.previewToken!==previewToken)
                throw new ConflictException('Quota groups changed, preview the migration again');

            // Retain every group field including its live balance, schedule and warnings.
            // Prior traffic has no inbound breakdown. Keep per-node history as-is and
            // start the new inbound counters at zero without recalculating the balance.
            const migratedCount=await tx.$executeRaw`UPDATE user_node_quota_groups
                SET template_uuid=${template.id}::uuid,updated_at=now()
                WHERE id=ANY(${ids}::uuid[]) AND template_uuid IS NULL AND inbound_uuid IS NULL`;
            if(migratedCount!==ids.length)throw new ConflictException('Quota groups changed, preview the migration again');
            await tx.$executeRaw`INSERT INTO user_inbound_quota_members(user_uuid,node_uuid,inbound_uuid,group_uuid)
                SELECT g.user_uuid,t.node_uuid,t.inbound_uuid,g.id
                FROM user_node_quota_groups g JOIN quota_template_targets t ON t.template_uuid=g.template_uuid
                WHERE g.id=ANY(${ids}::uuid[])`;
            await tx.$executeRaw`UPDATE user_node_quotas SET group_uuid=NULL,limit_bytes=NULL,blocked=false,
                period_days=NULL,reset_at=NULL,threshold_sent=false,sent_threshold_percents='{}'::int[],updated_at=now()
                WHERE group_uuid=ANY(${ids}::uuid[])`;
            await tx.$executeRaw`INSERT INTO quota_sync(user_uuid)
                SELECT user_uuid FROM user_node_quota_groups WHERE id=ANY(${ids}::uuid[])
                ON CONFLICT(user_uuid) DO UPDATE SET revision=quota_sync.revision+1,updated_at=now(),target_nodes='{}',priority=0`;
            return {migratedCount,conflictCount:summary.conflictCount,remainingCount:summary.remainingCount};
        },{timeout:60000});
    }
}

import {
    BadRequestException, ConflictException, Injectable, Logger, NotFoundException,
    OnModuleDestroy, OnModuleInit,
} from '@nestjs/common';
import { PrismaService } from '@common/database/prisma.service';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Prisma } from '@prisma/client';
import { ForkWebhooksService } from '@modules/squad-quotas/fork-webhooks.service';
import { DpiCheckerService, DpiLocation } from './dpi-checker.service';
import { NodeIpService } from './node-ip.service';
import { CloudflareDnsService } from './cloudflare-dns.service';
import { evaluateDpiRegions, type DpiCheckEvidence, type DpiVerdict } from './automation-dpi-evaluator';

export type DpiRegion = { location: DpiLocation; pop_ids?: number[] };
export type DpiGate = { minUnavailableRegions: number; timeoutMinutes: number };
type RotationAction = {
    type: 'rotate_ip'; updateCloudflare?: boolean;
    rolling?: { maxAttempts: number; waitMinutes: number };
};
export type AutomationAction = (
    | { type: 'dpi_check'; hosts: string[]; location: DpiLocation; pop_ids?: number[]; locations?: DpiRegion[]; gate?: DpiGate }
    | { type: 'hide_hosts' | 'show_hosts'; hosts: string[] }
    | RotationAction
    | { type: 'webhook'; url: string }
    | { type: 'cloudflare_dns'; accountId: string; zoneId: string; recordId: string;
        ipSource: 'static' | 'rotated'; newIp?: string; expectedOldIp?: string; domain?: string }
    ) & { when?: 'always' | 'dpi_unavailable' | 'dpi_available' | 'dpi_unknown' };

export type AutomationInput = {
    node_uuid: string | null;
    name: string;
    enabled: boolean;
    trigger_type: 'online_drop' | 'online_value' | 'node_offline' | 'node_recovered' | 'ip_unavailable' | 'interval' | 'manual';
    online_operator: 'gt' | 'lt' | 'eq'; online_value: number;
    drop_percent: number;
    min_online: number;
    duration_minutes: number;
    cooldown_minutes: number;
    interval_minutes: number;
    failure_policy: 'stop' | 'continue';
    actions: AutomationAction[];
};

type Draft = Partial<AutomationInput> & { node_uuids?: string[] };
type Rule = AutomationInput & {
    id: string; node_name?: string; pending_since: Date | null; pending_ip: string | null; last_run_at: Date | null;
    created_at: Date; updated_at: Date; revision: number; active_execution_id: string | null; execution_lease_until: Date | null;
};
type TriggerState = {
    matched: boolean; ready: boolean; reason: string; online: number | null; baseline: number | null;
    dropPercent: number | null; sampledAt: Date | null; nextRunAt: string | null;
    confirmSeconds: number; cooldownSeconds: number; expectedIp?: string;
};
type ActionDetail = {
    index: number; type: string; title: string; success: boolean;
    status: 'completed' | 'failed' | 'skipped' | 'pending'; message: string; startedAt: string; finishedAt: string;
    jobs?: {id:string;location:string;popIds:number[];popRegions:Record<string,string>;popNames:Record<string,string>;hostCount:number}[];
    outcome?: DpiVerdict; rotation?: {previousIp:string;newIp:string};
    expectedIp?: string; attempt?: number; nextCheckAt?: string; costUsd?: number;
};

const UUID = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
const CF_ID = /^[a-f\d]{32}$/i;
const REGIONS = ['russia', 'russia_mobile', 'china', 'iran', 'turkmenistan'];
const ACTION_TITLES: Record<AutomationAction['type'], string> = {
    dpi_check: 'Проверить доступность', hide_hosts: 'Скрыть хосты', show_hosts: 'Показать хосты',
    rotate_ip: 'Сменить IP хостов ноды', webhook: 'Отправить вебхук', cloudflare_dns: 'Изменить IP домена',
};
function dpiBudget() {
    const configured = Number(process.env.DPICHECKER_AUTOMATION_MAX_COST_USD ?? '1');
    return Number.isFinite(configured) && configured >= 0 ? configured : 0;
}
function rotationAction(rule: AutomationInput) {
    return rule.actions.find(action => action.type === 'rotate_ip');
}
function remainingUsd(details: ActionDetail[]) {
    const spent = details.reduce((sum, item) => sum + (item.costUsd ?? 0), 0);
    return Number((dpiBudget() - spent).toFixed(8));
}
function errorMessage(error: unknown) {
    return (error instanceof Error ? error.message : String(error)).slice(0,1000);
}
function assertId(id: unknown, title = 'правила'): asserts id is string {
    if (typeof id !== 'string' || !UUID.test(id)) throw new BadRequestException(`Некорректный ID ${title}`);
}

/** Normalize legacy rules without changing their established trigger or failure behavior. */
export function validateAutomation(input: Partial<AutomationInput>): AutomationInput {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('Укажите настройки правила');
    const rule: AutomationInput = {
        node_uuid: input.node_uuid || null, name: typeof input.name === 'string' ? input.name.trim() : '',
        enabled: input.enabled ?? false, trigger_type: input.trigger_type ?? 'online_drop',
        online_operator: input.online_operator ?? 'lt', online_value: input.online_value ?? 10,
        drop_percent: input.drop_percent ?? 50, min_online: input.min_online ?? 5,
        duration_minutes: input.duration_minutes ?? 5, cooldown_minutes: input.cooldown_minutes ?? 60,
        interval_minutes: input.interval_minutes ?? 60, failure_policy: input.failure_policy ?? 'continue',
        actions: input.actions ?? [],
    };
    if (rule.name.length < 2 || rule.name.length > 80) throw new BadRequestException('Название должно содержать 2–80 символов');
    if (typeof rule.enabled !== 'boolean') throw new BadRequestException('Некорректное состояние правила');
    if (!['online_drop','online_value','node_offline','node_recovered','ip_unavailable','interval','manual'].includes(rule.trigger_type)) throw new BadRequestException('Неизвестное условие запуска');
    if (!['stop','continue'].includes(rule.failure_policy)) throw new BadRequestException('Выберите поведение при ошибке');
    if (rule.node_uuid !== null) assertId(rule.node_uuid, 'ноды');
    if (!['gt','lt','eq'].includes(rule.online_operator) || !Number.isInteger(rule.online_value) || rule.online_value < 0 || rule.online_value > 1000000)
        throw new BadRequestException('Укажите оператор и целое значение онлайна от 0 до 1000000');
    if (['online_drop','online_value','node_offline','node_recovered','ip_unavailable'].includes(rule.trigger_type) && !rule.node_uuid) throw new BadRequestException('Для этого условия выберите ноду');
    for (const [key,min,max] of [
        ['drop_percent',1,100], ['min_online',0,1000000], ['duration_minutes',1,1440],
        ['cooldown_minutes',1,10080], ['interval_minutes',5,525600],
    ] as const) {
        if (!Number.isInteger(rule[key]) || rule[key] < min || rule[key] > max) throw new BadRequestException(`Некорректное значение ${key}: от ${min} до ${max}`);
    }
    if (rule.trigger_type === 'interval' && rule.cooldown_minutes > rule.interval_minutes) throw new BadRequestException('Пауза между запусками не может быть больше интервала');
    if (!Array.isArray(rule.actions) || rule.actions.length < 1 || rule.actions.length > 8) throw new BadRequestException('Добавьте от 1 до 8 действий');
    let rotationSeen = false, rotationWhen: string | undefined, gateSeen = false, dpiSeen = false;
    for (const action of rule.actions) {
        if (!action || typeof action !== 'object' || Array.isArray(action)) throw new BadRequestException('Некорректное действие');
        if (action.when !== undefined && !['always','dpi_unavailable','dpi_available','dpi_unknown'].includes(action.when))
            throw new BadRequestException('Некорректная ветка выполнения');
        if (action.when && action.when !== 'always' && !gateSeen) throw new BadRequestException('Для ветки сначала добавьте DPI-проверку с ожиданием результата');
        if (action.type !== 'dpi_check' && gateSeen && ['rotate_ip','cloudflare_dns','hide_hosts'].includes(action.type) && action.when !== 'dpi_unavailable')
            throw new BadRequestException('После DPI-проверки смена IP, DNS и скрытие хостов допускаются только в ветке «Недоступно»');
        if (action.type === 'rotate_ip') {
            if (dpiSeen && !gateSeen) throw new BadRequestException('Смену IP после DPI можно делать только после ожидания результатов и в ветке «Недоступно»');
            if (!rule.node_uuid) throw new BadRequestException('Для смены IP выберите ноду');
            if (rotationSeen) throw new BadRequestException('Одна автоматизация может менять IP ноды только один раз');
            if (action.updateCloudflare !== undefined && typeof action.updateCloudflare !== 'boolean') throw new BadRequestException('Некорректная настройка Cloudflare');
            if (action.rolling !== undefined) {
                if (!gateSeen || action.when !== 'dpi_unavailable' || rule.actions.at(-1) !== action)
                    throw new BadRequestException('Повторная смена IP должна завершать правило в ветке «Недоступно» после DPI');
                const rolling = action.rolling;
                if (!rolling || !Number.isInteger(rolling.maxAttempts) || rolling.maxAttempts < 1 || rolling.maxAttempts > 10 ||
                    !Number.isInteger(rolling.waitMinutes) || rolling.waitMinutes < 1 || rolling.waitMinutes > 1440)
                    throw new BadRequestException('Укажите 1–10 смен IP и паузу 1–1440 минут');
            }
            rotationSeen = true; rotationWhen = action.when;
        } else if (action.type === 'hide_hosts' || action.type === 'show_hosts' || action.type === 'dpi_check') {
            if (!rule.node_uuid) throw new BadRequestException('Для действий с хостами выберите ноду');
            if (!Array.isArray(action.hosts) || !action.hosts.length || action.hosts.length > 20 ||
                action.hosts.some(id => typeof id !== 'string' || !UUID.test(id)) || new Set(action.hosts).size !== action.hosts.length) {
                throw new BadRequestException('Выберите от 1 до 20 разных хостов');
            }
            if (action.type === 'dpi_check') {
                dpiSeen = true;
                if (gateSeen) throw new BadRequestException('Не более одной DPI-проверки с условным ветвлением в одном правиле');
                if (action.when && action.when !== 'always') throw new BadRequestException('Сама DPI-проверка запускается без условия ветки');
                if (!REGIONS.includes(action.location)) throw new BadRequestException('Выберите страну проверки');
                if (action.pop_ids !== undefined && (!Array.isArray(action.pop_ids) || action.pop_ids.length<1 || action.pop_ids.length>100 || action.pop_ids.some(id=>!Number.isInteger(id)||id<=0) || new Set(action.pop_ids).size !== action.pop_ids.length))
                    throw new BadRequestException('Выберите до 100 уникальных точек проверки (PoP)');
                if (action.locations !== undefined) {
                    if (!Array.isArray(action.locations) || !action.locations.length || action.locations.length > 5)
                        throw new BadRequestException('Выберите от 1 до 5 стран для DPI-проверки');
                    if (new Set(action.locations.map(item=>item?.location)).size !== action.locations.length)
                        throw new BadRequestException('Страны DPI не должны повторяться');
                    for (const target of action.locations) {
                        if (!target || !REGIONS.includes(target.location)) throw new BadRequestException('Некорректная страна DPI');
                        if (target.pop_ids !== undefined && (!Array.isArray(target.pop_ids) || !target.pop_ids.length || target.pop_ids.length > 100 || target.pop_ids.some(id=>!Number.isSafeInteger(id)||id<=0) || new Set(target.pop_ids).size!==target.pop_ids.length))
                            throw new BadRequestException('Некорректные точки проверки DPI');
                    }
                }
                if (action.gate !== undefined) {
                    if (!action.gate || !Number.isInteger(action.gate.minUnavailableRegions) || action.gate.minUnavailableRegions<1 || action.gate.minUnavailableRegions>100 ||
                        !Number.isInteger(action.gate.timeoutMinutes) || action.gate.timeoutMinutes<3 || action.gate.timeoutMinutes>45)
                        throw new BadRequestException('Укажите порог регионов 1–100 и ожидание 3–45 минут');
                    gateSeen = true;
                }
            }
        } else if (action.type === 'webhook') {
            let url: URL;
            try { url = new URL(action.url); } catch { throw new BadRequestException('Укажите корректный HTTPS-адрес вебхука'); }
            if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443') || action.url.length > 2048) throw new BadRequestException('Вебхук: HTTPS, порт 443, без логина, пароля и фрагмента');
        } else if (action.type === 'cloudflare_dns') {
            assertId(action.accountId, 'аккаунта Cloudflare');
            if (!CF_ID.test(action.zoneId) || !CF_ID.test(action.recordId)) throw new BadRequestException('Выберите домен и DNS-запись');
            if (!['static','rotated'].includes(action.ipSource)) throw new BadRequestException('Выберите источник IP');
            if (action.ipSource === 'rotated' && !rotationSeen) throw new BadRequestException('Перед обновлением DNS добавьте действие «Сменить IP ноды»');
            if (action.ipSource === 'rotated' && gateSeen && rotationWhen !== action.when) throw new BadRequestException('Ветка DNS должна совпадать с веткой смены IP');
            if (action.ipSource === 'static' && (typeof action.newIp !== 'string' || !isIP(action.newIp))) throw new BadRequestException('Укажите корректный IPv4 или IPv6');
            if (action.expectedOldIp !== undefined && (typeof action.expectedOldIp !== 'string' || !isIP(action.expectedOldIp))) throw new BadRequestException('Укажите корректный ожидаемый старый IP');
        } else throw new BadRequestException('Неизвестное действие автоматизации');
    }
    return rule;
}

@Injectable()
export class AutomationsService implements OnModuleInit, OnModuleDestroy {
    private timer?: ReturnType<typeof setInterval>;
    private busy = false;
    private readonly logger = new Logger(AutomationsService.name);
    constructor(private readonly db: PrismaService, private readonly dpi: DpiCheckerService,
        private readonly ips: NodeIpService, private readonly cf: CloudflareDnsService,
        private readonly forkWebhooks: ForkWebhooksService) {}
    onModuleInit() {
        if (process.env.INSTANCE_TYPE === 'scheduler') {
            this.timer = setInterval(() => void this.tick(), 60000);
            void this.tick();
        }
    }
    onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

    async list() {
        return { response: await this.db.$queryRaw`
            SELECT r.*,n.name AS node_name,e.status AS last_status,e.finished_at AS last_finished_at
            FROM node_automation_rules r LEFT JOIN nodes n ON n.uuid=r.node_uuid
            LEFT JOIN LATERAL (SELECT status,finished_at FROM node_automation_executions
                WHERE rule_id=r.id ORDER BY started_at DESC LIMIT 1) e ON true
            ORDER BY r.created_at DESC` };
    }
    async options() {
        const [nodes,hosts] = await Promise.all([
            this.db.$queryRaw`SELECT uuid,name,address,country_code AS "countryCode" FROM nodes ORDER BY name`,
            this.db.$queryRaw`SELECT h.uuid,h.remark,h.address,h.is_hidden,
                COALESCE(array_agg(hn.node_uuid) FILTER (WHERE hn.node_uuid IS NOT NULL),'{}'::uuid[]) AS node_uuids
                FROM hosts h LEFT JOIN hosts_to_nodes hn ON hn.host_uuid=h.uuid GROUP BY h.uuid ORDER BY h.remark`,
        ]);
        return { response: { nodes, hosts, dpiCostLimitUsd: dpiBudget() } };
    }
    async executions(query: { ruleId?: string; status?: string; limit?: string; before?: string; cursor?:string } = {}) {
        if (query.ruleId) assertId(query.ruleId);
        if (query.cursor) assertId(query.cursor,'курсора');
        if (query.status && !['running','waiting_dpi','completed','partial_failure','failed'].includes(query.status)) throw new BadRequestException('Неизвестный статус');
        const limit = query.limit === undefined ? 50 : Number(query.limit);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new BadRequestException('Размер страницы: 1–100');
        if (query.before && Number.isNaN(Date.parse(query.before))) throw new BadRequestException('Некорректная дата');
        const before = query.before ? new Date(query.before) : null;
        return { response: await this.db.$queryRaw`
            SELECT e.*,COALESCE(e.rule_name,r.name,'Удалённое правило') AS name,
                COALESCE(e.node_uuid,r.node_uuid) AS node_uuid,n.name AS node_name
            FROM node_automation_executions e LEFT JOIN node_automation_rules r ON r.id=e.rule_id
            LEFT JOIN nodes n ON n.uuid=COALESCE(e.node_uuid,r.node_uuid)
            WHERE (${query.ruleId ?? null}::uuid IS NULL OR e.rule_id=${query.ruleId ?? null}::uuid)
                AND (${query.status ?? null}::text IS NULL OR e.status=${query.status ?? null})
                AND (${before}::timestamptz IS NULL OR e.started_at<${before})
                AND (${query.cursor ?? null}::uuid IS NULL OR (e.started_at,e.id)<
                    (SELECT started_at,id FROM node_automation_executions WHERE id=${query.cursor ?? null}::uuid))
            ORDER BY e.started_at DESC,e.id DESC LIMIT ${limit}` };
    }
    private async one(id: string): Promise<Rule> {
        assertId(id);
        const rows = await this.db.$queryRaw<Rule[]>`SELECT * FROM node_automation_rules WHERE id=${id}::uuid`;
        if (!rows.length) throw new NotFoundException('Правило не найдено');
        return rows[0];
    }
    private async validateResources(rule: AutomationInput) {
        if (rule.node_uuid && !await this.db.nodes.findUnique({ where: { uuid: rule.node_uuid } })) throw new NotFoundException('Нода не найдена');
        const ids = [...new Set(rule.actions.flatMap(action => 'hosts' in action ? action.hosts : []))];
        if (ids.length) {
            const rows = await this.db.$queryRaw<{uuid:string}[]>`SELECT h.uuid FROM hosts h
                JOIN hosts_to_nodes hn ON hn.host_uuid=h.uuid WHERE hn.node_uuid=${rule.node_uuid}::uuid
                AND h.uuid IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))})`;
            if (new Set(rows.map(row => row.uuid)).size !== ids.length) throw new BadRequestException('Все выбранные хосты должны быть связаны с нодой правила');
        }
    }
    private async checkDnsActions(rule: AutomationInput) {
        for (const action of rule.actions) {
            if (action.type !== 'cloudflare_dns') continue;
            if (action.ipSource === 'static') action.domain = (await this.cf.previewRecordChange({ ...action, newIp: action.newIp! })).response.domain;
            else {
                const target = (await this.cf.getRecordTarget(action)).response;
                if (target.type !== 'A') throw new BadRequestException('Пул ноды содержит IPv4: выберите DNS-запись типа A');
                action.domain = target.domain;
            }
        }
    }
    /** A multi-node draft expands to independent rules with only that node's selected hosts. */
    private async expand(input: Draft) {
        if (!input || typeof input !== 'object') throw new BadRequestException('Укажите настройки правила');
        const nodeIds=input.node_uuids??(input.node_uuid?[input.node_uuid]:[]);
        if(!Array.isArray(nodeIds)||nodeIds.length>50||new Set(nodeIds).size!==nodeIds.length||nodeIds.some(id=>typeof id!=='string'||!UUID.test(id)))
            throw new BadRequestException('Выберите до 50 уникальных нод');
        if (nodeIds.length < 2) return [{ rule: validateAutomation({...input,node_uuid:nodeIds[0] ?? null}), name: '' }];
        const ids = nodeIds.map(id => id.toLowerCase());
        if (new Set(ids).size !== ids.length) throw new BadRequestException('Ноды не должны повторяться');
        if (!Array.isArray(input.actions) || !input.actions.length || input.actions.length > 8)
            throw new BadRequestException('Добавьте от 1 до 8 действий');
        if(input.actions.some(action=>action?.type==='cloudflare_dns'))
            throw new BadRequestException('Для нескольких нод выберите отдельную DNS-запись в каждом правиле');
        const nodes = await this.db.$queryRaw<{uuid:string;name:string;hosts:string[]}[]>`
            SELECT n.uuid,n.name,COALESCE(array_agg(hn.host_uuid) FILTER (WHERE hn.host_uuid IS NOT NULL),'{}'::uuid[]) AS hosts
            FROM nodes n LEFT JOIN hosts_to_nodes hn ON hn.node_uuid=n.uuid
            WHERE n.uuid=ANY(${ids}::uuid[]) GROUP BY n.uuid`;
        if (nodes.length !== ids.length) throw new NotFoundException('Одна из выбранных нод не найдена');
        const allHosts = new Set(nodes.flatMap(node => node.hosts));
        return ids.map(id => {
            const node = nodes.find(n => n.uuid === id)!;
            const allowed = new Set(node.hosts);
            const actions = input.actions!.map(action => {
                if (!action || typeof action !== 'object' || !('hosts' in action)) return action;
                if (!Array.isArray(action.hosts) || action.hosts.length > ids.length * 20 ||
                    action.hosts.some(host => typeof host !== 'string' || !allHosts.has(host.toLowerCase())))
                    throw new BadRequestException('Проверьте привязки хостов к выбранным нодам');
                const hosts = action.hosts.map(host => host.toLowerCase()).filter(host => allowed.has(host));
                if (!hosts.length) throw new BadRequestException(`Выберите хосты для ноды «${node.name}»`);
                return {...action, hosts};
            });
            return {rule: validateAutomation({...input,node_uuid:id,actions}), name: node.name};
        });
    }
    async create(input: Draft) {
        const rules = (await this.expand(input)).map(item => item.rule);
        for(const rule of rules){await this.validateResources(rule);await this.checkDnsActions(rule);}
        await this.db.$transaction(async tx=>{
            for(const rule of rules)await tx.$executeRaw`INSERT INTO node_automation_rules
                (node_uuid,name,enabled,trigger_type,online_operator,online_value,drop_percent,min_online,duration_minutes,cooldown_minutes,interval_minutes,failure_policy,actions)
                VALUES(${rule.node_uuid}::uuid,${rule.name},${rule.enabled},${rule.trigger_type},${rule.online_operator},${rule.online_value},${rule.drop_percent},${rule.min_online},
                    ${rule.duration_minutes},${rule.cooldown_minutes},${rule.interval_minutes},${rule.failure_policy},${JSON.stringify(rule.actions)}::jsonb)`;
        });
        return this.list();
    }
    async update(id: string, input: Partial<AutomationInput>) {
        const existing = await this.one(id);
        const rule = validateAutomation(input);
        await this.validateResources(rule);
        await this.checkDnsActions(rule);
        const changed = await this.db.$executeRaw`UPDATE node_automation_rules
            SET node_uuid=${rule.node_uuid}::uuid,name=${rule.name},enabled=${rule.enabled},trigger_type=${rule.trigger_type},
                online_operator=${rule.online_operator},online_value=${rule.online_value},
                drop_percent=${rule.drop_percent},min_online=${rule.min_online},duration_minutes=${rule.duration_minutes},
                cooldown_minutes=${rule.cooldown_minutes},interval_minutes=${rule.interval_minutes},failure_policy=${rule.failure_policy},
                actions=${JSON.stringify(rule.actions)}::jsonb,updated_at=now(),revision=revision+1,pending_since=NULL,pending_ip=NULL
            WHERE id=${existing.id}::uuid AND revision=${existing.revision} AND active_execution_id IS NULL`;
        if (!changed) throw new ConflictException('Правило выполняется. Дождитесь завершения перед редактированием');
        return this.list();
    }
    async setEnabled(id: string, enabled: boolean) {
        assertId(id);
        if (typeof enabled !== 'boolean') throw new BadRequestException('Укажите состояние правила');
        if (enabled) {
            const rule = validateAutomation(await this.one(id));
            await this.validateResources(rule);
            await this.checkDnsActions(rule);
        }
        const changed = await this.db.$executeRaw`UPDATE node_automation_rules SET enabled=${enabled},pending_since=NULL,pending_ip=NULL,updated_at=now(),revision=revision+1 WHERE id=${id}::uuid`;
        if (!changed) throw new NotFoundException('Правило не найдено');
        return this.list();
    }
    async duplicate(id: string) {
        const rule = await this.one(id);
        return this.create({ ...rule, name: `${rule.name.slice(0,70)} — копия`, enabled: false });
    }
    async remove(id: string) {
        await this.one(id);
        const changed = await this.db.$executeRaw`DELETE FROM node_automation_rules WHERE id=${id}::uuid AND active_execution_id IS NULL`;
        if (!changed) throw new ConflictException('Правило выполняется. Дождитесь завершения перед удалением');
        return { response: { success: true } };
    }
    private confirmation(state:TriggerState, rule: AutomationInput & Partial<Rule>) {
        if (state.matched && state.sampledAt) {
            const sampled = state.sampledAt.getTime();
            const since = rule.pending_since ? new Date(rule.pending_since).getTime() : sampled;
            // Seeing the same cached sample again is not a second confirmation.
            state.confirmSeconds = Math.max(0, Math.ceil((since + rule.duration_minutes * 60000 - sampled) / 1000));
            state.ready = !state.confirmSeconds && !state.cooldownSeconds;
        }
        return state;
    }

    private async evaluate(rule: AutomationInput & Partial<Rule>): Promise<TriggerState> {
        const now = Date.now();
        const state: TriggerState = { matched: false, ready: false, reason: '', online: null, baseline: null,
            dropPercent: null, sampledAt: null, nextRunAt: null, confirmSeconds: 0, cooldownSeconds: 0 };
        if (rule.last_run_at) state.cooldownSeconds = Math.max(0,Math.ceil((new Date(rule.last_run_at).getTime()+rule.cooldown_minutes*60000-now)/1000));
        if (rule.trigger_type === 'manual') { state.reason = 'Запускается только вручную'; return state; }
        if (rule.trigger_type === 'interval') {
            const due = new Date(rule.last_run_at ?? rule.updated_at ?? rule.created_at ?? new Date()).getTime()+rule.interval_minutes*60000;
            state.nextRunAt = new Date(due).toISOString(); state.matched = now >= due;
            state.ready = state.matched && !state.cooldownSeconds;
            state.reason = state.ready ? 'Наступило время запуска' : 'Ожидает следующего запуска по интервалу';
            return state;
        }
        if (rule.trigger_type === 'ip_unavailable') {
            const current = await this.ips.activeHealth(rule.node_uuid!, {updateCloudflare: rotationAction(rule)?.updateCloudflare})
                .catch(error=>({ip:'',reachable:null,reason:errorMessage(error)}));
            state.sampledAt = new Date();
            state.matched = current.reachable === false;
            state.expectedIp = current.ip;
            state.reason = current.reason;
            const sameIp = !!current.ip && rule.pending_ip === current.ip;
            return this.confirmation(state, sameIp ? rule : {...rule,pending_since:null});
        }
        if (rule.trigger_type === 'node_recovered') {
            // The sampler and scheduler tick independently. A later healthy sample
            // must not erase the still-fresh 0 -> 100 transition between ticks.
            const readings=await this.db.$queryRaw<{available:number|null;sampled_at:Date}[]>`
                SELECT (metrics->>'available')::float8 AS available,sampled_at
                FROM node_metric_samples m JOIN nodes n ON n.uuid=m.node_uuid
                WHERE m.node_uuid=${rule.node_uuid}::uuid AND NOT n.is_disabled
                    AND sampled_at>=now()-interval '4 minutes'
                ORDER BY sampled_at DESC LIMIT 5`;
            const latest = readings[0];
            if(!latest||!readings[1]||latest.sampled_at.getTime()<now-180000){
                state.reason='Нет двух свежих замеров связи';return state;
            }
            const last = Math.max(rule.last_run_at?.getTime() ?? 0, rule.updated_at?.getTime() ?? 0);
            for (let i=0; i<readings.length-1; i++) {
                const current=readings[i], previous=readings[i+1];
                const at = current.sampled_at.getTime();
                if (!current.available || at <= last || at < now-180000 || at-previous.sampled_at.getTime()>60000) break;
                if (previous.available===0) {
                    state.sampledAt=current.sampled_at;
                    state.matched=true;
                    break;
                }
            }
            state.ready=state.matched&&!state.cooldownSeconds;
            state.reason=state.matched?'Связь восстановлена':'Нода не переходила из недоступного состояния в доступное';
            return state;
        }
        const samples = await this.db.$queryRaw<{online:number|null;available:number|null;baseline:number|null;sampled_at:Date|null;sample_count:number;continuous:boolean}[]>`
            WITH recent AS (SELECT metrics,sampled_at FROM node_metric_samples m JOIN nodes n ON n.uuid=m.node_uuid
                WHERE m.node_uuid=${rule.node_uuid}::uuid AND NOT n.is_disabled
                    AND sampled_at>now()-interval '3 minutes' ORDER BY sampled_at DESC LIMIT 1),
            baseline AS (SELECT avg((metrics->>'online')::float8) AS online,count(*)::int AS sample_count FROM node_metric_samples
                WHERE node_uuid=${rule.node_uuid}::uuid AND sampled_at BETWEEN now()-interval '30 minutes' AND now()-interval '5 minutes'
                    AND metrics->>'online' IS NOT NULL AND (metrics->>'available')::float8<>0),
            series AS (SELECT sampled_at,(metrics->>'online')::float8 AS online,(metrics->>'available')::float8 AS available
                FROM node_metric_samples WHERE node_uuid=${rule.node_uuid}::uuid
                    AND sampled_at BETWEEN date_trunc('minute',${rule.pending_since ?? null}::timestamptz) AND (SELECT sampled_at FROM recent))
            SELECT (SELECT (metrics->>'online')::float8 FROM recent) AS online,
                (SELECT (metrics->>'available')::float8 FROM recent) AS available,
                (SELECT count(*)=1+extract(epoch FROM max(sampled_at)-date_trunc('minute',${rule.pending_since ?? null}::timestamptz))/60
                    AND bool_and(COALESCE(CASE ${rule.trigger_type}
                        WHEN 'node_offline' THEN available=0
                        WHEN 'online_value' THEN available>0 AND CASE ${rule.online_operator}
                            WHEN 'gt' THEN online>${rule.online_value}
                            WHEN 'eq' THEN online=${rule.online_value}
                            ELSE online<${rule.online_value} END
                        ELSE available=0 OR online IS NOT NULL END,false)) FROM series) AS continuous,
                (SELECT sampled_at FROM recent) AS sampled_at,baseline.online AS baseline,baseline.sample_count FROM baseline`;
        const row = samples[0];
        if (!row || row.available === null || !row.sampled_at) { state.reason = 'Нет свежих метрик за последние 3 минуты'; return state; }
        state.online = row.online; state.baseline = row.baseline; state.sampledAt = row.sampled_at;
        if (rule.pending_since && row.continuous === false) {
            state.reason = 'Нет непрерывной серии замеров за период подтверждения';
            return state;
        }
        if (row.available === 0 && rule.trigger_type !== 'online_value') {
            // Preserve existing offline handling; absolute online comparisons require a valid measurement.
            state.matched = true; state.reason = 'Нода недоступна по последнему замеру';
        } else if (rule.trigger_type === 'node_offline') state.reason = 'Нода доступна';
        else if (rule.trigger_type === 'online_value') {
            if (row.available <= 0) { state.reason = 'Нода недоступна: сравнение онлайна пропущено'; return state; }
            if (row.online === null || !Number.isFinite(row.online)) { state.reason = 'Нет достоверного значения онлайна'; return state; }
            const operator = rule.online_operator ?? 'lt'; const limit = rule.online_value ?? 10;
            state.matched = operator === 'gt' ? row.online > limit : operator === 'eq' ? row.online === limit : row.online < limit;
            state.reason = `Онлайн ${row.online}, условие ${operator === 'gt' ? '>' : operator === 'eq' ? '=' : '<'} ${limit}${state.matched ? ' выполнено' : ' не выполнено'}`;
        }
        else if (row.online === null || row.baseline === null || row.sample_count < 3 || row.baseline < rule.min_online || row.baseline <= 0) state.reason = 'Недостаточно исходного онлайна или замеров для сравнения';
        else {
            state.dropPercent = Math.max(0,100*(row.baseline-row.online)/row.baseline);
            state.matched = state.dropPercent >= rule.drop_percent;
            state.reason = state.matched ? 'Падение онлайна превысило порог' : 'Онлайн в пределах порога';
        }
        return this.confirmation(state, rule);
    }

    /** A real read-only preview: never prepare DPI jobs, update rules or reserve an execution. */
    async preview(input: Draft, existing?: Rule) {
        const plans = await this.expand(input);
        const reports: (Awaited<ReturnType<AutomationsService['previewOne']>> & {name:string})[] = [];
        await this.byNode(plans.map((plan,index)=>({...plan,index,node_uuid:plan.rule.node_uuid})),async ({rule,name,index})=>{
            reports[index]={name,...await this.previewOne(rule,existing)};
        });
        const first=reports[0];
        if (reports.length === 1) return { response: first };
        const reason=reports.map(item=>`${item.name}: ${item.trigger.reason}`).join(' · ');
        const actions=reports.flatMap(item=>item.actions.map(step=>({...step,target:`${item.name} · ${step.target || step.title}`})));
        return {response:{
            valid:reports.every(item=>item.valid),readOnly:true,failurePolicy:first.failurePolicy,
            actions:actions.map((action,index)=>({...action,index})),
            trigger:{...first.trigger,reason,online:null,baseline:null,dropPercent:null,
                matched:reports.some(item=>item.trigger.matched),ready:reports.some(item=>item.trigger.ready)},
        }};
    }

    private rotationOptions(rule: AutomationInput) {
        const dpi = rule.actions.find(action => action.type === 'dpi_check' && action.gate);
        return {updateCloudflare: rotationAction(rule)?.updateCloudflare,
            dpiHosts: dpi && dpi.type === 'dpi_check' ? dpi.hosts : undefined};
    }

    private async previewOne(rule: AutomationInput, existing?: Rule) {
        await this.validateResources(rule);
        const trigger = await this.evaluate({ ...existing, ...rule });
        const actions: {index:number;type:string;title:string;target:string;warnings:string[];error?:string}[] = [];
        for (const [index,action] of rule.actions.entries()) {
            const item = { index, type: action.type, title: ACTION_TITLES[action.type], target: '', warnings: [] as string[], error: undefined as string|undefined };
            try {
                if (action.type === 'cloudflare_dns') {
                    if (action.ipSource === 'static') {
                        const change = (await this.cf.previewRecordChange({ ...action, newIp: action.newIp! })).response;
                        item.target = `${change.domain}: ${change.oldIp} → ${change.newIp}`;
                        if (!change.changed) item.warnings.push('Адрес уже совпадает: изменение DNS не потребуется');
                    } else {
                        const target = (await this.cf.getRecordTarget(action)).response;
                        if (target.type !== 'A') throw new BadRequestException('Пул ноды содержит IPv4: нужна запись A');
                        item.target = `${target.domain}: ${target.content} → IP после смены адреса ноды`;
                        item.warnings.push('Старый IP записи должен совпасть с предыдущим IP ноды');
                    }
                } else if (action.type === 'rotate_ip') {
                    const plan = await this.ips.previewRotation(rule.node_uuid!,this.rotationOptions(rule));
                    trigger.expectedIp = plan.previousIp;
                    item.target = `${plan.previousIp} → резервный IP (в пуле: ${plan.spareCount})`;
                    item.warnings.push('Доступность запасного адреса проверяется при запуске');
                    if (plan.hostCount !== undefined) item.target += `. Хостов с прямым IP: ${plan.hostCount}`;
                    if (action.updateCloudflare) {
                        const domains = plan.domains?.length ? ' (' + plan.domains.join(', ') + ')' : '';
                        const delay = plan.ttlSeconds ? `. Ожидание DNS не менее ${plan.ttlSeconds} с` : '';
                        item.warnings.push('Также обновятся разрешённые DNS-привязки ноды' + domains + delay);
                    }
                    if (action.rolling) item.warnings.push(`До ${action.rolling.maxAttempts} смен. Повторный DPI через ${action.rolling.waitMinutes} мин или позже, после обновления DNS`);
                } else if ('hosts' in action) {
                    const rows = await this.db.$queryRaw<{uuid:string;remark:string;links:number}[]>`
                        SELECT h.uuid,h.remark,(SELECT count(*)::int FROM hosts_to_nodes hn WHERE hn.host_uuid=h.uuid) AS links
                        FROM hosts h WHERE h.uuid IN (${Prisma.join(action.hosts.map(id => Prisma.sql`${id}::uuid`))})`;
                    item.target = rows.map(host => host.remark).join(', ');
                    if (action.type === 'dpi_check') item.warnings.push(`Платная DPI-проверка. На все проверки одного запуска выделено до ${dpiBudget()} USD`);
                    else if (rows.some(host => host.links !== 1)) throw new BadRequestException('Общие хосты нескольких нод нельзя скрывать или показывать этим правилом');
                } else if (action.type === 'webhook') {
                    item.target = new URL(action.url).hostname;
                    if (!this.forkWebhooks.destinations().length) throw new BadRequestException('Включите штатные вебхуки Remnawave');
                    item.warnings.push('Доступность адреса проверяется при отправке');
                }
            } catch (error) { item.error = errorMessage(error); }
            actions.push(item);
        }
        return { valid: actions.every(action => !action.error), trigger, actions, failurePolicy: rule.failure_policy, readOnly: true };
    }
    async previewSaved(id: string) { const rule = await this.one(id); return this.preview(rule,rule); }

    private async claim(rule: Rule, source: 'automatic' | 'manual', trigger: TriggerState) {
        const id = randomUUID();
        const acquire = (tx: Prisma.TransactionClient) => tx.$queryRaw<{id:string}[]>`
            WITH claimed AS (
                UPDATE node_automation_rules r SET active_execution_id=${id}::uuid,
                    execution_lease_until=now()+interval '15 minutes',last_run_at=now(),pending_since=NULL,pending_ip=NULL
                WHERE id=${rule.id}::uuid AND revision=${rule.revision} AND active_execution_id IS NULL
                    AND (execution_lease_until IS NULL OR execution_lease_until<now())
                    AND (NOT r.actions @> '[{"type":"rotate_ip"}]'::jsonb OR NOT EXISTS (
                        SELECT 1 FROM node_automation_rules other WHERE other.node_uuid=r.node_uuid
                            AND other.active_execution_id IS NOT NULL AND other.actions @> '[{"type":"rotate_ip"}]'::jsonb
                    ))
                    AND (${source}='manual' OR (enabled AND
                        (last_run_at IS NULL OR last_run_at<=now()-${rule.cooldown_minutes}::int*interval '1 minute')
                        AND ((trigger_type='interval' AND COALESCE(last_run_at,updated_at,created_at)<=now()-interval_minutes*interval '1 minute')
                            OR (trigger_type IN ('online_drop','online_value','node_offline','ip_unavailable') AND pending_since IS NOT NULL
                                AND (trigger_type<>'ip_unavailable' OR pending_ip=${trigger.expectedIp ?? null})
                                AND pending_since<=now()-duration_minutes*interval '1 minute')
                            OR (trigger_type='node_recovered' AND last_run_at IS DISTINCT FROM ${trigger.sampledAt}::timestamptz
                                AND (last_run_at IS NULL OR last_run_at<${trigger.sampledAt}::timestamptz)))))
                RETURNING id)
            INSERT INTO node_automation_executions(id,rule_id,source,rule_name,node_uuid,trigger_snapshot,rule_snapshot)
                SELECT ${id}::uuid,id,${source},${rule.name},${rule.node_uuid}::uuid,${JSON.stringify(trigger)}::jsonb,
                    ${JSON.stringify({name:rule.name,nodeUuid:rule.node_uuid,trigger:rule.trigger_type,actions:rule.actions,failurePolicy:rule.failure_policy,revision:rule.revision})}::jsonb
                FROM claimed RETURNING id`;
        // Two different rules can otherwise both pass NOT EXISTS before either
        // commits. Serialize their claims per node, including simultaneous manual runs.
        const claimed = rule.node_uuid && rotationAction(rule)
            ? await this.db.$transaction(async tx => {
                await tx.$queryRaw`SELECT uuid FROM nodes WHERE uuid=${rule.node_uuid}::uuid FOR UPDATE`;
                return acquire(tx);
            })
            : await acquire(this.db);
        return claimed.length ? id : null;
    }
    async runNow(id: string, input: {confirmed?: boolean; expectedUpdatedAt?: string; expectedRevision?:number} = {}) {
        if (input?.confirmed !== true) throw new BadRequestException('Подтвердите выполнение действий правила');
        const rule = await this.one(id);
        if (input.expectedRevision !== undefined && input.expectedRevision !== rule.revision) throw new ConflictException('Правило изменилось. Повторно откройте проверку запуска');
        if (input.expectedUpdatedAt && new Date(input.expectedUpdatedAt).getTime() !== new Date(rule.updated_at).getTime()) throw new ConflictException('Правило изменилось. Повторно откройте проверку запуска');
        const preview = (await this.preview(rule,rule)).response;
        if (!preview.valid) throw new BadRequestException('Исправьте ошибки проверки перед запуском');
        const executionId = await this.claim(rule,'manual',preview.trigger);
        if (!executionId) throw new ConflictException('Правило уже выполняется или было изменено');
        void this.execute(rule,executionId,[],preview.trigger.expectedIp).catch(error => this.logger.error(`Execution ${executionId}: ${errorMessage(error)}`));
        return { response: { executionId, status: 'running' } };
    }
    private async prepareDpiGate(action: Extract<AutomationAction, {type:'dpi_check'}>, nodeUuid: string, remaining: number) {
        const checks = action.locations?.length ? action.locations : [{location:action.location,pop_ids:action.pop_ids}];
        const created: {id:string;location:string;popIds:number[];popRegions:Record<string,string>;
            popNames:Record<string,string>;hostCount:number;cost:number}[] = [];
        const preparedIds:string[]=[];
        try {
            for (const check of checks) {
                const prepared = await this.dpi.prepare({node_uuid:nodeUuid,hosts:action.hosts,location:check.location,pop_ids:check.pop_ids});
                const jobId = prepared.response.id;
                preparedIds.push(jobId);
                const job = (await this.dpi.one(jobId)).response as {pop_ids:number[]};
                const cost = Number((prepared.response.estimate as {estimated_cost?:unknown})?.estimated_cost ?? NaN);
                const popIds = job.pop_ids;
                if (!Array.isArray(popIds) || !popIds.length || !Number.isFinite(cost) || cost < 0)
                    throw new BadRequestException('DPI Checker не вернул допустимую цену или список точек проверки');
                const entry = {id:jobId,location:check.location,popIds,
                    popRegions:{} as Record<string,string>,popNames:{} as Record<string,string>,
                    hostCount:action.hosts.length,cost};
                created.push(entry);
                // PoP metadata is needed to classify distinct *geographic regions*.
                // If the API omits it, verdict will remain unknown and failover is forbidden.
                try {
                    const data = await this.dpi.pops(check.location,false);
                    const pops: {id:number;region?:string;city?:string;name?:string}[] =
                        Array.isArray(data) ? data : Array.isArray(data?.pops) ? data.pops : [];
                    for (const pop of pops) {
                        if (!popIds.includes(pop.id)) continue;
                        if (pop.region || pop.city) entry.popRegions[String(pop.id)] = String(pop.region || pop.city);
                        if (pop.name) entry.popNames[String(pop.id)] = pop.name;
                    }
                } catch (error) {
                    this.logger.warn('Не удалось загрузить метаданные PoP: '+errorMessage(error));
                }
            }
            const costUsd = Number(created.reduce((sum,job)=>sum+job.cost,0).toFixed(8));
            if (costUsd > remaining) throw new ConflictException(`Превышен бюджет DPI. Требуется ${costUsd} USD, осталось ${remaining} USD`);
            // start() rechecks the tariff against each quoted amount immediately before charging.
            for (const job of created) await this.dpi.start(job.id,job.cost);
            return {jobs: created.map(({cost,...job})=>job), costUsd};
        } catch (error) {
            // Cancel only prepared/queued checks. A completed charge cannot be undone.
            for (const id of preparedIds) await this.dpi.cancel(id).catch(()=>undefined);
            throw error;
        }
    }

    /** Both the paid jobs and the post-rotation delay survive scheduler restarts. */
    private async resumeDpiGates() {
        const pending = await this.db.$queryRaw<{
            id:string; rule_id:string; node_uuid:string; source:string; details:ActionDetail[]; rule_snapshot:{revision?:number;actions?:AutomationAction[]};
        }[]>`
            SELECT e.id,e.rule_id,e.node_uuid,e.source,e.details,e.rule_snapshot
            FROM node_automation_executions e JOIN node_automation_rules r ON r.active_execution_id=e.id AND r.id=e.rule_id
            WHERE e.status='waiting_dpi' AND (r.execution_lease_until IS NULL OR r.execution_lease_until<now())
            ORDER BY e.started_at`;
        for (const execution of pending) {
            let acquired = false;
            try {
                const rule=await this.one(execution.rule_id);
                const details=execution.details;
                const waiting=details.find(detail=>detail.type==='dpi_check' && detail.status==='pending');
                const disabled = execution.source==='automatic' && !rule.enabled;
                const changed = execution.rule_snapshot.revision !== undefined && execution.rule_snapshot.revision !== rule.revision;
                if (!disabled && !changed && waiting?.nextCheckAt && Date.parse(waiting.nextCheckAt)>Date.now()) continue;
                acquired = !!await this.db.$executeRaw`
                    UPDATE node_automation_rules SET execution_lease_until=now()+interval '15 minutes'
                    WHERE id=${rule.id}::uuid AND active_execution_id=${execution.id}::uuid AND revision=${rule.revision}
                      AND (execution_lease_until IS NULL OR execution_lease_until<now())
                      AND EXISTS (SELECT 1 FROM node_automation_executions WHERE id=${execution.id}::uuid
                          AND status='waiting_dpi' AND details=${JSON.stringify(details)}::jsonb)`;
                if (!acquired) continue;
                if (disabled || changed) throw new Error('Правило отключено или изменено во время ожидания DPI');
                if (!waiting) throw new Error('Нет сохранённого шага DPI');
                const action=rule.actions[waiting.index];
                if (action?.type!=='dpi_check' || !action.gate) throw new Error('Не найдена настройка ожидания DPI');
                let next:ActionDetail[];
                if (waiting.nextCheckAt) {
                    const rotation = rotationAction(rule);
                    if (!rotation?.rolling || !waiting.expectedIp || !Number.isFinite(Date.parse(waiting.nextCheckAt)))
                        throw new Error('Нет сохранённых данных для повторной проверки');
                    if (rotation.updateCloudflare) {
                        const dns = await this.ips.checkPropagation(rule.node_uuid!, waiting.expectedIp);
                        if (!dns.ready) {
                            if (Date.now() < Date.parse(waiting.nextCheckAt)+15*60000) continue;
                            throw new Error(`DNS не обновлён. Повторная проверка отменена. ${dns.reason}`);
                        }
                    }
                    next=details.filter(detail=>detail!==waiting);
                } else {
                    if (!waiting.jobs?.length) throw new Error('Нет сохранённых заданий DPI');
                    const deadline=Date.parse(waiting.startedAt)+action.gate.timeoutMinutes*60000;
                    const evidence:DpiCheckEvidence[]=[];
                    let complete=true, late=false, billed=0;
                    for (const meta of waiting.jobs) {
                        const job=(await this.dpi.one(meta.id)).response;
                        if (['pending','running','prepared'].includes(job.status)) complete=false;
                        if (job.updated_at && new Date(job.updated_at).getTime()>deadline) late=true;
                        billed+=Number(job.actual_cost ?? 0);
                        evidence.push({location:meta.location,status:job.status,pop_ids:meta.popIds,
                            popRegions:meta.popRegions,popNames:meta.popNames,results:job.results,hostCount:meta.hostCount});
                    }
                    if (!complete && Date.now()<deadline) continue;
                    const result=complete && !late ? evaluateDpiRegions(evidence,action.gate.minUnavailableRegions) :
                        {outcome:'unknown' as const,unavailableRegions:0,availableRegions:0,unknownRegions:1,details:['Время ожидания DPI истекло']};
                    next=details.map(detail=>detail===waiting ? {
                        ...detail,status:'completed' as const,success:result.outcome!=='unknown',
                        costUsd:Math.max(waiting.costUsd ?? 0,billed), outcome:result.outcome,finishedAt:new Date().toISOString(),
                        message:`DPI: ${result.outcome}. Недоступно регионов ${result.unavailableRegions}, доступно ${result.availableRegions}, неопределённо ${result.unknownRegions}. ${result.details.join('; ').slice(0,500)}`,
                    } : detail);
                }
                // Persist 'running' before another paid job or any IP/DNS mutation. A crashed
                // execution is failed by the lease watchdog instead of replaying the action.
                const updated=await this.db.$executeRaw`
                    UPDATE node_automation_executions SET status='running',details=${JSON.stringify(next)}::jsonb
                    WHERE id=${execution.id}::uuid AND status='waiting_dpi'`;
                if (!updated) continue;
                acquired=false; // execute owns the lease until finalization or the next wait
                await this.execute(rule,execution.id,next,waiting.expectedIp,waiting.nextCheckAt ? waiting.index : undefined);
            } catch (error) {
                this.logger.warn(`DPI gate ${execution.id}: ${errorMessage(error)}`);
                if (acquired) {
                    const now=new Date().toISOString();
                    const failed=execution.details.map(detail=>detail.status==='pending' ?
                        {...detail,status:'failed',success:false,message:errorMessage(error),finishedAt:now} : detail);
                    const status=failed.some(detail=>detail.rotation)?'partial_failure':'failed';
                    await this.db.$executeRaw`UPDATE node_automation_executions SET status=${status},finished_at=now(),
                        details=${JSON.stringify(failed)}::jsonb WHERE id=${execution.id}::uuid AND status='waiting_dpi'`.catch(()=>undefined);
                }
            } finally {
                if (acquired) await this.db.$executeRaw`UPDATE node_automation_rules r SET execution_lease_until=NULL,
                    last_run_at=CASE WHEN EXISTS (SELECT 1 FROM node_automation_executions e WHERE e.id=r.active_execution_id
                        AND e.status='waiting_dpi') THEN last_run_at ELSE now() END,
                    active_execution_id=CASE WHEN EXISTS (SELECT 1 FROM node_automation_executions e WHERE e.id=r.active_execution_id
                        AND e.status='waiting_dpi') THEN active_execution_id ELSE NULL END
                    WHERE id=${execution.rule_id}::uuid AND active_execution_id=${execution.id}::uuid`.catch(()=>undefined);
            }
        }
        return new Set(pending.filter(item=>item.rule_snapshot.actions?.some(action=>action.type==='rotate_ip')).map(item=>item.node_uuid));
    }

    private async execute(rule: Rule, id: string, previousDetails: ActionDetail[] = [], expectedIp?: string, recheckIndex?: number) {
        const details: ActionDetail[] = [...previousDetails];
        const rotations = previousDetails.flatMap(detail=>detail.rotation ? [detail.rotation] : []);
        let rotation: ActionDetail['rotation'] = rotations.at(-1);
        const gate = [...previousDetails].reverse().find(detail=>detail.type==='dpi_check' && detail.outcome);
        const gateOutcome = gate?.outcome;
        const attempt = rotations.length+1;
        const rotationPlan = rotationAction(rule);
        let failure = previousDetails.some(detail=>detail.status==='failed'), leaseLost = false, heartbeatBusy = false, waiting = false;
        const failedDpi = () => details.some(detail=>detail.type==='dpi_check' && detail.status==='failed');
        const pause = async () => {
            const changed=await this.db.$executeRaw`UPDATE node_automation_executions SET status='waiting_dpi',details=${JSON.stringify(details)}::jsonb WHERE id=${id}::uuid AND status='running'`;
            if (!changed) throw new ConflictException('Потеряна сессия ожидаемой проверки DPI');
            waiting=true;
        };
        const heartbeat = setInterval(() => {
            if (heartbeatBusy || leaseLost) return;
            heartbeatBusy = true;
            void this.db.$executeRaw`UPDATE node_automation_rules SET execution_lease_until=now()+interval '15 minutes'
                WHERE id=${rule.id}::uuid AND active_execution_id=${id}::uuid AND execution_lease_until>now()`
                .then(changed => { if (!changed) leaseLost = true; })
                .catch(error => this.logger.warn(`Execution heartbeat ${id}: ${errorMessage(error)}`))
                .finally(() => { heartbeatBusy = false; });
        },30000);
        heartbeat.unref();
        try {
            for (const [index,action] of rule.actions.entries()) {
                if (recheckIndex !== undefined && recheckIndex !== index) continue;
                if (recheckIndex === undefined && details.some(detail=>detail.index===index)) {
                    // Re-evaluate only the rolling IP step and newly selected branches.
                    const repeatRotation = action.type==='rotate_ip' && action.rolling && gateOutcome==='unavailable';
                    const newBranch = action.when==='dpi_'+gateOutcome &&
                        !details.some(detail=>detail.index===index && detail.status!=='skipped');
                    if (!repeatRotation && !newBranch) continue;
                }
                const startedAt = new Date().toISOString();
                if (leaseLost || (failure && (rule.failure_policy === 'stop' || (failedDpi() && ['rotate_ip','cloudflare_dns','hide_hosts'].includes(action.type))))) {
                    failure = true;
                    details.push({index,type:action.type,title:ACTION_TITLES[action.type],success:false,status:'skipped',message:leaseLost ? 'Пропущено: выполнение прервано' : 'Пропущено после ошибки предыдущего действия',startedAt,finishedAt:startedAt});
                    continue;
                }
                if (action.when && action.when !== 'always' && action.when !== 'dpi_'+gateOutcome) {
                    details.push({index,type:action.type,title:ACTION_TITLES[action.type],success:false,status:'skipped',message:'Не выбрана ветка '+action.when+'; DPI: '+(gateOutcome??'неизвестно'),startedAt,finishedAt:startedAt});
                    await this.db.$executeRaw`UPDATE node_automation_executions SET details=${JSON.stringify(details)}::jsonb WHERE id=${id}::uuid AND status='running'`;
                    continue;
                }
                const extra:Partial<ActionDetail>={};
                try {
                    if (rule.actions.slice(0,index).some(previous=>previous.type==='dpi_check'&&!previous.gate) &&
                        ['rotate_ip','cloudflare_dns','hide_hosts'].includes(action.type))
                        throw new ConflictException('Нельзя менять IP, DNS или видимость после DPI без подтверждённой ветки недоступности');
                    if (gate && gateOutcome !== 'unavailable' && ['rotate_ip','cloudflare_dns','hide_hosts'].includes(action.type))
                        throw new ConflictException('Нет подтверждения недоступности по DPI');
                    const owned = await this.db.$executeRaw`UPDATE node_automation_rules SET execution_lease_until=now()+interval '15 minutes' WHERE id=${rule.id}::uuid AND active_execution_id=${id}::uuid AND execution_lease_until>now() AND revision=${rule.revision}`;
                    if (!owned) { leaseLost = true; throw new ConflictException('Выполнение прервано: право на запуск больше не принадлежит этой операции'); }
                    let message = '';
                    if (action.type === 'dpi_check') {
                        const remaining=remainingUsd(details);
                        if (remaining<=0 || failedDpi()) throw new ConflictException('Бюджет DPI израсходован или предыдущая проверка завершилась ошибкой');
                        if (action.gate) {
                            if (rotationPlan) {
                                const plan=await this.ips.previewRotation(rule.node_uuid!,this.rotationOptions(rule));
                                if (expectedIp && plan.previousIp!==expectedIp) throw new ConflictException('Активный IP изменён. Проверка DPI отменена');
                                expectedIp=plan.previousIp;
                            }
                            const {jobs,costUsd}=await this.prepareDpiGate(action,rule.node_uuid!,remaining);
                            details.push({index,type:action.type,title:ACTION_TITLES[action.type],success:false,status:'pending',
                                message:'Ожидание результатов DPI',jobs,startedAt,finishedAt:startedAt,costUsd,attempt,expectedIp});
                            await pause();
                            return;
                        }
                        const prepared = await this.dpi.prepare({node_uuid:rule.node_uuid,hosts:action.hosts,location:action.location,pop_ids:action.pop_ids});
                        try {
                            const estimate = Number(prepared.response.estimate?.estimated_cost ?? NaN);
                            if (!Number.isFinite(estimate) || estimate<0 || estimate>remaining)
                                throw new ConflictException(`Не получена допустимая цена DPI. Осталось ${remaining} USD`);
                            await this.dpi.start(prepared.response.id,estimate);
                            extra.costUsd=estimate;
                        }
                        catch (error) { await this.dpi.cancel(prepared.response.id).catch(() => undefined); throw error; }
                        message = `Проверка запущена: ${prepared.response.id}`;
                    } else if (action.type === 'rotate_ip') {
                        extra.attempt=attempt;
                        if (gate && !expectedIp) throw new ConflictException('Нет исходного IP для результата DPI. Нужна новая проверка');
                        if (action.rolling) {
                            if (!gate || gateOutcome!=='unavailable') throw new ConflictException('Повторная смена IP требует подтверждения DPI');
                            if (attempt>action.rolling.maxAttempts) throw new ConflictException('Лимит смен IP исчерпан. Последний адрес по-прежнему недоступен');
                            if (remainingUsd(details)<(gate.costUsd ?? 0) || remainingUsd(details)<=0)
                                throw new ConflictException('Недостаточно бюджета для проверки нового IP');
                        }
                        const result=(await this.ips.rotateNext(rule.node_uuid!,'automation',{
                            ...this.rotationOptions(rule),expectedIp,excludeIps:rotations.map(item=>item.previousIp),
                            execution:{id,ruleId:rule.id,revision:rule.revision},
                        })).response;
                        if (!result.success || !result.previousIp || !result.newIp || result.previousIp===result.newIp)
                            throw new ConflictException('IP не изменён. Проверьте текущий адрес и доступность резерва');
                        rotation = {previousIp:result.previousIp,newIp:result.newIp};
                        extra.rotation=rotation;
                        message = `${rotation.previousIp} → ${rotation.newIp}. Хостов обновлено: ${result.hostsUpdated ?? 0}`;
                        if (action.updateCloudflare) message+=`. DNS-записей обновлено: ${result.dnsUpdated ?? 0}`;
                        if (result.dnsError) throw new ConflictException(`IP ноды изменён (${message}), ошибка DNS: ${result.dnsError}`);
                        if (action.rolling && gate) {
                            const nextCheckAt=new Date(Math.max(Date.now()+action.rolling.waitMinutes*60000,
                                result.waitUntil ? new Date(result.waitUntil).getTime() : 0)).toISOString();
                            const now=new Date().toISOString();
                            details.push({index,type:action.type,title:ACTION_TITLES[action.type],success:true,status:'completed',message,startedAt,finishedAt:now,...extra});
                            details.push({index:gate.index,type:'dpi_check',title:ACTION_TITLES.dpi_check,success:false,status:'pending',
                                message:'Ожидание повторной проверки нового IP',expectedIp:rotation.newIp,startedAt:now,finishedAt:now,nextCheckAt,attempt:attempt+1});
                            await pause();
                            return;
                        }
                    } else if (action.type === 'cloudflare_dns') {
                        if (action.ipSource === 'rotated' && !rotation) throw new ConflictException('Предыдущее действие не вернуло новый IP ноды');
                        const newIp = action.ipSource === 'rotated' ? rotation!.newIp : action.newIp!;
                        const expectedOldIp = action.ipSource === 'rotated' ? rotation!.previousIp : action.expectedOldIp;
                        const alreadySynced = action.ipSource==='rotated' && rotationPlan?.updateCloudflare &&
                            (await this.cf.getRecordTarget(action)).response.content===newIp;
                        const result = alreadySynced ? {noop:true} : (await this.cf.updateRecordIp({...action,newIp,expectedOldIp},'automation')).response;
                        message = `DNS → ${newIp}${result.noop ? ' (адрес уже совпадает)' : ''}`;
                        if ('auditRecorded' in result && result.auditRecorded === false) message += '; журнал Cloudflare не записан';
                    } else if (action.type === 'hide_hosts' || action.type === 'show_hosts') {
                        const changed = await this.db.$executeRaw(Prisma.sql`
                            WITH eligible AS (SELECT h.uuid FROM hosts h WHERE h.uuid IN (${Prisma.join(action.hosts.map(host => Prisma.sql`${host}::uuid`))})
                                AND EXISTS (SELECT 1 FROM hosts_to_nodes hn WHERE hn.host_uuid=h.uuid AND hn.node_uuid=${rule.node_uuid}::uuid)
                                AND (SELECT count(*) FROM hosts_to_nodes hn WHERE hn.host_uuid=h.uuid)=1)
                            UPDATE hosts SET is_hidden=${action.type === 'hide_hosts'}
                                WHERE uuid IN (SELECT uuid FROM eligible) AND (SELECT count(*) FROM eligible)=${action.hosts.length}`);
                        if (changed !== action.hosts.length) throw new ConflictException('Хосты не изменены: привязки изменились или хост используется несколькими нодами');
                        message = `${action.type === 'hide_hosts' ? 'Скрыто' : 'Показано'} хостов: ${changed}`;
                    } else if (action.type === 'webhook') {
                        const queued = await this.forkWebhooks.enqueue(id,'NODE_AUTOMATION_TRIGGERED',new Date(),{nodeUuid:rule.node_uuid,ruleId:rule.id,executionId:id},[action.url]);
                        if (!queued) throw new Error('Вебхук автоматизации отключён в настройках Remnawave');
                        message = 'Вебхук поставлен в очередь';
                    }
                    details.push({index,type:action.type,title:ACTION_TITLES[action.type],success:true,status:'completed',message,startedAt,finishedAt:new Date().toISOString(),...extra});
                } catch (error) {
                    failure = true;
                    details.push({index,type:action.type,title:ACTION_TITLES[action.type],success:false,status:'failed',message:errorMessage(error),startedAt,finishedAt:new Date().toISOString(),...extra});
                }
                await this.db.$executeRaw`UPDATE node_automation_executions SET details=${JSON.stringify(details)}::jsonb WHERE id=${id}::uuid AND status='running'`;
            }
            const status = gateOutcome==='unknown' ? 'partial_failure' : failure ? (details.some(detail => detail.success || detail.rotation) ? 'partial_failure' : 'failed') : 'completed';
            const finalized = await this.db.$executeRaw`UPDATE node_automation_executions SET status=${status},finished_at=now(),details=${JSON.stringify(details)}::jsonb WHERE id=${id}::uuid AND status='running'`;
            if (finalized) {
                const actionTargets = new Set(rule.actions.flatMap((action,index) =>
                    action.type==='webhook' && details.some(detail=>detail.index===index && detail.success) ? [action.url] : []));
                const destinations = this.forkWebhooks.destinations().filter(url=>!actionTargets.has(url));
                if (destinations.length) {
                    try {
                        await this.forkWebhooks.enqueue(id,'NODE_AUTOMATION_TRIGGERED',new Date(),{
                            nodeUuid:rule.node_uuid,ruleId:rule.id,executionId:id,status,
                        },destinations);
                    } catch (error) {
                        this.logger.warn(`Automation webhook ${id}: ${errorMessage(error)}`);
                    }
                }
            }
        } catch (error) {
            await this.db.$executeRaw`UPDATE node_automation_executions SET status='failed',finished_at=now(),details=${JSON.stringify([
                ...details,{index:details.length,type:'execution',title:'Выполнение',success:false,status:'failed',message:errorMessage(error),startedAt:new Date().toISOString(),finishedAt:new Date().toISOString()},
            ])}::jsonb WHERE id=${id}::uuid AND status='running'`.catch(() => undefined);
            throw error;
        } finally {
            clearInterval(heartbeat);
            if (waiting) await this.db.$executeRaw`UPDATE node_automation_rules SET execution_lease_until=NULL WHERE id=${rule.id}::uuid AND active_execution_id=${id}::uuid`;
            else await this.db.$executeRaw`UPDATE node_automation_rules SET active_execution_id=NULL,execution_lease_until=NULL,last_run_at=now() WHERE id=${rule.id}::uuid AND active_execution_id=${id}::uuid`;
        }
    }

    // Keep probes on different nodes independent. Network timeouts for one node
    // must not delay every rule, while two rules on one node stay sequential.
    private async byNode<T extends {node_uuid:string|null}>(rows:T[], run:(item:T)=>Promise<void>) {
        const groups=new Map<string|null,T[]>();
        for (const row of rows) {
            const group=groups.get(row.node_uuid) ?? [];
            group.push(row);
            groups.set(row.node_uuid,group);
        }
        const queue=groups.values();
        await Promise.all(Array.from({length:Math.min(6,groups.size)},async()=>{
            for (const group of queue) for (const item of group) await run(item);
        }));
    }

    async tick() {
        if (this.busy) return;
        this.busy = true;
        try {
            await this.db.$executeRaw`UPDATE node_automation_executions e SET status='failed',finished_at=now(),
                details=e.details || '[{"type":"execution","title":"Выполнение прервано","status":"failed","success":false,"message":"Процесс не завершил выполнение. Проверьте журнал перед повторным запуском."}]'::jsonb
                FROM node_automation_rules r WHERE e.id=r.active_execution_id AND e.status='running' AND r.execution_lease_until<now()`;
            const rotating = await this.resumeDpiGates();
            await this.db.$executeRaw`UPDATE node_automation_rules r SET active_execution_id=NULL,execution_lease_until=NULL WHERE r.active_execution_id IS NOT NULL AND r.execution_lease_until<now() AND NOT EXISTS (SELECT 1 FROM node_automation_executions e WHERE e.id=r.active_execution_id AND e.status IN ('running','waiting_dpi'))`;
            const rules = await this.db.$queryRaw<Rule[]>`SELECT r.* FROM node_automation_rules r
                WHERE enabled AND trigger_type<>'manual' AND active_execution_id IS NULL ORDER BY updated_at`;
            await this.byNode(rules,async rule=>{
                try {
                    if (rule.node_uuid && rotationAction(rule) && rotating.has(rule.node_uuid)) return;
                    const state = await this.evaluate(rule);
                    if (!state.matched) {
                        if (rule.pending_since) await this.db.$executeRaw`UPDATE node_automation_rules SET pending_since=NULL,pending_ip=NULL WHERE id=${rule.id}::uuid AND revision=${rule.revision}`;
                        return;
                    }
                    if (rule.trigger_type !== 'interval' && rule.trigger_type !== 'node_recovered' &&
                        (!rule.pending_since || (rule.trigger_type === 'ip_unavailable' && rule.pending_ip !== state.expectedIp))) {
                        await this.db.$executeRaw`UPDATE node_automation_rules
                            SET pending_since=${state.sampledAt}::timestamptz,pending_ip=${state.expectedIp ?? null}
                            WHERE id=${rule.id}::uuid AND enabled AND active_execution_id IS NULL AND revision=${rule.revision}
                            AND pending_ip IS NOT DISTINCT FROM ${rule.pending_ip ?? null} AND (pending_since IS NULL OR trigger_type='ip_unavailable')`;
                        return;
                    }
                    if (!state.ready) return;
                    const executionId = await this.claim(rule,'automatic',state);
                    if (executionId) {
                        if (rule.node_uuid && rotationAction(rule)) rotating.add(rule.node_uuid);
                        await this.execute(rule,executionId,[],state.expectedIp);
                    }
                } catch (error) { this.logger.warn(`Rule ${rule.id}: ${errorMessage(error)}`); }
            });
            const periodic = await this.db.$queryRaw<{node_uuid:string}[]>`SELECT p.node_uuid FROM node_ip_pool p WHERE is_active AND rotation_minutes IS NOT NULL
                AND (rotated_at IS NULL OR rotated_at<=now()-rotation_minutes*interval '1 minute')
                AND NOT EXISTS (SELECT 1 FROM node_automation_rules r WHERE r.node_uuid=p.node_uuid AND r.active_execution_id IS NOT NULL
                    AND r.actions @> '[{"type":"rotate_ip"}]'::jsonb)
                ORDER BY rotated_at+rotation_minutes*interval '1 minute' NULLS FIRST,p.node_uuid`;
            await this.byNode(periodic,async row=>{
                if (rotating.has(row.node_uuid)) return;
                try { await this.ips.rotateNext(row.node_uuid,'periodic'); }
                catch (error) { this.logger.warn(`Periodic IP rotation ${row.node_uuid}: ${errorMessage(error)}`); }
            });
        } catch (error) { this.logger.warn(errorMessage(error)); }
        finally { this.busy = false; }
    }
}

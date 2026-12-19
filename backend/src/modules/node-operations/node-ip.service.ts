import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';

import { PrismaService } from '@common/database/prisma.service';
import { AxiosService } from '@common/axios';
import { CloudflareDnsService } from './cloudflare-dns.service';
import {
    initialIp, IpRecord, LinkedHost, planRotation, publicIPv4, RotationOptions, RotationPlan,
} from './node-ip-rotation';

export type { IpRecord } from './node-ip-rotation';
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;
type Source = 'manual' | 'automation' | 'periodic';
type Tx = Prisma.TransactionClient;
type RotationState = {
    lease_id: string | null;
    lease_until: Date | null;
    dns_until: Date | null;
    verify_domains: string[];
    fingerprint: string | null;
};
type Endpoint = {
    address: string; port: number | null; proxyUrl: string | null; backupProxyUrl: string | null;
    backupIpv6: string | null; ipv6FailoverEnabled: boolean; isDisabled: boolean;
};
type RotationResult = {
    success: boolean; alreadyActive?: boolean; activated?: boolean; hostsUpdated?: number;
    previousIp?: string; newIp?: string; source?: Source; dnsUpdated?: number;
    waitUntil?: Date | null; dnsError?: string;
};

@Injectable()
export class NodeIpService {
    constructor(
        private readonly db: PrismaService,
        private readonly axios: AxiosService,
        private readonly cf: CloudflareDnsService,
    ) {}

    private assertId(id: string) {
        if (typeof id !== 'string' || !uuid.test(id)) throw new BadRequestException('Некорректный UUID');
    }

    private async node(nodeUuid: string): Promise<Endpoint> {
        this.assertId(nodeUuid);
        const node = await this.db.nodes.findUnique({ where: { uuid: nodeUuid }, select: {
            address: true, port: true, proxyUrl: true, backupProxyUrl: true,
            backupIpv6: true, ipv6FailoverEnabled: true, isDisabled: true,
        } });
        if (!node) throw new NotFoundException('Нода не найдена');
        return node;
    }

    private pool(nodeUuid: string, tx?: Tx) {
        return (tx ?? this.db).$queryRaw<IpRecord[]>`SELECT id,node_uuid,host(ip) AS ip,is_active,
            tcp_reachable,last_checked_at,last_error,rotation_minutes,rotated_at
            FROM node_ip_pool WHERE node_uuid=${nodeUuid}::uuid
            ORDER BY is_active DESC,rotated_at ASC NULLS FIRST,created_at,id
            ${tx ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
    }

    private hosts(nodeUuid: string, tx?: Tx) {
        return (tx ?? this.db).$queryRaw<LinkedHost[]>`SELECT h.uuid,h.address,EXISTS(
                SELECT 1 FROM hosts_to_nodes other WHERE other.host_uuid=h.uuid AND other.node_uuid<>hn.node_uuid
            ) AS shared FROM hosts h JOIN hosts_to_nodes hn ON hn.host_uuid=h.uuid
            WHERE hn.node_uuid=${nodeUuid}::uuid ORDER BY h.uuid
            ${tx ? Prisma.sql`FOR UPDATE OF h,hn` : Prisma.empty}`;
    }

    private async state(nodeUuid: string, tx?: Tx) {
        const [row] = await (tx ?? this.db).$queryRaw<RotationState[]>`SELECT lease_id,lease_until,
            dns_until,verify_domains,fingerprint FROM node_ip_rotation_state
            WHERE node_uuid=${nodeUuid}::uuid ${tx ? Prisma.sql`FOR UPDATE` : Prisma.empty}`;
        return row;
    }

    private pending(state?: RotationState) {
        if (state?.lease_until && state.lease_until.getTime() > Date.now()) return 'Смена IP уже выполняется';
        if (state?.dns_until && state.dns_until.getTime() > Date.now()) {
            return 'Ожидание обновления DNS до ' + state.dns_until.toISOString();
        }
        return null;
    }

    async list(nodeUuid: string) {
        this.assertId(nodeUuid);
        return { response: await this.pool(nodeUuid) };
    }

    async add(nodeUuid: string, ip: string, minutes?: number | null) {
        this.assertId(nodeUuid);
        if (!publicIPv4(ip)) throw new BadRequestException('Укажите публичный IPv4 без маски подсети');
        if (minutes != null && (!Number.isInteger(minutes) || minutes < 5 || minutes > 525600)) {
            throw new BadRequestException('Интервал должен составлять от 5 до 525600 минут');
        }
        await this.node(nodeUuid);
        await this.db.$executeRaw`INSERT INTO node_ip_pool(node_uuid,ip,rotation_minutes)
            VALUES(${nodeUuid}::uuid,${ip}::inet,${minutes ?? null}::int)
            ON CONFLICT(node_uuid,ip) DO UPDATE SET rotation_minutes=excluded.rotation_minutes`;
        await this.probe(nodeUuid, ip);
        return this.list(nodeUuid);
    }

    private async verify(nodeUuid: string, node: Endpoint, ip: string, entry?: IpRecord) {
        const connection = { port: node.port, proxyUrl: node.proxyUrl, backupProxyUrl: node.backupProxyUrl };
        const check = (address: string) => this.axios.probeNodeCertificate({ address, ...connection });
        // Never allow failover of the candidate itself. We need proof for this exact IPv4.
        const candidate = await check(ip);
        let baseline: string | null = null;
        let error = candidate.error;
        let fresh = false;
        if (candidate.fingerprint) {
            const current = node.address === ip ? candidate : await check(node.address);
            baseline = current.fingerprint;
            fresh = !!baseline;
            if (!baseline && current.networkError) {
                const saved = (await this.state(nodeUuid))?.fingerprint;
                // Do not bootstrap trust from a manually configured secondary address alone.
                if (node.ipv6FailoverEnabled && node.backupIpv6) {
                    const secondary = await check(node.backupIpv6);
                    if (secondary.fingerprint && saved && secondary.fingerprint !== saved) {
                        error = 'Сертификат резервного IPv6 отличается от сохранённого сертификата ноды';
                    } else if (secondary.fingerprint || secondary.networkError) baseline = saved ?? null;
                    else error = secondary.error;
                } else baseline = saved ?? null;
            } else if (!baseline) error = current.error;
        }
        const verified = !!baseline && candidate.fingerprint === baseline;
        if (!verified) error ??= baseline ? 'IP belongs to a different node'
            : 'Cannot verify node identity: current address unavailable and no previous proof';
        const fingerprint = verified ? candidate.fingerprint : null;
        if (entry) {
            // Keep the last trusted primary proof independent of the liveness of a particular
            // pool entry. A concurrent change of node credentials invalidates this result.
            const changed = await this.db.$executeRaw`WITH current_node AS (
                    SELECT uuid FROM nodes WHERE uuid=${nodeUuid}::uuid AND address=${node.address}
                    AND port IS NOT DISTINCT FROM ${node.port}::int
                    AND proxy_url IS NOT DISTINCT FROM ${node.proxyUrl}::text
                    AND backup_proxy_url IS NOT DISTINCT FROM ${node.backupProxyUrl}::text
                    FOR SHARE
                ), saved AS (
                    INSERT INTO node_ip_rotation_state(node_uuid,fingerprint)
                    SELECT uuid,${baseline}::text FROM current_node WHERE ${fresh}
                    ON CONFLICT(node_uuid) DO UPDATE SET fingerprint=excluded.fingerprint
                )
                UPDATE node_ip_pool SET tcp_reachable=${verified},last_checked_at=now(),
                    last_error=${error}::text,node_cert_fingerprint=${fingerprint}::text
                WHERE id=${entry.id}::uuid AND node_uuid IN (SELECT uuid FROM current_node) AND ip=${ip}::inet`;
            if (!changed) throw new ConflictException('IP или настройки ноды изменились во время проверки');
        }
        return { ip, tcp_reachable: verified, nodeConnected: !!candidate.fingerprint,
            networkError: !!candidate.networkError, error };
    }

    async probe(nodeUuid: string, ip: string) {
        this.assertId(nodeUuid);
        if (!publicIPv4(ip)) throw new BadRequestException('Некорректный IPv4');
        const entry = (await this.pool(nodeUuid)).find(row => row.ip === ip);
        if (!entry) throw new NotFoundException('IP не найден в пуле');
        return { response: await this.verify(nodeUuid, await this.node(nodeUuid), ip, entry) };
    }

    async remove(nodeUuid: string, id: string) {
        this.assertId(nodeUuid);
        this.assertId(id);
        const changed = await this.db.$executeRaw`DELETE FROM node_ip_pool p WHERE id=${id}::uuid
            AND node_uuid=${nodeUuid}::uuid AND NOT is_active AND NOT EXISTS (
                SELECT 1 FROM node_ip_rotation_state s WHERE s.node_uuid=p.node_uuid AND s.lease_until>now()
            )`;
        if (!changed) throw new ConflictException('Нельзя удалить активный, уже удалённый или переключаемый IP');
        return { response: { success: true } };
    }

    async activeHealth(nodeUuid: string, options: RotationOptions = {}) {
        const node = await this.node(nodeUuid);
        const [records, linked, state] = await Promise.all([this.pool(nodeUuid), this.hosts(nodeUuid), this.state(nodeUuid)]);
        let ip = initialIp(records, linked);
        const reason = this.pending(state);
        if (node.isDisabled || reason) return { ip: ip ?? '', reachable: null, reason: reason ?? 'Нода выключена' };
        if (!ip && options.updateCloudflare) ip = (await this.cf.previewRotation(nodeUuid)).previousIp;
        if (!ip || !publicIPv4(ip)) return { ip: '', reachable: null, reason: 'Не определён текущий IPv4 хостов ноды' };
        // Also used by read-only rule previews. Never rewrite a pool entry here.
        const result = await this.verify(nodeUuid, node, ip);
        const reachable = result.tcp_reachable ? true : result.networkError ? false : null;
        return { ip, reachable, reason: reachable === true ? 'API ноды доступен через ' + ip :
            reachable === false ? 'Нет связи с API ноды через ' + ip : 'Нет достоверного результата проверки IPv4' };
    }

    private async lookupA(name: string) {
        return new Resolver({ timeout: 3000, tries: 1 }).resolve4(name);
    }

    async checkPropagation(nodeUuid: string, expectedIp: string) {
        this.assertId(nodeUuid);
        const [state, records] = await Promise.all([this.state(nodeUuid), this.pool(nodeUuid)]);
        const pending = this.pending(state);
        if (pending) return { ready: false, reason: pending };
        if (records.find(row => row.is_active)?.ip !== expectedIp) {
            return { ready: false, reason: 'Активный IP изменился во время ожидания' };
        }
        for (const name of state?.verify_domains ?? []) {
            const ips = await this.lookupA(name).catch(() => []);
            if (!ips.length || ips.some(ip => ip !== expectedIp)) {
                return { ready: false, reason: 'Ожидание обновления DNS для ' + name };
            }
        }
        return { ready: true, reason: 'Ожидание завершено' };
    }

    private async plan(nodeUuid: string, records: IpRecord[], options: RotationOptions, manual?: IpRecord) {
        const [linked, state] = await Promise.all([this.hosts(nodeUuid), this.state(nodeUuid)]);
        const pending = this.pending(state);
        if (pending) throw new ConflictException(pending);
        const dns = options.updateCloudflare
            ? await this.cf.previewRotation(nodeUuid, initialIp(records, linked))
            : undefined;
        return planRotation(records, linked, options, dns, manual);
    }

    async previewRotation(nodeUuid: string, options: RotationOptions = {}) {
        if ((await this.node(nodeUuid)).isDisabled) throw new ConflictException('Нода выключена');
        const plan = await this.plan(nodeUuid, await this.pool(nodeUuid), options);
        if (!plan.candidates.length) throw new ConflictException('В пуле нет неиспользованных резервных IP');
        return {
            previousIp: plan.previousIp, spareCount: plan.candidates.length,
            ttlSeconds: plan.dns?.ttlSeconds ?? 0, domains: plan.dns?.domains ?? [],
            hostCount: plan.hosts.length,
        };
    }

    private due(active?: IpRecord) {
        return !!active?.rotation_minutes && (!active.rotated_at ||
            active.rotated_at.getTime() + active.rotation_minutes * 60_000 <= Date.now());
    }

    private async lockPlan(tx: Tx, input: {
        nodeUuid: string; node: Endpoint; plan: RotationPlan; options: RotationOptions;
        source: Source; target: IpRecord;
    }, lease?: string) {
        const { nodeUuid, node, plan, options, source, target } = input;
        const [current] = await tx.$queryRaw<Endpoint[]>`SELECT address,port,proxy_url AS "proxyUrl",
            backup_proxy_url AS "backupProxyUrl",is_disabled AS "isDisabled" FROM nodes
            WHERE uuid=${nodeUuid}::uuid FOR UPDATE`;
        if (!current || (current.isDisabled && source !== 'manual') || node.address !== current.address ||
            node.port !== current.port || node.proxyUrl !== current.proxyUrl || node.backupProxyUrl !== current.backupProxyUrl) {
            throw new ConflictException('Настройки ноды изменились. Повторите проверку.');
        }
        const state = await this.state(nodeUuid, tx);
        // Network probes can outlast a user's decision to stop a rule. Validate
        // the lease again at the actual cutover, before any provider write.
        if (options.execution && !lease) {
            const execution = options.execution;
            const owned = await tx.$queryRaw<{id:string}[]>`SELECT id FROM node_automation_rules
                WHERE id=${execution.ruleId}::uuid AND node_uuid=${nodeUuid}::uuid
                AND active_execution_id=${execution.id}::uuid AND revision=${execution.revision}::int
                AND execution_lease_until>now() FOR SHARE`;
            if (!owned.length) throw new ConflictException('Выполнение остановлено до смены IP');
        }
        if (source === 'periodic') {
            const running = await tx.$queryRaw<{id:string}[]>`SELECT id FROM node_automation_rules
                WHERE node_uuid=${nodeUuid}::uuid AND active_execution_id IS NOT NULL
                AND actions @> '[{"type":"rotate_ip"}]'::jsonb LIMIT 1`;
            if (running.length) throw new ConflictException('Ожидается завершение автоматизации смены IP');
        }
        if (lease) {
            if (state?.lease_id !== lease || !state.lease_until || state.lease_until.getTime() <= Date.now()) {
                throw new ConflictException('Истекло время смены DNS. Сверьте адреса вручную.');
            }
        } else {
            const pending = this.pending(state);
            if (pending) throw new ConflictException(pending);
        }
        const rows = await this.pool(nodeUuid, tx);
        const chosen = rows.find(row => row.id === target.id && row.ip === target.ip);
        const active = rows.find(row => row.is_active);
        if (!chosen?.tcp_reachable || chosen.is_active || active?.id !== plan.active?.id ||
            active?.rotated_at?.getTime() !== plan.active?.rotated_at?.getTime() ||
            (source === 'periodic' && !this.due(active))) {
            throw new ConflictException('Пул IP изменился во время проверки. Повторите операцию.');
        }
        const linked = await this.hosts(nodeUuid, tx);
        const fresh = planRotation(rows, linked, options, plan.dns, source === 'manual' ? chosen : undefined);
        if (!fresh.activateOnly && !fresh.candidates.some(row => row.id === chosen.id)) {
            throw new ConflictException('Резервный IP уже используется. Повторите проверку.');
        }
        if (fresh.previousIp !== plan.previousIp || fresh.activateOnly !== plan.activateOnly ||
            fresh.hosts.map(h => h.uuid).join() !== plan.hosts.map(h => h.uuid).join()) {
            throw new ConflictException('Изменились адреса или привязки хостов. Повторите операцию.');
        }
        return fresh;
    }

    private async commitRotation(
        nodeUuid: string, node: Endpoint, source: Source, options: RotationOptions,
        plan: RotationPlan, target: IpRecord,
    ): Promise<RotationResult> {
        const input = { nodeUuid, node, source, options, plan, target };
        const dns = plan.dns;
        const lease = dns ? randomUUID() : undefined;
        let dnsUpdated = 0;
        if (lease) {
            await this.db.$transaction(async tx => {
                await this.lockPlan(tx, input);
                await tx.$executeRaw`INSERT INTO node_ip_rotation_state(node_uuid,lease_id,lease_until)
                    VALUES(${nodeUuid}::uuid,${lease}::uuid,now()+interval '15 minutes')
                    ON CONFLICT(node_uuid) DO UPDATE SET lease_id=excluded.lease_id,lease_until=excluded.lease_until`;
            });
        }
        try {
            if (dns) {
                const sync = await this.cf.syncAfterRotation(nodeUuid, plan.previousIp, target.ip, dns);
                if (!sync.updated || sync.failed) throw new ConflictException('Не все DNS-записи обновлены');
                dnsUpdated = sync.updated;
            }
            return await this.db.$transaction(async tx => {
                const { previousIp, active, hosts, activateOnly } = await this.lockPlan(tx, input, lease);
                let hostsUpdated = 0;
                if (!activateOnly && hosts.length) {
                    hostsUpdated = await tx.$executeRaw`UPDATE hosts SET address=${target.ip}
                        WHERE address=${previousIp} AND uuid=ANY(${hosts.map(h => h.uuid)}::uuid[])`;
                    if (hostsUpdated !== hosts.length) throw new ConflictException('Изменились привязки хостов');
                }
                // Remember an implicit starting address, so a first switch from a host
                // address which had never been entered in the pool is reversible.
                if (!active && !activateOnly) {
                    // now() stays fixed for the transaction. Record the outgoing address
                    // before the incoming one, so even the first cycle is deterministic.
                    await tx.$executeRaw`INSERT INTO node_ip_pool(node_uuid,ip,rotated_at)
                        VALUES(${nodeUuid}::uuid,${previousIp}::inet,now()-interval '1 millisecond')
                        ON CONFLICT(node_uuid,ip) DO UPDATE SET rotated_at=excluded.rotated_at`;
                }
                if (active) {
                    await tx.$executeRaw`UPDATE node_ip_pool SET is_active=false,rotation_minutes=NULL
                        WHERE id=${active.id}::uuid AND node_uuid=${nodeUuid}::uuid AND is_active`;
                }
                const activated = await tx.$executeRaw`UPDATE node_ip_pool SET is_active=true,rotated_at=now(),
                    rotation_minutes=COALESCE(rotation_minutes,${active?.rotation_minutes ?? null}::int)
                    WHERE id=${target.id}::uuid AND node_uuid=${nodeUuid}::uuid AND NOT is_active`;
                if (activated !== 1) throw new ConflictException('Резервный IP исчез во время смены');
                let waitUntil: Date | null = null;
                if (dns && lease) {
                    waitUntil = new Date(Date.now() + dns.ttlSeconds * 1000);
                    await tx.$executeRaw`UPDATE node_ip_rotation_state SET lease_id=NULL,lease_until=NULL,
                        dns_until=${waitUntil},verify_domains=${dns.verifyDomains}::text[]
                        WHERE node_uuid=${nodeUuid}::uuid AND lease_id=${lease}::uuid`;
                } else {
                    await tx.$executeRaw`UPDATE node_ip_rotation_state SET dns_until=NULL,verify_domains='{}'
                        WHERE node_uuid=${nodeUuid}::uuid`;
                }
                if (activateOnly) return { success: true, activated: true, hostsUpdated, source };
                return { success: true, previousIp, newIp: target.ip, hostsUpdated, source, dnsUpdated, waitUntil };
            });
        } catch (error) {
            if (!lease || !dns) throw error;
            // A provider can accept only part of a multi-record change. Do not retry
            // another IP automatically and do not claim that remote writes rolled back.
            await this.db.$executeRaw`UPDATE node_ip_rotation_state SET lease_id=NULL,lease_until=NULL,
                dns_until=now()+${dns.ttlSeconds}::int*interval '1 second'
                WHERE node_uuid=${nodeUuid}::uuid AND lease_id=${lease}::uuid`;
            const detail = error instanceof Error ? error.message : 'Ошибка обновления DNS';
            throw new ConflictException('Ротация остановлена. Сверьте DNS и адреса хостов. ' + detail);
        }
    }

    async rotate(nodeUuid: string, id: string): Promise<{response: RotationResult}> {
        this.assertId(nodeUuid);
        this.assertId(id);
        const node = await this.node(nodeUuid);
        const records = await this.pool(nodeUuid);
        const target = records.find(row => row.id === id.toLowerCase());
        if (!target || !publicIPv4(target.ip)) throw new NotFoundException('IP не найден в пуле');
        const check = await this.verify(nodeUuid, node, target.ip, target);
        if (!check.tcp_reachable) throw new ConflictException(check.error ?? 'Проверка резервного IP не пройдена');
        const plan = await this.plan(nodeUuid, records, {}, target);
        if (target.is_active) return { response: { success: true, alreadyActive: true } };
        return { response: await this.commitRotation(nodeUuid, node, 'manual', {}, plan, target) };
    }

    async rotateNext(nodeUuid: string, source: 'automation' | 'periodic', options: RotationOptions = {}):
        Promise<{response: RotationResult}> {
        const node = await this.node(nodeUuid);
        const records = await this.pool(nodeUuid);
        if (source === 'periodic' && (!this.due(records.find(row => row.is_active)) || node.isDisabled)) {
            return { response: { success: false } };
        }
        if (node.isDisabled) throw new ConflictException('Нода выключена');
        const plan = await this.plan(nodeUuid, records, options);
        if (!plan.candidates.length) throw new ConflictException('В пуле нет неиспользованных резервных IP');
        const failed: string[] = [];
        for (const candidate of plan.candidates) {
            const check = await this.verify(nodeUuid, node, candidate.ip, candidate);
            if (!check.tcp_reachable) {
                failed.push(candidate.ip + ' — ' + check.error);
                continue;
            }
            // Only a failed network/identity probe may advance the candidate list.
            // Stale data, transaction and DNS errors stop this execution immediately.
            return { response: await this.commitRotation(nodeUuid, node, source, options, plan, candidate) };
        }
        throw new ConflictException('Нет подтверждённых резервных адресов. ' + failed.join(', ').slice(0, 750));
    }
}


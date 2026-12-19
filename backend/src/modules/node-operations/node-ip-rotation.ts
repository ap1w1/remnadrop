import { ConflictException } from '@nestjs/common';
import { isIP } from 'node:net';
import type { CloudflareDnsService } from './cloudflare-dns.service';

export type IpRecord = {
    id: string;
    node_uuid: string;
    ip: string;
    is_active: boolean;
    tcp_reachable: boolean | null;
    last_checked_at: Date | null;
    last_error: string | null;
    rotation_minutes: number | null;
    rotated_at: Date | null;
};
export type LinkedHost = { uuid: string; address: string; shared: boolean };
export type RotationOptions = {
    updateCloudflare?: boolean;
    expectedIp?: string;
    excludeIps?: string[];
    dpiHosts?: string[];
    execution?: { id: string; ruleId: string; revision: number };
};
export type DnsPlan = Awaited<ReturnType<CloudflareDnsService['previewRotation']>>;
export type RotationPlan = {
    previousIp: string;
    hosts: LinkedHost[];
    active?: IpRecord;
    dns?: DnsPlan;
    activateOnly: boolean;
    candidates: IpRecord[];
};

export function publicIPv4(ip: string) {
    if (typeof ip !== 'string' || isIP(ip) !== 4) return false;
    const [a, b, c] = ip.split('.').map(Number);
    return a !== 0 && a !== 10 && a !== 127 && a < 224 &&
        !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) &&
        !(a === 192 && b === 168) && !(a === 192 && b === 0 && (c === 0 || c === 2)) &&
        !(a === 192 && b === 88 && c === 99) && !(a === 198 && (b === 18 || b === 19)) &&
        !(a === 100 && b >= 64 && b <= 127) && !(a === 198 && b === 51 && c === 100) &&
        !(a === 203 && b === 0 && c === 113);
}

export function initialIp(records: IpRecord[], hosts: LinkedHost[]) {
    const active = records.find(row => row.is_active);
    const addresses = new Set(hosts.map(host => host.address).filter(publicIPv4));
    return active?.ip ?? (addresses.size === 1 ? [...addresses][0] : undefined);
}

const canonical = (domain: string) => domain.toLowerCase().replace(/\.$/, '');

// The pool query orders spares by last use, then creation and id. Never count the
// current host IP as a candidate, even before an administrator marks it active.
export function planRotation(
    records: IpRecord[],
    linked: LinkedHost[],
    options: RotationOptions,
    dns?: DnsPlan,
    manual?: IpRecord,
): RotationPlan {
    const active = records.find(row => row.is_active);
    const existing = active && linked.some(host => host.address === active.ip);
    const activateOnly = !!manual && !existing && linked.some(host => host.address === manual.ip);
    const previousIp = activateOnly ? manual.ip : initialIp(records, linked) ?? dns?.previousIp;
    if (!linked.length) throw new ConflictException('У ноды нет связанных хостов');
    if (!previousIp || !publicIPv4(previousIp)) {
        if (!linked.some(host => publicIPv4(host.address))) {
            throw new ConflictException('У хостов нет публичного IPv4. Для доменов включите обновление Cloudflare и настройте привязку A-записи.');
        }
        throw new ConflictException('У хостов несколько IPv4. Сначала вручную выберите текущий адрес в разделе «IP адреса».');
    }
    if ((options.expectedIp && options.expectedIp !== previousIp) || (dns && dns.previousIp !== previousIp)) {
        throw new ConflictException('Текущий IP изменился во время проверки. Требуется новая проверка.');
    }
    const hosts = linked.filter(host => host.address === previousIp);
    if (!hosts.length && !dns) {
        throw new ConflictException('Активный IP отсутствует у связанных хостов. Выберите фактический IP хоста или настройте обновление Cloudflare для домена.');
    }
    const domains = new Set(dns?.domains.map(canonical));
    const affected = linked.filter(host => host.address === previousIp || domains.has(canonical(host.address)));
    if (affected.some(host => host.shared)) {
        throw new ConflictException('Хост связан с несколькими нодами. Для ротации нужна отдельная привязка.');
    }
    if (options.dpiHosts?.some(uuid => !affected.some(host => host.uuid === uuid.toLowerCase()))) {
        throw new ConflictException('DPI проверяет хост вне выбранного IP. Для доменного хоста включите обновление его A-записи Cloudflare.');
    }
    // Two separately configured host groups must not silently collapse into one
    // when the next rotation matches every host on the same address.
    const inUse = new Set(linked.map(host => host.address));
    if (manual && !manual.is_active && !activateOnly && inUse.has(manual.ip)) {
        throw new ConflictException('Этот IP уже используется другой группой хостов ноды');
    }
    const candidates = records.filter(record => !record.is_active && record.ip !== previousIp &&
        !inUse.has(record.ip) && !options.excludeIps?.includes(record.ip) && publicIPv4(record.ip));
    return { previousIp, active, hosts, dns, activateOnly, candidates };
}

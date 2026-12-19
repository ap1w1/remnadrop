import { createHash, randomUUID } from 'node:crypto';

import type { AddUserCommand, AddUsersCommand, RemoveUsersCommand } from '@remnawave/node-contract';
import type { PrismaService } from '@common/database/prisma.service';
import type { UserForConfigEntity } from '@modules/users/entities/users-for-config';

type Binding = {
    alias_id: bigint;
    user_id: bigint;
    tag: string | null;
    blocked: boolean | null;
};

type Target = { username: string; blocked: boolean };
type BulkUser = AddUsersCommand.Request['users'][number];

// Xray's per-user counters are keyed by email. Normal t_id values are positive.
// Negative numeric names are internal only, and never replace protocol credentials.
export class InboundAccess {
    readonly names = new Map<string, string[]>();
    readonly rules = new Map<string, Map<string, Target>>();

    constructor(rows: Binding[]) {
        for (const row of rows) {
            const id = String(row.user_id);
            const username = '-' + row.alias_id;
            const names = this.names.get(id) ?? [];
            names.push(username);
            this.names.set(id, names);
            // Retired labels are still needed to revoke old credentials on reconnect.
            if (row.tag === null || row.blocked === null) continue;
            const tags = this.rules.get(id) ?? new Map<string, Target>();
            tags.set(row.tag, { username, blocked: row.blocked });
            this.rules.set(id, tags);
        }
    }

    static async forNode(db: PrismaService, nodeUuid: string) {
        const rows = await db.$queryRaw<Binding[]>`
            SELECT m.alias_id, u.t_id AS user_id, i.tag, g.blocked
            FROM user_inbound_quota_members m
            JOIN users u ON u.uuid=m.user_uuid
            JOIN user_node_quota_groups g ON g.id=m.group_uuid
            JOIN config_profile_inbounds i ON i.uuid=m.inbound_uuid
            WHERE m.node_uuid=${nodeUuid}::uuid ORDER BY m.alias_id`;
        return new InboundAccess(rows);
    }

    static async forUsers(db: PrismaService, address: string, ids: string[]) {
        if (!ids.length) return new InboundAccess([]);
        const rows = await db.$queryRaw<Binding[]>`
            SELECT a.alias_id,a.user_id,i.tag,g.blocked
            FROM nodes n JOIN user_inbound_quota_aliases a ON a.node_uuid=n.uuid
            LEFT JOIN user_inbound_quota_members m ON a.alias_id=m.alias_id
            LEFT JOIN config_profile_inbounds i ON m.inbound_uuid=i.uuid
            LEFT JOIN user_node_quota_groups g ON m.group_uuid=g.id
            WHERE n.address=${address} AND a.user_id=ANY(${ids}::bigint[])`;
        return new InboundAccess(rows);
    }

    // Hashes of client UUIDs alone do not catch a switch from shared to split statistics.
    configHash(base: string) {
        if (!this.rules.size) return base;
        const hash = createHash('sha256').update(base);
        for (const [id, tags] of this.rules) {
            hash.update(JSON.stringify([id, [...tags]]));
        }
        return hash.digest('hex');
    }

    configUsers(batch: UserForConfigEntity[], blocked: Set<string>) {
        const output: UserForConfigEntity[] = [];
        for (const user of batch) {
            const id = user.tId.toString();
            if (blocked.has(id)) continue;
            const rules = this.rules.get(id);
            if (!rules) {
                output.push(user);
                continue;
            }
            const regular = user.tags.filter(tag => !rules.has(tag));
            if (regular.length) output.push({ ...user, tags: regular });
            for (const tag of user.tags) {
                const target = rules.get(tag);
                if (target && !target.blocked) {
                    output.push({ ...user, tId: BigInt(target.username), tags: [tag] });
                }
            }
        }
        return output;
    }

    projectSingle(request: AddUserCommand.Request): AddUserCommand.Request {
        const rules = this.rules.get(request.data[0]?.username);
        if (!rules) return request;
        return { ...request, data: request.data.flatMap(item => {
            const target = rules.get(item.tag);
            if (!target) return [item];
            return target.blocked ? [] : [{ ...item, username: target.username }];
        }) };
    }

    projectBulk(user: BulkUser): BulkUser[] {
        const id = user.userData.userId;
        if (!this.names.has(id)) return [user];
        const byName = new Map<string, BulkUser['inboundData']>();
        for (const item of user.inboundData) {
            const target = this.rules.get(id)?.get(item.tag);
            if (target?.blocked) continue;
            const name = target?.username ?? id;
            const items = byName.get(name) ?? [];
            items.push(item);
            byName.set(name, items);
        }
        // The previous UUID was already removed by cleanup(). A fresh, unused previous
        // hash keeps the node from removing a sibling inbound's newly installed UUID.
        return Array.from(byName, ([userId, inboundData]) => ({
            inboundData, userData: { ...user.userData, userId, hashUuid: randomUUID() },
        }));
    }

    removalNames(userId: string, hashUuid: string): RemoveUsersCommand.Request['users'] {
        // Node 2.7 removes the tag from its active set when its last hash is deleted.
        // Remove every old name before invalidating the shared hash on the last row.
        return [
            ...(this.names.get(userId) ?? []).map(name => ({ userId: name, hashUuid: randomUUID() })),
            { userId, hashUuid },
        ];
    }

    cleanup(userId: string, hashUuid: string): BulkUser[] {
        if (!this.names.has(userId)) return [];
        // Empty inboundData removes a label without issuing a connection drop by source IP.
        return this.removalNames(userId, hashUuid).map(item => ({
            userData: { ...item, vlessUuid: hashUuid, ssPassword: '', trojanPassword: '' },
            inboundData: [],
        }));
    }
}

export async function resolveInboundAliases(db: PrismaService, node: { uuid: string } | { address: string }, names: string[]) {
    const ids = [...new Set(names.filter(name => /^-[1-9]\d{0,15}$/.test(name)).map(name => name.slice(1)))];
    if (!ids.length) return new Map<string, string>();
    const rows = 'uuid' in node
        ? await db.$queryRaw<{alias_id:bigint;user_id:bigint}[]>`
            SELECT alias_id,user_id FROM user_inbound_quota_aliases
            WHERE node_uuid=${node.uuid}::uuid AND alias_id=ANY(${ids}::bigint[])`
        : await db.$queryRaw<{alias_id:bigint;user_id:bigint}[]>`
            SELECT a.alias_id,a.user_id FROM user_inbound_quota_aliases a JOIN nodes n ON n.uuid=a.node_uuid
            WHERE n.address=${node.address} AND a.alias_id=ANY(${ids}::bigint[])`;
    return new Map(rows.map(row => ['-'+row.alias_id, String(row.user_id)]));
}

export function mergeIps<T extends {ip: string; lastSeen: Date | string}>(ips: T[]) {
    const unique = new Map<string, T>();
    for (const item of ips) {
        const old = unique.get(item.ip);
        if (!old || new Date(item.lastSeen) > new Date(old.lastSeen)) unique.set(item.ip, item);
    }
    return [...unique.values()];
}

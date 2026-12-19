// Run after building the backend and applying migrations to a disposable PostgreSQL database.
// For plain tsc builds: TS_NODE_BASEURL=./dist node -r tsconfig-paths/register scripts/inbound-quotas.integration.cjs
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { NestJsPrismaKyselyModule } = require('@kastov/nestjs-prisma-kysely');
const { CamelCasePlugin } = require('kysely');
const { resolveInboundAliases } = require('../dist/src/common/axios/inbound-quota');
const { PrismaService } = require('../dist/src/common/database/prisma.service');
const { SquadQuotasService } = require('../dist/src/modules/squad-quotas/squad-quotas.service');
const { QuotaTemplatesService } = require('../dist/src/modules/squad-quotas/quota-templates.service');
const { UsersRepository } = require('../dist/src/modules/users/repositories/users.repository');
const { GetPreparedConfigWithUsersHandler } = require('../dist/src/modules/users/queries/get-prepared-config-with-users/get-prepared-config-with-users.handler');
const { RecordUserUsageQueueProcessor } = require('../dist/src/queue/_nodes/processors/record-user-usage.processor');

async function fixture(t) {
    assert.ok(process.env.DATABASE_URL, 'Set DATABASE_URL to a migrated test database');
    const db = new PrismaService();
    const quotas = new SquadQuotasService(db);
    const templates = new QuotaTemplatesService(db);
    const run = randomUUID();
    const nodes = [randomUUID(), randomUUID(), randomUUID()];
    const userIds = [randomUUID(), randomUUID()];
    const tags = ['A-' + run, 'B-' + run];
    const config = {
        inbounds: tags.map((tag, i) => ({
            tag, port: 11001 + i, protocol: 'vless', settings: { clients: [], decryption: 'none' },
        })),
        outbounds: [{ protocol: 'freedom', tag: 'direct' }],
    };
    t.after(async () => {
        try {
            for (const uuid of userIds) {
                await db.$executeRaw`DELETE FROM node_quota_events WHERE user_uuid=${uuid}::uuid`;
                await db.$executeRaw`DELETE FROM user_inbound_quota_aliases WHERE user_uuid=${uuid}::uuid`;
            }
            await db.$executeRaw`DELETE FROM quota_usage_receipts WHERE event_id LIKE ${run + ':%'}`;
            await db.users.deleteMany({ where: { uuid: { in: userIds } } });
            await db.$executeRaw`DELETE FROM quota_templates WHERE name IN (${run}, ${run + '-renamed'})`;
            await db.internalSquads.deleteMany({ where: { uuid: run } });
            await db.nodes.deleteMany({ where: { uuid: { in: nodes } } });
            await db.configProfiles.deleteMany({ where: { uuid: run } });
        } finally {
            await db.$disconnect();
        }
    });

    await db.configProfiles.create({ data: { uuid: run, name: run, config } });
    const inbounds = await Promise.all(tags.map(tag => db.configProfileInbounds.create({
        data: { profileUuid: run, tag, type: 'vless' },
    })));
    await db.nodes.createMany({ data: nodes.map(uuid => ({
        uuid, name: uuid, address: uuid + '.invalid', activeConfigProfileUuid: run,
    })) });
    await db.configProfileInboundsToNodes.createMany({
        data: nodes.flatMap(nodeUuid => inbounds.map(i => ({ nodeUuid, configProfileInboundUuid: i.uuid }))),
    });
    const users = await Promise.all(userIds.map(uuid => db.users.create({ data: {
        uuid, username: 'test-' + uuid.slice(0, 20), shortUuid: uuid, expireAt: new Date('2100-01-01'), traffic: { create: {} },
        trojanPassword: uuid, vlessUuid: randomUUID(), ssPassword: uuid,
    } })));
    await db.internalSquads.create({ data: {
        uuid: run, name: run,
        internalSquadMembers: { create: users.map(user => ({ userId: user.tId })) },
        internalSquadInbounds: { create: inbounds.map(i => ({ inboundUuid: i.uuid })) },
    } });

    // Use the real squad membership stream. Only the config and snippets query bus is stubbed.
    const tx = { tx: db };
    const module = NestJsPrismaKyselyModule.forRoot({ plugins: [new CamelCasePlugin()] });
    const usersRepository = new UsersRepository(tx, { kysely: module.providers[0].useFactory(tx) });
    const handler = new GetPreparedConfigWithUsersHandler(usersRepository, {
        execute: async query => ({
            isOk: true, response: query.constructor.name === 'GetSnippetsQuery' ? [] : { config: structuredClone(config) },
        }),
    }, db);
    async function clients(nodeUuid, user) {
        const result = await handler.execute({ nodeUuid, configProfileUuid: run, activeInbounds: inbounds });
        assert.equal(result.isOk, true);
        return tags.map(tag => result.response.config.inbounds.find(i => i.tag === tag)
            .settings.clients.filter(c => c.id === user.vlessUuid).map(c => c.email));
    }

    const hosts = nodes.flatMap(nodeUuid => inbounds.map(i => ({
        uuid: randomUUID(), nodes: [{ nodeUuid }], configProfileInboundUuid: i.uuid,
    })));
    async function blockedHosts(user) {
        const contexts = await quotas.hostContexts(user.uuid, hosts);
        return hosts.map(h => contexts.get(h.uuid).blocked);
    }
    async function alias(group, node, inbound) {
        const rows = await db.$queryRaw`
            SELECT alias_id FROM user_inbound_quota_members
            WHERE group_uuid=${group}::uuid AND node_uuid=${node}::uuid AND inbound_uuid=${inbound.uuid}::uuid`;
        assert.equal(rows.length, 1);
        assert.ok(rows[0].alias_id > 0n);
        return String(rows[0].alias_id);
    }
    const record = (key, rows) => quotas.record(run + ':' + key, rows, true);
    const group = async (user, id) => (await quotas.listGroups(user.uuid)).find(g => g.id === id);
    return { db, quotas, templates, nodes, users, inbounds, clients, blockedHosts, alias, record, group, run };
}

function usage(user, node, bytes, inboundAliasId, billed = bytes) {
    return { u: String(user.tId), n: node, rawBytes: String(bytes), b: String(billed), inboundAliasId };
}

test('one shared inbound limit filters only its two selected nodes and preserves whole-node accounting', async t => {
    const { db, quotas, nodes: [a, b, c], users: [user, other], inbounds: [x, y],
        clients, blockedHosts, alias, record, group } = await fixture(t);
    const { id } = await quotas.configureGroup(user.uuid, null, 'Shared', [a, b], '100', 30, 80, x.uuid);
    const { groupUuid: whole } = await quotas.configure(user.uuid, a, '200', null);
    assert.equal((await group(user, id)).inbound_uuid, x.uuid);
    assert.equal((await group(user, id)).inbound_tag, x.tag);
    assert.deepEqual((await group(user, id)).node_uuids, [a, b].sort());
    assert.equal((await group(user, whole)).inbound_uuid, null);
    await assert.rejects(quotas.configureGroup(user.uuid, null, 'Overlap', [a], '5', null, 80, x.uuid), { status: 400 });
    await assert.rejects(quotas.configureGroup(user.uuid, id, 'Shared', [a, b], '5', null, 80, y.uuid), { status: 400 });
    const ax = await alias(id, a, x);
    const bx = await alias(id, b, x);
    assert.notEqual(ax, bx);
    const ordinary = [String(user.tId)];
    assert.deepEqual(await clients(a, user), [['-' + ax], ordinary]);
    assert.deepEqual(await clients(b, user), [['-' + bx], ordinary]);
    assert.deepEqual(await clients(c, user), [ordinary, ordinary]);

    const first = [
        usage(user, a, 20, ax, 2), usage(user, a, 40, ax, 4), usage(user, a, 10),
        usage(user, c, 90, ax), usage(other, a, 80, ax),
    ];
    await Promise.all([record('retry', first), record('retry', first)]);
    assert.equal((await group(user, id)).used_bytes, '60');
    assert.equal((await group(user, whole)).used_bytes, '70');
    await record('exhaust', [usage(user, b, 40, bx, 4)]);
    assert.equal((await group(user, id)).used_bytes, '100');
    assert.equal((await group(user, id)).blocked, true);
    assert.equal((await db.userTraffic.findUnique({ where: { tId: user.tId } })).usedTrafficBytes, 110n);
    assert.equal((await quotas.blockedNodes(user.uuid)).size, 0);
    assert.equal((await quotas.blockedUsers(a)).has(String(user.tId)), false);
    assert.deepEqual(await blockedHosts(user), [true, false, true, false, false, false]);
    assert.deepEqual(await clients(a, user), [[], ordinary]);
    assert.deepEqual(await clients(b, user), [[], ordinary]);
    assert.deepEqual(await clients(c, user), [ordinary, ordinary]);
    assert.deepEqual(await clients(a, other), [[String(other.tId)], [String(other.tId)]]);
    const exhausted = await db.$queryRaw`
        SELECT inbound_uuid,inbound_tag,node_uuids FROM node_quota_events
        WHERE group_uuid=${id}::uuid AND event='LOCATION_TRAFFIC_EXHAUSTED'`;
    assert.deepEqual(exhausted, [{ inbound_uuid: x.uuid, inbound_tag: x.tag, node_uuids: [a, b].sort() }]);

    // An older editor omits the inbound on update. It must keep the existing scope.
    await quotas.configureGroup(user.uuid, id, 'Raised', [a, b], '120');
    assert.equal((await group(user, id)).used_bytes, '100');
    assert.deepEqual(await clients(a, user), [['-' + ax], ordinary]);
    await quotas.configureGroup(user.uuid, id, 'Raised', [a], '120');
    assert.deepEqual(await clients(b, user), [ordinary, ordinary]);
    await quotas.configureGroup(user.uuid, id, 'Raised', [a, b], '120');
    assert.notEqual(await alias(id, b, x), bx);
    await record('retired-alias', [usage(user, b, 200, bx)]);
    assert.equal((await group(user, id)).used_bytes, '60');
    await quotas.resetGroup(user.uuid, id);
    assert.equal((await group(user, id)).used_bytes, '0');
    assert.equal((await group(user, whole)).used_bytes, '70');
    await record('whole-node', [usage(user, a, 130)]);
    assert.deepEqual(await clients(a, user), [[], []]);
    assert.deepEqual(await blockedHosts(user), [true, true, false, false, false, false]);
    await quotas.reset(user.uuid, a);
    await quotas.configureGroup(user.uuid, id, 'Disabled', [a, b], '0');
    assert.deepEqual(await clients(a, user), [[], ordinary]);
    await quotas.removeGroup(user.uuid, id);
    assert.deepEqual(await clients(a, user), [ordinary, ordinary]);
    assert.equal((await group(user, whole)).used_bytes, '0');
});

test('a late poll attributes retired aliases to the subscriber without charging the replacement quota', async t => {
    const { db, quotas, nodes: [a, b], users: [user], inbounds: [x], alias, record, group } = await fixture(t);
    const { id } = await quotas.configureGroup(user.uuid, null, 'Before', [a, b], '100', null, 80, x.uuid);
    const retired = '-' + await alias(id, a, x);
    const foreign = '-' + await alias(id, b, x);
    await quotas.removeGroup(user.uuid, id);
    const { id: current } = await quotas.configureGroup(user.uuid, null, 'After', [a], '100', null, 80, x.uuid);
    const active = '-' + await alias(current, a, x);
    const regular = String(user.tId);
    const node = await db.nodes.findUniqueOrThrow({ where: { uuid: a } });
    const owners = await resolveInboundAliases(db, { address: node.address }, [active, retired, foreign]);
    assert.deepEqual(owners, new Map([[retired, regular], [active, regular]]));
    const users = [
        { username: retired, uplink: 30, downlink: 31 },
        { username: active, uplink: 29, downlink: 30 },
        { username: regular, uplink: 18, downlink: 18 },
        { username: foreign, uplink: 500, downlink: 500 },
    ];
    const history = [];
    const online = [];
    const processor = new RecordUserUsageQueueProcessor(
        {},
        { getUsersStats: async () => ({ isOk: true, response: { response: { users } } }) },
        { getOrThrow: () => 100n },
        { updateUserUsage: rows => record('late-poll', rows) },
        { recordUserUsageDelayed: async () => {} },
        {
            createPipeline: () => ({
                hincrby: (_key, id, bytes) => history.push([id, bytes]), expire: () => {}, exec: async () => [],
            }),
            set: async (_key, count) => online.push(count),
        },
        db,
    );
    await processor.process({ data: {
        nodeUuid: a, nodeId: String(node.id), consumptionMultiplier: '500000000',
        connectionOpts: { address: node.address, port: 2222 },
    } });
    assert.deepEqual(history, [[regular, 156]]);
    assert.deepEqual(online, [1]);
    assert.equal((await group(user, current)).used_bytes, '59');
    assert.equal((await quotas.list(user.uuid))[0].used_bytes, 156n);
    assert.equal((await db.userTraffic.findUnique({ where: { tId: user.tId } })).usedTrafficBytes, 78n);
});

test('one reusable template pools three node/inbound pairs separately for each subscriber', async t => {
    const { templates, quotas, nodes: [a, b], users: [user, other], inbounds: [x, y],
        blockedHosts, clients, alias, record, group, run } = await fixture(t);
    const targets = [
        { nodeUuid: a, inboundUuid: x.uuid },
        { nodeUuid: a, inboundUuid: y.uuid },
        { nodeUuid: b, inboundUuid: y.uuid },
    ];
    await assert.rejects(templates.create({ name: run, targets: [targets[0], targets[0]] }), { status: 400 });
    await assert.rejects(templates.create({
        name: run, targets: [{ nodeUuid: a, inboundUuid: randomUUID() }],
    }), { status: 400 });
    const { id } = await templates.create({ name: run, targets });
    const gb = 1024 ** 3;
    const { id: first } = await quotas.assignTemplate(user.uuid, id, String(gb));
    const { id: second } = await quotas.assignTemplate(other.uuid, id, String(2 * gb));
    assert.notEqual(first, second);
    await assert.rejects(quotas.assignTemplate(user.uuid, id, '5'), { status: 400 });
    await assert.rejects(templates.remove(id), { status: 409 });
    await templates.update(id, { name: run + '-renamed' });
    const template = (await templates.list()).find(item => item.id === id);
    assert.equal(template.assignedCount, 2);
    assert.equal(template.name, run + '-renamed');
    assert.deepEqual(new Set(template.targets), new Set(targets));
    assert.deepEqual(new Set((await group(user, first)).targets), new Set(targets));
    assert.deepEqual((await group(user, first)).node_uuids, [a, b].sort());
    const ax = await alias(first, a, x);
    const ay = await alias(first, a, y);
    const by = await alias(first, b, y);
    const otherAx = await alias(second, a, x);
    assert.deepEqual(await clients(a, user), [['-' + ax], ['-' + ay]]);
    await Promise.all([
        record('node-a', [usage(user, a, gb / 4, ax), usage(user, a, gb / 4, ay), usage(other, a, gb, otherAx)]),
        record('node-b', [usage(user, b, gb / 2, by), usage(user, b, gb)]),
    ]);
    assert.equal((await group(user, first)).used_bytes, String(gb));
    assert.equal((await group(user, first)).blocked, true);
    assert.equal((await group(other, second)).used_bytes, String(gb));
    assert.equal((await group(other, second)).blocked, false);
    assert.deepEqual(await blockedHosts(user), [true, true, false, true, false, false]);
    assert.deepEqual(await blockedHosts(other), Array(6).fill(false));
    assert.deepEqual(await clients(b, user), [[String(user.tId)], []]);
    assert.deepEqual(await clients(a, user), [[], []]);
    assert.deepEqual(await clients(a, other), [['-' + otherAx], ['-' + await alias(second, a, y)]]);
    await quotas.assignTemplate(user.uuid, id, String(3 * gb), first);
    assert.equal((await group(user, first)).used_bytes, String(gb));
    assert.equal((await group(user, first)).blocked, false);
    assert.deepEqual(await clients(a, user), [['-' + ax], ['-' + ay]]);
    await quotas.resetAll(user.uuid);
    assert.equal((await group(user, first)).used_bytes, '0');
    assert.equal((await group(other, second)).used_bytes, String(gb));
    await quotas.removeGroup(user.uuid, first);
    await quotas.removeGroup(other.uuid, second);
    await templates.remove(id);
    assert.equal((await templates.list()).some(item => item.id === id), false);
});

test('changing template targets requires a current preview and rejects a conflicting personal quota atomically', async t => {
    const { db, templates, quotas, nodes: [a, b], users: [user, other], inbounds: [x, y],
        alias, group, run } = await fixture(t);
    const current = [{ nodeUuid: a, inboundUuid: x.uuid }];
    const proposed = { name: run + '-renamed', targets: [{ nodeUuid: b, inboundUuid: y.uuid }] };
    const { id } = await templates.create({ name: run, targets: current });
    const { id: first } = await quotas.assignTemplate(user.uuid, id, '100');
    const { id: second } = await quotas.assignTemplate(other.uuid, id, '200');
    const old = await alias(first, a, x);
    await assert.rejects(templates.update(id, proposed), { status: 400 });
    const preview = await templates.previewChanges(id, proposed);
    assert.equal(preview.conflictCount, 0);
    const { id: personal } = await quotas.configureGroup(other.uuid, null, 'Personal', [b], '50', null, 80, y.uuid);
    const existing = await alias(personal, b, y);
    const sync = { where: { userUuid: { in: [user.uuid, other.uuid] } } };
    await db.quotaSync.deleteMany(sync);
    await assert.rejects(templates.update(id, { ...proposed, previewToken: preview.previewToken }), { status: 409 });
    const conflict = await templates.previewChanges(id, proposed);
    assert.equal(conflict.assignedCount, 2);
    assert.equal(conflict.conflictCount, 1);
    await assert.rejects(templates.update(id, { ...proposed, previewToken: conflict.previewToken }), { status: 409 });
    assert.equal((await templates.list()).find(item => item.id === id).name, run);
    assert.deepEqual((await group(user, first)).targets, current);
    assert.deepEqual((await group(other, second)).targets, current);
    assert.equal(await alias(first, a, x), old);
    assert.equal(await alias(personal, b, y), existing);
    assert.equal(await db.quotaSync.count(sync), 0);
});

test('partial and full template replacements preserve balances and move access for every subscriber', async t => {
    const { db, templates, quotas, nodes: [a, b, c], users: [user, other], inbounds: [x, y],
        blockedHosts, clients, alias, record, group, run } = await fixture(t);
    const ax = { nodeUuid: a, inboundUuid: x.uuid };
    const by = { nodeUuid: b, inboundUuid: y.uuid };
    const cy = { nodeUuid: c, inboundUuid: y.uuid };
    const ay = { nodeUuid: a, inboundUuid: y.uuid };
    const { id } = await templates.create({ name: run, targets: [ax, by] });
    const { id: first } = await quotas.assignTemplate(user.uuid, id, '100');
    const { id: second } = await quotas.assignTemplate(other.uuid, id, '200');
    await quotas.setPolicy(user.uuid, 17, 75);
    const kept = await alias(first, a, x);
    const retained = await alias(second, a, x);
    const retired = await alias(second, b, y);
    await record('before-edit', [
        usage(user, a, 42, kept), usage(user, b, 59, await alias(first, b, y)),
        usage(other, a, 35, retained), usage(other, b, 50, retired),
    ]);
    const balances = async () => (await templates.assignments({ templateUuid: id })).items.map(item => ({
        id: item.groupUuid, limit: item.limitBytes, used: item.usedBytes, blocked: item.blocked, reset: item.resetAt,
    }));
    const before = await balances();
    assert.ok(before.find(item => item.id === first).reset);
    const pending = () => db.$queryRaw`
        SELECT user_uuid,revision,priority,target_nodes FROM quota_sync
        WHERE user_uuid IN (${user.uuid}::uuid, ${other.uuid}::uuid) ORDER BY priority`;
    const memberBytes = async id => (await db.$queryRaw`
        SELECT used_bytes FROM user_inbound_quota_members WHERE alias_id=${id}::bigint`)[0].used_bytes;
    await db.quotaSync.deleteMany({ where: { userUuid: { in: [user.uuid, other.uuid] } } });
    const partial = { name: run, targets: [ax, cy] };
    const full = { name: run, targets: [ay, by] };
    const stale = await templates.previewChanges(id, full);
    const preview = await templates.previewChanges(id, partial);
    assert.equal(preview.assignedCount, 2);
    assert.equal(preview.blockedCount, 1);
    assert.equal(preview.conflictCount, 0);
    assert.deepEqual(preview.addedTargets, [cy]);
    assert.deepEqual(preview.removedTargets, [by]);
    assert.deepEqual(await pending(), []);
    assert.deepEqual(await blockedHosts(user), [true, false, false, true, false, false]);

    const result = await templates.update(id, { ...partial, previewToken: preview.previewToken });
    assert.equal(result.success, true);
    assert.equal(result.queuedCount, 2);
    assert.deepEqual(await balances(), before);
    assert.equal(await alias(first, a, x), kept);
    assert.equal(await alias(second, a, x), retained);
    assert.equal(await memberBytes(kept), 42n);
    assert.equal(await memberBytes(retained), 35n);
    const added = await alias(second, c, y);
    assert.equal(await memberBytes(added), 0n);
    const ordinary = [String(user.tId)];
    assert.deepEqual(await blockedHosts(user), [true, false, false, false, false, true]);
    assert.deepEqual(await clients(b, user), [ordinary, ordinary]);
    assert.deepEqual(await clients(c, user), [ordinary, []]);
    assert.deepEqual(await clients(c, other), [[String(other.tId)], ['-' + added]]);
    const queued = await pending();
    assert.deepEqual(queued.map(q => [q.user_uuid, q.priority]), [[user.uuid, 1], [other.uuid, 2]]);
    for (const q of queued) assert.deepEqual(new Set(q.target_nodes), new Set([b, c]));
    await assert.rejects(templates.update(id, { ...full, previewToken: stale.previewToken }), { status: 409 });
    assert.deepEqual(await pending(), queued);

    await record('partial-edit', [usage(other, b, 500, retired), usage(other, c, 7, added)]);
    assert.equal((await group(other, second)).used_bytes, '92');
    const current = await balances();
    const replacement = await templates.previewChanges(id, full);
    assert.deepEqual(new Set(replacement.removedTargets), new Set(partial.targets));
    assert.deepEqual(new Set(replacement.addedTargets), new Set(full.targets));
    assert.equal((await templates.update(id, { ...full, previewToken: replacement.previewToken })).queuedCount, 2);
    assert.deepEqual(await balances(), current);
    assert.deepEqual(await blockedHosts(user), [false, true, false, true, false, false]);
    assert.deepEqual(await clients(a, user), [ordinary, []]);
    assert.deepEqual(await clients(b, user), [ordinary, []]);
    assert.deepEqual(await clients(c, user), [ordinary, ordinary]);
    const readded = await alias(second, b, y);
    assert.notEqual(readded, retired);
    assert.equal(await memberBytes(readded), 0n);
    assert.equal(await memberBytes(await alias(second, a, y)), 0n);
    const merged = await pending();
    assert.equal(merged.length, 2);
    for (const q of merged) {
        assert.deepEqual(new Set(q.target_nodes), new Set([a, b, c]));
        assert.equal(q.revision, queued.find(item => item.user_uuid === q.user_uuid).revision + 1n);
    }
    await record('full-edit', [
        usage(other, b, 500, retired), usage(other, c, 250, added), usage(other, b, 8, readded),
    ]);
    assert.equal((await group(other, second)).used_bytes, '100');
    await quotas.resetGroup(user.uuid, first);
    assert.equal((await group(user, first)).used_bytes, '0');
    assert.equal((await group(other, second)).used_bytes, '100');
    assert.deepEqual(await blockedHosts(user), Array(6).fill(false));
    assert.deepEqual(await clients(a, user), [ordinary, ['-' + await alias(first, a, y)]]);
});

test('confirmed migration converts only exact legacy matches and preserves live usage, warnings and reset date', async t => {
    const { db, templates, quotas, nodes: [a, b], users: [user, other], inbounds: [x, y],
        blockedHosts, alias, record, group, run } = await fixture(t);
    const { id } = await templates.create({
        name: run, targets: [{ nodeUuid: a, inboundUuid: x.uuid }, { nodeUuid: b, inboundUuid: y.uuid }],
    });
    const { id: legacy } = await quotas.configureGroup(user.uuid, null, 'Legacy', [b, a], '100', 17, 75);
    const { id: partial } = await quotas.configureGroup(other.uuid, null, 'Partial', [a], '250');
    const stale = await templates.preview(id);
    assert.equal(stale.eligibleCount, 1);
    assert.equal(stale.conflictCount, 0);
    await quotas.configureGroup(other.uuid, partial, 'Exact', [a, b], '250');
    await quotas.configureGroup(other.uuid, null, 'Conflict', [a], '10', null, 80, x.uuid);
    await assert.rejects(templates.migrate(id), { status: 400 });
    await assert.rejects(templates.migrate(id, stale.previewToken), { status: 409 });
    const preview = await templates.preview(id);
    assert.equal(preview.eligibleCount, 1);
    assert.equal(preview.conflictCount, 1);
    assert.equal(preview.batchCount, 1);
    assert.equal(preview.remainingCount, 0);
    assert.equal((await group(user, legacy)).template_uuid, null);

    // Traffic arriving between preview and confirmation must not get lost.
    await record('legacy', [usage(user, a, 70), usage(user, b, 41)]);
    const snapshot = async () => (await db.$queryRaw`
        SELECT id,user_uuid,limit_bytes,used_bytes,blocked,period_days,reset_at::text,
               threshold_percent,threshold_sent,sent_threshold_percents
        FROM user_node_quota_groups WHERE id=${legacy}::uuid`)[0];
    const before = await snapshot();
    assert.equal(before.used_bytes, 111n);
    assert.equal(before.blocked, true);
    assert.ok(before.reset_at);
    assert.deepEqual(before.sent_threshold_percents, [75]);
    assert.deepEqual(await blockedHosts(user), [true, true, true, true, false, false]);
    assert.deepEqual(await templates.migrate(id, preview.previewToken), {
        migratedCount: 1, conflictCount: 1, remainingCount: 0,
    });
    assert.deepEqual(await snapshot(), before);
    assert.equal((await group(user, legacy)).template_uuid, id);
    assert.equal((await group(other, partial)).template_uuid, null);
    assert.deepEqual(await blockedHosts(user), [true, false, false, true, false, false]);
    assert.equal((await quotas.blockedNodes(user.uuid)).size, 0);
    const history = await quotas.list(user.uuid);
    assert.equal(history.find(q => q.node_uuid === a).used_bytes, 70n);
    assert.equal(history.find(q => q.node_uuid === b).used_bytes, 41n);
    await assert.rejects(templates.migrate(id, preview.previewToken), { status: 409 });
    await quotas.assignTemplate(user.uuid, id, '150', legacy);
    assert.equal((await group(user, legacy)).used_bytes, '111');
    assert.equal((await group(user, legacy)).blocked, false);
    await record('after', [usage(user, a, 39, await alias(legacy, a, x)), usage(user, b, 50)]);
    assert.equal((await group(user, legacy)).used_bytes, '150');
    assert.equal((await group(user, legacy)).blocked, true);
    await quotas.resetGroup(user.uuid, legacy);
    assert.equal((await group(user, legacy)).used_bytes, '0');
    assert.deepEqual(await blockedHosts(user), Array(6).fill(false));
});

test('assignment search and pagination count groups and match node and inbound on the same pair', async t => {
    const { db, templates, quotas, nodes: [a, b], users: [user, other], inbounds: [x, y],
        alias, record, run } = await fixture(t);
    const telegramId = 1234567800000n + user.tId;
    await db.users.update({ where: { uuid: user.uuid }, data: { telegramId } });
    const targets = [{ nodeUuid: a, inboundUuid: x.uuid }, { nodeUuid: b, inboundUuid: y.uuid }];
    const { id: templateUuid } = await templates.create({ name: run, targets });
    const { id: blocked } = await quotas.assignTemplate(user.uuid, templateUuid, '100');
    const { id: active } = await quotas.assignTemplate(other.uuid, templateUuid, '250');
    const { id: whole } = await quotas.configureGroup(user.uuid, null, 'Node', [a], '9007199254740993', 7);
    const { id: single } = await quotas.configureGroup(other.uuid, null, 'Scoped', [b], '0', null, 80, x.uuid);
    await record('list', [
        usage(user, a, 101, await alias(blocked, a, x)),
        usage(other, b, 25, await alias(active, b, y)),
    ]);

    for (const invalid of [{ page: '0' }, { pageSize: '101' }, { scope: 'invalid' }, { status: 'invalid' }]) {
        await assert.rejects(templates.assignments(invalid), { status: 400 });
    }
    const page = number => templates.assignments({ templateUuid, page: String(number), pageSize: '1' });
    const first = await page(1);
    const second = await page(2);
    assert.equal(first.total, 2);
    assert.equal(first.pageSize, 1);
    assert.equal(second.page, 2);
    assert.equal(first.items.length, 1);
    assert.equal(second.items.length, 1);
    assert.deepEqual(new Set([first.items[0].groupUuid, second.items[0].groupUuid]), new Set([blocked, active]));
    const pastEnd = await page(3);
    assert.equal(pastEnd.total, 2);
    assert.deepEqual(pastEnd.items, []);

    const list = async query => {
        const { total, items } = await templates.assignments(query);
        assert.equal(total, items.length);
        return items;
    };
    const ids = async query => (await list(query)).map(item => item.groupUuid).sort();
    assert.deepEqual(await ids({ scope: 'template', nodeUuid: a, inboundUuid: y.uuid }), []);
    assert.deepEqual(await ids({ scope: 'template', nodeUuid: b, inboundUuid: y.uuid }), [active, blocked].sort());
    assert.deepEqual(await ids({ nodeUuid: b, inboundUuid: x.uuid }), [single]);
    const [nodeQuota] = await list({ nodeUuid: a, scope: 'node' });
    assert.equal(nodeQuota.groupUuid, whole);
    assert.equal(nodeQuota.limitBytes, '9007199254740993');
    assert.equal(nodeQuota.remainingBytes, '9007199254740892');
    assert.ok(Date.parse(nodeQuota.resetAt) > Date.now());
    assert.deepEqual(await ids({ nodeUuid: b, scope: 'inbound' }), [single]);
    assert.deepEqual(await ids({ templateUuid, search: user.username.toUpperCase().slice(0, 15) }), [blocked]);
    assert.deepEqual(await ids({ templateUuid, search: String(telegramId) }), [blocked]);
    assert.deepEqual(await ids({ search: other.uuid }), [active, single].sort());
    const [exhausted] = await list({ templateUuid, status: 'blocked' });
    assert.equal(exhausted.groupUuid, blocked);
    assert.equal(exhausted.userUuid, user.uuid);
    assert.equal(exhausted.telegramId, String(telegramId));
    assert.equal(exhausted.scope, 'template');
    assert.equal(exhausted.templateName, run);
    assert.equal(exhausted.usedBytes, '101');
    assert.equal(exhausted.limitBytes, '100');
    assert.equal(exhausted.remainingBytes, '0');
    assert.deepEqual(new Set(exhausted.targets), new Set(targets));
    const [available] = await list({ templateUuid, status: 'active' });
    assert.equal(available.groupUuid, active);
    assert.equal(available.remainingBytes, '225');
});

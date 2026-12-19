const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { zstdDecompressSync } = require('node:zlib');
const {
    AddUserCommand, AddUsersCommand, RemoveUsersCommand, DropUsersConnectionsCommand,
    GetUserIpListCommand, GetUsersIpListCommand, CollectReportsCommand,
} = require('@remnawave/node-contract');
const { AxiosService } = require('../dist/src/common/axios/axios.service');
const { CreateUserCommand } = require('../dist/libs/contract/commands/users/create-user.command');

const opts = { address: 'test.invalid', port: 2222 };
const uuid = randomUUID();
const rows = [
    { alias_id: 1n, user_id: 42n, tag: 'LTE', blocked: false },
    { alias_id: 2n, user_id: 42n, tag: 'CAPPED', blocked: true },
    { alias_id: 3n, user_id: 42n, tag: null, blocked: null },
];
const inbounds = ['BASE', 'LTE', 'CAPPED'].map(tag => ({ tag, type: 'vless', flow: '' }));
function single(username = '42', tags = inbounds) {
    return { data: tags.map(item => ({ ...item, username, uuid })), hashData: { vlessUuid: uuid } };
}
function bulk(userId) {
    return {
        inboundData: inbounds,
        userData: { userId, vlessUuid: uuid, hashUuid: uuid, ssPassword: '', trojanPassword: '' },
    };
}

function fixture({ blocked = false, rejectCleanup = false } = {}) {
    const calls = [];
    const svc = new AxiosService({}, {
        async $queryRaw(parts, address, ids) {
            assert.equal(address, opts.address);
            const sql = parts.join('?');
            if (sql.includes('user_node_quotas')) return blocked ? [{ t_id: 42n }] : [];
            if (sql.includes('a.user_id=ANY')) return ids.includes('42') ? rows : [];
            assert.ok(sql.includes('a.alias_id=ANY'));
            return rows.filter(r => ids.includes(String(r.alias_id)));
        },
    });
    svc.resolveAgentAndUrl = url => ({ url });
    const ips = userId => [{ ip: '192.0.2.1', lastSeen: userId === '-1' ? '2026-03-01' : '2026-01-01' }];
    svc.axiosInstance.get = async url => {
        assert.equal(url, GetUsersIpListCommand.url);
        const users = ['42', '-1', '-2', '-999', '57'].map(userId => ({ userId, ips: ips(userId) }));
        return { data: { response: { users } } };
    };
    svc.axiosInstance.post = async (url, body) => {
        const data = Buffer.isBuffer(body) ? JSON.parse(zstdDecompressSync(body)) : body;
        calls.push({ url, data });
        if (url === GetUserIpListCommand.url) return { data: { response: { ips: ips(data.userId) } } };
        if (url === CollectReportsCommand.url) {
            const reports = ['42', '-1', '-3', '-999'].map(userId => ({ actionReport: { userId } }));
            return { data: { response: { reports } } };
        }
        const command = [AddUserCommand, AddUsersCommand, RemoveUsersCommand, DropUsersConnectionsCommand]
            .find(item => item.url === url);
        assert.ok(command, url);
        command.RequestSchema.parse(data);
        return { data: { response: { success: !rejectCleanup, error: rejectCleanup ? 'failed' : null } } };
    };
    return { svc, calls };
}

test('single update clears retired labels and keeps the original credentials on allowed inbounds', async () => {
    const { svc, calls } = fixture();
    const req = single();
    const previous = randomUUID();
    req.hashData.prevVlessUuid = previous;
    assert.equal((await svc.addUser(req, opts)).isOk, true);
    assert.deepEqual(calls.map(c => c.url), [AddUsersCommand.url, AddUserCommand.url]);
    const cleanup = calls[0].data.users;
    assert.deepEqual(cleanup.map(u => u.userData.userId), ['-1', '-2', '-3', '42']);
    assert.equal(cleanup.at(-1).userData.hashUuid, previous);
    assert.ok(cleanup.every(u => !u.inboundData.length));
    assert.deepEqual(calls[1].data.data.map(item => [item.tag, item.username, item.uuid]),
        [['BASE', '42', uuid], ['LTE', '-1', uuid]]);
    assert.equal(req.data[1].username, '42');
});

test('blocked-only access, whole-node limits and failed cleanup never add credentials', async () => {
    for (const options of [{}, { blocked: true }, { rejectCleanup: true }]) {
        const { svc, calls } = fixture(options);
        const result = await svc.addUser(options.rejectCleanup ? single() : single('42', [inbounds[2]]), opts);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, options.blocked ? RemoveUsersCommand.url : AddUsersCommand.url);
        assert.equal(result.response.response.success, !options.rejectCleanup);
    }
});

test('legacy update is a single unmodified call, bulk addition splits only scoped accounts', async () => {
    const { svc, calls } = fixture();
    await svc.addUser(single('57'), opts);
    assert.deepEqual(calls, [{ url: AddUserCommand.url, data: single('57') }]);
    await svc.addUsers({ affectedInboundTags: inbounds.map(i => i.tag), users: [bulk('42'), bulk('57')] }, opts);
    assert.equal(calls.length, 3);
    const users = calls[2].data.users;
    assert.deepEqual(users.map(u => [u.userData.userId, u.inboundData.map(i => i.tag)]),
        [['42', ['BASE']], ['-1', ['LTE']], ['57', ['BASE', 'LTE', 'CAPPED']]]);
    assert.deepEqual(users[2], bulk('57'));
    assert.equal(users[0].userData.vlessUuid, uuid);
    assert.notEqual(users[1].userData.hashUuid, uuid);
});

test('deletion and connection resets cover both regular and retired identities', async () => {
    const { svc, calls } = fixture();
    await svc.deleteUser({ username: '42', hashData: { vlessUuid: uuid } }, opts);
    await svc.deleteUsers({ users: [{ userId: '42', hashUuid: uuid }] }, opts);
    await svc.dropUsersConnections({ userIds: ['42'] }, opts);
    for (const call of calls.slice(0, 2)) {
        assert.equal(call.url, RemoveUsersCommand.url);
        assert.deepEqual(call.data.users.map(u => u.userId), ['-1', '-2', '-3', '42']);
        assert.equal(call.data.users.at(-1).hashUuid, uuid);
    }
    assert.deepEqual(calls[2].data.userIds, ['42', '-1', '-2', '-3']);
});

test('IP lists for the limiter and torrent reports use the actual account ID, never internal aliases', async () => {
    const { svc } = fixture();
    const list = (await svc.getUsersIpsList(opts)).response.response.users;
    const ips = (await svc.getIpsList({ userId: '42' }, opts)).response.response.ips;
    assert.deepEqual(list.map(item => item.userId), ['42', '57']);
    assert.deepEqual(ips, [{ ip: '192.0.2.1', lastSeen: '2026-03-01' }]);
    assert.deepEqual(list[0].ips, ips);
    const reports = (await svc.collectTorrentBlockerReports(opts)).response.reports;
    assert.deepEqual(reports.map(item => item.actionReport.userId), ['42', '42', '42']);
});

test('user creation accepts legacy, inbound and package requests and rejects ambiguous bindings', () => {
    const schema = CreateUserCommand.RequestSchema.shape.nodeQuotaGroups;
    const legacy = { name: 'A', nodeUuids: [randomUUID()], limitBytes: '100' };
    const scoped = { ...legacy, name: 'B', inboundUuid: randomUUID() };
    const template = { templateUuid: randomUUID(), limitBytes: '21474836480' };
    assert.deepEqual(schema.parse([legacy, scoped, template]), [legacy, scoped, template]);
    for (const invalid of [[template, template], [{ ...template, ...legacy }], [scoped, { ...scoped, name: 'C' }],
        [{ ...template, limitBytes: '-1' }], [{ ...template, limitBytes: '9223372036854775808' }]]) {
        assert.equal(schema.safeParse(invalid).success, false);
    }
});

test('deleting a node or profile in a quota template cannot enqueue a stop before the FK check', async () => {
    const { NodesService } = require('../dist/src/modules/nodes/nodes.service');
    const { ConfigProfileService } = require('../dist/src/modules/config-profiles/config-profile.service');
    const repo = {
        findByUUID: async () => ({ uuid }),
        getConfigProfileByUUID: async () => ({ nodes: [{ uuid }], inbounds: [{ uuid }] }),
        usedByQuotaTemplate: async () => true,
    };
    const stops = [];
    const queue = { stopNode: async item => stops.push(item) };
    const nodes = new NodesService(repo, {}, queue);
    const profiles = new ConfigProfileService(repo, queue);
    assert.equal((await nodes.deleteNode(uuid)).code, 'QT001');
    assert.equal((await profiles.deleteConfigProfileByUUID(uuid)).code, 'QT001');
    assert.deepEqual(stops, []);
});

test('template sync limits both active and expired accounts to affected nodes and guards newer revisions', async () => {
    const { QuotaMaintenanceService } = require('../dist/src/modules/squad-quotas/quota-maintenance.service');
    const { NodesRepository } = require('../dist/src/modules/nodes/repositories/nodes.repository');
    const { AddUserToNodeHandler } = require('../dist/src/modules/nodes/events/add-user-to-node/add-user-to-node.handler');
    const { RemoveUserFromNodeHandler } = require('../dist/src/modules/nodes/events/remove-user-from-node/remove-user-from-node.handler');
    const nodeA = randomUUID(), nodeB = randomUUID();
    const pending = [[nodeA], [nodeB], [], [nodeA, nodeB], [nodeB]].map((target_nodes, i) => ({
        user_uuid: randomUUID(), revision: BigInt(i + 11), target_nodes,
    }));
    const selections = [], queries = [], dispatched = [], writes = [], errors = [];
    const db = {
        users: { findUnique: async ({ where }) => ({
            uuid: where.uuid, tId: 42n, vlessUuid: uuid, status: 'ACTIVE',
            expireAt: new Date(where.uuid === pending[1].user_uuid ? 0 : Date.now() + 86400000),
        }) },
        $queryRaw: async parts => {
            const sql = parts.join('?');
            if (!sql.includes('FROM quota_sync')) return [];
            queries.push(sql);
            return pending;
        },
        $executeRaw: async (parts, id, revision) => writes.push([parts.join('?').trim().split(' ')[0], id, revision]),
    };
    const nodes = new NodesRepository({ tx: { nodes: { findMany: async ({ where, select }) => {
        selections.push(where.uuid?.in);
        if (selections.length === 4) throw Error('temporary error');
        if (selections.length === 5) return []; // offline, new config is applied at next start
        return [{ uuid: nodeA, address: opts.address, port: opts.port, ...(select ? {} : {
            activeConfigProfileUuid: uuid, configProfileInboundsToNodes: [{ configProfileInbounds: { tag: 'LTE' } }],
        }) }];
    } } } });
    const queues = {
        removeUserFromNodeBulk: async items => dispatched.push(['expired', items[0].data.username]),
        removeUserFromNode: async item => dispatched.push(['active', item.data.username]),
    };
    const add = new AddUserToNodeHandler(nodes, queues, {
        execute: async () => ({ isOk: true, response: { tId: 42n, vlessUuid: uuid, inbounds: [] } }),
    }, db);
    const remove = new RemoveUserFromNodeHandler(nodes, queues);
    const scheduler = new QuotaMaintenanceService(db, {}, add, remove, { deliver: async () => {} });
    scheduler.logger = { warn: error => errors.push(error), error: error => errors.push(error) };
    await scheduler.tick();
    assert.match(queries[0], /ORDER BY priority, updated_at, user_uuid LIMIT 100/);
    assert.deepEqual(selections, [[nodeA], [nodeB], undefined, [nodeA, nodeB], [nodeB]]);
    assert.equal(errors.length, 1, String(errors));
    assert.match(errors[0], /temporary error/);
    assert.deepEqual(writes, pending.map((row, i) => [i === 3 ? 'UPDATE' : 'DELETE', row.user_uuid, row.revision]));
    assert.deepEqual(dispatched, [['active', '42'], ['expired', '42'], ['active', '42']]);
});

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const { CreateNodeCommand } = require('../dist/libs/contract/commands/nodes/create.command');
const { UpdateNodeCommand } = require('../dist/libs/contract/commands/nodes/update.command');
const { NodesService } = require('../dist/src/modules/nodes/nodes.service');
const { NodesConverter } = require('../dist/src/modules/nodes/nodes.converter');
const { NodesRepository } = require('../dist/src/modules/nodes/repositories/nodes.repository');

const uuid = '11111111-1111-4111-8111-111111111111';
const create = {
    name: 'node',
    address: '192.0.2.1',
    configProfile: { activeConfigProfileUuid: uuid, activeInbounds: [] },
};
const connection = {
    address: create.address,
    port: 2222,
    proxyUrl: 'socks5://proxy.test:1080',
    backupProxyUrl: 'socks5://spare.test:1080',
    backupIpv6: '2001:db8::1',
    ipv6FailoverEnabled: true,
    ipv6AutoReturn: false,
    isUsingBackupIpv6: true,
};

test('existing and newly inserted nodes stay on their primary address after migration', async () => {
    const pg = new PGlite();
    try {
        await pg.exec("CREATE TABLE nodes (address text); INSERT INTO nodes VALUES ('192.0.2.1')");
        await pg.exec(readFileSync(join(__dirname,
            '../prisma/migrations/20261219000000_node_ipv6_failover/migration.sql'), 'utf8'));
        await pg.exec("INSERT INTO nodes (address) VALUES ('node.test')");
        const { rows } = await pg.query('SELECT * FROM nodes ORDER BY address');
        assert.deepEqual(rows, ['192.0.2.1', 'node.test'].map(address => ({
            address, backup_ipv6: null, ipv6_failover_enabled: true,
            ipv6_auto_return: true, is_using_backup_ipv6: false,
        })));
    } finally {
        await pg.close();
    }
});

test('node create and update accept only bare global or ULA IPv6 and keep route status read-only', () => {
    for (const [command, base] of [[CreateNodeCommand, create], [UpdateNodeCommand, { uuid }]]) {
        const schema = command.RequestSchema;
        const oldClient = schema.parse({ ...base, isUsingBackupIpv6: true });
        for (const key of ['backupIpv6', 'ipv6FailoverEnabled', 'ipv6AutoReturn', 'isUsingBackupIpv6']) {
            assert.equal(Object.hasOwn(oldClient, key), false);
        }
        for (const backupIpv6 of [null, '2001:db8::1', 'FDFF::42', 'fc00:0:1:0:0:0:0:1']) {
            const parsed = schema.parse({ ...base, backupIpv6, ipv6FailoverEnabled: false, ipv6AutoReturn: false });
            assert.equal(parsed.backupIpv6, backupIpv6);
            assert.equal(parsed.ipv6FailoverEnabled, false);
            assert.equal(parsed.ipv6AutoReturn, false);
        }
        for (const backupIpv6 of [
            '', 'node.test', '127.0.0.1', '::', '::1', '0:0:0:0:0:0:0:1', 'fe80::2', 'febf::1',
            'ff02::1', '::ffff:192.0.2.1', '::ffff:c000:201', '[2001:db8::1]', '[2001:db8::1]:443',
            '2001:db8::1%eth0', '2001:db8:::1', '2001:db8::1/64', 'https://[2001:db8::1]',
        ]) {
            assert.equal(schema.safeParse({ ...base, backupIpv6 }).success, false, backupIpv6);
        }
        assert.equal(schema.safeParse({ ...base, ipv6AutoReturn: 'false' }).success, false);
        assert.equal(schema.safeParse({ ...base, ipv6FailoverEnabled: null }).success, false);
    }
});

function nodeService() {
    const converter = new NodesConverter();
    const current = {
        uuid, ...connection, consumptionMultiplier: 1_000_000_000n, nodeConsumptionMultiplier: 1_000_000_000n,
    };
    const repo = {
        async create(node) {
            Object.assign(current, converter.fromEntityToPrismaModel(node), { uuid });
            return current;
        },
        findByUUID: async () => converter.fromPrismaModelToEntity(current),
        addInboundsToNode: async () => {},
        async update(changes) {
            for (const [key, value] of Object.entries(changes)) {
                if (value !== undefined) current[key] = value;
            }
            return converter.fromPrismaModelToEntity(current);
        },
    };
    return new NodesService(repo, { emit() {} }, { startNode: async () => {} },
        { execute: async () => ({ isOk: true, response: { inbounds: [] } }) },
        {}, { getOne: async () => ({}) });
}

test('node creation applies defaults and preserves explicitly disabled settings through the converter', async () => {
    for (const options of [{}, { backupIpv6: 'fd01::5', ipv6FailoverEnabled: false, ipv6AutoReturn: false }]) {
        const request = CreateNodeCommand.RequestSchema.parse({
            ...create, ...options, consumptionMultiplier: 1, nodeConsumptionMultiplier: 1,
        });
        const result = await nodeService().createNode(request);
        assert.equal(result.isOk, true);
        assert.equal(result.response.backupIpv6, options.backupIpv6 ?? null);
        assert.equal(result.response.ipv6FailoverEnabled, options.ipv6FailoverEnabled ?? true);
        assert.equal(result.response.ipv6AutoReturn, options.ipv6AutoReturn ?? true);
        assert.equal(result.response.isUsingBackupIpv6, false);
    }
});

test('node edits keep the selected route until a management endpoint changes or failover is disabled', async () => {
    for (const [changes, expected] of [
        [{ name: 'renamed', ipv6AutoReturn: true }, true],
        [{ address: ' 192.0.2.1 ', port: 2222, backupIpv6: connection.backupIpv6 }, true],
        [{ address: 'node.test' }, false],
        [{ port: 3333 }, false],
        [{ backupIpv6: null }, false],
        [{ backupIpv6: '2001:db8::2' }, false],
        [{ ipv6FailoverEnabled: false }, false],
    ]) {
        const result = await nodeService().updateNode({ uuid, ...changes });
        assert.equal(result.isOk, true);
        assert.equal(result.response.isUsingBackupIpv6, expected, JSON.stringify(changes));
        assert.equal(result.response.address, changes.address?.trim() ?? connection.address);
    }
});

test('partial node queries pass both proxy and IPv6 settings without serializing the full node', async () => {
    const source = { uuid, id: 1n, ...connection, isConnected: true };
    const select = keys => Object.fromEntries(keys.map(key => [key, source[key]]));
    const prisma = { tx: { nodes: { findMany: async args => [select(Object.keys(args.select))] } } };
    const query = {
        select(keys) { this.keys = keys; return this; },
        where() { return this; },
        async execute() { return [select(this.keys)]; },
    };
    const repo = new NodesRepository(prisma, { kysely: { selectFrom: () => query } });
    for (const method of ['findConnectedNodesPartial', 'findEnabledNodesPartial', 'findConnectedNodesWithoutInbounds']) {
        const [node] = await repo[method]();
        assert.deepEqual(node.connectionOpts, connection);
    }
});

test('user sync and traffic workers pass the complete management route to the transport', async () => {
    const { NodeUsersQueueProcessor } = require('../dist/src/queue/_nodes/processors/node-users.processor');
    const { RecordUserUsageQueueProcessor } = require('../dist/src/queue/_nodes/processors/record-user-usage.processor');
    const calls = [];
    const capture = async (_, options) => {
        calls.push(options);
        return { isOk: true, response: { response: { users: [] } } };
    };
    const client = { addUser: capture, deleteUser: capture, getUsersStats: capture };
    const sync = new NodeUsersQueueProcessor(client);
    for (const name of ['addUserToNode', 'removeUserFromNode']) {
        await sync.process({ name, data: { node: connection, data: {} } });
    }
    const usage = new RecordUserUsageQueueProcessor({}, client, { getOrThrow: () => 0n },
        {}, {}, { set: async () => {} }, {});
    await usage.process({ data: { nodeUuid: uuid, nodeId: '1', connectionOpts: connection } });
    assert.deepEqual(calls, [connection, connection, connection]);
});

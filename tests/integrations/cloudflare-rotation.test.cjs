const assert = require('node:assert/strict');
const { test } = require('node:test');
const { appRequire, createSourceLoader } = require('./source-loader.cjs');

appRequire('@nestjs/common').Logger.overrideLogger(false);
const load = createSourceLoader({
    '@common/database/prisma.service': { PrismaService: class {} },
    '@modules/squad-quotas/fork-webhooks.service': { ForkWebhooksService: class {} },
});
const { CloudflareDnsService } = load('src/modules/node-operations/cloudflare-dns.service.ts');
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const NODE = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const HOST = '44444444-4444-4444-8444-444444444444';
const ZONE = 'a'.repeat(32);
const ZONE2 = 'b'.repeat(32);
const OLD = '192.0.2.1', NEXT = '192.0.2.2';
const address = (name = 'origin.example.com', content = OLD, i = 1, props = {}) => ({
    id: i.toString(16).padStart(32, '0'), zone_id: ZONE, type: 'A', name, content, ttl: 60, ...props,
});
const host = (address = 'origin.example.com', node_uuid = NODE, host_uuid = HOST) => ({
    address, node_uuid, host_uuid, node_name: 'node', remark: 'host',
});
const mapping = (record, account_id = ACCOUNT) => ({
    account_id, zone_id: record.zone_id, record_id: record.id, host_uuid: HOST,
});

function fixture(records = [address()], hosts = [host()], mappings = []) {
    const bindings = [{ account_id: ACCOUNT, domain: 'example.com', zone_id: ZONE, auto_sync: true }];
    const changes = [], writes = [], notifications = [], reads = [];
    const db = {
        async $queryRaw(parts) {
            const sql = parts.join('?');
            if (sql.includes('FROM cf_dns_zone_bindings')) return bindings;
            if (sql.includes('FROM cf_dns_record_host_links')) return mappings;
            if (sql.includes('FROM hosts h')) return hosts;
            if (sql.includes('FROM cf_dns_accounts')) return [{ id: ACCOUNT, credential_source: 'stored' }];
            throw new Error('Unexpected query ' + sql);
        },
        async $executeRaw(parts, ...values) { writes.push([parts.join('?'), values]); return 1; },
    };
    const service = new CloudflareDnsService(db, { enqueue: async (...args) => notifications.push(args) });
    service.decrypt = () => 'synthetic';
    // Mock the complete network boundary so these tests cannot issue external requests.
    service.payload = async (token, path, init = {}) => {
        assert.equal(token, 'synthetic');
        const [, zones, id, type, recordId] = path.split('?')[0].split('/');
        assert.equal(zones, 'zones');
        const zone = bindings.find(b => b.zone_id === id);
        assert.ok(zone?.auto_sync);
        if (!type) return { result: { id, name: zone.domain, status: 'active' } };
        assert.equal(type, 'dns_records');
        if (!recordId) return { result: structuredClone(records.filter(r => r.zone_id === id)) };
        const target = records.find(r => r.id === recordId && r.zone_id === id);
        assert.ok(target);
        if (init.method === 'PATCH') {
            changes.push([id, recordId, JSON.parse(init.body)]);
            if (service.ignoreWrite !== target.id) target.content = JSON.parse(init.body).content;
        } else {
            reads.push(recordId);
            service.onRead?.(target, reads.length);
        }
        return { result: structuredClone(target) };
    };
    return { service, records, bindings, hosts, mappings, changes, writes, reads, notifications };
}

test('preview resolves chained aliases, computes TTL, excludes unrelated A and AAAA, and never writes', async () => {
    const f = fixture([
        address(), address('edge.example.com', 'Origin.Example.com.', 2, {type: 'CNAME', ttl: 1}),
        address('client.example.com', 'edge.example.com', 3, {type: 'CNAME', ttl: 600}),
        address('unrelated.example.com', OLD, 4), address('client.example.com', '2001:db8::1', 5, {type:'AAAA'}),
    ], [host('CLIENT.EXAMPLE.COM.')]);
    const preview = await f.service.previewRotation(NODE);
    assert.equal(preview.previousIp, OLD);
    assert.equal(preview.ttlSeconds, 600);
    assert.deepEqual(preview.domains, ['client.example.com']);
    assert.deepEqual(preview.verifyDomains, preview.domains);
    assert.deepEqual([...f.changes, ...f.writes, ...f.notifications], []);
    const result = await f.service.syncAfterRotation(NODE, OLD, NEXT, preview);
    assert.equal(result.updated, 1);
    assert.deepEqual(f.changes, [[ZONE, f.records[0].id, {content: NEXT}]]);
    assert.equal(f.writes.length, 1);
    assert.equal(f.notifications.length, 1);
});

test('cross-zone CNAME can follow an enabled zone but cannot enable a disabled one', async () => {
    const f = fixture([address('client.example.com', 'edge.example.net', 1, {type: 'CNAME', proxied: true}),
        address('edge.example.net', OLD, 2, {zone_id:ZONE2})], [host('client.example.com')]);
    f.bindings.push({account_id: ACCOUNT, domain: 'example.net', zone_id: ZONE2, auto_sync:false});
    await assert.rejects(f.service.previewRotation(NODE), /Нет привязанных/);
    f.bindings[1].auto_sync = true;
    const plan = await f.service.previewRotation(NODE);
    assert.equal(plan.ttlSeconds, 300);
    assert.deepEqual(plan.verifyDomains, []);
    await f.service.syncAfterRotation(NODE, OLD, NEXT, plan);
    assert.deepEqual(f.changes, [[ZONE2, f.records[1].id, {content:NEXT}]]);
});

test('explicit mappings are scoped by account, zone and record; unrelated names are never resolved', async () => {
    const origin = address('origin.example.com', OLD, 1, {ttl:1});
    const f = fixture([origin], [host('foreign.example.net')], [mapping(origin, OTHER)]);
    await assert.rejects(f.service.previewRotation(NODE), /Нет привязанных/);
    f.mappings[0] = {...mapping(origin), zone_id: ZONE2};
    await assert.rejects(f.service.previewRotation(NODE), /Нет привязанных/);
    f.mappings[0] = mapping(origin);
    const plan = await f.service.previewRotation(NODE);
    assert.equal(plan.ttlSeconds, 300);
    assert.deepEqual(plan.domains, ['foreign.example.net']);
    assert.deepEqual(plan.verifyDomains, []);
    assert.deepEqual(f.writes, []);
});

test('an explicit link to an alias resolves its A only once even when both names are linked', async () => {
    const alias = address('edge.example.com', 'origin.example.com', 2, {type: 'CNAME'});
    const f = fixture([address(), alias], [host('edge.example.com'), host('origin.example.com')], [mapping(alias)]);
    assert.equal((await f.service.syncAfterRotation(NODE, OLD, NEXT)).updated, 1);
    assert.equal(f.changes.length, 1);
});

test('multiple IPs need a selected old IP and never expand the write scope to unrelated hosts', async () => {
    const f = fixture([address(), address('other.example.com', '192.0.2.3', 2)], [host(), host('other.example.com')]);
    await assert.rejects(f.service.previewRotation(NODE), /разные IPv4/);
    const preview = await f.service.previewRotation(NODE, OLD);
    assert.deepEqual(preview.domains, ['origin.example.com']);
    const result = await f.service.syncAfterRotation(NODE, OLD, NEXT, preview);
    assert.equal(result.skipped, 1);
    assert.equal(f.changes.length, 1);
    assert.equal(f.records[1].content, '192.0.2.3');
});

test('round-robin A, a shared origin via an alias and a changed IP cannot silently succeed', async () => {
    const f = fixture([address(), address('origin.example.com', NEXT, 2)]);
    await assert.rejects(f.service.previewRotation(NODE, OLD), /однозначной/);
    f.records[1] = address('other.example.com', 'origin.example.com', 2, {type: 'CNAME'});
    f.hosts.push(host('other.example.com', OTHER, OTHER));
    await assert.rejects(f.service.syncAfterRotation(NODE, OLD, NEXT), /несколькими нодами/);
    f.hosts.pop();
    f.records[0].content = NEXT;
    await assert.rejects(f.service.syncAfterRotation(NODE, OLD, NEXT), /Нет привязанных/);
    await assert.rejects(f.service.syncAfterRotation(NODE, OLD, OLD), /разных IPv4/);
    assert.deepEqual(f.changes, []);
});

test('record replacement, new host, new TTL or disabled zone invalidates the plan before any PATCH', async () => {
    for (const change of [
        f => { f.records[0].id = 'c'.repeat(32); },
        f => { f.hosts[0].host_uuid = OTHER; },
        f => { f.records[0].ttl = 120; },
        f => { f.bindings[0].auto_sync = false; },
        f => { f.hosts.push(host('second.example.com')); f.records.push(address('second.example.com', OLD, 2)); },
    ]) {
        const f = fixture();
        const plan = await f.service.previewRotation(NODE, OLD);
        change(f);
        await assert.rejects(f.service.syncAfterRotation(NODE, OLD, NEXT, plan), e => e.getStatus() === 409);
        assert.deepEqual(f.changes, []);
    }
});

test('recheck every target before the first write and reject a final drift before PATCH', async () => {
    for (const call of [2, 3]) {
        const f = fixture([address(), address('second.example.com', OLD, 2)], [host(), host('second.example.com')]);
        const plan = await f.service.previewRotation(NODE);
        f.service.onRead = (record, count) => { if (count === call) record.content = '192.0.2.3'; };
        await assert.rejects(f.service.syncAfterRotation(NODE, OLD, NEXT, plan), /изменилась/);
        assert.deepEqual(f.changes, []);
    }
});

test('provider confirmation is required and partial DNS changes report the confirmed count', async () => {
    const f = fixture([address(), address('second.example.com', OLD, 2)], [host(), host('second.example.com')]);
    f.service.ignoreWrite = f.records[1].id;
    await assert.rejects(f.service.syncAfterRotation(NODE, OLD, NEXT), /1 из 2/);
    assert.equal(f.notifications.length, 1);
    assert.equal(f.records[0].content, NEXT);
    assert.equal(f.records[1].content, OLD);
});

test('a saved DNS action must not update a renamed record even if the ID and old IP still match', async () => {
    const f = fixture();
    const action = {accountId: ACCOUNT, zoneId: ZONE, recordId: f.records[0].id, expectedOldIp: OLD,
        newIp: NEXT, domain: 'old.example.com'};
    await assert.rejects(f.service.getRecordTarget(action), /Имя DNS-записи изменилось/);
    await assert.rejects(f.service.updateRecordIp(action, 'automation'), /Имя DNS-записи изменилось/);
    assert.deepEqual(f.changes, []);
});

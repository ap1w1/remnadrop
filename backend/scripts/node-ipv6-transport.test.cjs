const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const https = require('node:https');
const net = require('node:net');
require('reflect-metadata');
const { GetSystemStatsCommand, StopXrayCommand, GetUsersStatsCommand } = require('@remnawave/node-contract');
const { generateMasterCerts, generateNodeCert } = require('../dist/src/common/utils/certs/generate-certs.util');
const { AxiosService } = require('../dist/src/common/axios/axios.service');
const { managementUrls, nodeUrl } = require('../dist/src/common/axios/node-management-transport');
const { NodeHealthCheckQueueProcessor } = require('../dist/src/queue/_nodes/processors/node-health-check.processor');

// Use the two loopback interfaces only. The public API separately rejects loopback addresses.
const addresses = { address: '127.0.0.1', backupIpv6: '::1', port: 2222, proxyUrl: null };
test('route preference is per node and scoped to the management port', () => {
    const a = 'https://127.0.0.1:2222/stats', b = 'https://[::1]:2222/stats';
    const onReserve = { ...addresses, isUsingBackupIpv6: true };
    assert.deepEqual(managementUrls(addresses, '/stats', false), [a, b]);
    assert.deepEqual(managementUrls(onReserve, '/stats', false), [b, a]);
    assert.deepEqual(managementUrls(onReserve, '/stats', true), [a, b]);
    assert.deepEqual(managementUrls({ ...onReserve, ipv6AutoReturn: false }, '/stats', true), [b, a]);
    assert.deepEqual(managementUrls({ ...onReserve, ipv6FailoverEnabled: false }, '/stats', true), [a]);
    assert.deepEqual(managementUrls({ ...onReserve, backupIpv6: null }, '/stats', false), [a]);
    assert.deepEqual(managementUrls({ ...onReserve, address: '[0:0:0:0:0:0:0:1]' }, '/stats', true),
        ['https://[0:0:0:0:0:0:0:1]:2222/stats']);
    assert.equal(nodeUrl('[2001:db8::1]', '/api', null), 'https://[2001:db8::1]/api');
    assert.equal(nodeUrl('node.example', '/api', 2222), 'https://node.example:2222/api');
});

async function listen(t, server, host, port = 0) {
    const sockets = new Set();
    server.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    server.listen({ host, port, ipv6Only: host === '::1' });
    await once(server, 'listening');
    t.after(() => {
        for (const socket of sockets) socket.destroy();
        server.close();
    });
    return server.address().port;
}

async function fixture(t) {
    const master = await generateMasterCerts();
    const certs = await generateNodeCert(master.caCertPem, master.caKeyPem);
    const calls = [];
    function endpoint(host, port, fail) {
        const server = https.createServer({
            cert: certs.nodeCertPem, key: certs.nodeKeyPem, ca: master.caCertPem,
            requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3',
        }, async (req, res) => {
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            calls.push([host, req.url, Buffer.concat(chunks).toString()]);
            assert.equal(req.socket.authorized, true);
            assert.equal(req.headers.authorization, 'Bearer synthetic');
            if (fail === 'reset') return req.socket.destroy();
            res.writeHead(fail ?? 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ response: { system: { stats: {} }, xrayInfo: { uptime: 5 },
                plugins: { torrentBlocker: { reportsCount: 0 } } } }));
        });
        return listen(t, server, host, port);
    }
    const client = new AxiosService({ execute: async () => ({ isOk: true, response: {
        caCert: master.caCertPem, clientCert: master.clientCertPem,
        clientKey: master.clientKeyPem, jwtToken: 'synthetic',
    } }) }, {});
    await client.setJwt();
    client.axiosInstance.defaults.proxy = false;
    t.after(() => {
        client.axiosInstance.defaults.httpsAgent.destroy();
        for (const agent of client.socksAgentCache.values()) agent.destroy();
    });
    const port = await endpoint('::1', 0);
    return { client, calls, opts: Object.freeze({ ...addresses, port }), endpoint };
}

test('mTLS failover covers commands and usage, remains on reserve, and recovers via health read', async t => {
    const { client, calls, opts, endpoint } = await fixture(t);
    const stats = await client.getSystemStats(opts);
    assert.equal(stats.isOk, true, stats.message);
    assert.equal(stats.response.isUsingBackupIpv6, true);
    assert.equal((await client.getUsersStats({ reset: true }, opts)).isOk, true);
    assert.deepEqual(calls, [
        ['::1', GetSystemStatsCommand.url, ''],
        ['::1', GetUsersStatsCommand.url, '{"reset":true}'],
    ]);
    await endpoint('127.0.0.1', opts.port);
    const backup = { ...opts, isUsingBackupIpv6: true };
    assert.equal((await client.stopXray(backup)).isOk, true);
    assert.deepEqual(calls.at(-1), ['::1', StopXrayCommand.url, '']);
    const stay = await client.getSystemStats({ ...backup, ipv6AutoReturn: false });
    assert.equal(stay.response.isUsingBackupIpv6, true);
    assert.equal((await client.getSystemStats(backup)).response.isUsingBackupIpv6, false);
    assert.deepEqual(calls.at(-1), ['127.0.0.1', GetSystemStatsCommand.url, '']);
    assert.equal(opts.address, '127.0.0.1');
});

test('a failed primary recovery check never drops a healthy IPv6 connection', async t => {
    const { client, calls, opts, endpoint } = await fixture(t);
    await endpoint('127.0.0.1', opts.port, 503);
    const stats = await client.getSystemStats({ ...opts, isUsingBackupIpv6: true });
    assert.equal(stats.response.isUsingBackupIpv6, true);
    assert.deepEqual(calls.map(c => c[0]), ['127.0.0.1', '::1']);
    const primary = await client.getSystemStats(opts);
    assert.equal(primary.isOk, false);
    assert.deepEqual(calls.map(c => c[0]), ['127.0.0.1', '::1', '127.0.0.1']);
});

test('a filtered primary port has a bounded TLS connect timeout', { timeout: 12_000 }, async t => {
    const { client, calls, opts } = await fixture(t);
    await listen(t, net.createServer(() => {}), '127.0.0.1', opts.port);
    const result = await client.stopXray(opts);
    assert.equal(result.isOk, true, result.message);
    assert.deepEqual(calls, [['::1', StopXrayCommand.url, '']]);
});

for (const failure of [401, 503, 'reset']) {
    test('a command received by the primary is not replayed after ' + failure, async t => {
        const { client, calls, opts, endpoint } = await fixture(t);
        await endpoint('127.0.0.1', opts.port, failure);
        const result = await client.getUsersStats({ reset: true }, opts);
        assert.equal(result.isOk, false);
        assert.deepEqual(calls, [['127.0.0.1', GetUsersStatsCommand.url, '{"reset":true}']]);
    });
}

test('a failed SOCKS handshake retries through the configured backup without going direct', async t => {
    const { client, calls, opts } = await fixture(t);
    const proxyCalls = [];
    const first = await listen(t, net.createServer(socket => {
        socket.once('data', () => socket.end(Buffer.from([5, 255])));
    }), '127.0.0.1');
    const relay = await listen(t, net.createServer(socket => {
        socket.once('data', () => {
            socket.write(Buffer.from([5, 0]));
            socket.once('data', buf => {
                proxyCalls.push(buf[3]);
                if (buf[3] === 1) {
                    // Report that IPv4 is unreachable. The proxy never contacts other machines.
                    socket.end(Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0]));
                    return;
                }
                const upstream = net.connect(opts.port, '::1', () => {
                    socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
                    upstream.pipe(socket).pipe(upstream);
                });
                socket.on('close', () => upstream.destroy());
                upstream.on('error', () => socket.destroy());
            });
        });
    }), '127.0.0.1');
    const result = await client.stopXray({ ...opts, proxyUrl: 'socks5://127.0.0.1:' + first,
        backupProxyUrl: 'socks5://127.0.0.1:' + relay });
    assert.equal(result.isOk, true, result.message);
    assert.deepEqual(proxyCalls, [1, 4]);
    assert.deepEqual(calls, [['::1', StopXrayCommand.url, '']]);
});

test('only a persisted route change notifies, with no disconnect or restart', async () => {
    const events = [], writes = [], starts = [];
    let backup = false, picked = true;
    const db = { nodes: { updateManyAndReturn: async ({ where, data }) => {
        writes.push(where);
        if (where.isUsingBackupIpv6 !== backup) return [];
        backup = data.isUsingBackupIpv6;
        return [{ uuid: where.uuid, name: 'Test' }];
    } } };
    const handler = new NodeHealthCheckQueueProcessor(
        { execute: () => assert.fail('unexpected connection state update') },
        { emit: name => events.push(name) },
        { getSystemStats: async () => ({ isOk: true, response: {
            isUsingBackupIpv6: picked, response: {
                xrayInfo: { uptime: 10 }, system: { stats: {} }, plugins: { torrentBlocker: {} },
            },
        } }) },
        { startNode: data => starts.push(data) },
        { setMany: async () => {} }, db,
    );
    const run = using => handler.process({ data: {
        nodeUuid: 'fixture', isConnected: true, connectionOpts: { ...addresses, isUsingBackupIpv6: using },
    } });
    await run(false);
    await run(false); // stale overlapping check
    await run(true);
    picked = false;
    await run(true);
    assert.equal(writes.length, 3);
    assert.ok(writes.every(row => row.address === addresses.address && row.backupIpv6 === addresses.backupIpv6));
    assert.deepEqual(events, ['node.ipv6_failover', 'node.ipv6_restored']);
    assert.deepEqual(starts, []);
});

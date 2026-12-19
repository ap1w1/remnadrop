const assert = require('node:assert/strict');
const { X509Certificate } = require('node:crypto');
const { once } = require('node:events');
const https = require('node:https');
const { test } = require('node:test');
require('reflect-metadata');
const { GetSystemStatsCommand } = require('@remnawave/node-contract');
const { AxiosService } = require('../dist/src/common/axios/axios.service');
const { generateMasterCerts, generateNodeCert } = require('../dist/src/common/utils/certs/generate-certs.util');
const { NodeIpService } = require('../dist/src/modules/node-operations/node-ip.service');

async function localNode(t, panel, issuer = panel) {
    const { nodeCertPem, nodeKeyPem } = await generateNodeCert(issuer.caCertPem, issuer.caKeyPem);
    const requests = [];
    const sockets = new Set();
    const server = https.createServer({
        // Node installations can send the self-signed root along with the leaf.
        cert: nodeCertPem + '\n' + issuer.caCertPem, key: nodeKeyPem, ca: panel.caCertPem,
        requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.3',
    }, (req, res) => {
        sockets.add(req.socket);
        requests.push({
            path: req.url, authorized: req.socket.authorized,
            resumed: req.socket.isSessionReused(),
            client: req.socket.getPeerCertificate().fingerprint256,
            authenticated: req.headers.authorization === 'Bearer synthetic-node-token',
        });
        res.writeHead(200, {
            'Content-Type': 'application/json',
            Connection: requests.length === 1 ? 'keep-alive' : 'close',
        });
        res.end(JSON.stringify({ response: { system: { stats: { uptime: 100 } } } }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    return {
        opts: { address: '127.0.0.1', port: server.address().port, proxyUrl: null },
        fingerprint: new X509Certificate(nodeCertPem).fingerprint256,
        requests, sockets,
    };
}

function probeClient(t, panel) {
    const service = new AxiosService({
        async execute() {
            return { isOk: true, response: {
                jwtToken: 'synthetic-node-token', caCert: panel.caCertPem,
                clientCert: panel.clientCertPem, clientKey: panel.clientKeyPem,
            } };
        },
    }, {});
    // Keep these probes on loopback even if the host defines HTTPS_PROXY.
    service.axiosInstance.defaults.proxy = false;
    t.after(() => service.axiosInstance.defaults.httpsAgent?.destroy());
    return service;
}

test('each probe performs a fresh mTLS handshake and reads the node SHA-256 fingerprint', async t => {
    const panel = await generateMasterCerts();
    const node = await localNode(t, panel);
    const service = probeClient(t, panel);
    const expected = { path: GetSystemStatsCommand.url, authorized: true, authenticated: true, resumed: false,
        client: new X509Certificate(panel.clientCertPem).fingerprint256 };
    for (let i = 0; i < 2; i++) {
        const result = await service.probeNodeCertificate(node.opts);
        assert.deepEqual(node.requests[i], expected);
        assert.equal(node.sockets.size, i + 1, 'A probe must open its own connection');
        assert.deepEqual(result, { fingerprint: node.fingerprint, error: null });
    }
});

test('a node signed by another CA receives no authenticated HTTP request', async t => {
    const panel = await generateMasterCerts();
    const node = await localNode(t, panel, await generateMasterCerts());
    const result = await probeClient(t, panel).probeNodeCertificate(node.opts);
    assert.equal(result.fingerprint, null);
    assert.match(result.error, /self.signed certificate in certificate chain/i);
    assert.equal(node.requests.length, 0);
});

test('a spare IP must reach the same node, not just another node of this panel', async t => {
    const panel = await generateMasterCerts();
    const current = await localNode(t, panel);
    const other = await localNode(t, panel);
    const client = probeClient(t, panel);
    const nodeUuid = '00000000-0000-4000-8000-000000000001';
    const entryId = '00000000-0000-4000-8000-000000000002';
    const primary = Object.freeze({ address: 'primary.example', port: 2222, proxyUrl: null, backupProxyUrl: null });
    const ip = '11.22.33.44';
    const updates = [];
    let spare = current;
    const service = new NodeIpService({
        nodes: { findUnique: async () => primary },
        $queryRaw: async () => [{ id: entryId, ip, is_active: false }],
        $executeRaw: async (sql, ...values) => {
            assert.match(sql.join(' '), /UPDATE node_ip_pool SET tcp_reachable=/);
            updates.push(values.slice(-5));
            return 1;
        },
        $transaction: () => assert.fail('must not change hosts after the endpoint changes'),
    }, {
        probeNodeCertificate: opts => {
            // Both logical addresses are routed exclusively to local TLS fixtures.
            assert.deepEqual(opts, { ...primary, address: opts.address });
            assert.ok([primary.address, ip].includes(opts.address));
            return client.probeNodeCertificate((opts.address === ip ? spare : current).opts);
        },
    });
    assert.equal((await service.probe(nodeUuid, ip)).response.tcp_reachable, true);
    assert.deepEqual(updates[0], [true, null, current.fingerprint, entryId, ip]);
    spare = other;
    await assert.rejects(service.rotate(nodeUuid, entryId), /IP belongs to a different node/);
    assert.deepEqual(updates[1], [false, 'IP belongs to a different node', null, entryId, ip]);
    assert.equal(current.requests.length, 3);
    assert.equal(other.requests.length, 1);
});

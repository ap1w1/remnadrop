const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Logger } = require('@nestjs/common');
const { AxiosService } = require('../dist/src/common/axios');

// The second test deliberately exercises an invalid credential lookup.
Logger.overrideLogger(false);

const target = { address: '192.0.2.1', port: 2222, proxyUrl: null };
const auth = {
    isOk: true,
    response: { jwtToken: 'test', caCert: 'ca', clientCert: 'cert', clientKey: 'key' },
};

test('concurrent probes outside the processor initialize node credentials once before use', async () => {
    let calls = 0;
    const client = new AxiosService({ execute: async () => { calls++; return auth; } }, {});
    client.axiosInstance.get = async (_url, { httpsAgent, maxRedirects, proxy }) => {
        assert.equal(client.axiosInstance.defaults.headers.common.Authorization, 'Bearer test');
        assert.equal(httpsAgent.options.ca, 'ca');
        assert.equal(httpsAgent.options.cert, 'cert');
        assert.equal(httpsAgent.options.key, 'key');
        assert.equal(httpsAgent.options.rejectUnauthorized, true);
        assert.equal(httpsAgent.keepAlive, false);
        assert.equal(httpsAgent.maxCachedSessions, 0);
        assert.equal(proxy, false);
        assert.equal(maxRedirects, 0);
        return {
            data: { response: { system: { stats: {} } } },
            request: {
                socket: { authorized: true, getPeerCertificate: () => ({ fingerprint256: 'test-fp' }) },
                res: { socket: null },
            },
        };
    };
    const results = await Promise.all([client.probeNodeCertificate(target), client.probeNodeCertificate(target)]);
    for (const result of results) assert.deepEqual(result, { fingerprint: 'test-fp', error: null });
    assert.equal(calls, 1);
});

test('a failed credential lookup sends no request and can be retried', async () => {
    let calls = 0;
    let requests = 0;
    const client = new AxiosService({ execute: async () => ++calls === 1 ? { isOk: false } : auth }, {});
    client.axiosInstance.get = async () => { requests++; return { data: {} }; };
    assert.equal((await client.probeNodeCertificate(target)).fingerprint, null);
    assert.equal(requests, 0);
    assert.equal((await client.probeNodeCertificate(target)).fingerprint, null);
    assert.equal(calls, 2);
    assert.equal(requests, 1);
});

const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@prisma/client');
const { NodeHistoryService } = require('../dist/src/modules/squad-quotas/node-history.service');

const first = '11111111-1111-4111-8111-111111111111';
const second = '22222222-2222-4222-8222-222222222222';
// Leave a full day for the long query and align the start to a three-minute bucket.
const start = Math.floor(Date.now() / 180000) * 180000 - 2 * 86400000;
const at = minute => new Date(start + minute * 60000).toISOString();
let pg, service;

before(async () => {
    pg = new PGlite();
    await pg.exec(`
        CREATE TABLE node_metric_samples (
            node_uuid uuid, sampled_at timestamptz, metrics jsonb, PRIMARY KEY(node_uuid, sampled_at)
        );
        CREATE TABLE monitoring_preferences (id integer PRIMARY KEY, retention_days integer);
        CREATE TABLE node_metric_alert_events (
            id uuid, node_uuid uuid, created_at timestamptz, metric text, active boolean
        );
    `);
    service = new NodeHistoryService({
        async $queryRaw(query, ...values) {
            const statement = Array.isArray(query) ? Prisma.sql(query, ...values) : query;
            return (await pg.query(statement.text, statement.values)).rows;
        },
    });
});
beforeEach(() => pg.exec('TRUNCATE node_metric_samples'));
after(() => pg.close());

async function sample(node, minute, rxTotal, txTotal, extra = {}) {
    // The snapshots deliberately disagree with the actual amount transferred.
    const metrics = { available: 100, rx: 17, tx: 29, rxTotal, txTotal, ...extra };
    await pg.query('INSERT INTO node_metric_samples VALUES ($1, $2, $3)', [node, at(minute), JSON.stringify(metrics)]);
}

test('minute rates use the sample immediately before the window, including legacy rows', async () => {
    await sample(first, -1, 1000, 2000);
    await sample(first, 0, 750001000, 1500002000);
    await sample(first, 1, 750001000, 1500002000);
    const { rows, bucketSeconds } = await service.history(first, at(0), at(1));
    assert.equal(bucketSeconds, 60);
    assert.deepEqual(rows.map(row => [new Date(row.time).toISOString(), row.rx, row.tx]), [
        [at(0), 12500000, 25000000],
        [at(1), 0, 0],
    ]);
});

test('three-minute buckets preserve independent rates and the last known counters per node', async () => {
    await sample(first, -1, 0, 0);
    await sample(first, 0, 600, 1200, { online: 2 });
    await sample(first, 1, 1800, 1800, { online: 3 });
    await sample(first, 2, 5400, 7200, { online: 8 });
    // Polling jitter gives intervals of 50 and 75 s. Weight rates by elapsed time.
    await sample(second, -1, 1000000, 2000000, { systemUptime: 1000 });
    await sample(second, 0, 1006000, 2003000, { systemUptime: 1050 });
    await sample(second, 1, 1006000, 2009000, { systemUptime: 1125 });
    await sample(second, 2, null, null, { systemUptime: 1185 });
    const { rows, bucketSeconds } = await service.history([first, second].join(','), at(0), at(1440));
    assert.equal(bucketSeconds, 180);
    assert.equal(rows.length, 2);
    const byNode = new Map(rows.map(row => [row.node_uuid, row]));
    const counters = ({ rx, tx, rxTotal, txTotal }) => [rx, tx, rxTotal, txTotal];
    assert.deepEqual(counters(byNode.get(first)), [30, 40, 5400, 7200]);
    assert.deepEqual(counters(byNode.get(second)), [48, 72, 1006000, 2009000]);
    assert.equal(byNode.get(first).online, 8);
});

test('missing readings, resets, restarts and interface changes break the rate interval', async () => {
    const read = (minute, bytes, uptime, networkInterface = 'eth0') =>
        sample(first, minute, bytes, bytes, { networkInterface, systemUptime: uptime });
    await read(0, 1000, 1000);
    await read(2, 2000, 1120); // Missing minute 1.
    await read(3, 10, 1180); // Counter reset.
    await read(4, 500, 60); // Reboot despite higher counters.
    await read(5, 800, 120, 'eth1');
    await read(6, null, 180, 'eth1');
    await read(7, 900, 240, 'eth1');
    await read(8, 1020, 300, 'eth1');
    const { rows } = await service.history(first, at(0), at(8));
    const byTime = new Map(rows.map(row => [new Date(row.time).toISOString(), [row.rx, row.tx]]));
    for (const minute of [0, 2, 3, 4, 5, 6, 7]) {
        assert.deepEqual(byTime.get(at(minute)), [null, null], 'minute ' + minute);
    }
    assert.deepEqual(byTime.get(at(8)), [2, 2]);
});

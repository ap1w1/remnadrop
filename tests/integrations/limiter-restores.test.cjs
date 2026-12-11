const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test, before, beforeEach, afterEach, after } = require('node:test');
const { appRequire } = require('./source-loader.cjs');
const { PGlite } = appRequire('@electric-sql/pglite');
const { Prisma } = appRequire('@prisma/client');
const { UsersRepository } = appRequire('./dist/src/modules/users/repositories/users.repository');
const { LimiterControlService } = appRequire('./dist/src/modules/node-operations/limiter-control.service');

const migration = appRequire.resolve('./prisma/migrations/20261212000000_limiter_restore_deadlines/migration.sql');
const user = '11111111-1111-4111-8111-111111111111';
let pg, users, db;

before(async () => {
  pg = new PGlite();
  await pg.exec(`
    SET timezone = 'Europe/Moscow';
    CREATE TABLE users (
      t_id bigint PRIMARY KEY, uuid uuid UNIQUE NOT NULL, status varchar(10) NOT NULL,
      expire_at timestamp(3) NOT NULL, traffic_limit_bytes bigint NOT NULL DEFAULT 0
    );
    CREATE TABLE user_traffic (t_id bigint PRIMARY KEY REFERENCES users, used_traffic_bytes bigint NOT NULL);
    CREATE TABLE limiter_settings (id integer PRIMARY KEY);
    INSERT INTO limiter_settings VALUES (1);
  `);
  await pg.exec(readFileSync(migration, 'utf8'));
  const query = (template, ...values) => {
    const sql = Prisma.sql(template, ...values);
    return pg.query(sql.text, sql.values);
  };
  db = {
    $executeRaw: async (...args) => (await query(...args)).affectedRows,
    $queryRaw: async (...args) => (await query(...args)).rows,
  };
  users = new UsersRepository({ tx: db });
});

// Each test sees a stable PostgreSQL now(), including the deadline calculation.
beforeEach(async () => {
  await pg.exec('BEGIN');
  await pg.query(`INSERT INTO users (t_id, uuid, status, expire_at)
    VALUES (42, $1, 'ACTIVE', (now() AT TIME ZONE 'UTC') + interval '1 hour')`, [user]);
  await pg.exec('INSERT INTO user_traffic VALUES (42, 100)');
});
afterEach(() => pg.exec('ROLLBACK'));
after(() => pg.close());

function fixture() {
  const control = new LimiterControlService({}, db);
  const queue = new Map();
  const redis = {
    async zrange(key, start, end, option) {
      assert.deepEqual([key, start, end, option], ['restore:queue', 0, -1, 'WITHSCORES']);
      return [...queue.entries()].flat();
    },
    async zcard() { return queue.size; },
    async eval(script, keys, key, now, ...args) {
      assert.equal(key, 'restore:queue');
      assert.equal(keys, 1);
      assert.match(script, /ZADD/);
      for (let i = 0; i < args.length; i += 2) {
        const score = Number(queue.get(args[i + 1]));
        if (!queue.has(args[i + 1]) || (Number.isInteger(score) && score > Math.max(Number(args[i]), now+60)))
          queue.set(args[i + 1], args[i]);
      }
    },
    pipeline() {
      return {sismember(){},ttl(){},async exec(){return [[null,0],[null,-2]];}};
    },
  };
  control.redis = fn => fn(redis);
  return {control, queue};
}

test('import legacy deadlines once, recover after cache loss, and leave worker claims intact', async () => {
  const {control, queue} = fixture();
  const deadline = Math.floor(Date.now()/1000) + 3600;
  await pg.exec("UPDATE users SET status = 'DISABLED'");
  queue.set('42', String(deadline));
  await control.syncRestoreQueue();
  assert.deepEqual(await control.restoreStorage(), { imported:true, pending:1 });
  queue.clear();
  assert.equal(await control.pendingRestores(), 1);
  control.call = async () => ({paused:true,pendingRestores:0});
  assert.equal((await control.pause()).pendingRestores, 1);
  await control.syncRestoreQueue();
  assert.equal(queue.get('42'), String(deadline));
  queue.set('42', String(deadline + 900));
  await control.syncRestoreQueue();
  assert.equal(queue.get('42'), String(deadline));
  queue.set('42', String(deadline + 900.5));
  await control.syncRestoreQueue();
  assert.equal(queue.get('42'), String(deadline + 900.5));
  assert.equal((await control.states(['42']))['42'].restoreAt,new Date(deadline*1000).toISOString());
  await users.disableForLimiter(user, 0, false);
  await control.syncRestoreQueue();
  assert.equal((await control.restoreStorage()).pending, 0);
  assert.equal(await control.pendingRestores(), 0);
});

test('cache loss during a new block preserves its original deadline across restarts', async () => {
  const {control, queue} = fixture();
  await control.syncRestoreQueue();
  await users.disableForLimiter(user, 15, true);
  await control.syncRestoreQueue();
  const deadline = queue.get('42');
  assert(Number(deadline) > Date.now()/1000);
  const restart = fixture();
  await restart.control.syncRestoreQueue();
  assert.equal(restart.queue.get('42'), deadline);
});

test('stopped and live engines save automatic mode without Redis CONFIG', async () => {
  for (const live of [true, false]) {
    const {control} = fixture();
    let saved;
    control.health = async () => live ? { ready:true } : null;
    control.call = async (method, path, values) => {
      assert.deepEqual([method, path], ['PUT','/settings']);
      saved = values;
    };
    control.redis = fn => fn({
      multi() { return this; },
      del() { return this; },
      hset(key, values) { assert.equal(key, 'config:overrides'); saved = values; return this; },
      async exec() { return [[null, 1]]; },
    });
    await control.applySettings({ACTION_MODE:'auto'});
    assert.deepEqual(saved, {ACTION_MODE:'auto'});
    saved = null;
    control.restoreStorage = async () => { throw new Error('PostgreSQL unavailable'); };
    await assert.rejects(control.applySettings({ACTION_MODE:'auto'}), /PostgreSQL/);
    assert.equal(saved, null);
  }
});

async function state() {
  const { rows } = await pg.query(`SELECT status,
    extract(epoch FROM limiter_restore_at - date_trunc('second', now()))::int AS seconds
    FROM users WHERE uuid = $1`, [user]);
  return rows[0];
}

test('automatic disable commits its deadline once and only a due timer can restore access', async () => {
  const { rows } = await pg.query('SELECT restore_queue_imported FROM limiter_settings WHERE id = 1');
  assert.equal(rows[0].restore_queue_imported, false);
  assert.equal(await users.disableForLimiter(user, 15, true), true);
  assert.equal(await users.disableForLimiter(user, 60, true), false);
  assert.equal(await users.restoreForLimiter(user), false);
  assert.deepEqual(await state(), { status: 'DISABLED', seconds: 900 });
  await pg.exec('UPDATE users SET limiter_restore_at = now()');
  assert.equal(await users.restoreForLimiter(user), true);
  assert.deepEqual(await state(), { status: 'ACTIVE', seconds: null });
  assert.equal(await users.restoreForLimiter(user), false);
});

test('an administrator can extend or make a block permanent without exposing it to an old restore job', async () => {
  await users.disableForLimiter(user, 15, true);
  await pg.exec('UPDATE users SET limiter_restore_at = now()');
  assert.equal(await users.disableForLimiter(user, 30, false), true);
  assert.equal(await users.restoreForLimiter(user), false);
  assert.deepEqual(await state(), { status: 'DISABLED', seconds: 1800 });
  assert.equal(await users.disableForLimiter(user, 0, false), true);
  assert.equal(await users.disableForLimiter(user, 5, true), false);
  assert.equal(await users.disableForLimiter(user, 5, false), false);
  assert.equal(await users.restoreForLimiter(user), false);
  assert.deepEqual(await state(), { status: 'DISABLED', seconds: null });
});

for (const [status, change] of [
  ['EXPIRED', "UPDATE users SET expire_at = (now() AT TIME ZONE 'UTC') - interval '1 minute'"],
  ['LIMITED', 'UPDATE users SET traffic_limit_bytes = 100'],
]) {
  test(`a due timer preserves ${status} instead of granting access`, async () => {
    await users.disableForLimiter(user, 10, true);
    await pg.exec(change);
    await pg.exec('UPDATE users SET limiter_restore_at = now()');
    assert.equal(await users.restoreForLimiter(user), false);
    assert.deepEqual(await state(), { status, seconds: null });
    assert.equal(await users.disableForLimiter(user, 15, true), false);
  });
}

test('an external status change clears the timer before a later unrelated suspension', async () => {
  await users.disableForLimiter(user, 5, true);
  await pg.exec("UPDATE users SET status = 'ACTIVE'");
  assert.deepEqual(await state(), { status: 'ACTIVE', seconds: null });
  await pg.exec("UPDATE users SET status = 'DISABLED'");
  assert.equal(await users.restoreForLimiter(user), false);
  assert.deepEqual(await state(), { status: 'DISABLED', seconds: null });
});

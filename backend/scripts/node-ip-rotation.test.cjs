const assert = require('node:assert/strict');
const { test, before, after, beforeEach } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@prisma/client');
const { NodeIpService } = require('../dist/src/modules/node-operations/node-ip.service');
const { AutomationsService } = require('../dist/src/modules/node-operations/automations.service');
const { CloudflareDnsService } = require('../dist/src/modules/node-operations/cloudflare-dns.service');

const id = '11111111-1111-4111-8111-111111111111';
const host = '22222222-2222-4222-8222-222222222222';
const domain = '33333333-3333-4333-8333-333333333333';
const other = '44444444-4444-4444-8444-444444444444';
// All connections and DNS replies are synthetic. No network IO.
const a = '11.22.33.1', b = '11.22.33.2', c = '11.22.33.3', d = '11.22.33.4';
const trusted = { fingerprint: 'same-node', error: null };
const offline = { fingerprint: null, error: 'ECONNREFUSED', networkError: true };
const config = { updateCloudflare: true, dpiHosts: [domain] };
let pg, service, probes, cf, axios;

function adapter(connection) {
    const run = (parts, ...values) => {
        const sql = Array.isArray(parts) ? Prisma.sql(parts, ...values) : parts;
        return connection.query(sql.text, sql.values);
    };
    return {
        $queryRaw: async (...args) => (await run(...args)).rows,
        $executeRaw: async (...args) => (await run(...args)).affectedRows,
        $transaction: fn => connection.transaction(tx => fn(adapter(tx))),
        nodes: { findUnique: async () => (await connection.query(`
            SELECT address,port,proxy_url AS "proxyUrl",backup_proxy_url AS "backupProxyUrl",
              is_disabled AS "isDisabled",backup_ipv6 AS "backupIpv6",ipv6_failover_enabled AS "ipv6FailoverEnabled"
            FROM nodes WHERE uuid=$1`, [id])).rows[0] },
    };
}
const migration = name => readFileSync(join(__dirname, '../prisma/migrations', name, 'migration.sql'), 'utf8');
before(async () => {
    pg = new PGlite();
    await pg.exec(`
        CREATE TABLE nodes(uuid uuid primary key,name text,address text,port integer,proxy_url text,
            backup_proxy_url text, backup_ipv6 text,ipv6_failover_enabled boolean default true,
            is_disabled boolean default false);
        CREATE TABLE hosts(uuid uuid primary key,address text,remark text,is_disabled boolean default false);
        CREATE TABLE hosts_to_nodes(host_uuid uuid references hosts(uuid),node_uuid uuid references nodes(uuid),
            PRIMARY KEY(host_uuid,node_uuid));
        CREATE TABLE users(uuid uuid primary key);
        CREATE TABLE cf_dns_record_host_links(account_id uuid,host_uuid uuid,zone_id text,record_id text);
    `);
    await pg.exec(migration('20261120180000_dpi_ip_automations'));
    await pg.exec(migration('20261122222000_automation_workflows'));
    await pg.exec(migration('20261123010000_automation_online_comparison'));
    await pg.exec(migration('20261125020000_automation_node_recovered'));
    await pg.exec(migration('20261210010000_node_ip_certificate_probe'));
    await pg.exec(migration('20261219020000_automation_ip_rotation'));
});
after(async () => pg.close());
beforeEach(async () => {
    await pg.exec(`
        TRUNCATE nodes, hosts CASCADE;
        INSERT INTO nodes(uuid,address,port) VALUES ('${id}','main.example',2222),('${other}','other.example',2222);
        INSERT INTO hosts(uuid,address) VALUES ('${host}','${a}'), ('${domain}','vpn.example');
        INSERT INTO hosts_to_nodes VALUES ('${host}','${id}'), ('${domain}','${id}');
    `);
    probes = [];
    axios = { probeNodeCertificate: async opts => { probes.push(opts.address); return trusted; } };
    cf = {
        previewRotation: async (_id, current) => ({
            previousIp: current ?? a, ttlSeconds: 300, domains: ['vpn.example'],
            verifyDomains: ['vpn.example'], revision: 'plan',
        }),
        syncAfterRotation: async (_id, oldIp, newIp, plan) => {
            assert.equal(plan.revision, 'plan');
            assert.notEqual(newIp, oldIp);
            return { updated: 1, failed: 0 };
        },
    };
    service = new NodeIpService(adapter(pg), axios, cf);
    service.lookupA = async () => { throw Error('DNS not configured in test'); };
});
async function seed(...ips) {
    for (const [index,ip] of ips.entries()) {
        await pg.query(`INSERT INTO node_ip_pool (node_uuid,ip,created_at)
            VALUES($1,$2,now()+$3::int*interval '1 second')`,[id,ip,index]);
    }
}
async function entry(ip) { return (await service.list(id)).response.find(r => r.ip === ip); }
async function address(uuid = host) { return (await pg.query('SELECT address FROM hosts WHERE uuid=$1',[uuid])).rows[0].address; }
const move = async (options = {}) => (await service.rotateNext(id,'automation',options)).response;

test('first rotation switches immediately, retains the original address and uses all spares fairly', async () => {
    await seed(b,c,d);
    assert.deepEqual(await service.previewRotation(id), {previousIp:a,spareCount:3,ttlSeconds:0,domains:[],hostCount:1});
    assert.equal(probes.length, 0);
    for (const expected of [b,c,d,a,b]) {
        const result = await move();
        assert.equal(result.newIp, expected);
        assert.equal(result.hostsUpdated, 1);
        assert.equal(await address(), expected);
        assert.ok((await entry(expected)).is_active);
        assert.equal(await address(domain), 'vpn.example');
    }
    assert.equal((await adapter(pg).nodes.findUnique()).address, 'main.example');
});

test('manual bootstrap and repair never rewrite unrelated IPs, shared hosts cannot move', async () => {
    await seed(a,b,c);
    const activate = async ip => (await service.rotate(id,(await entry(ip)).id)).response;
    assert.equal((await activate(a)).activated,true);
    await assert.rejects(service.remove(id,(await entry(a)).id), /активный/);
    await pg.query('UPDATE hosts SET address=$1 WHERE uuid=$2',[b,host]);
    await assert.rejects(move(),/Активный IP/);
    assert.equal((await activate(b)).activated,true);
    assert.equal(await address(), b);
    await pg.query('INSERT INTO hosts_to_nodes VALUES($1,$2)', [host,other]);
    await assert.rejects(activate(c), /несколькими нодами/);
    assert.equal(await address(), b);
    assert.ok((await entry(b)).is_active);
});

test('ambiguous origin and DPI host outside the rotation scope are rejected before probing', async () => {
    await seed(b,c);
    await assert.rejects(move({dpiHosts:[domain]}),/DPI/);
    await pg.query('UPDATE hosts SET address=$1 WHERE uuid=$2',[d,domain]);
    await assert.rejects(move(),/несколько IPv4/);
    assert.deepEqual(probes, []);
});

test('unreachable and wrong-node candidates are skipped, old IPs are excluded for rolling', async () => {
    await seed(a,b,c,d);
    axios.probeNodeCertificate = async ({address}) => address === b ? offline :
        address === c ? {fingerprint:'wrong-node', error:null} : trusted;
    const result = await move({expectedIp:a});
    assert.equal(result.newIp,d);
    assert.equal((await entry(b)).tcp_reachable,false);
    assert.equal((await entry(c)).tcp_reachable,false);
    await assert.rejects(move({expectedIp:a}),/изменился/);
    await assert.rejects(move({excludeIps:[a,b,c]}),/нет неиспользованных/);
    assert.equal(await address(),d);
});

test('a concurrent removal during the mTLS probe leaves hosts and active IP unchanged', async () => {
    await seed(a,b,c);
    await service.rotate(id,(await entry(a)).id);
    axios.probeNodeCertificate = async ({address}) => {
        if (address === b) await service.remove(id,(await entry(b)).id);
        return trusted;
    };
    await assert.rejects(move(),/изменились/);
    assert.equal(await address(),a);
    assert.ok((await entry(a)).is_active);
});

test('a different active IP while the candidate is probed stops a stale rotation', async () => {
    await seed(a,b,c);
    await service.rotate(id,(await entry(a)).id);
    axios.probeNodeCertificate = async ({address}) => {
        if (address === b) await service.rotate(id,(await entry(c)).id);
        return trusted;
    };
    await assert.rejects(move(),/Пул IP изменился/);
    assert.equal(await address(),c);
    assert.ok((await entry(c)).is_active);
});

test('network loss can use a prior trusted proof, TLS rejection and changed management endpoint cannot', async () => {
    await seed(a,b);
    await service.probe(id,b);
    let primary = offline;
    axios.probeNodeCertificate = async ({address}) => address === 'main.example' ? primary : trusted;
    assert.ok((await service.probe(id,b)).response.tcp_reachable);
    primary = { fingerprint:null,error:'401' };
    assert.equal((await service.probe(id,b)).response.tcp_reachable,false);
    primary = offline;
    await pg.exec("UPDATE nodes SET port=2223");
    assert.equal((await entry(b)).tcp_reachable,null);
    assert.equal((await service.probe(id,b)).response.tcp_reachable,false);
});

test('only network failure on the active IPv4 counts as down, IPv6 cannot mask the outage', async () => {
    await seed(a,b);
    await pg.exec("UPDATE nodes SET backup_ipv6='2001:db8::1'");
    assert.equal((await service.activeHealth(id)).reachable,true);
    let primary=offline;
    axios.probeNodeCertificate = async ({address}) => address === a ? primary : trusted;
    assert.equal((await service.activeHealth(id)).reachable,false);
    primary = {fingerprint:null,error:'401'};
    assert.equal((await service.activeHealth(id)).reachable,null);
    await pg.exec('UPDATE nodes SET is_disabled=true');
    assert.equal((await service.activeHealth(id)).reachable,null);
});

test('periodic rotation rechecks the deadline and retains the rotation interval', async () => {
    await seed(a,b,c);
    await service.rotate(id,(await entry(a)).id);
    await pg.exec("UPDATE node_ip_pool SET rotation_minutes=10,rotated_at=now()-interval '11 minutes' WHERE is_active");
    assert.ok((await service.rotateNext(id,'periodic')).response.success);
    assert.equal((await entry(b)).rotation_minutes,10);
    assert.equal((await service.rotateNext(id,'periodic')).response.success,false);
    assert.equal(await address(),b);
});

test('domain-only rotation retains host names, waits TTL across restarts, then checks DNS', async () => {
    await seed(b,c);
    await pg.query('DELETE FROM hosts_to_nodes WHERE host_uuid=$1',[host]);
    await assert.rejects(move(), /Cloudflare/);
    assert.deepEqual(await service.previewRotation(id,config),
        {previousIp:a,spareCount:2,ttlSeconds:300,domains:['vpn.example'],hostCount:0});
    const result=await move(config);
    assert.equal(result.hostsUpdated,0);
    assert.equal(result.dnsUpdated,1);
    assert.equal(result.previousIp,a);
    assert.equal(result.newIp,b);
    assert.equal(await address(domain),'vpn.example');
    assert.ok(result.waitUntil.getTime()>Date.now()+295000);
    service=new NodeIpService(adapter(pg),axios,cf);
    await assert.rejects(move(config),/Ожидание обновления DNS/);
    assert.equal((await service.checkPropagation(id,b)).ready,false);
    await pg.exec("UPDATE node_ip_rotation_state SET dns_until=now()-interval '1 minute'");
    for (const answers of [[],[a],[a,b]]) {
        service.lookupA = async () => answers;
        assert.equal((await service.checkPropagation(id,b)).ready,false);
    }
    service.lookupA = async () => [b];
    assert.equal((await service.checkPropagation(id,b)).ready,true);
});

test('a stopped execution cannot mutate DNS or hosts after probing', async () => {
    await seed(b,c);
    let writes = 0;
    cf.syncAfterRotation=async()=>{writes++;};
    await assert.rejects(move({...config, execution:{id:other,ruleId:other,revision:1}}),/остановлено/);
    assert.equal(writes,0);
    assert.equal(await address(),a);
    assert.equal((await entry(b)).is_active,false);
});

test('failed DNS writes stop after one candidate and preserve the local active IP and hosts', async () => {
    await seed(a,b,c);
    await service.rotate(id,(await entry(a)).id);
    let writes=0;
    cf.syncAfterRotation=async () => {
        writes++;
        await assert.rejects(move(config),/уже выполняется/);
        throw Error('Cloudflare DNS обновил 1 из 2');
    };
    await assert.rejects(move(config),/1 из 2/);
    assert.equal(writes,1);
    assert.equal(await address(),a);
    assert.ok((await entry(a)).is_active);
    await assert.rejects(move(config), /Ожидание обновления DNS/);
});

test('scheduler → real IP pool → Cloudflare A → stale DNS → new DPI verdict, with a restart every tick', async t => {
    const budget = process.env.DPICHECKER_AUTOMATION_MAX_COST_USD;
    process.env.DPICHECKER_AUTOMATION_MAX_COST_USD = '1';
    t.after(() => {
        if (budget === undefined) delete process.env.DPICHECKER_AUTOMATION_MAX_COST_USD;
        else process.env.DPICHECKER_AUTOMATION_MAX_COST_USD = budget;
    });
    const db = adapter(pg);
    const hooks = { destinations: () => [] };
    const dns = new CloudflareDnsService(db,hooks);
    const record = { id:'a'.repeat(32), name:'vpn.example', type:'A', ttl:600, content:a };
    dns.bindings = async () => [{account_id:other,zone_id:'b'.repeat(32),domain:'vpn.example',auto_sync:true}];
    dns.accountRows = async () => [{id:other}];
    dns.decrypt = () => 'fixture';
    dns.records = async () => [{...record}];
    dns.readTarget = async () => ({record:{...record}});
    dns.writeRecord = async (_target,newIp) => {
        record.content=newIp;
        return {response:{updated:true}};
    };
    await pg.query('DELETE FROM hosts_to_nodes WHERE host_uuid=$1',[host]);
    await seed(b,c);
    const starts = [];
    let resolved=a;
    const dpi = {
        prepare: async ({hosts,node_uuid}) => {
            assert.deepEqual(hosts,[domain]);
            assert.equal(node_uuid,id);
            return {response:{id:record.content,estimate:{estimated_cost:0.1}}};
        },
        one: async ip => ({response:{status:'completed',pop_ids:[1],
            results:[{pop_id:1,connected:ip===c}]}}),
        pops: async () => [{id:1,name:'POP',region:'region'}],
        start: async ip => starts.push(ip),
        cancel: async () => {},
    };
    axios.probeNodeCertificate = async opts => opts.address===a ? offline : trusted;
    const restart = () => {
        const ips = new NodeIpService(db,axios,dns);
        ips.lookupA=async()=>[resolved];
        return new AutomationsService(db,dpi,ips,dns,hooks);
    };
    const tick = async()=> {
        const run=restart();
        const errors=[];
        run.logger.warn=msg=>errors.push(msg);
        await run.tick();
        assert.deepEqual(errors,[]);
    };
    const latest=async()=>(await pg.query('SELECT * FROM node_automation_executions')).rows[0];
    const advance=async()=>{
        const {id:executionId,details}=await latest();
        assert.ok(Date.parse(details.at(-1).nextCheckAt)>Date.now()+590000);
        details.at(-1).nextCheckAt=new Date(Date.now()-1000).toISOString();
        await pg.query('UPDATE node_automation_executions SET details=$1::jsonb WHERE id=$2',
            [JSON.stringify(details),executionId]);
        await pg.exec("UPDATE node_ip_rotation_state SET dns_until=now()-interval '1 minute'");
    };
    await restart().create({
        name:'IPv4 failover',node_uuid:id,trigger_type:'ip_unavailable',duration_minutes:1,enabled:true,
        actions:[
            {type:'dpi_check',hosts:[domain],location:'russia',gate:{minUnavailableRegions:1,timeoutMinutes:10}},
            {type:'rotate_ip',when:'dpi_unavailable',updateCloudflare:true,rolling:{maxAttempts:2,waitMinutes:1}},
        ],
    });
    await tick();
    assert.deepEqual(starts,[]);
    await pg.exec("UPDATE node_automation_rules SET pending_since=now()-interval '2 minutes'");
    await tick();
    assert.deepEqual(starts,[a]);
    await tick();
    assert.equal(record.content,b);
    await advance();
    await tick(); // The resolver still returns a.
    assert.deepEqual(starts,[a]);
    resolved=b;
    await tick();
    assert.deepEqual(starts,[a,b]);
    await tick();
    assert.equal(record.content,c);
    await advance();
    resolved=c;
    await tick();
    await tick();
    assert.deepEqual(starts,[a,b,c]);
    assert.equal((await latest()).status,'completed');
    assert.equal(await address(domain),'vpn.example');
    assert.ok((await entry(c)).is_active);
});

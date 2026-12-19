const assert = require('node:assert/strict');
const { test, before, beforeEach, after } = require('node:test');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { PGlite } = require('@electric-sql/pglite');
const { Prisma } = require('@prisma/client');
const { AutomationsService, validateAutomation } = require('../dist/src/modules/node-operations/automations.service');
const { evaluateDpiRegions } = require('../dist/src/modules/node-operations/automation-dpi-evaluator');

const NODE = '11111111-1111-4111-8111-111111111111', OTHER = '22222222-2222-4222-8222-222222222222';
const HOST = '33333333-3333-4333-8333-333333333333', SECOND = '44444444-4444-4444-8444-444444444444';
const IP = ['192.0.2.1', '192.0.2.2', '192.0.2.3'];
const gate = {type:'dpi_check',hosts:[HOST],location:'russia',gate:{minUnavailableRegions:1,timeoutMinutes:10}};
const rotate = {type:'rotate_ip',when:'dpi_unavailable',updateCloudflare:true,rolling:{maxAttempts:2,waitMinutes:1}};
const base = {name:'Test',node_uuid:NODE,enabled:true,duration_minutes:1,cooldown_minutes:5,interval_minutes:5,
    trigger_type:'interval',actions:[gate,rotate]};
let pg;
const maxCost = process.env.DPICHECKER_AUTOMATION_MAX_COST_USD;
before(async () => {
    process.env.DPICHECKER_AUTOMATION_MAX_COST_USD='1';
    pg=new PGlite();
    await pg.exec(`
        CREATE TABLE nodes(uuid uuid PRIMARY KEY,name text,address text,port integer,proxy_url text,backup_proxy_url text,is_disabled boolean DEFAULT false);
        CREATE TABLE users(uuid uuid PRIMARY KEY);
        CREATE TABLE hosts(uuid uuid PRIMARY KEY,remark text,is_hidden boolean DEFAULT false);
        CREATE TABLE hosts_to_nodes(host_uuid uuid,node_uuid uuid);
        INSERT INTO nodes(uuid,name) VALUES ('${NODE}','Node 1'),('${OTHER}','Node 2');
        INSERT INTO hosts(uuid,remark) VALUES ('${HOST}','Primary'),('${SECOND}','Spare');
        INSERT INTO hosts_to_nodes VALUES ('${HOST}','${NODE}'),('${SECOND}','${OTHER}');`);
    for (const migration of ['20261119220000_node_metric_history','20261120180000_dpi_ip_automations',
        '20261122222000_automation_workflows','20261123010000_automation_online_comparison',
        '20261125020000_automation_node_recovered','20261210010000_node_ip_certificate_probe',
        '20261219020000_automation_ip_rotation']) {
        await pg.exec(readFileSync(join(__dirname,'../prisma/migrations',migration,'migration.sql'),'utf8'));
    }
});
beforeEach(async()=>{
    await pg.exec('TRUNCATE node_automation_rules,node_automation_executions,node_metric_samples,node_ip_pool; UPDATE hosts SET is_hidden=false');
});
after(async()=>{
    if (maxCost===undefined) delete process.env.DPICHECKER_AUTOMATION_MAX_COST_USD;
    else process.env.DPICHECKER_AUTOMATION_MAX_COST_USD=maxCost;
    await pg.close();
});
const dbAdapter = (client) => {
    const raw = async(first,values) => {
        const sql = Array.isArray(first) ? Prisma.sql(first,...values) : first;
        return client.query(sql.text,sql.values);
    };
    return {
        nodes:{findUnique:async({where})=>(await client.query('SELECT * FROM nodes WHERE uuid=$1',[where.uuid])).rows[0]},
        $queryRaw:async(first,...values)=>(await raw(first,values)).rows,
        $executeRaw:async(first,...values)=>(await raw(first,values)).affectedRows,
        $transaction:cb=>client.transaction(tx=>cb(dbAdapter(tx))),
    };
};
function fixture() {
    const state={active:0,reachable:false,dns:true,ttl:3,cost:0.2,connections:[false,false,true],
        starts:[],prepared:[],cancelled:[],rotations:[],warnings:[]};
    const ips={
        activeHealth:async()=>({ip:IP[state.active],reachable:state.reachable,reason:'checked'}),
        previewRotation:async()=>({previousIp:IP[state.active],spareCount:2}),
        checkPropagation:async()=>({ready:state.dns,reason:'DNS'}),
        rotateNext:async(node,source,opts)=>{
            assert.equal(node,NODE);
            assert.equal(source,'automation');
            if (opts.expectedIp && opts.expectedIp!==IP[state.active]) throw new Error('Stale IP');
            state.rotations.push(opts);
            return {response:{success:true,previousIp:IP[state.active++],newIp:IP[state.active],hostsUpdated:1,
                dnsUpdated:1,dnsError:state.dnsError,waitUntil:new Date(Date.now()+state.ttl*60000)}};
        },
    };
    const dpi={
        prepare:async input=>{ state.prepared.push(input); return {response:{id:String(state.prepared.length),estimate:{estimated_cost:state.cost}}}; },
        one:async id=>({response:{status:state.jobStatus ?? 'completed',pop_ids:[10],results:[{pop_id:10,connected:state.connections[Number(id)-1]}]}}),
        pops:async()=>[{id:10,region:'Region 1',name:'test'}],
        start:async(id,cost)=>state.starts.push({id,cost}),
        cancel:async id=>state.cancelled.push(id),
    };
    const restart=()=>{
        const service=new AutomationsService(dbAdapter(pg),dpi,ips,{}, {destinations:()=>[]});
        service.logger.warn=msg=>state.warnings.push(msg);
        return service;
    };
    const service=restart();
    const row=async(table='node_automation_executions')=>(await pg.query('SELECT * FROM '+table)).rows[0];
    const current=()=>row('node_automation_rules');
    async function run(input={}) {
        await service.create({...base,...input});
        await pg.exec("UPDATE node_automation_rules SET created_at=now()-interval '10 minutes',updated_at=now()-interval '10 minutes'");
        await tick();
    }
    async function tick(){
        await restart().tick();
        assert.deepEqual(state.warnings,[]);
    }
    async function due(){
        const {id,details}=await row();
        assert.ok(details.at(-1).nextCheckAt);
        details.at(-1).nextCheckAt=new Date(Date.now()-1000).toISOString();
        await pg.query('UPDATE node_automation_executions SET details=$1::jsonb WHERE id=$2',[JSON.stringify(details),id]);
    }
    return {service,state,run,row,current,due,tick};
}
async function sample(minutes,available,online=0) {
    await pg.query(`INSERT INTO node_metric_samples VALUES ($1,date_trunc('minute',now())-$2::int*interval '1 minute',$3::jsonb)`,
        [NODE,minutes,JSON.stringify({available,online})]);
}

test('online compare accepts actual 100 percent samples, requires distinct confirmation, obeys cooldown', async()=>{
    const f=fixture();
    await sample(1,100,10);
    await f.run({trigger_type:'online_value',online_operator:'eq',online_value:10,actions:[{type:'hide_hosts',hosts:[HOST]}]});
    assert.ok((await f.current()).pending_since);
    await f.tick();
    assert.equal(await f.row(),undefined);
    await sample(0,100,10);
    await f.tick();
    assert.equal((await f.row()).status,'completed');
    assert.equal((await pg.query('SELECT is_hidden FROM hosts WHERE uuid=$1',[HOST])).rows[0].is_hidden,true);
    await f.tick();
    assert.equal((await pg.query('SELECT * FROM node_automation_executions')).rows.length,1);
});
test('a gap cannot count as a sustained outage',async()=>{
    const f=fixture();
    await sample(2,0);
    await f.run({trigger_type:'node_offline',actions:[{type:'hide_hosts',hosts:[HOST]}]});
    await sample(0,0);
    await f.tick();
    assert.equal(await f.row(),undefined);
    assert.equal((await f.current()).pending_since,null);
});
test('recovery between scheduler ticks is consumed only once',async()=>{
    const f=fixture();
    await sample(2,0);
    await sample(1,100);
    await sample(0,100);
    await f.run({trigger_type:'node_recovered',actions:[{type:'show_hosts',hosts:[HOST]}]});
    await f.tick();
    assert.equal((await f.row()).status,'completed');
    assert.equal((await pg.query('SELECT * FROM node_automation_executions')).rows.length,1);
});
test('multi-node preview and writes partition hosts by ownership without dropping unassigned nodes',async()=>{
    const f=fixture();
    const input={...base,node_uuids:[NODE,OTHER],actions:[{type:'hide_hosts',hosts:[HOST,SECOND]}]};
    const preview=(await f.service.preview(input)).response;
    assert.equal(preview.valid,true);
    assert.match(preview.actions[0].target,/Node 1.*Primary/);
    assert.match(preview.actions[1].target,/Node 2.*Spare/);
    await assert.rejects(f.service.create({...input,actions:[{type:'hide_hosts',hosts:[HOST]}]}),/Node 2/);
    assert.equal(await f.current(),undefined);
    await f.service.create(input);
    const rules=(await pg.query('SELECT * FROM node_automation_rules ORDER BY node_uuid')).rows;
    assert.deepEqual(rules.map(item=>item.actions[0].hosts),[[HOST],[SECOND]]);
});
test('ip_unavailable never triggers on missing proof and restarts confirmation on a different IP',async()=>{
    const f=fixture();
    f.state.reachable=null;
    await f.run({trigger_type:'ip_unavailable',actions:[{type:'rotate_ip'}]});
    assert.equal((await f.current()).pending_since,null);
    f.state.reachable=false;
    await f.tick();
    assert.equal((await f.current()).pending_ip,IP[0]);
    await pg.exec("UPDATE node_automation_rules SET pending_since=now()-interval '70 seconds'");
    f.state.active=1;
    await f.tick();
    assert.equal((await f.current()).pending_ip,IP[1]);
    assert.equal(await f.row(),undefined);
    await pg.exec("UPDATE node_automation_rules SET pending_since=now()-interval '70 seconds'");
    await f.tick();
    assert.equal((await f.row()).status,'completed');
    assert.equal(f.state.rotations[0].expectedIp,IP[1]);
});

test('rolling failover survives restarts, DNS delay and paid rechecks, and excludes old addresses',async()=>{
    const f=fixture();
    await f.run();
    assert.equal((await f.row()).status,'waiting_dpi');
    assert.equal(f.state.prepared[0].node_uuid,NODE);
    await f.tick();
    const waiting=await f.row();
    assert.equal(waiting.status,'waiting_dpi');
    assert.ok(Date.parse(waiting.details.at(-1).nextCheckAt)>=Date.now()+150000);
    assert.deepEqual(f.state.rotations[0].dpiHosts,[HOST]);
    assert.deepEqual(f.state.rotations[0].excludeIps,[]);
    await f.tick();
    assert.equal(f.state.prepared.length,1);
    f.state.dns=false;
    await f.due();
    await f.tick();
    assert.equal(f.state.prepared.length,1);
    f.state.dns=true;
    await f.tick();
    assert.equal(f.state.prepared.length,2);
    await f.tick();
    assert.equal(f.state.rotations.length,2);
    assert.deepEqual(f.state.rotations[1].excludeIps,[IP[0]]);
    assert.equal(f.state.rotations[1].expectedIp,IP[1]);
    await f.due();
    await f.tick();
    await f.tick();
    const result=await f.row();
    assert.equal(result.status,'completed');
    assert.deepEqual(result.details.filter(d=>d.rotation).map(d=>d.rotation.newIp),IP.slice(1));
    assert.deepEqual(result.details.filter(d=>d.outcome).map(d=>d.outcome),['unavailable','unavailable','available']);
    assert.equal(f.state.starts.length,3);
    assert.equal((await f.current()).active_execution_id,null);
});
test('unknown DPI does not attempt another IP',async()=>{
    const f=fixture();
    f.state.connections=[false,null];
    await f.run(); await f.tick(); await f.due(); await f.tick(); await f.tick();
    assert.equal(f.state.rotations.length,1);
    assert.equal((await f.row()).status,'partial_failure');
    assert.equal((await f.current()).active_execution_id,null);
});
test('manual address change while DPI is pending makes the verdict inapplicable',async()=>{
    const f=fixture();
    await f.run();
    f.state.active=1;
    await f.tick();
    assert.equal(f.state.rotations.length,0);
    assert.match((await f.row()).details.at(-1).message,/Stale IP/);
    assert.equal((await f.current()).active_execution_id,null);
});
test('a Cloudflare error retains the completed rotation details but cancels further actions',async()=>{
    const f=fixture();
    f.state.dnsError='DNS update failed';
    await f.run(); await f.tick();
    assert.equal((await f.row()).status,'partial_failure');
    assert.deepEqual((await f.row()).details.at(-1).rotation,{previousIp:IP[0],newIp:IP[1]});
    assert.equal((await f.current()).active_execution_id,null);
    assert.equal(f.state.starts.length,1);
});
test('limit on attempts still allows the final check without changing another IP',async()=>{
    const f=fixture();
    await f.run({actions:[gate,{...rotate,rolling:{maxAttempts:1,waitMinutes:2}}]});
    await f.tick(); await f.due(); await f.tick(); await f.tick();
    assert.equal(f.state.rotations.length,1);
    assert.equal(f.state.starts.length,2);
    assert.equal((await f.row()).status,'partial_failure');
    assert.match((await f.row()).details.at(-1).message,/Лимит смен IP/);
});
test('no paid checks beyond total budget even after restart and tariff change',async()=>{
    const f=fixture();
    f.state.cost=0.4;
    await f.run(); await f.tick();
    f.state.cost=0.7;
    await f.due();
    await f.tick();
    assert.equal((await f.row()).status,'partial_failure');
    assert.deepEqual(f.state.cancelled,['2']);
    assert.deepEqual(f.state.starts,[{id:'1',cost:0.4}]);
    assert.equal(f.state.rotations.length,1);
});
test('disabling a rule cancels pending automatic failover and releases its lease',async()=>{
    const f=fixture();
    await f.run();
    const rule=await f.current();
    await f.service.setEnabled(rule.id,false);
    await f.service.tick();
    assert.equal((await f.row()).status,'failed');
    assert.equal((await f.current()).active_execution_id,null);
    assert.equal(f.state.rotations.length,0);
});
test('rolling rotation requires a gate and bounded parameters',()=>{
    for (const rolling of [null,{maxAttempts:0,waitMinutes:1},{maxAttempts:11,waitMinutes:1},{maxAttempts:1,waitMinutes:1441}])
        assert.throws(()=>validateAutomation({...base,actions:[gate,{...rotate,rolling}]}),/1–10/);
    assert.throws(()=>validateAutomation({...base,actions:[{...rotate,when:'always'}]}),/Повторная смена/);
});

test('IP outage starts paid DPI only after confirmation and only a negative result changes the IP', async()=>{
    const f=fixture();
    f.state.connections=[true,false];
    await f.run({trigger_type:'ip_unavailable'});
    assert.equal(f.state.starts.length,0);
    await pg.exec("UPDATE node_automation_rules SET pending_since=now()-interval '65 seconds'");
    await f.tick();
    assert.equal(f.state.starts.length,1);
    assert.equal(f.state.rotations.length,0);
    await f.tick();
    assert.equal((await f.row()).status,'completed');
    assert.equal(f.state.rotations.length,0);
    await pg.exec("UPDATE node_automation_rules SET last_run_at=now()-interval '6 minutes'");
    await f.tick();
    await pg.exec("UPDATE node_automation_rules SET pending_since=now()-interval '65 seconds'");
    await f.tick(); await f.tick();
    assert.equal(f.state.starts.length,2);
    assert.equal(f.state.rotations.length,1);
    assert.equal(f.state.rotations[0].expectedIp,IP[0]);
});
test('long waits do not bypass the cooldown or trigger a new round immediately',async()=>{
    const f=fixture();
    f.state.connections=[false,false];
    await f.run({actions:[gate,{...rotate,rolling:{maxAttempts:1,waitMinutes:2}}]});
    await f.tick(); await f.due(); await f.tick();
    await pg.exec("UPDATE node_automation_rules SET last_run_at=now()-interval '1 hour'");
    await f.tick(); await f.tick();
    const row=await f.current();
    assert.equal(row.active_execution_id,null);
    assert.equal(f.state.starts.length,2);
    assert.equal((await pg.query('SELECT * FROM node_automation_executions')).rows.length,1);
});
test('DNS propagation timeout cancels the rolling cycle with no new charge',async()=>{
    const f=fixture();
    await f.run(); await f.tick();
    f.state.dns=false;
    const {id,details}=await f.row();
    details.at(-1).nextCheckAt=new Date(Date.now()-16*60000).toISOString();
    await pg.query('UPDATE node_automation_executions SET details=$1::jsonb WHERE id=$2',[JSON.stringify(details),id]);
    await f.service.tick();
    assert.equal((await f.row()).status,'partial_failure');
    assert.equal((await f.current()).active_execution_id,null);
    assert.equal(f.state.starts.length,1);
    assert.equal(f.state.rotations.length,1);
});
test('two rules on the same node cannot trigger two rotations during one tick',async()=>{
    const f=fixture();
    const rule={...base,actions:[{type:'rotate_ip'}]};
    await f.service.create(rule);
    await f.run(rule);
    assert.equal(f.state.rotations.length,1);
});
test('bound independent probes while serializing rules on the same node',async()=>{
    const f=fixture();
    const jobs=Array.from({length:50},(_,i)=>({node_uuid:String(i%25)}));
    const active=new Set(); let max=0, processed=0;
    await f.service.byNode(jobs,async({node_uuid:id})=>{
        assert.equal(active.has(id),false);
        active.add(id);
        max=Math.max(max,active.size);
        await new Promise(resolve=>setImmediate(resolve));
        active.delete(id);
        processed++;
    });
    assert.equal(processed,50);
    assert.ok(max>1 && max<=6);
});
test('DPI rejects incomplete evidence, duplicated entries and duplicate geographic regions',()=>{
    const point={location:'russia',status:'completed',pop_ids:[10],popRegions:{10:'Region 1'},
        popNames:{10:'Example'},results:[{pop_id:10,connected:false}],hostCount:1};
    assert.equal(evaluateDpiRegions([point,{...point,location:'china',status:'failed'}],1).outcome,'unknown');
    assert.equal(evaluateDpiRegions([point,{...point,location:'russia_mobile'}],2).unavailableRegions,1);
    assert.equal(evaluateDpiRegions([{...point,results:[...point.results,...point.results]}],1).outcome,'unknown');
    assert.equal(evaluateDpiRegions([{...point,results:[{pop_id:999,pop_name:'Example',connected:false}]}],1).outcome,'unknown');
});

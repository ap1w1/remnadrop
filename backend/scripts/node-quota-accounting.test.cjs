const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {PGlite}=require('@electric-sql/pglite');
const {SquadQuotasService}=require('../dist/src/modules/squad-quotas/squad-quotas.service');
const {QuotaTemplatesService}=require('../dist/src/modules/squad-quotas/quota-templates.service');
const {RecordUserUsageQueueProcessor}=require('../dist/src/queue/_nodes/processors/record-user-usage.processor');
const {UpdateUsersUsageQueueProcessor}=require('../dist/src/queue/_users/processors/update-users-usage.processor');
const {USERS_JOB_NAMES}=require('../dist/src/queue/_users/constants/users-job-name.constant');

const user='11111111-1111-4111-8111-111111111111';
const node='22222222-2222-4222-8222-222222222222';
const node2='33333333-3333-4333-8333-333333333333';
const node3='44444444-4444-4444-8444-444444444444';
const inbound='55555555-5555-4555-8555-555555555555';
const inbound2='66666666-6666-4666-8666-666666666666';
const fields=new Set(['used_bytes','limit_bytes','tId']);

async function fixture(t) {
    const pg=new PGlite();
    t.after(()=>pg.close());
    await pg.exec(`
        CREATE TABLE users(uuid uuid PRIMARY KEY,t_id bigint UNIQUE NOT NULL);
        CREATE TABLE nodes(uuid uuid PRIMARY KEY,name text NOT NULL,active_config_profile_uuid uuid);
        CREATE TABLE config_profile_inbounds(uuid uuid PRIMARY KEY,tag text NOT NULL,profile_uuid uuid NOT NULL);
        CREATE TABLE config_profile_inbounds_to_nodes(config_profile_inbound_uuid uuid,node_uuid uuid,PRIMARY KEY(config_profile_inbound_uuid,node_uuid));
        CREATE TABLE user_traffic(t_id bigint PRIMARY KEY,used_traffic_bytes bigint DEFAULT 0,lifetime_used_traffic_bytes bigint DEFAULT 0,online_at timestamptz,first_connected_at timestamptz,last_connected_node_uuid uuid);
        CREATE TABLE quota_usage_receipts(event_id text PRIMARY KEY);
        CREATE TABLE user_node_quota_preferences(user_uuid uuid PRIMARY KEY,period_days integer,reset_at timestamptz,threshold_percent integer DEFAULT 80,threshold_percents integer[] NOT NULL DEFAULT ARRAY[80],updated_at timestamptz DEFAULT now());
        CREATE TABLE user_node_quota_groups(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_uuid uuid NOT NULL REFERENCES users(uuid) ON DELETE CASCADE,name text NOT NULL,limit_bytes bigint NOT NULL,used_bytes bigint NOT NULL DEFAULT 0,blocked boolean NOT NULL DEFAULT false,threshold_percent integer NOT NULL DEFAULT 80,threshold_sent boolean NOT NULL DEFAULT false,sent_threshold_percents integer[] NOT NULL DEFAULT '{}',period_days integer,reset_at timestamptz,updated_at timestamptz DEFAULT now());
        CREATE TABLE user_node_quotas(user_uuid uuid NOT NULL,node_uuid uuid NOT NULL,group_uuid uuid,limit_bytes bigint,used_bytes bigint NOT NULL DEFAULT 0,blocked boolean NOT NULL DEFAULT false,period_days integer,reset_at timestamptz,updated_at timestamptz DEFAULT now(),threshold_percent integer NOT NULL DEFAULT 80,threshold_sent boolean NOT NULL DEFAULT false,sent_threshold_percents integer[] NOT NULL DEFAULT '{}',PRIMARY KEY(user_uuid,node_uuid));
        CREATE TABLE node_quota_events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),user_uuid uuid,node_uuid uuid,group_uuid uuid,group_name text,node_uuids uuid[] NOT NULL DEFAULT '{}',event text,used_bytes bigint,limit_bytes bigint,threshold_percent integer);
        CREATE TABLE quota_sync(user_uuid uuid PRIMARY KEY,revision bigint NOT NULL DEFAULT 1,updated_at timestamptz DEFAULT now());
    `);
    await pg.exec(readFileSync(join(__dirname,'../prisma/migrations/20261216000000_inbound_quota_groups/migration.sql'),'utf8'));
    await pg.exec(readFileSync(join(__dirname,'../prisma/migrations/20261216010000_quota_template_changes/migration.sql'),'utf8'));
    await pg.query('INSERT INTO users VALUES($1,123)',[user]);
    await pg.exec('INSERT INTO user_traffic(t_id) VALUES(123)');
    for(const [id,name] of [[node,'One'],[node2,'Two'],[node3,'Three']])await pg.query('INSERT INTO nodes(uuid,name) VALUES($1,$2)',[id,name]);
    const stats={queries:0};
    const adapter=connection=>{
        const raw=async(first,values)=>{
            stats.queries++;
            const prepared=!Array.isArray(first);
            const text=prepared?first.text:first.reduce((s,part,i)=>s+part+(i<values.length?`$${i+1}`:''),'');
            const args=prepared?first.values:values;
            const result=await connection.query(text,args.map(x=>typeof x==='bigint'?x.toString():x));
            return {...result,rows:result.rows.map(row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,fields.has(k)&&v!==null?BigInt(v):v])))};
        };
        return {
            $queryRaw:async(first,...values)=>(await raw(first,values)).rows,
            $executeRaw:async(first,...values)=>(await raw(first,values)).affectedRows,
            $transaction:callback=>connection.transaction(tx=>callback(adapter(tx))),
            users:{findUnique:async({where})=>(await connection.query('SELECT uuid,t_id AS "tId" FROM users WHERE uuid=$1',[where.uuid])).rows[0]??null},
            nodes:{findUnique:async({where})=>(await connection.query('SELECT uuid,name FROM nodes WHERE uuid=$1',[where.uuid])).rows[0]??null},
        };
    };
    const db=adapter(pg);
    const service=new SquadQuotasService(db);
    const globalBytes=async()=>BigInt((await pg.query('SELECT used_traffic_bytes FROM user_traffic WHERE t_id=123')).rows[0].used_traffic_bytes);
    return {pg,db,service,stats,globalBytes};
}

async function inboundFixture(t){
    const base=await fixture(t);
    const {pg}=base;
    const profile='77777777-7777-4777-8777-777777777777';
    await pg.query("INSERT INTO config_profile_inbounds VALUES ($1,'First',$3),($2,'Second',$3)",[inbound,inbound2,profile]);
    await pg.query('UPDATE nodes SET active_config_profile_uuid=$1',[profile]);
    await pg.query('INSERT INTO config_profile_inbounds_to_nodes SELECT i.uuid,n.uuid FROM config_profile_inbounds i CROSS JOIN nodes n WHERE n.uuid<>$1',[node3]);
    const alias=async (nodeId,inboundId=inbound)=>(await pg.query(
        'SELECT alias_id::text FROM user_inbound_quota_members WHERE node_uuid=$1 AND inbound_uuid=$2',[nodeId,inboundId],
    )).rows[0]?.alias_id;
    return {...base,alias};
}

async function poll(service,{multiplier='1000000000',ignore=0n,nodeUuid=node,id='poll',uplink=524288,downlink=1048576,users,db}={}) {
    const history=[];
    const jobs=[];
    const events=[];
    const updater=new UpdateUsersUsageQueueProcessor({fireUserEventBulk:async payload=>events.push(payload)},service);
    const pipeline={hincrby:(...args)=>history.push(args),expire:()=>{},exec:async()=>[]};
    const processor=new RecordUserUsageQueueProcessor({},
        {getUsersStats:async()=>({isOk:true,response:{response:{users:users??[{username:'123',uplink,downlink}]}}})},
        {getOrThrow:()=>ignore},
        {updateUserUsage:async data=>jobs.push({id,name:USERS_JOB_NAMES.UPDATE_USERS_USAGE,data})},
        {recordUserUsageDelayed:async()=>{}},
        {createPipeline:()=>pipeline,set:async()=>{}},db);
    await processor.process({data:{nodeUuid,nodeId:'1',consumptionMultiplier:multiplier,connectionOpts:{address:'node.example.invalid',port:2222}}});
    assert.equal(jobs.length,1,'the node sample must reach durable accounting');
    await updater.process(jobs[0]);
    return {jobs,updater,history,events};
}

test('polling merges regular and inbound counters once for billing and isolates scoped usage',async t=>{
    const {pg,db,service,globalBytes,alias}=await inboundFixture(t);
    const {id:first}=await service.configureGroup(user,null,'First',[node,node2],'50',null,80,inbound);
    const {id:second}=await service.configureGroup(user,null,'Second',[node],'100',null,80,inbound2);
    const {id:whole}=await service.configureGroup(user,null,'Whole',[node],'200');
    const a=await alias(node);
    const b=await alias(node,inbound2);
    const {history,updater,jobs}=await poll(service,{db,ignore:80n,multiplier:'500000000',users:[
        {username:'123',uplink:5,downlink:5},
        {username:'-'+a,uplink:20,downlink:30},
        {username:'-'+b,uplink:20,downlink:20},
        {username:'-'+await alias(node2),uplink:250,downlink:250},
    ]});
    await updater.process(jobs[0]);
    assert.equal(history.length,1);
    assert.deepEqual(history[0].slice(1),['123',100]);
    assert.equal(await globalBytes(),50n);
    const groups=await service.listGroups(user);
    assert.equal(groups.find(g=>g.id===first).used_bytes,'50');
    assert.equal(groups.find(g=>g.id===first).blocked,true);
    assert.equal(groups.find(g=>g.id===second).used_bytes,'40');
    assert.equal(groups.find(g=>g.id===whole).used_bytes,'100');
    assert.equal((await service.blockedNodes(user)).size,0);
    await service.remove(user,node);
    assert.deepEqual((await service.listGroups(user)).map(g=>g.id),[first,second]);
    await pg.query('DELETE FROM users WHERE uuid=$1',[user]);
    assert.equal((await pg.query('SELECT * FROM user_inbound_quota_members')).rows.length,0);
    assert.equal((await pg.query('SELECT * FROM user_inbound_quota_aliases WHERE user_id=123')).rows.length,3);
});

test('scheduled inbound resets preserve zero limits and skip future schedules',async t=>{
    const {pg,service,alias}=await inboundFixture(t);
    await assert.rejects(service.configureGroup(user,null,'Inactive',[node3],'10',null,80,inbound),{status:400});
    const {id}=await service.configureGroup(user,null,'Scoped',[node],'10',7,80,inbound);
    await service.record('scoped',[{u:'123',n:node,b:'12',inboundAliasId:await alias(node)}]);
    await service.resetGroup(user,id,true);
    assert.equal((await service.listGroups(user))[0].blocked,true);
    await pg.query("UPDATE user_node_quota_groups SET reset_at=now()-interval '1 day' WHERE id=$1",[id]);
    await service.resetGroup(user,id,true);
    assert.equal((await service.listGroups(user))[0].blocked,false);
    await service.configureGroup(user,id,'Scoped',[node],'0');
    await service.setPolicy(user,30,75);
    await pg.query("UPDATE user_node_quota_preferences SET reset_at=now()-interval '1 day' WHERE user_uuid=$1",[user]);
    await service.resetAll(user,true);
    assert.equal((await service.listGroups(user))[0].blocked,true);
    assert.equal((await service.resetAll(user,true)).resetCount,0);
    const resets=await pg.query("SELECT inbound_tag FROM node_quota_events WHERE group_uuid=$1 AND event='LOCATION_TRAFFIC_RESET'",[id]);
    assert.deepEqual(resets.rows,[{inbound_tag:'First'},{inbound_tag:'First'}]);
    await pg.query('DELETE FROM config_profile_inbounds WHERE uuid=$1',[inbound]);
    assert.equal((await service.listGroups(user)).length,0);
});

test('template assignments follow the shared reset schedule and emit one reset per allowance',async t=>{
    const {pg,db,service,alias}=await inboundFixture(t);
    const templates=new QuotaTemplatesService(db);
    const {id}=await templates.create({name:'Multi',targets:[{nodeUuid:node,inboundUuid:inbound},{nodeUuid:node,inboundUuid:inbound2}]});
    const policy=await service.setPolicy(user,14,60);
    await service.assignTemplate(user,id,'100');
    const [group]=await service.listGroups(user);
    assert.equal(group.period_days,14);
    assert.equal(group.threshold_percent,60);
    assert.deepEqual(group.reset_at,policy.resetAt);
    await service.record('shared',[{u:'123',n:node,b:'110',inboundAliasId:await alias(node)}]);
    assert.equal((await service.listGroups(user))[0].blocked,true);
    await pg.query("UPDATE user_node_quota_preferences SET reset_at=now()-interval '1 day' WHERE user_uuid=$1",[user]);
    await service.resetAll(user,true);
    const [reset]=await service.listGroups(user);
    assert.equal(reset.blocked,false);
    assert.equal(reset.used_bytes,'0');
    assert.equal(reset.reset_at>new Date(),true);
    const events=await pg.query("SELECT template_uuid FROM node_quota_events WHERE event='LOCATION_TRAFFIC_RESET'");
    assert.deepEqual(events.rows,[{template_uuid:id}]);
});

const retainedPair={nodeUuid:node,inboundUuid:inbound};
const retiredPair={nodeUuid:node2,inboundUuid:inbound};
const addedPair={nodeUuid:node2,inboundUuid:inbound2};
const otherUser='88888888-8888-4888-8888-888888888888';

test('editing a migrated template retains historical traffic, warning state, reset date and live counters',async t=>{
    const {pg,db,service,alias}=await inboundFixture(t);
    const templates=new QuotaTemplatesService(db);
    const {id}=await templates.create({name:'Shared',targets:[retainedPair,retiredPair]});
    const {id:legacy}=await service.configureGroup(user,null,'Legacy',[node,node2],'1000',9,60);
    await service.record('legacy-period',[{u:'123',n:node,b:'450'},{u:'123',n:node2,b:'210'}]);
    await templates.migrate(id,(await templates.preview(id)).previewToken);
    const retained=await alias(node);
    const retired=await alias(node2);
    await service.record('before-change',[
        {u:'123',n:node,b:'50',inboundAliasId:retained},
        {u:'123',n:node2,b:'70',inboundAliasId:retired},
    ]);
    const change={name:'Shared',targets:[retainedPair,addedPair]};
    const preview=await templates.previewChanges(id,change);
    assert.deepEqual(preview.addedTargets,[addedPair]);
    assert.deepEqual(preview.removedTargets,[retiredPair]);
    // Usage arriving after preview is part of the same allowance.
    await service.record('during-preview',[{u:'123',n:node,b:'5',inboundAliasId:retained}]);
    const state=async()=>(await pg.query(`SELECT id,user_uuid,template_uuid,limit_bytes::text,used_bytes::text,
        blocked,period_days,reset_at::text,threshold_percent,threshold_sent,sent_threshold_percents
        FROM user_node_quota_groups WHERE id=$1`,[legacy])).rows[0];
    const before=await state();
    assert.equal(before.used_bytes,'785');
    assert.equal(before.limit_bytes,'1000');
    assert.equal(before.period_days,9);
    assert.ok(before.reset_at);
    assert.deepEqual(before.sent_threshold_percents,[60]);
    const result=await templates.update(id,{...change,previewToken:preview.previewToken});
    assert.equal(result.queuedCount,1);
    assert.deepEqual(await state(),before);
    assert.equal(await alias(node),retained);
    assert.equal(await alias(node2),undefined);
    const added=await alias(node2,inbound2);
    assert.ok(added&&added!==retired);
    assert.deepEqual((await pg.query(`SELECT used_bytes::text FROM user_inbound_quota_members
        WHERE group_uuid=$1 ORDER BY node_uuid`,[legacy])).rows,[{used_bytes:'55'},{used_bytes:'0'}]);
    await service.record('after-change',[
        {u:'123',n:node2,b:'900',inboundAliasId:retired},
        {u:'123',n:node,b:'114',inboundAliasId:retained},
        {u:'123',n:node2,b:'101',inboundAliasId:added},
    ]);
    assert.equal((await state()).used_bytes,'1000');
    assert.equal((await state()).blocked,true);
    const events=await pg.query('SELECT event FROM node_quota_events WHERE group_uuid=$1 ORDER BY event',[legacy]);
    assert.deepEqual(events.rows.map(e=>e.event),['LOCATION_TRAFFIC_EXHAUSTED','LOCATION_TRAFFIC_THRESHOLD']);
    await pg.query('INSERT INTO users VALUES ($1,124)',[otherUser]);
    await service.assignTemplate(otherUser,id,'3000');
    const [fresh]=await service.listGroups(otherUser);
    assert.deepEqual(fresh.targets,[retainedPair,addedPair]);
    assert.equal(fresh.used_bytes,'0');
    assert.equal(fresh.blocked,false);
});

test('template edits reject missing, inapplicable and stale confirmations and roll back every assignment on a conflict',async t=>{
    const {pg,db,service}=await inboundFixture(t);
    const templates=new QuotaTemplatesService(db);
    const {id}=await templates.create({name:'Original',targets:[retainedPair,retiredPair]});
    await service.assignTemplate(user,id,'0');
    const change={name:'Edited',targets:[retainedPair,addedPair]};
    const snapshot=async()=>(await pg.query(`SELECT
        (SELECT jsonb_agg(t ORDER BY id) FROM quota_templates t) AS templates,
        (SELECT jsonb_agg(t ORDER BY node_uuid,inbound_uuid) FROM quota_template_targets t) AS targets,
        (SELECT jsonb_agg(g ORDER BY id) FROM user_node_quota_groups g) AS groups,
        (SELECT jsonb_agg(m ORDER BY alias_id) FROM user_inbound_quota_members m) AS members,
        (SELECT jsonb_agg(a ORDER BY alias_id) FROM user_inbound_quota_aliases a) AS aliases,
        (SELECT jsonb_agg(s ORDER BY user_uuid) FROM quota_sync s) AS sync`)).rows[0];
    const before=await snapshot();
    await assert.rejects(templates.update(id,change),{status:400});
    const stale=await templates.previewChanges(id,change);
    await assert.rejects(templates.update(id,{...change,targets:[addedPair],previewToken:stale.previewToken}),{status:409});
    assert.deepEqual(await snapshot(),before);
    await pg.query('INSERT INTO users VALUES ($1,124)',[otherUser]);
    await service.assignTemplate(otherUser,id,'100');
    await assert.rejects(templates.update(id,{...change,previewToken:stale.previewToken}),{status:409});
    // A name collision is discovered after membership and queue changes. All of
    // those writes, including the alias history, must roll back together.
    await templates.create({name:'Taken',targets:[addedPair]});
    const conflictingName={...change,name:'Taken'};
    const namePreview=await templates.previewChanges(id,conflictingName);
    const beforeRename=await snapshot();
    await assert.rejects(templates.update(id,{...conflictingName,previewToken:namePreview.previewToken}),{status:409});
    assert.deepEqual(await snapshot(),beforeRename);
    await service.configureGroup(otherUser,null,'Conflict',[node2],'200',null,80,inbound2);
    const withConflict=await snapshot();
    const preview=await templates.previewChanges(id,change);
    assert.equal(preview.assignedCount,2);
    assert.equal(preview.blockedCount,1);
    assert.equal(preview.conflictCount,1);
    await assert.rejects(templates.update(id,{...change,previewToken:preview.previewToken}),{status:409});
    assert.deepEqual(await snapshot(),withConflict);
});

test('moving an exhausted pair leaves another inbound and the whole-node allowance independent',async t=>{
    const {pg,db,service,alias}=await inboundFixture(t);
    const templates=new QuotaTemplatesService(db);
    const {id:first}=await templates.create({name:'Main',targets:[retainedPair,retiredPair]});
    const {id:second}=await templates.create({name:'Sibling',targets:[{nodeUuid:node,inboundUuid:inbound2}]});
    const {id:main}=await service.assignTemplate(user,first,'10');
    const {id:sibling}=await service.assignTemplate(user,second,'60');
    const {id:whole}=await service.configureGroup(user,null,'Whole',[node],'70');
    const old=await alias(node);
    const other=await alias(node,inbound2);
    const group=async id=>(await service.listGroups(user)).find(g=>g.id===id);
    await service.record('coexisting',[
        {u:'123',n:node,b:'10',inboundAliasId:old},
        {u:'123',n:node,b:'40',inboundAliasId:other},
    ]);
    const beforeSibling=await group(sibling);
    const beforeWhole=await group(whole);
    assert.equal(beforeWhole.used_bytes,'50');
    assert.equal(beforeSibling.used_bytes,'40');
    assert.equal((await group(main)).blocked,true);
    await pg.query('DELETE FROM quota_sync WHERE user_uuid=$1',[user]);
    const change={name:'Main',targets:[retiredPair,addedPair]};
    const plan=await templates.previewChanges(first,change);
    assert.equal(plan.conflictCount,0);
    assert.equal(plan.blockedCount,1);
    await templates.update(first,{...change,previewToken:plan.previewToken});
    assert.deepEqual((await pg.query('SELECT target_nodes,priority FROM quota_sync WHERE user_uuid=$1',[user])).rows,
        [{target_nodes:[node,node2],priority:1}]);
    assert.equal(await alias(node),undefined);
    assert.equal(await alias(node,inbound2),other);
    assert.deepEqual(await group(sibling),beforeSibling);
    assert.deepEqual(await group(whole),beforeWhole);
    assert.equal((await group(main)).blocked,true);
    assert.equal((await service.blockedNodes(user)).size,0);
    await service.record('late-and-current',[
        {u:'123',n:node,b:'10',inboundAliasId:old},
        {u:'123',n:node,b:'10',inboundAliasId:other},
    ]);
    assert.equal((await group(main)).used_bytes,'10');
    assert.equal((await group(sibling)).used_bytes,'50');
    assert.equal((await group(sibling)).blocked,false);
    assert.equal((await group(whole)).used_bytes,'70');
    assert.deepEqual(await service.blockedNodes(user),new Set([node]));
});

test('moving an inbound queues the old and new nodes and reverting it does not revive an old confirmation',async t=>{
    const {pg,db,service,alias}=await inboundFixture(t);
    const templates=new QuotaTemplatesService(db);
    const old={name:'Move',targets:[retainedPair]};
    const next={name:'Move',targets:[retiredPair]};
    const {id}=await templates.create(old);
    await service.assignTemplate(user,id,'100');
    const initial=await alias(node);
    await pg.query('DELETE FROM quota_sync WHERE user_uuid=$1',[user]);
    const preview=await templates.previewChanges(id,next);
    const confirmed={...next,previewToken:preview.previewToken};
    await templates.update(id,confirmed);
    const [queued]=(await pg.query('SELECT target_nodes,priority FROM quota_sync WHERE user_uuid=$1',[user])).rows;
    assert.deepEqual(queued,{target_nodes:[node,node2],priority:2});
    await assert.rejects(templates.update(id,confirmed),{status:409});
    await templates.update(id,{...old,previewToken:(await templates.previewChanges(id,old)).previewToken});
    assert.ok(await alias(node));
    assert.notEqual(await alias(node),initial);
    await assert.rejects(templates.update(id,confirmed),{status:409});
    assert.deepEqual((await service.listGroups(user))[0].targets,old.targets);
});

test('a template edit updates all 501 assignees and merges partial syncs without narrowing full syncs',async t=>{
    const {pg,db,stats,service}=await inboundFixture(t);
    const templates=new QuotaTemplatesService(db);
    const {id}=await templates.create({name:'Fleet',targets:[retainedPair,retiredPair]});
    await pg.exec('INSERT INTO users SELECT gen_random_uuid(),n FROM generate_series(1000,1500) n');
    await pg.query(`INSERT INTO user_node_quota_groups(user_uuid,template_uuid,name,limit_bytes,used_bytes,blocked)
        SELECT uuid,$1,'Fleet',100,CASE WHEN t_id%2=0 THEN 110 ELSE 55 END,t_id%2=0 FROM users WHERE t_id>=1000`,[id]);
    await pg.exec(`INSERT INTO user_inbound_quota_members(user_uuid,node_uuid,inbound_uuid,group_uuid)
        SELECT g.user_uuid,t.node_uuid,t.inbound_uuid,g.id
        FROM user_node_quota_groups g JOIN quota_template_targets t ON g.template_uuid=t.template_uuid;
        INSERT INTO quota_sync(user_uuid,revision) SELECT uuid,9 FROM users WHERE t_id=1000;`);
    await pg.query(`INSERT INTO quota_sync(user_uuid,revision,priority,target_nodes)
        SELECT uuid,12,1,ARRAY[$1::uuid] FROM users WHERE t_id=1001`,[node]);
    const change={name:'Fleet',targets:[retainedPair,addedPair]};
    const preview=await templates.previewChanges(id,change);
    assert.equal(preview.assignedCount,501);
    assert.equal(preview.blockedCount,251);
    assert.equal(preview.conflictCount,0);
    stats.queries=0;
    const result=await templates.update(id,{...change,previewToken:preview.previewToken});
    assert.equal(result.success,true);
    assert.equal(result.queuedCount,501);
    assert(stats.queries<50,`expected set-based edits, got ${stats.queries} queries`);
    const rows=(await pg.query(`SELECT t_id::int,revision::int,priority,target_nodes FROM quota_sync s
        JOIN users u ON u.uuid=s.user_uuid ORDER BY u.t_id`)).rows;
    assert.equal(rows.length,501);
    assert.deepEqual(rows[0],{t_id:1000,revision:10,priority:0,target_nodes:[]});
    assert.deepEqual({...rows[1],target_nodes:rows[1].target_nodes.sort()},{t_id:1001,revision:13,priority:1,target_nodes:[node,node2]});
    for(const row of rows.slice(2)){
        assert.equal(row.priority,row.t_id%2===0?1:2);
        assert.deepEqual(row.target_nodes,[node2]);
    }
    const counts=await pg.query(`SELECT node_uuid,inbound_uuid,count(*)::int AS n FROM user_inbound_quota_members
        GROUP BY node_uuid,inbound_uuid ORDER BY node_uuid`);
    assert.deepEqual(counts.rows,[
        {node_uuid:node,inbound_uuid:inbound,n:501},
        {node_uuid:node2,inbound_uuid:inbound2,n:501},
    ]);
    assert.equal((await pg.query('SELECT count(*)::int AS n FROM user_inbound_quota_aliases')).rows[0].n,1503);
    assert.equal((await pg.query(`SELECT count(*)::int AS n FROM user_node_quota_groups WHERE limit_bytes=100
        AND ((blocked AND used_bytes=110) OR (NOT blocked AND used_bytes=55))`)).rows[0].n,501);
    // A later ordinary reset must replace a pending partial sync with a full one.
    const [queued]=(await pg.query('SELECT uuid FROM users WHERE t_id=1002')).rows;
    await service.resetAll(queued.uuid);
    assert.deepEqual((await pg.query('SELECT priority,target_nodes FROM quota_sync WHERE user_uuid=$1',[queued.uuid])).rows,
        [{priority:0,target_nodes:[]}]);
});

test('a concurrent template migration prevents stale single-node operations changing the new group',async t=>{
    const {db,service}=await inboundFixture(t);
    const templates=new QuotaTemplatesService(db);
    const {id}=await templates.create({name:'Scoped',targets:[{nodeUuid:node,inboundUuid:inbound}]});
    await service.configure(user,node,'100',null);
    await service.record('old-cap',[{u:'123',n:node,b:'20'}]);
    const stale=await service.listGroups(user);
    await templates.migrate(id,(await templates.preview(id)).previewToken);
    const current=service.listGroups.bind(service);
    service.listGroups=async()=>stale;
    await assert.rejects(service.remove(user,node),{status:400});
    await assert.rejects(service.reset(user,node),{status:400});
    await assert.rejects(service.configure(user,node,'90',null),{status:400});
    const [group]=await current(user);
    assert.equal(group.template_uuid,id);
    assert.equal(group.used_bytes,'20');
    assert.equal(group.limit_bytes,'100');
});

test('large migrations require a fresh preview for each batch and clear only the legacy cap',async t=>{
    const {pg,db}=await inboundFixture(t);
    const templates=new QuotaTemplatesService(db);
    const {id}=await templates.create({name:'Batch',targets:[{nodeUuid:node,inboundUuid:inbound}]});
    await pg.exec(`INSERT INTO users SELECT gen_random_uuid(),n FROM generate_series(1000,1500) n;
        INSERT INTO user_node_quota_groups(user_uuid,name,limit_bytes,used_bytes,period_days,threshold_sent)
        SELECT uuid,'Old',100,85,7,true FROM users WHERE t_id>=1000;`);
    await pg.query(`INSERT INTO user_node_quotas(user_uuid,node_uuid,group_uuid,used_bytes,limit_bytes,period_days,reset_at,threshold_sent)
        SELECT user_uuid,$1,id,85,10,7,now(),true FROM user_node_quota_groups`,[node]);
    const first=await templates.preview(id);
    assert.equal(first.eligibleCount,501);
    assert.equal(first.batchCount,500);
    assert.equal(first.remainingCount,1);
    assert.deepEqual(await templates.migrate(id,first.previewToken),{migratedCount:500,conflictCount:0,remainingCount:1});
    await assert.rejects(templates.migrate(id,first.previewToken),{status:409});
    const second=await templates.preview(id);
    assert.equal(second.batchCount,1);
    assert.equal((await templates.migrate(id,second.previewToken)).remainingCount,0);
    assert.equal((await pg.query(`SELECT count(*)::int n FROM user_node_quota_groups
        WHERE template_uuid=$1 AND used_bytes=85 AND limit_bytes=100 AND period_days=7 AND threshold_sent`,[id])).rows[0].n,501);
    assert.equal((await pg.query(`SELECT count(*)::int n FROM user_node_quotas
        WHERE used_bytes=85 AND group_uuid IS NULL AND limit_bytes IS NULL AND period_days IS NULL
          AND reset_at IS NULL AND NOT blocked AND NOT threshold_sent`)).rows[0].n,501);
    assert.equal((await pg.query('SELECT count(*)::int n FROM quota_sync')).rows[0].n,501);
});

test('node polling counts actual bytes for multipliers 0, 0.1, 1 and 2; global billing stays weighted',async t=>{
    const {service,globalBytes}=await fixture(t);
    const {id}=await service.configureGroup(user,null,'Raw traffic',[node],'100000000');
    let expectedGlobal=0n;
    for(const [i,multiplier] of ['0','100000000','1000000000','2000000000'].entries()) {
        const {jobs,history}=await poll(service,{multiplier,id:`poll-${i}`});
        assert.equal(jobs[0].data[0].rawBytes,'1572864');
        assert.equal(history[0][2],1572864);
        expectedGlobal+=BigInt(jobs[0].data[0].b);
    }
    assert.equal((await service.listGroups(user)).find(g=>g.id===id).used_bytes,'6291456');
    assert.equal(await globalBytes(),4875878n);
    assert.equal(await globalBytes(),expectedGlobal);
});

test('small samples still count in quotas and history, and repeated accounting jobs do not double-charge',async t=>{
    const {service,globalBytes}=await fixture(t);
    await service.configureGroup(user,null,'Small samples',[node],'1000');
    const first=await poll(service,{id:'small-1',ignore:1048576n,uplink:128,downlink:256});
    await first.updater.process(first.jobs[0]);
    await poll(service,{id:'small-2',ignore:1048576n,uplink:128,downlink:256});
    assert.equal(first.history[0][2],384);
    assert.equal((await service.listGroups(user))[0].used_bytes,'768');
    assert.equal(await globalBytes(),0n);
    assert.equal(first.events.length,0);
});

test('a batch sums all member nodes once, isolates other groups and emits every crossed warning',async t=>{
    const {pg,service,globalBytes}=await fixture(t);
    await pg.query('INSERT INTO user_node_quota_preferences(user_uuid,threshold_percents) VALUES($1,ARRAY[50,80,90])',[user]);
    const {id}=await service.configureGroup(user,null,'Shared',[node,node2],'100');
    const {id:other}=await service.configureGroup(user,null,'Other',[node3],'1000');
    const usage=[
        {u:'123',n:node,b:'0',rawBytes:'30'},
        {u:'123',n:node,b:'0',rawBytes:'10'},
        {u:'123',n:node2,b:'6',rawBytes:'60'},
        {u:'123',n:node3,b:'50',rawBytes:'25'},
        {u:'999',n:node,b:'50',rawBytes:'50'},
    ];
    await service.record('many-nodes',usage,true);
    await service.record('many-nodes',usage,true);
    const groups=await service.listGroups(user);
    assert.equal(groups.find(g=>g.id===id).used_bytes,'100');
    assert.equal(groups.find(g=>g.id===id).blocked,true);
    assert.equal(groups.find(g=>g.id===other).used_bytes,'25');
    assert.equal(groups.find(g=>g.id===other).blocked,false);
    assert.equal(await globalBytes(),56n);
    const events=(await pg.query('SELECT event,threshold_percent,node_uuids,used_bytes FROM node_quota_events ORDER BY threshold_percent')).rows;
    assert.deepEqual(events.map(e=>e.threshold_percent),[50,80,90,null]);
    assert.equal(events.filter(e=>e.event==='LOCATION_TRAFFIC_EXHAUSTED').length,1);
    assert(events.every(e=>BigInt(e.used_bytes)===100n&&e.node_uuids.length===2));
    await service.resetGroup(user,id);
    await service.record('new-period',[{u:'123',n:node,b:'0',rawBytes:'5'}],true);
    assert.equal((await service.listGroups(user)).find(g=>g.id===id).used_bytes,'5');
    assert.equal((await service.listGroups(user)).find(g=>g.id===other).used_bytes,'25');
});

test('byte strings above Number.MAX_SAFE_INTEGER remain exact',async t=>{
    const {service}=await fixture(t);
    await service.configureGroup(user,null,'Large',[node],'9007199254741993');
    await service.record('large',[{u:'123',n:node,b:'0',rawBytes:'9007199254740993'},{u:'123',n:node,b:'0',rawBytes:'7'}]);
    assert.equal((await service.listGroups(user))[0].used_bytes,'9007199254741000');
});

test('legacy individual limits still block only their own node using actual bytes',async t=>{
    const {pg,service}=await fixture(t);
    await pg.query('INSERT INTO user_node_quotas(user_uuid,node_uuid,limit_bytes) VALUES($1,$2,100)',[user,node]);
    await service.record('legacy-cap',[{u:'123',n:node,b:'0',rawBytes:'100'},{u:'123',n:node2,b:'2',rawBytes:'20'}]);
    const quotas=await service.list(user);
    assert.equal(quotas.find(q=>q.node_uuid===node).blocked,true);
    assert.equal(quotas.find(q=>q.node_uuid===node2).blocked,false);
    assert.equal((await pg.query("SELECT count(*)::int n FROM node_quota_events WHERE event='LOCATION_TRAFFIC_EXHAUSTED'")).rows[0].n,1);
});

test('adding a member to a blocked group blocks it immediately; increasing the limit preserves usage and restores access',async t=>{
    const {service}=await fixture(t);
    const {id}=await service.configureGroup(user,null,'Blocked',[node],'10');
    await service.record('used',[{u:'123',n:node,b:'0',rawBytes:'20'}]);
    await service.configureGroup(user,id,'Blocked',[node,node2],'10');
    assert((await service.list(user)).every(q=>q.blocked));
    await service.configureGroup(user,id,'Raised',[node,node2],'100');
    assert.equal((await service.listGroups(user))[0].used_bytes,'20');
    assert((await service.list(user)).every(q=>!q.blocked));
});

test('a failed global write rolls back node usage, group usage and the receipt together',async t=>{
    const {pg,service,globalBytes}=await fixture(t);
    await service.configureGroup(user,null,'Atomic',[node],'1000');
    await pg.exec(`CREATE FUNCTION reject_traffic() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test write failure'; END $$;
        CREATE TRIGGER fail_traffic BEFORE UPDATE ON user_traffic FOR EACH ROW EXECUTE FUNCTION reject_traffic();`);
    const usage=[{u:'123',n:node,b:'10',rawBytes:'100'}];
    await assert.rejects(()=>service.record('retry',usage,true),/test write failure/);
    assert.equal((await service.listGroups(user))[0].used_bytes,'0');
    assert.equal((await pg.query('SELECT count(*)::int n FROM quota_usage_receipts')).rows[0].n,0);
    await pg.exec('DROP TRIGGER fail_traffic ON user_traffic');
    await service.record('retry',usage,true);
    await service.record('retry',usage,true);
    assert.equal((await service.listGroups(user))[0].used_bytes,'100');
    assert.equal(await globalBytes(),10n);
});

test('1500 limited users are accounted for without per-user database round trips',async t=>{
    const {pg,service,stats}=await fixture(t);
    await pg.exec(`INSERT INTO users SELECT gen_random_uuid(),n FROM generate_series(1000,2499) n;
        INSERT INTO user_traffic(t_id) SELECT t_id FROM users WHERE t_id>=1000;
        INSERT INTO user_node_quota_groups(user_uuid,name,limit_bytes) SELECT uuid,'Batch',1000000 FROM users WHERE t_id>=1000;`);
    await pg.query('INSERT INTO user_node_quotas(user_uuid,node_uuid,group_uuid) SELECT user_uuid,$1,id FROM user_node_quota_groups',[node]);
    stats.queries=0;
    await service.record('large-batch',Array.from({length:1500},(_,i)=>({u:String(1000+i),n:node,b:'2',rawBytes:'8'})),true);
    assert(stats.queries<20,`expected batched accounting, got ${stats.queries} queries`);
    assert.equal((await pg.query('SELECT count(*)::int n FROM user_node_quota_groups WHERE used_bytes=8')).rows[0].n,1500);
    assert.equal((await pg.query('SELECT count(*)::int n FROM user_traffic WHERE used_traffic_bytes=2')).rows[0].n,1500);
});

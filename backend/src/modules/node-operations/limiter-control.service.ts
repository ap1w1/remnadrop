import { BadRequestException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { request } from 'node:http';
import { resolve } from 'node:path';
import Redis, { type RedisOptions } from 'ioredis';
import { PrismaService } from '@common/database/prisma.service';
import { LimiterBridgeSecretsService } from './limiter-bridge-secrets.service';

export type LimiterUserState = { ignored:boolean; permanentIgnore:boolean; ignoredUntil:string|null; restoreAt:string|null };

// The Go worker uses half-second scores for leases and 60 s for retry backoff.
// Repair missing jobs and shortened blocks without taking a job from a worker.
const repairTimers = `
  local retryUntil = tonumber(ARGV[1]) + 60
  for i=2,#ARGV,2 do
    local due, id = tonumber(ARGV[i]), ARGV[i+1]
    local score = tonumber(redis.call('ZSCORE', KEYS[1], id))
    if not score or (score == math.floor(score) and score > math.max(due, retryUntil)) then
      redis.call('ZADD', KEYS[1], due, id)
    end
  end
  return 1`;

/** The control socket is private to the panel user; it is never an exposed TCP listener. */
@Injectable()
export class LimiterControlService {
  readonly socketPath = '/var/lib/remnawave/limiter/control.sock';
  private processExpected=false;
  constructor(private readonly secrets:LimiterBridgeSecretsService,private readonly db:PrismaService) {}
  setProcessExpected(value:boolean):void{this.processExpected=value;}
  isProcessExpected():boolean{return this.processExpected;}

  async call<T>(method:string,path:string,body?:unknown):Promise<T> {
    const payload=body===undefined?undefined:Buffer.from(JSON.stringify(body));
    if(payload&&payload.length>65536)throw new BadRequestException('Слишком большой запрос Limiter');
    return new Promise<T>((accept,reject)=>{
      const req=request({socketPath:this.socketPath,path,method,headers:{
        Authorization:'Bearer '+this.secrets.controlToken,'Content-Type':'application/json',
        ...(payload?{'Content-Length':String(payload.length)}:{}),
      }},res=>{
        const chunks:Buffer[]=[];let size=0;
        res.on('data',(chunk:Buffer)=>{
          size+=chunk.length;
          if(size>4*1024*1024){res.destroy();reject(new ServiceUnavailableException('Ответ Limiter слишком большой'));return;}
          chunks.push(chunk);
        });
        res.on('error',()=>reject(new ServiceUnavailableException('Не удалось получить ответ Limiter')));
        res.on('end',()=>{
          let data:{response:T;message?:string};
          try{data=JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof data;}
          catch{reject(new ServiceUnavailableException('Некорректный ответ Limiter'));return;}
          if((res.statusCode??500)>=400){
            const message=typeof data.message==='string'?data.message.slice(0,500):'Не удалось выполнить действие Limiter';
            reject((res.statusCode??500)<500?new BadRequestException(message):new ServiceUnavailableException(message));
          }else accept(data.response);
        });
      });
      req.setTimeout(30000,()=>req.destroy(new Error('Limiter timeout')));
      req.on('error',()=>reject(new ServiceUnavailableException('Limiter недоступен. Включите его в настройках и дождитесь запуска.')));
      req.end(payload);
    });
  }

  async health():Promise<{ready:boolean;lastCheck:string;pauseReason?:string}|null> {
    try{return await this.call('GET','/health');}catch{return null;}
  }
  async pause():Promise<{paused:boolean;pendingRestores:number}>{
    const state=await this.call<{paused:boolean;pendingRestores:number}>('POST','/pause',{});
    return {...state,pendingRestores:await this.pendingCount(state.pendingRestores)};
  }
  resume():Promise<unknown>{return this.call('POST','/resume',{});}

  private options():RedisOptions {
    const password=process.env.REDIS_PASSWORD||undefined;
    if(process.env.REDIS_SOCKET)return {path:resolve(process.env.REDIS_SOCKET),password,db:8};
    const port=Number(process.env.REDIS_PORT),host=process.env.REDIS_HOST;
    if(!host||!Number.isInteger(port)||port<1||port>65535)throw new ServiceUnavailableException('Хранилище Limiter не настроено');
    return {host:host.replace(/^\[|\]$/g,''),port,password,db:8};
  }
  private async redis<T>(fn:(client:Redis)=>Promise<T>):Promise<T> {
    const client=new Redis({...this.options(),lazyConnect:true,maxRetriesPerRequest:1,connectTimeout:3000,retryStrategy:()=>null});
    client.on('error',()=>{});
    try{await client.connect();return await fn(client);}
    catch(error){if(error instanceof BadRequestException)throw error;throw new ServiceUnavailableException('Хранилище Limiter недоступно');}
    finally{client.disconnect();}
  }

  // Read the same overrides as /settings in Telegram, including while the engine is stopped.
  overrides():Promise<Record<string,string>> { return this.redis(client=>client.hgetall('config:overrides')); }
  async pendingRestores():Promise<number> {
    return this.pendingCount(await this.redis(client=>client.zcard('restore:queue')));
  }
  private async pendingCount(queued:number):Promise<number> {
    // After import, SQL owns the deadlines. A stale Redis job after a manual
    // enable must not prevent shutdown, nor may an empty cache permit it early.
    const storage=await this.restoreStorage();
    return storage.imported?storage.pending:Math.max(queued,storage.pending);
  }
  async restoreStorage(){
    const [state]=await this.db.$queryRaw<{imported:boolean;pending:number}[]>`
      SELECT restore_queue_imported AS imported,
        (SELECT count(*)::int FROM users WHERE limiter_restore_at IS NOT NULL) AS pending
      FROM limiter_settings WHERE id=1`;
    if(!state)throw new ServiceUnavailableException('Не удалось проверить сроки блокировок Limiter');
    return state;
  }
  async syncRestoreQueue():Promise<void> {
    const state=await this.restoreStorage();
    if(state.imported&&!state.pending)return;
    await this.redis(async client=>{
      if(!state.imported){
        // Previous releases only stored deadlines in DB 8. Import them before
        // the first engine start. The marker and deadlines commit together.
        const entries=await client.zrange('restore:queue',0,-1,'WITHSCORES');
        const legacy:{id:string;due:number}[]=[];
        for(let i=0;i<entries.length;i+=2){
          const id=entries[i],due=Math.floor(Number(entries[i+1]));
          if(/^[1-9]\d*$/.test(id)&&Number.isSafeInteger(Number(id))&&Number.isSafeInteger(due)&&due>0)
            legacy.push({id,due});
        }
        await this.db.$executeRaw`
          WITH claimed AS (
            UPDATE limiter_settings SET restore_queue_imported=true
            WHERE id=1 AND NOT restore_queue_imported RETURNING id
          )
          UPDATE users u SET limiter_restore_at=to_timestamp(timer.due)
          FROM jsonb_to_recordset(${JSON.stringify(legacy)}::jsonb) AS timer(id bigint,due float8)
          WHERE EXISTS (SELECT 1 FROM claimed) AND u.t_id=timer.id
            AND u.status='DISABLED' AND u.limiter_restore_at IS NULL`;
      }
      const timers=await this.db.$queryRaw<{id:string;due:number}[]>`
        SELECT t_id::text AS id,extract(epoch FROM limiter_restore_at)::float8 AS due
        FROM users WHERE limiter_restore_at IS NOT NULL AND status='DISABLED'`;
      for(let i=0;i<timers.length;i+=500){
        const args=timers.slice(i,i+500).flatMap(t=>[String(t.due),t.id]);
        await client.eval(repairTimers,1,'restore:queue',Math.floor(Date.now()/1000),...args);
      }
    });
  }
  // Import old PostgreSQL exclusions once. Subsequent changes belong to the shared Redis set.
  importLegacyIgnoredUsers(ids:string[]):Promise<unknown> {
    return this.redis(client=>client.eval(`
      if redis.call('EXISTS',KEYS[1])==0 then
        for _,id in ipairs(ARGV) do redis.call('SADD',KEYS[2],id) end
        redis.call('SET',KEYS[1],'1')
      end
      return 1`,2,'panel:legacy-whitelist-imported','whitelist',...ids));
  }
  importLegacySettings(values:Record<string,string>):Promise<unknown> {
    return this.redis(client=>client.eval(`
      if redis.call('EXISTS',KEYS[1])==0 then
        for i=1,#ARGV,2 do redis.call('HSETNX',KEYS[2],ARGV[i],ARGV[i+1]) end
        redis.call('SET',KEYS[1],'1')
      end
      return 1`,2,'panel:settings-base-v1','config:overrides',...Object.entries(values).flat()));
  }
  async applySettings(values:Record<string,string>):Promise<void> {
    if(values.ACTION_MODE==='auto')await this.restoreStorage();
    if(await this.health()){await this.call('PUT','/settings',values);return;}
    await this.redis(async client=>{
      // The engine validates the entire resulting config again on startup.
      const result=await client.multi().del('config:overrides').hset('config:overrides',values).exec();
      if(!result||result.some(([error])=>error))throw new Error('Settings transaction failed');
    });
  }
  async states(ids:string[]):Promise<Record<string,LimiterUserState>> {
    const unique=[...new Set(ids)].slice(0,250);
    if(unique.some(id=>!/^\d+$/.test(id)||!Number.isSafeInteger(Number(id))))throw new BadRequestException('Некорректный ID пользователя');
    return this.redis(async client=>{
      const result:Record<string,LimiterUserState>={};
      if(!unique.length)return result;
      const pipe=client.pipeline();
      for(const id of unique){pipe.sismember('whitelist',id);pipe.ttl('whitelist:temp:'+id);}
      // Queue scores can be worker lease/retry times, not the actual deadline.
      const [rows,timers]=await Promise.all([pipe.exec(),this.db.$queryRaw<{id:string;deadline:Date}[]>`
        SELECT t_id::text AS id,limiter_restore_at AS deadline FROM users
        WHERE limiter_restore_at IS NOT NULL AND t_id=ANY(${unique.map(id=>BigInt(id))}::bigint[])`]);
      const deadlines=new Map(timers.map(t=>[t.id,t.deadline.toISOString()]));
      if(!rows||rows.some(([error])=>error))throw new Error('State lookup failed');
      for(let i=0;i<unique.length;i++){
        const permanent=Number(rows[i*2][1])===1,ttl=Number(rows[i*2+1][1]);
        result[unique[i]]={ignored:permanent||ttl>0,permanentIgnore:permanent,
          ignoredUntil:ttl>0?new Date(Date.now()+ttl*1000).toISOString():null,
          restoreAt:deadlines.get(unique[i])??null};
      }
      return result;
    });
  }
  async ignoredIds():Promise<string[]> {
    return this.redis(async client=>{
      const ids=new Set(await client.smembers('whitelist'));let cursor='0';
      do{
        const [next,keys]=await client.scan(cursor,'MATCH','whitelist:temp:*','COUNT',200);
        for(const key of keys)ids.add(key.slice('whitelist:temp:'.length));
        cursor=next;
      }while(cursor!=='0'&&ids.size<1000);
      return [...ids].filter(id=>/^\d+$/.test(id)&&Number.isSafeInteger(Number(id))).slice(0,1000);
    });
  }
}

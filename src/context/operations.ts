import {randomUUID} from 'node:crypto'
import {transaction,requireThat,type Connection,type Pool} from '../db.ts'
import type {Actor} from '../accounts/authorization.ts'
import {check,hash,identifier} from '../../.agents/skills/skillplus/scripts/bundles.ts'
import {validProfile,type Profile,type Usage} from './model.ts'
import type {Trace} from './runner.ts'
import type {Embedder} from './retrieval.ts'

export type Limits={
  windowMs:number,maxOperations:number,maxWriteBytes:number,budget:number,
  maxConcurrent:number,globalConcurrent:number,inputRate:number,outputRate:number
}
export type Scanner=(bytes:Buffer)=>Promise<{status:'clean'|'infected',engine:string}>
export type Options={
  tenants?:Record<string,string>,limits?:Partial<Limits>,scanner?:Scanner,embedder?:Embedder,
  alert?:(event:{code:string,at:number})=>void
}
export type Principal=Actor & {tenant:string,same:(id:string)=>boolean}
export function scope(actor:Actor,options:Options):Principal{
  const tenant=(id:string)=>options.tenants?.[id]??id
  const name=tenant(actor.id)
  requireThat(identifier(name) && (!options.tenants||Object.hasOwn(options.tenants,actor.id)),'access_denied')
  return {...actor,tenant:hash(['tenant',name]),same:id=>options.tenants?
    Object.hasOwn(options.tenants,id) && tenant(id)===name:actor.id===id}
}
export function limits(options:Options):Limits{
  const result={windowMs:60000,maxOperations:1000,maxWriteBytes:16777216,budget:100000,
    maxConcurrent:2,globalConcurrent:4,inputRate:0,outputRate:0,...options.limits}
  check(Object.values(result).every(n=>Number.isSafeInteger(n)&&n>=0&&n<=1e9) && result.windowMs>0,'invalid_limits')
  return result
}
export function price(l:Limits,input:number,output:number){
  check(l.inputRate>0 && (output===0||l.outputRate>0),'unknown_price')
  return Math.ceil(input*l.inputRate/1000)+Math.ceil(output*l.outputRate/1000)
}
export function modelBudget(l:Limits,model?:Profile){
  if(!model)return 0
  check(validProfile(model),'unknown_bound')
  return 2*price(l,model.contextSize,model.maxTokens)
}
export function measured(l:Limits,model:Profile|undefined,trace:Trace[]){
  if(!model)return null
  const events=trace.filter(x=>['model.plan','host.complete'].includes(x.tool))
  if(!events.length || events.some(e=>!e.usage || e.status!=='ok'))return null
  return events.reduce((sum,event)=>{
    const {input,output}=event.usage as Usage
    check(Number.isSafeInteger(input)&&input>0&&input<=model.contextSize &&
      Number.isSafeInteger(output)&&output>0&&output<=model.maxTokens,'usage_violation')
    return {input:sum.input+input,output:sum.output+output,units:sum.units+price(l,input,output)}
  },{input:0,output:0,units:0})
}
export function notify(options:Options,code:string){
  try{options.alert?.({code,at:Date.now()})}catch{/* Monitoring cannot turn a committed operation into a retry. */}
}
export async function isolate(pool:Pool,tenant:string,code:string,options:Options){
  check(['privacy','unauthorized','invalid_score','usage_violation','duplicate_charge'].includes(code),'invalid_incident')
  await transaction(pool,db=>db.query(`INSERT INTO context_guard VALUES ($1,$2)
    ON CONFLICT(tenant) DO UPDATE SET reason=excluded.reason`,[tenant,code]))
  notify(options,code)
}
export async function open(db:Connection,tenant:string){
  const {rows}=await db.query('SELECT reason FROM context_guard WHERE tenant=$1',[tenant])
  requireThat(!rows[0]?.reason,'isolated')
}
export const operationKey=(actor:Principal,operation:string)=>hash([actor.tenant,actor.id,operation])
export async function metrics(db:Connection,tenant:string,now:number,l:Limits){
  const cutoff=Math.floor(now/l.windowMs)*l.windowMs
  // A single lower bound lets both databases seek past settled history. Zero means unfinished.
  // Aggregate each indexed range before combining, independent of the number of settled rows.
  const {rows:[r]}=await db.query(`SELECT SUM(ops) AS operations,COALESCE(SUM(units),0) AS units,
    COALESCE(SUM(bytes),0) AS bytes,SUM(active) AS active FROM (
      SELECT COUNT(*) AS ops,SUM(units) AS units,SUM(bytes) AS bytes,0 AS active
        FROM context_meter WHERE tenant=$1 AND finished>=$2
      UNION ALL SELECT COUNT(*),SUM(units),SUM(bytes),COUNT(*)
        FROM context_meter WHERE state IN ('running','cancelling') AND tenant=$1
    ) AS usage_rows`,[tenant,Math.max(1,cutoff)])
  return {operations:Number(r.operations),units:Number(r.units),bytes:Number(r.bytes),active:Number(r.active),window:cutoff}
}

// Serialize admission, including the final global slot, across all processes using this database.
// Completed charges belong to the settlement window. Unsettled reservations cross window boundaries.
export async function reserve(db:Connection,actor:Principal,options:Options,job:{
  operation:string,fingerprint:string,category:string,units:number,started:number,deadline:number,
  runId?:string,bytes?:number,done?:boolean
}){
  const l=limits(options),tenant=actor.tenant,id=operationKey(actor,job.operation)
  const {units,started,deadline,bytes=0}=job
  check(Number.isSafeInteger(units)&&units>=0,'unknown_bound')
  await db.query("INSERT INTO context_guard VALUES ('global','') ON CONFLICT DO NOTHING")
  await db.query("SELECT tenant FROM context_guard WHERE tenant='global' FOR UPDATE")
  await open(db,tenant)
  const previous=(await db.query('SELECT * FROM context_meter WHERE id=$1',[id])).rows[0]
  if(previous){
    requireThat(previous.fingerprint===job.fingerprint,'operation_conflict')
    return {id,previous}
  }
  const admitted=Math.max(started,Date.now())
  const m=await metrics(db,tenant,admitted,l)
  requireThat(m.operations<l.maxOperations,'quota_exceeded')
  requireThat(m.bytes+bytes<=l.maxWriteBytes,'write_limit')
  if(m.units+units>l.budget){notify(options,'budget_exhausted');requireThat(false,'budget_exceeded')}
  if(!job.done){
    const global=await db.query("SELECT COUNT(*) AS n FROM context_meter WHERE state IN ('running','cancelling')")
    requireThat(m.active<l.maxConcurrent && Number(global.rows[0].n)<l.globalConcurrent,'overloaded')
  }
  if(units && (m.units+units)*5>=l.budget*4)notify(options,m.units+units===l.budget?'budget_exhausted':'budget_warning')
  await db.query(`INSERT INTO context_meter(id,tenant,actor,fingerprint,run_id,category,started,deadline,finished,units,reserved,bytes,state)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11,$12)`,
    [id,tenant,actor.id,job.fingerprint,job.runId??randomUUID(),job.category,started,deadline,job.done?admitted:0,units,bytes,job.done?'done':'running'])
  return {id}
}
export async function settle(db:Connection,id:string,now:number,state:string,actual?:number){
  const {rows}=await db.query(`UPDATE context_meter SET finished=$2,state=$3,units=COALESCE($4,units)
    WHERE id=$1 AND state IN ('running','cancelling') AND reserved>=COALESCE($4,units) RETURNING id`,
    [id,now,state,actual??null])
  requireThat(rows.length===1,'settled')
}

// The operator invokes recovery after isolating and stopping the failed host.
// Unverified work keeps the full reservation. A recovered slot can never be executed again.
export async function recover(pool:Pool,now=Date.now()){
  return transaction(pool,async db=>{
    const {rows}=await db.query(`SELECT id,run_id,actor FROM context_meter
      WHERE state IN ('running','cancelling') AND deadline<=$1 FOR UPDATE`,[now])
    for(const r of rows){
      await settle(db,String(r.id),now,'orphaned')
      await db.query("INSERT INTO context_event VALUES ($1,$2,'orphaned',$3) ON CONFLICT DO NOTHING",
        [String(r.run_id),String(r.actor),JSON.stringify({at:now})])
    }
    return rows.length
  })
}

export function monitor(options:Options){
  let failed=0,bad=0,healthy=0,active=false
  return {
    ready(ok:boolean){
      failed=ok?0:failed+1
      if(failed===3){notify(options,'readiness');active=true;healthy=0}
    },
    minute(count:number,errors:number,reconciled=false){
      const high=count>=20 && errors*20>=count
      bad=high?bad+1:0
      if(bad===2){notify(options,'error_rate');active=true}
      healthy=!failed && !high && count>=20?healthy+1:0
      if(active && healthy>=3 && reconciled){notify(options,'healthy');active=false}
    }
  }
}

export async function chargeUpload(db:Connection,actor:Actor,options:Options,id:unknown,data:unknown){
  const now=Date.now()
  return reserve(db,scope(actor,options),options,{operation:'upload:'+id,started:now,deadline:now,
    units:0,bytes:Buffer.byteLength(JSON.stringify(data)),category:'write',done:true,fingerprint:hash(id)})
}

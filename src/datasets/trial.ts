import {repositoryWindow} from '../rights/repository.ts'
import { randomUUID } from 'node:crypto'
import { digest, requireThat, transaction, type Pool, type Connection } from '../db.ts'
import type { Owner } from '../accounts/identity.ts'
import { authorized } from '../rights/binding.ts'

export type Key = {owner:Owner, binding_id:string}
type Query = {operation:string, query_digest:string, page:string}
type Fragment = {quality_passed:boolean, content:string, source_digest:string}
type Receipt = {delivery_id:string, obtained_at:number, fragment_digest:string}
type Decision = {status:'empty'|'available'|'checking'|'purchase_required', delivery_id?:string}
const week = 168*3600000

async function lock(db:Connection, scope:string) {
  const {rows:[trial]} = await db.query('SELECT * FROM database_trial WHERE scope_id=$1 FOR UPDATE',[scope])
  requireThat(trial,'请核对原始交付范围')
  return trial
}

async function release(db:Connection, id:string, at:number) {
  const {rows:[closed]} = await db.query(`UPDATE delivery SET closed_at=$2
    WHERE delivery_id=$1 AND closed_at IS NULL AND obtained_at IS NULL RETURNING source_id,reserved`,[id,at])
  if (closed?.reserved === 1) {
    await db.query('UPDATE database_entitlement SET remaining=remaining+1 WHERE source_id=$1',[String(closed.source_id)])
  }
}

export async function access(db:Connection,key:Key,clock:()=>number) {
  return trialAccess(db,await authorized(db,key.owner,key.binding_id,clock),clock)
}

export async function trialAccess(db:Connection,{principal,binding}:Awaited<ReturnType<typeof authorized>>,
  clock:()=>number,guest=false,onExpired?:()=>never) {
  const {skill_id,database_id} = binding
  const scope = digest([principal,skill_id,database_id])
  await db.query(`INSERT INTO database_trial(scope_id,principal_id,skill_id,database_id)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[scope,principal,skill_id,database_id])
  const trial = await lock(db,scope)
  const window=await repositoryWindow(db,principal,skill_id,database_id)
  if(window?.expires!=null){
    if(clock()>=window.expires){
      if(onExpired)onExpired()
      requireThat(false,'七天已满，请联系作者授权数据访问')
    }
    binding={...binding,expires_at:Math.min(binding.expires_at,window.expires)}
  }
  const {rows:[plan]} = await db.query(`SELECT skill_id,database_id,publisher,revision,amount,currency,units,duration_ms,author_amount
    FROM pricing WHERE skill_id=$1 AND database_id=$2 FOR SHARE`,[skill_id,database_id])
  const checkedAt = clock()
  const expired = await db.query(`SELECT delivery_id,deadline FROM delivery WHERE scope_id=$1
    AND deadline<=$2 AND obtained_at IS NULL AND closed_at IS NULL`,[scope,checkedAt])
  for (const row of expired.rows) await release(db,String(row.delivery_id),Number(row.deadline))

  const started_at = trial.started_at === null ? null : Number(trial.started_at)
  const expires_at = trial.expires_at === null ? null : Number(trial.expires_at)
  const chargeable = !!plan && Number(plan.amount)>0 && expires_at !== null
  const {rows:rights} = !guest && chargeable && clock() >= expires_at ? await db.query(`SELECT * FROM database_entitlement WHERE scope_id=$1 AND state='active'
    AND (expires_at>$2 OR remaining>0) ORDER BY CASE WHEN remaining IS NULL THEN 0 ELSE 1 END,source_id FOR UPDATE`,
    [scope,checkedAt]) : {rows:[]}
  // 定价与权益锁等待可能跨越有效期，必须在锁定后重新核定时间。
  const now = clock()
  requireThat(now < binding.expires_at, '请重新确认本次任务的授权')
  const paid = chargeable && now >= expires_at
  const right = rights.find(row => Number(row.expires_at)>now || Number(row.remaining)>0)
  return {scope,binding,plan,right,paid,now,started_at,expires_at,window,status:paid && !right ? 'purchase_required':'available'}
}

async function reserve(db:Connection,key:Key,q:Query,fragment:Fragment|null,clock:()=>number):Promise<Decision> {
  return reserveCurrent(db,await access(db,key,clock),q,fragment,clock)
}

export async function recordQuery(db:Connection,state:Awaited<ReturnType<typeof access>>,q:Query) {
  const {scope,binding} = state
  const queryId = digest([scope,binding.binding_id,q.operation])
  await db.query('INSERT INTO database_query VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
    [queryId,scope,binding.binding_id,q.operation,q.query_digest])
  const {rows:[query]} = await db.query('SELECT query_digest FROM database_query WHERE query_id=$1',[queryId])
  requireThat(query.query_digest === q.query_digest,'查询条件与原操作冲突',409)
  return queryId
}

export async function reserveCurrent(db:Connection,state:Awaited<ReturnType<typeof access>>,q:Query,
  fragment:Fragment|null,clock:()=>number,resumePending=true):Promise<Decision> {
  const {scope,binding,paid,right,now,started_at,expires_at,plan} = state
  requireThat(binding.action==='read' && q.operation && q.page && /^[0-9a-f]{64}$/.test(q.query_digest),'请核对读取范围')
  const trialEnd = Number(plan?.amount)>0 && expires_at!==null && now<expires_at ? expires_at : Infinity
  const cutoff = (end:number,source?:Record<string,unknown>|null) =>
    Math.min(end,binding.expires_at,trialEnd,Number(source?.expires_at ?? Infinity))
  async function available(delivery_id:string,deadline:number,source?:Record<string,unknown>|null):Promise<Decision> {
    // 定价或授权已变化时，重放和待核均沿用原通道与当前权限中更早的截止。
    const end = cutoff(deadline,source)
    if (end<deadline) await db.query('UPDATE delivery SET deadline=$2 WHERE delivery_id=$1',[delivery_id,end])
    requireThat(clock()<end,'交付期限已过，请重新核对授权',409)
    return {status:'available',delivery_id}
  }
  const queryId = await recordQuery(db,state,q)
  if (fragment?.quality_passed !== true || !fragment.content.trim()) return {status:'empty'}
  requireThat(fragment.source_digest===binding.source_digest,'数据来源已变化，请重新选择版本')

  // 先按当前页查已确认交付，其他页的待核状态不能覆盖原回执。
  const {rows:[consumed]} = !paid ? {rows:[]} : await db.query(`SELECT e.* FROM delivery d JOIN database_entitlement e ON e.source_id=d.source_id
    WHERE d.query_id=$1 AND d.consumed=1 AND e.state='active' LIMIT 1 FOR UPDATE`,[queryId])
  const source = paid ? consumed ?? right : null
  const prior = await db.query(`SELECT * FROM delivery WHERE query_id=$1 AND page=$2 AND obtained_at IS NOT NULL
    AND closed_at IS NULL AND deadline>$3 ORDER BY sent_at DESC LIMIT 1`,[queryId,q.page,now])
  if (prior.rows.length) {
    const old = prior.rows[0]
    requireThat(old.fragment_digest === digest(fragment),'重放片段与原件冲突',409)
    if (!paid || source?.source_id===old.source_id) return available(String(old.delivery_id),Number(old.deadline),source)
  }
  const {rows:[pending]} = await db.query(`SELECT * FROM delivery WHERE scope_id=$1
    AND obtained_at IS NULL AND closed_at IS NULL AND ($2=1 OR query_id=$3) ORDER BY sent_at LIMIT 1`,
    [scope,started_at===null ? 1 : 0,queryId])
  if (pending) {
    const delivery_id = String(pending.delivery_id)
    if (!resumePending || pending.query_id!==queryId || pending.page!==q.page) return {status:'checking',delivery_id}
    requireThat(pending.fragment_digest===digest(fragment),'待核片段与原件冲突',409)
    if (paid) {
      const active = await db.query("SELECT expires_at FROM database_entitlement WHERE source_id=$1 AND state='active' AND (expires_at IS NULL OR expires_at>$2) FOR SHARE",
        [pending.source_id as string|null,now])
      if (!active.rows.length) return {status:'checking',delivery_id}
      return available(delivery_id,Number(pending.deadline),active.rows[0])
    }
    // 收件端验收前发布者已改为免费。只退还尚未确认的预留，不改已结算的历史。
    if (pending.reserved===1) {
      const {rows}=await db.query(`UPDATE delivery SET reserved=0,source_id=NULL
        WHERE delivery_id=$1 AND reserved=1 AND obtained_at IS NULL AND closed_at IS NULL RETURNING delivery_id`,
        [delivery_id])
      requireThat(rows.length,'请重新核对本次交付',409)
      await db.query('UPDATE database_entitlement SET remaining=remaining+1 WHERE source_id=$1',
        [String(pending.source_id)])
    }
    return available(delivery_id,Number(pending.deadline))
  }
  if (paid && !source) return {status:'purchase_required'}
  const reserved = source && source.remaining!==null && !consumed ? 1 : 0
  if (reserved) {
    const changed = await db.query(`UPDATE database_entitlement SET remaining=remaining-1
      WHERE source_id=$1 AND remaining>0 AND state='active' RETURNING source_id`,[String(source?.source_id)])
    requireThat(changed.rows.length===1,'次数已用完，请重新核对')
  }
  const delivery_id = randomUUID()
  const deadline = cutoff(now+120000,source)
  await db.query(`INSERT INTO delivery(delivery_id,scope_id,query_id,page,fragment_digest,sent_at,deadline,source_id,reserved)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [delivery_id,scope,queryId,q.page,digest(fragment),now,deadline,source ? String(source.source_id):null,reserved])
  return available(delivery_id,deadline)
}

async function original(db:Connection,id:string) {
  const {rows:[row]} = await db.query('SELECT scope_id FROM delivery WHERE delivery_id=$1',[id])
  requireThat(row,'请核对原始交付号')
  await lock(db,String(row.scope_id))
  const {rows:[delivery]} = await db.query('SELECT * FROM delivery WHERE delivery_id=$1 FOR UPDATE',[id])
  return delivery
}

// 仅由可信取回适配器提交已持久化的成功回执，不开放给宿主或模型。
export async function confirm(db:Connection,r:Receipt,clock:()=>number) {
  const delivery = await original(db,r.delivery_id)
  const now = clock()
  const at = r.obtained_at
  requireThat(Number.isSafeInteger(at) && at<=now && at>=Number(delivery.sent_at) &&
    at<Number(delivery.deadline) && (delivery.closed_at===null || at<Number(delivery.closed_at)) &&
    r.fragment_digest===delivery.fragment_digest,'请补交原通道的有效取得证明')
  if (delivery.obtained_at!==null) {
    requireThat(Number(delivery.obtained_at)===at,'取得时间与原回执冲突',409)
  } else {
    if (now>=Number(delivery.deadline)) await release(db,r.delivery_id,Number(delivery.deadline))
    await db.query(`UPDATE delivery SET obtained_at=$2,consumed=CASE WHEN closed_at IS NULL THEN reserved ELSE 0 END
      WHERE delivery_id=$1`,[r.delivery_id,at])
    await db.query(`UPDATE database_trial SET first_delivery=$2,started_at=$3,expires_at=$4
      WHERE scope_id=$1 AND (started_at IS NULL OR started_at>$3)`,[String(delivery.scope_id),r.delivery_id,at,at+week])
  }
  return lock(db,String(delivery.scope_id))
}

export function trials(pool:Pool,clock=Date.now) {
  return {
    inspect:(key:Key) => transaction(pool,async db => {
      const {started_at,expires_at,status} = await access(db,key,clock)
      return {started_at,expires_at,status}
    }),
    reserve:(key:Key,query:Query,fragment:Fragment|null) => transaction(pool,db=>reserve(db,key,query,fragment,clock)),
    confirm:(receipt:Receipt) => transaction(pool,db=>confirm(db,receipt,clock)),
    close:(id:string) => transaction(pool,async db => {
      await original(db,id)
      await release(db,id,clock())
    })
  }
}

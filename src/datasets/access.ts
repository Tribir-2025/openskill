import { randomUUID } from 'node:crypto'
import { digest, requireThat, transaction, type Connection, type Pool } from '../db.ts'
import { AccountRequired, type Owner } from '../accounts/identity.ts'
import { quoteFor, purchase, type NativeMerchant } from '../commerce/offer.ts'
import { access, recordQuery, reserveCurrent, confirm } from './trial.ts'
import { label, projectRecord } from './hosting.ts'

export type ScopeRequest = {binding_id:string,action:string,scope:string,uid?:string}
export type ReadRequest = ScopeRequest & {operation:string,limit?:number,cursor?:string,format?:'choice-v1'|'short-answer-v1'|'written-v1'|'multi-blank-v1'}
export type Delivery = 'prepare' | 'replay' | 'ordinary' | Readonly<{delivery_id:string,receipt_digest:string}>
type Item = ReturnType<typeof projectRecord>
export type Receiver = (payload:string)=>Promise<Item[]>|Item[]

const denied = {status:'denied'} as const

function valid(input:ScopeRequest,read:boolean) {
  const allowed = ['binding_id','scope','action','uid']
  if (read) allowed.push('operation','cursor','limit','format')
  return input && Object.keys(input).every(k=>allowed.includes(k)) && input.action==='read' &&
    label(input.binding_id) && label(input.scope) && (input.uid===undefined || label(input.uid))
}

async function check(db:Connection,owner:Owner,input:ScopeRequest,clock:()=>number) {
  const state = await access(db,{owner,binding_id:input.binding_id},clock)
  const b = state.binding
  const {rows} = await db.query(`SELECT f.scopes FROM hosted_dataset h JOIN dataset_scope s ON h.source_digest=s.source_digest
    JOIN frozen_grant f ON f.grant_id=s.grant_id AND f.grant_version=s.grant_version AND f.source_digest=h.source_digest
    WHERE h.database_id=$1 AND h.data_version=$2 AND h.source_digest=$3 AND h.author=$4 AND h.isolated=0
    AND s.grant_id=$5 AND s.grant_version=$6 AND s.scope=$7 FOR SHARE`,
    [b.database_id,b.data_version,b.source_digest,b.author,b.grant_id,b.grant_version,input.scope])
  requireThat(rows.length && JSON.parse(String(rows[0].scopes)).includes(input.scope) && b.action===input.action && clock()<b.expires_at,'请核对本次授权的版本和范围')
  return state
}

function permissionError(error:unknown) {
  if ([401,403,404].includes((error as {statusCode:number})?.statusCode)) return denied
  throw error
}

async function purchaseRequired(db:Connection,state:Awaited<ReturnType<typeof check>>) {
  const {intent,plan,expires_at:offerExpiresAt} = await quoteFor(db,state)
  const {skill_id,database_id} = state.binding
  const {revision,amount,currency,units,duration_ms,publisher} = plan
  return {status:'purchase_required',database_id,expires_at:state.expires_at,
    offer:{intent,revision,amount,currency,units,publisher,expires_at:offerExpiresAt,
      duration_ms:duration_ms===null ? null : Number(duration_ms),scope:{skill_id,database_id},
      confirm_url:'/v1/database-offers/'+intent+'/confirm'}}
}

export type PurchaseTarget = ScopeRequest & {intent:string,revision:string,payment_method?:'wechat_native'}

export async function confirmOffer(pool:Pool,owner:Owner,target:PurchaseTarget,clock:()=>number,deadline:number|undefined,
    merchant:NativeMerchant|undefined,principal:string) {
  owner={...owner}
  const {intent,revision,payment_method,...input} = target
  requireThat(payment_method===undefined || (payment_method==='wechat_native' && merchant),'请核对本人选择的支付方式')
  requireThat(valid(input,false) && label(intent) && label(revision),'请核对报价和访问范围')
  return resourceTransaction(pool,clock,deadline,async (db,now)=>{
    const state=await check(db,owner,input,now)
    // 在原关联和试用行锁内校对登录主体，防止换号后按旧链接创建或查回订单。
    requireThat(label(principal) && state.scope===digest([principal,state.binding.skill_id,state.binding.database_id]),
      '请使用原报价关联的 OpenSkill 账号登录')
    const order=await purchase(db,{owner,binding_id:input.binding_id},{intent,revision,confirmed:true},now)
    if(payment_method && merchant){
      // 旧确认只建本地订单。追加扫码请求时同样要核对本人、时效、范围和原始报价。
      const {rows:[original]}=await db.query(`SELECT d.state,o.plan,o.expires_at FROM database_order d
        JOIN offer o ON o.intent=d.intent WHERE d.order_id=$1 FOR UPDATE`,[order.order_id])
      const {rows:[queued]}=await db.query('SELECT order_id FROM native_charge WHERE order_id=$1',[order.order_id])
      if(!queued && original.state==='pending'){
        const at=now()
        requireThat(state.status==='purchase_required' && state.plan?.currency==='CNY' &&
          at<Number(original.expires_at) && at<state.binding.expires_at &&
          digest(state.plan)===digest(JSON.parse(String(original.plan))),'请刷新数据库报价并重新确认',409)
        await db.query(`INSERT INTO native_charge(order_id,merchant_id,app_id,expires_at,next_attempt)
          VALUES($1,$2,$3,$4,$5)`,[order.order_id,merchant.merchantId,merchant.appId,at+600000,at])
      }
    }
    return order
  })
}

// 截止时间只来自验票服务。使用业务时钟，在等待锁、接收正文和写回之后均可回滚。
export function resourceTransaction<T>(pool:Pool,clock:()=>number,deadline:number|undefined,
  work:(db:Connection,now:()=>number)=>Promise<T>) {
  function now() {
    const at = clock()
    requireThat(deadline===undefined || (Number.isSafeInteger(deadline) && at<deadline),'请重新取得本次访问票据')
    return at
  }
  return transaction(pool,async db=>{
    now()
    const result = await work(db,now)
    now()
    return result
  })
}

export async function authorize(pool:Pool,owner:Owner,input:ScopeRequest,clock:()=>number,deadline?:number) {
  owner={...owner}
  input={...input}
  if (!valid(input,false)) return denied
  return resourceTransaction(pool,clock,deadline,async (db,now)=>{
    const state = await check(db,owner,input,now)
    if (state.status==='purchase_required') return purchaseRequired(db,state)
    const {status,binding,expires_at} = state
    return {status,database_id:binding.database_id,expires_at}
  }).catch(error=>{
    // 预检时可能刚刚解除关联，原应用需要引导本人重新登录。正式取数维持原拒绝协议。
    if(error instanceof AccountRequired)throw error
    return permissionError(error)
  })
}

// 受信排课端只读取整卷定位，不交付题面、不产生试用或付费读题回执。
export async function interviewPapers(pool:Pool,owner:Owner,input:ScopeRequest,clock:()=>number,deadline:number) {
  owner={...owner}
  input={...input}
  if(!valid(input,false) || input.uid!==undefined)return denied
  return resourceTransaction(pool,clock,deadline,async (db,now)=>{
    const state=await check(db,owner,input,now)
    if(state.status!=='available')return denied
    const {binding}=state
    const {source_digest,database_id,data_version}=binding
    const {rows}=await db.query(`SELECT uid,content,record_digest,quality_digest,question_json FROM dataset_record
      WHERE source_digest=$1 AND scope=$2
        AND question_json::jsonb->'question'->'interview_paper_position' IS NOT NULL
      ORDER BY position FOR SHARE`,[source_digest,input.scope])
    const positions=rows.map(row=>{
      const item=projectRecord(row,source_digest,input.scope,binding.author)
      requireThat('question' in item && item.question.format==='short-answer-v1','请核对模拟卷题型和发布版本')
      const q=JSON.parse(String(row.question_json)).question
      return {uid:item.uid,revision_id:q.locator,content_digest:q.authority_digest,position:q.interview_paper_position}
    })
    // 等待数据库或核验整卷可能跨过试用或付费时限。交付前按最新时刻复查权益。
    if((await check(db,owner,input,now)).status!=='available')return denied
    return {status:'available',database_id,data_version,source_digest,scope:input.scope,positions}
  }).catch(permissionError)
}

export async function read(pool:Pool,owner:Owner,input:ReadRequest,receive:Receiver,clock:()=>number,deadline?:number,deliveryMode?:Delivery) {
  const proof=typeof deliveryMode==='object' ? {...deliveryMode} : undefined
  // 内部适配器可能复用传参，等待连接前固定身份和查询，验权与取数共用这份快照。
  owner={...owner}
  input={...input}
  if (!valid(input,true) || !label(input.operation) || (input.cursor!==undefined && !label(input.cursor))) return denied
  const {limit=10,format} = input
  if (format!==undefined && format!=='choice-v1' && format!=='short-answer-v1' && format!=='written-v1' && format!=='multi-blank-v1') return denied
  requireThat(Number.isInteger(limit) && limit>=1 && limit<=50,'请选择每页 1 至 50 条记录',400)
  return resourceTransaction(pool,clock,deadline,async (db,now)=>{
    const state = await check(db,owner,input,now)
    return deliver(db,state,input,receive,now,proof??deliveryMode)
  }).catch(permissionError)
}

// 个人绑定和游客只读授权共用取数、分页、质量校验和有效交付确认。
export async function deliver(db:Connection,state:Awaited<ReturnType<typeof access>>,input:ReadRequest,
  receive:Receiver,now:()=>number,deliveryMode?:Delivery) {
  const proof=typeof deliveryMode==='object' ? deliveryMode : undefined
  const {scope,uid,operation,cursor,limit=10,format} = input
  const {binding,paid,right} = state
  const {binding_id,source_digest,database_id} = binding
  const query_digest = digest({binding_id,source_digest,scope,uid,limit,format})
  const queryKey = digest([query_digest,operation])
  let position = -1
  if (cursor) {
    const {rows:[page]} = await db.query('SELECT position FROM resource_cursor WHERE cursor_id=$1 AND query_key=$2',
      [cursor,queryKey])
    requireThat(page,'请从原查询继续翻页')
    position=Number(page.position)
  }
  const q = {operation,query_digest,page:String(position)}
  const existingOnly=!!proof || deliveryMode==='replay'
  if (existingOnly) {
    // 回执只匹配原交付，服务票据走 MCP 只重放已确认页。均不得替其他操作占号或创建报价。
    const {rows}=await db.query(`SELECT 1 FROM database_query q JOIN delivery d ON d.query_id=q.query_id
      WHERE q.scope_id=$1 AND q.binding_id=$2 AND q.operation=$3 AND q.query_digest=$4
        AND d.page=$5 AND d.closed_at IS NULL AND d.deadline>$6
        AND ${proof ? 'd.delivery_id=$7' : 'd.obtained_at IS NOT NULL'} FOR SHARE`,
      [state.scope,binding_id,operation,query_digest,q.page,state.now,...(proof?[proof.delivery_id]:[])])
    requireThat(rows.length,'请核对原操作和本页交付号',proof ? 409 : 403)
  }
  // 最后一次额度可能已预留给本查询。先核原号与待核回执，再决定是否需要报价。
  if (paid && !right) {
    const queryId = await recordQuery(db,state,q)
    const {rows:[pending]} = await db.query(`SELECT delivery_id FROM delivery
      WHERE query_id=$1 AND obtained_at IS NULL AND closed_at IS NULL AND deadline>$2
      ORDER BY sent_at LIMIT 1`,[queryId,state.now])
    const {rows} = await db.query(`SELECT 1 FROM delivery d JOIN database_entitlement e ON e.source_id=d.source_id
      WHERE d.query_id=$1 AND d.consumed=1 AND e.state='active' LIMIT 1 FOR SHARE`,[queryId])
    // 受信收件端可用原操作恢复尚未确认的最后一次。下方再次核对页码、摘要和权益。
    if (!pending && !rows.length) return existingOnly ? denied : purchaseRequired(db,state)
  }
  const {rows} = await db.query(`SELECT uid,content,record_digest,quality_digest,position,question_json FROM dataset_record
    WHERE source_digest=$1 AND scope=$2 AND position>$3 ${uid ? 'AND uid=$5' : ''}
    ${format ? `AND question_json::jsonb->'question'->>'format'=$${uid ? 6 : 5}` : ''}
    ORDER BY position LIMIT $4 FOR SHARE`,[source_digest,scope,position,limit+1,...(uid?[uid]:[]),...(format?[format]:[])])
  const items = rows.slice(0,limit).map(row=>projectRecord(row,source_digest,scope,binding.author))
  const fragment = {content:JSON.stringify(items),source_digest,quality_passed:items.length>0}
  // 普通网络票据不能确认已预留页。内部接收器仍可在原授权内核实交付，但不能接管最后一次预留。
  const resumePending = deliveryMode===undefined ? !paid || !!right : deliveryMode!=='ordinary'
  const result = await reserveCurrent(db,state,q,items.length ? fragment : null,now,resumePending)
  if (result.status==='purchase_required') return existingOnly ? denied : purchaseRequired(db,state)
  if (result.status!=='available' || !result.delivery_id) return existingOnly ? denied : {...result,database_id}
  let next_cursor:string|null = null
  if (rows.length>limit) {
    const {rows:[next]} = await db.query(`INSERT INTO resource_cursor VALUES($1,$2,$3)
      ON CONFLICT(query_key,position) DO UPDATE SET position=excluded.position RETURNING cursor_id`,
      [randomUUID(),queryKey,Number(rows[limit-1].position)])
    next_cursor=String(next.cursor_id)
  }
  // 受信服务分两次请求取回和验收。首个事务只预留，不持锁等待远程收件端。
  const {delivery_id} = result
  const {rows:[delivery]} = await db.query('SELECT obtained_at,deadline FROM delivery WHERE delivery_id=$1',[delivery_id])
  // 服务端取回票据不能借 MCP 在回执前向模型输出待核题面。
  requireThat(deliveryMode!=='replay' || delivery.obtained_at!==null,'请先由受信服务验收本次结果')
  const cutoff = Math.min(Number(delivery.deadline),binding.expires_at)
  requireThat(now()<cutoff,'请重新获取本次资源',409)
  const received = await receive(fragment.content)
  const at = now()
  requireThat(JSON.stringify(received)===fragment.content && at<cutoff,
    '请重新获取本次资源',409)
  const frame={database_id,delivery_id,items:received,next_cursor}
  if (deliveryMode==='prepare' && delivery.obtained_at===null) {
    return {status:'receipt_required',...frame}
  }
  if (proof) requireThat(proof.delivery_id===delivery_id && proof.receipt_digest===digest(frame),
    '请按原操作核对完整交付内容',409)
  const trial = await confirm(db,{delivery_id,fragment_digest:digest(fragment),
    obtained_at:delivery.obtained_at===null ? at : Number(delivery.obtained_at)},now)
  const expires_at=Number(trial.expires_at)
  if (proof) return {status:'confirmed',delivery_id,receipt_digest:proof.receipt_digest,expires_at}
  return {status:'available',...frame,expires_at}
}

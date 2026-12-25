import {channel as deliveryChannel} from '../integration.ts'
import { conditions, analyze, findChoices, queryMemo,type Search } from './search.ts'
import { interpret } from './intent.ts'
import { randomUUID } from 'node:crypto'
import { digest, requireThat, transaction, type Connection, type Pool } from '../db.ts'
import { AccountRequired, type Owner } from '../accounts/identity.ts'
import { quoteFor, purchase, type NativeMerchant } from '../commerce/offer.ts'
import { access, recordQuery, reserveCurrent, confirm } from './trial.ts'
import { label, projectRecord } from './hosting.ts'

export type ScopeRequest = {binding_id:string,action:string,scope:string,uid?:string}
export type ReadRequest = ScopeRequest & {operation:string,limit?:number,cursor?:string,search?:Search,uids?:string[],format?:'choice-plan-v2'|'choice-index-v1'|'choice-set-v1'|'choice-source-v1'|'choice-v1'|'short-answer-v1'|'written-v1'|'multi-blank-v1'}
export type Delivery = 'prepare' | 'replay' | 'ordinary' | Readonly<{delivery_id:string,receipt_digest:string}>
type Item = ReturnType<typeof projectRecord>
export type Receiver = (payload:string)=>Promise<Item[]>|Item[]

const denied = {status:'denied'} as const

function valid(input:ScopeRequest,read:boolean) {
  const allowed = ['binding_id','scope','action','uid']
  if (read) allowed.push('operation','cursor','limit','format','uids','search')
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
    const commercial=Number(state.plan?.amount)>0 && !state.paid?expires_at:null
    const window=state.window?.expires??null
    const until=window===null?commercial:commercial===null?window:Math.min(window,commercial)
    return {status,database_id:binding.database_id,expires_at:state.window?until:Number(state.plan?.amount)>0?expires_at:null}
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

export async function read(pool:Pool,owner:Owner,input:ReadRequest,receive:Receiver,clock:()=>number,deadline?:number,deliveryMode?:Delivery,receiptVersion:1|2=1) {
  const proof=typeof deliveryMode==='object' ? {...deliveryMode} : undefined
  // 内部适配器可能复用传参，等待连接前固定身份和查询，验权与取数共用这份快照。
  owner={...owner}
  input={...input}
  if (!valid(input,true) || !label(input.operation) || (input.cursor!==undefined && !label(input.cursor))) return denied
  const {limit=10,format} = input
  if (format!==undefined && format!=='choice-plan-v2' && format!=='choice-index-v1' && format!=='choice-set-v1' && format!=='choice-source-v1' && format!=='choice-v1' && format!=='short-answer-v1' && format!=='written-v1' && format!=='multi-blank-v1') return denied
  requireThat(Number.isInteger(limit) && limit>=1 && limit<=50,'请选择每页 1 至 50 条记录',400)
  let requested:number|undefined
  if(input.format==='choice-plan-v2' && input.search && typeof input.search==='object' && 'need' in input.search) {
    const task=input.search as unknown as {need:string,requested:number}
    if(deliveryMode!=='prepare' || input.uid!==undefined || input.cursor!==undefined || input.uids!==undefined ||
      Object.keys(task).sort().join(',')!=='need,requested' || !Number.isSafeInteger(task.requested) ||
      task.requested<1 || task.requested>1000000) return denied
    // 模型调用不占用数据库事务。前后独立核实绑定、试用、隔离状态和有效期。
    const partition=await resourceTransaction(pool,clock,deadline,async(db,now)=>{
      const {binding,paid,right}=await check(db,owner,input,now)
      return paid && !right ? null : digest([binding.binding_id,binding.source_digest,input.scope])
    }).catch(permissionError)
    if(typeof partition!=='string') return denied
    requested=task.requested
    input={...input,search:await interpret(task.need,partition)}
  }
  return resourceTransaction(pool,clock,deadline,async (db,now)=>{
    const state = await check(db,owner,input,now)
    const result=await deliver(db,state,input,receive,now,proof??deliveryMode,receiptVersion)
    if(receiptVersion===2 && (result.status==='available'||result.status==='confirmed') && !state.window && !(Number(state.plan?.amount)>0)){
      return {...result,expires_at:null}
    }
    if(requested!==undefined && result.status==='planned' && 'total' in result) {
      const matched=Number(result.total)
      return {...result,applied:input.search,coverage:{requested,matched,shortfall:Math.max(0,requested-matched)}}
    }
    return result
  }).catch(permissionError)
}

// 个人绑定和游客只读授权共用取数、分页、质量校验和有效交付确认。
export async function deliver(db:Connection,state:Awaited<ReturnType<typeof access>>,input:ReadRequest,
  receive:Receiver,now:()=>number,deliveryMode?:Delivery,receiptVersion:1|2=2) {
  const proof=typeof deliveryMode==='object' ? deliveryMode : undefined
  const {scope,uid,operation,cursor,limit=10,format} = input
  const {binding,paid,right} = state
  const {binding_id,source_digest,database_id} = binding
  if(format==='choice-plan-v2') {
    if(deliveryMode!=='prepare' || binding.action!=='read' || (paid && !right) ||
      uid!==undefined || cursor!=null || input.uids!==undefined) return denied
    const filter=input.search??{}
    const load=()=>analyze(db,source_digest,scope,filter)
    const summary=filter.exclude?.length ? await load() :
      await queryMemo(['plan-v2',database_id,source_digest,binding.author,scope,filter],load)
    requireThat(now()<binding.expires_at,'请重新核验本次数据授权')
    return {status:'planned',database_id,source_digest,scope,...summary}
  }
  const index = format==='choice-index-v1'
  const sourceChoice = format==='choice-source-v1' || format==='choice-set-v1'
  if ((index || sourceChoice) && (!(deliveryMode==='prepare' || proof) || binding.action!=='read')) return denied
  const uids=input.uids
  if (format==='choice-set-v1') {
    if (uid || cursor || !Array.isArray(uids) || uids.length!==limit ||
        !uids.every(label) || new Set(uids).size!==limit) return denied
  } else if (uids!==undefined) return denied
  const search=input.search
  if (search!==undefined && !index) return denied
  const query_digest = digest({binding_id,source_digest,scope,uid,limit,format,...(uids?{uids}:{}),...(search?{search}:{})})
  const queryKey = digest([query_digest,operation])
  let position = -1
  if (cursor) {
    const {rows:[page]} = await db.query('SELECT position FROM resource_cursor WHERE cursor_id=$1 AND query_key=$2',
      [cursor,queryKey])
    requireThat(page,'请从原查询继续翻页')
    position=Number(page.position)
  }
  // 规划只提供元数据。沿用绑定、范围及版本检查，不创建内容交付或消费预留。
  if(index) {
    if (proof || uid || (paid && !right)) return denied
    const load=async()=>{
      const {rows}=search ? await findChoices(db,source_digest,scope,position,limit,search)
        : await db.query(`SELECT uid,content,record_digest,quality_digest,position,question_json FROM dataset_record
        WHERE source_digest=$1 AND scope=$2 AND position>$3 AND question_json::jsonb->'question'->>'format'='choice-v1'
        ORDER BY position LIMIT $4 FOR SHARE`,[source_digest,scope,position,limit+1])
      const items=rows.slice(0,limit).map(row=>{
        const item=projectRecord(row,source_digest,scope,binding.author)
        requireThat('question' in item && item.question.format==='choice-v1','请核对题型')
        const {type,difficulty,topic_path,options}=item.question
        return {uid:item.uid,type,difficulty,topic_path,option_count:options.length,stem_digest:digest(item.content)}
      })
      return {items,next:rows.length>limit?Number(rows[limit-1].position):null}
    }
    // 权限检查在前，每次签发的游标仍绑定本次操作，个人排除条件不占用共享缓存。
    const {items,next:boundary}=search?.exclude?.length ? await load() :
      await queryMemo(['index-v1',database_id,source_digest,binding.author,scope,search??null,position,limit],load)
    let next_cursor:string|null=null
    if(boundary!==null) {
      const {rows:[next]}=await db.query(`INSERT INTO resource_cursor VALUES($1,$2,$3)
        ON CONFLICT(query_key,position) DO UPDATE SET position=excluded.position RETURNING cursor_id`,
        [randomUUID(),queryKey,boundary])
      next_cursor=String(next.cursor_id)
    }
    requireThat(now()<binding.expires_at,'请重新核验本次索引授权')
    return {status:'indexed',database_id,source_digest,scope,items,next_cursor}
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
    ${uids ? 'AND uid IN ('+uids.map((_,i)=>'$'+(i+6)).join(',')+')' : ''}
    ORDER BY position LIMIT $4 FOR SHARE`,[source_digest,scope,position,limit+1,...(uid?[uid]:[]),...(format?[sourceChoice?'choice-v1':format]:[]),...(uids??[])])
  if (uids && (rows.length!==uids.length || rows.some(row=>!uids.includes(String(row.uid))))) return denied
  const items = rows.slice(0,limit).map(row=>{
    const item=projectRecord(row,source_digest,scope,binding.author)
    if (!sourceChoice) return item
    requireThat('question' in item && item.question.format==='choice-v1','请核对题目格式')
    const {projection_digest,...base}=item
    const {correct_ids,explanation,answer_explanation}=JSON.parse(String(row.question_json)).question
    const record={...base,correct_ids,...(uids && answer_explanation?{explanation,answer_explanation}:{})}
    return {...record,projection_digest:digest({...record,scope})}
  })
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
  if(delivery.obtained_at===null){
    const tuples:string[]=[]
    const values:(string|number)[]=[delivery_id,digest(trial.principal_id),digest([binding.author,database_id]),source_digest,at]
    for(const [i,item] of items.entries()){
      const offset=values.length
      values.push(digest([binding.author,database_id,String(rows[i].uid)]),Buffer.byteLength(JSON.stringify(item)))
      tuples.push('($1,$2,$3,$4,$'+(offset+1)+',$'+(offset+2)+',$5)')
    }
    await db.query('INSERT INTO resource_usage_v1(delivery_id,actor_hash,database_hash,source_digest,uid_hash,bytes,obtained) VALUES '+
      tuples.join(',')+' ON CONFLICT DO NOTHING',values)
  }
  let expires_at=Number(trial.expires_at)
  if(state.window){
    // 已在同一事务锁住主体、技能和原库。历史开放期的旧回执重放不启动新时钟。
    if(delivery.obtained_at===null && state.window.expires===null){
      await db.query('INSERT INTO repository_window VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
        [state.window.scope,at,at+168*3600000])
    }
    const commercial=Number(state.plan?.amount)>0 && !state.paid?Number(trial.expires_at):null
    if(receiptVersion===2 && state.window.expires===null && delivery.obtained_at!==null && commercial===null){
      return proof?{status:'confirmed',delivery_id,receipt_digest:proof.receipt_digest,expires_at:null}:
        {status:'available',...frame,expires_at:null}
    }
    expires_at=state.window.expires??(delivery.obtained_at===null?at+168*3600000:binding.expires_at)
    if(commercial!==null)expires_at=Math.min(expires_at,commercial)
  }
  if (proof) return {status:'confirmed',delivery_id,receipt_digest:proof.receipt_digest,expires_at}
  return {status:'available',...frame,expires_at}
}

// 仅对已核实的受信宿主返回汇总。锁定到当前主体、任务、用途和冻结版本。
type PlanSource={binding_id:string,scope:string,task_id:string}
export async function checkPlan(db:Connection,owner:Owner,source:PlanSource,now:()=>number){
  const target={binding_id:source.binding_id,scope:source.scope,action:'read'}
  const state=await check(db,owner,target,now)
  const b=state.binding
  requireThat(state.status==='available' && b.task_id===source.task_id && b.purpose==='learn' &&
    b.app===owner.host && b.channel===deliveryChannel && b.action==='read','请重新核对数据授权')
  const until=state.plan&&Number(state.plan.amount)>0&&state.expires_at!==null?
    state.paid?(state.right?.remaining?b.expires_at:Number(state.right?.expires_at)):state.expires_at:b.expires_at
  return {...b,expires_at:Math.min(until,b.expires_at)}
}

async function computePlans(pool:Pool,owner:Owner,sources:PlanSource[],filter:Search,clock:()=>number,deadline:number){
 return resourceTransaction(pool,clock,deadline,async(db,now)=>{
  const bindings:Awaited<ReturnType<typeof checkPlan>>[]=[]
  const summaries=[]
  for(const source of sources){
    const b=await checkPlan(db,owner,source,now)
    bindings.push(b)
    const result=await queryMemo(['plan-v2',b.database_id,b.source_digest,b.author,source.scope,filter],
      ()=>analyze(db,b.source_digest,source.scope,filter))
    summaries.push({...result,topics:result.topics.filter(t=>(t.name as string).length<=96).slice(0,5),source_digest:b.source_digest})
  }
  let distinct:number|undefined
  let conflicts=0
  if(sources.length>1){
    // UID 的命名空间由原始发布者和库决定。不同来源同文不合并。
    const query=await queryMemo(['compare-v1',bindings.map((b,i)=>[b.author,b.database_id,b.source_digest,sources[i].scope]),filter],async()=>{
      const values:string[]=[]
      const branches=bindings.map((b,i)=>{
        const base=values.length
        const clause=conditions(filter,base+3)
        values.push(b.source_digest,sources[i].scope,digest([b.author,b.database_id]),...clause.values)
        return 'SELECT CAST($'+(base+3)+' AS TEXT) AS origin,uid,record_digest FROM dataset_record WHERE source_digest=$'+
          (base+1)+' AND scope=$'+(base+2)+" AND question_json::jsonb->'question'->>'format'='choice-v1' "+clause.filter
      })
      const {rows:[v]}=await db.query('WITH rows AS ('+branches.join(' UNION ALL ')+
        '), identities AS (SELECT origin,uid,count(DISTINCT record_digest) versions FROM rows GROUP BY origin,uid) '+
        'SELECT count(*)::int AS n,count(*) FILTER (WHERE versions>1)::int AS conflicts FROM identities',values)
      requireThat(v&&Number.isSafeInteger(v.n)&&Number.isSafeInteger(v.conflicts),'请核对比较结果')
      return {n:Number(v.n),conflicts:Number(v.conflicts)}
    })
    distinct=query.n;conflicts=query.conflicts
  }
  let until=deadline
  for(const [i,source] of sources.entries()){
    const latest=await checkPlan(db,owner,source,now)
    until=Math.min(until,latest.expires_at)
    requireThat(latest.source_digest===bindings[i].source_digest,'请重新核对数据授权')
  }
  requireThat(now()<until,'请重新核对数据授权')
  return {summaries,distinct,conflicts}
 })
}

// 同一用户同一授权范围的相同查询，仅在发出 SQL 前合并，重试不会搭上撤权前的在途请求。
type Results=ReturnType<typeof computePlans>
const waitingPlans=new WeakMap<Pool,Map<string,Results>>()
export async function comparePlans(pool:Pool,owner:Owner,sources:PlanSource[],filter:Search,clock:()=>number,deadline:number){
 requireThat(clock()<deadline,'请重新确认授权')
 const key=digest([owner,sources,filter,deadline])
 let batch=waitingPlans.get(pool)
 if(!batch){batch=new Map();waitingPlans.set(pool,batch)}
 let request=batch.get(key)
 if(!request){
  request=new Promise((ok,fail)=>setImmediate(()=>{
    batch!.delete(key)
    computePlans(pool,owner,sources,filter,clock,deadline).then(ok,fail)
  }))
  batch.set(key,request)
 }
 const result=await request
 requireThat(clock()<deadline,'请重新确认授权')
 return result
}
export async function planData(pool:Pool,owner:Owner,source:PlanSource,filter:Search,clock:()=>number,deadline:number){
 return (await comparePlans(pool,owner,[source],filter,clock,deadline)).summaries[0]
}

// 同一用户同一绑定的短窗口批读。只有尚未开始的请求可以合并，任何一批最多 32 个互异条件。
// 审计与计费仍走原交付接口。这里沿用 checkPlan 的授权、试用和版本锁，释放前再检查最短时限。
type Summary=Awaited<ReturnType<typeof analyze>> & {source_digest:string}
type PlanJob={filters:Search[],ok:(values:Summary[])=>void,fail:(error:unknown)=>void}
type PlanBatch={jobs:PlanJob[],filters:Map<string,Search>}
const groups=new WeakMap<Pool,Map<string,PlanBatch>>()
export function planGroup(pool:Pool,owner:Owner,source:PlanSource,filters:Search[],clock:()=>number,deadline:number){
 requireThat(filters.length>0&&filters.length<=32&&clock()<deadline,'请核对查询范围')
 const id=digest([owner,source,deadline])
 let current=groups.get(pool)
 if(!current){current=new Map();groups.set(pool,current)}
 const wanted=new Map(filters.map(f=>[digest(f),f]))
 let batch=current.get(id)
 if(!batch||batch.jobs.length>=16||new Set([...batch.filters.keys(),...wanted.keys()]).size>32){
   const fresh:PlanBatch={jobs:[],filters:new Map()}
   current.set(id,fresh)
   batch=fresh
   setTimeout(async()=>{
     if(current!.get(id)===fresh)current!.delete(id)
     try{
       const values=await resourceTransaction(pool,clock,deadline,async(db,now)=>{
         const b=await checkPlan(db,owner,source,now)
         const memo=new Map<string,Summary>()
         for(const [hash,filter] of fresh.filters){
           const result=await queryMemo(['plan-v2',b.database_id,b.source_digest,b.author,source.scope,filter],
             ()=>analyze(db,b.source_digest,source.scope,filter))
           memo.set(hash,{...result,topics:result.topics.filter(t=>(t.name as string).length<=96).slice(0,5),source_digest:b.source_digest})
         }
         requireThat(now()<b.expires_at,'请重新核对数据授权')
         return {memo,expires:b.expires_at}
       })
       requireThat(clock()<Math.min(deadline,values.expires),'请重新核对数据授权')
       for(const job of fresh.jobs)job.ok(job.filters.map(f=>values.memo.get(digest(f))!))
     }catch(error){for(const job of fresh.jobs)job.fail(error)}
   },6)
 }
 for(const [hash,filter] of wanted)batch.filters.set(hash,filter)
 return new Promise<Summary[]>((ok,fail)=>batch!.jobs.push({filters,ok,fail}))
}

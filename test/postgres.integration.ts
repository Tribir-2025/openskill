import {contend,interrupt} from '../examples/faults.ts'
import {stores} from '../examples/load.ts'
import {channel} from '../src/integration.ts'
import {direct,fixtureRole,loginArgs,newRole} from './postgres-roles.ts'
import {sample} from './standalone.ts'
import { spawn, execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { digest, transaction, type Pool } from '../src/db.ts'
import { service } from './approved.ts'
import { service as httpService } from '../src/service.ts'
import {runTask} from '../src/tasks/worker.ts'
import { commerce } from '../src/commerce/order.ts'
import {administration} from '../src/rights/administration.ts'
import { trials } from '../src/datasets/trial.ts'

async function sharedRead(first:Pool,second:Pool){
  const {scope}=await import('../src/context/operations.ts')
  const {registry}=await import('../src/context/store.ts')
  const actor=scope({id:digest('owner'),client:'web',role:'author',
    permissions:['library:read','library:write'],expires:Date.now()+60000},{})
  const options={scanner:async()=>({engine:'synthetic',status:'clean' as const})}
  const source={kind:'document',id:'concurrent',version:'one'}
  const ref=digest([actor.id,source.kind,source.id,source.version])
  const read=(db:import('../src/db.ts').Connection)=>registry(db,actor,'source.get',{...source,section:'note'},options)
  await transaction(first,db=>registry(db,actor,'source.put',{...source,content:{note:'Public example.'}},options))
  await transaction(first,async db=>{
    await read(db)
    // A reader can share this policy. No writer may overtake it.
    await transaction(second,peer=>peer.query('SELECT ref FROM context_policy WHERE ref=$1 FOR SHARE NOWAIT',[ref]))
    await assert.rejects(transaction(second,peer=>peer.query(
      'SELECT ref FROM context_policy WHERE ref=$1 FOR UPDATE NOWAIT',[ref])),{code:'55P03'})
  })
  await transaction(second,db=>registry(db,actor,'source.manage',{...source,action:'revoke'},options))
  await assert.rejects(transaction(first,read),/source_unavailable/)
}

const live=process.argv[2]==='--clamd'
const path=process.argv[3]
if(process.argv.length>2) {
  assert.ok(live && path?.startsWith('/') && process.argv.length===4,
    '实机验证请使用 --clamd 和本机套接字绝对路径')
  assert.ok(process.env.PGDATABASE==='openskill_test','实机验证需要 openskill_test 隔离库')
}

// 仅供隔离测试库。每个事务起独立 psql 连接，每次运行使用新 schema。
const schema = 'openskill_' + randomBytes(10).toString('hex')
const args = ['-X','-qAt','-v','ON_ERROR_STOP=1']
function connections(role=''):Pool {
  return {async connect() {
    const pg = spawn('psql',[...args,...loginArgs(role)],{stdio:['pipe','pipe','inherit']})
    const lines = createInterface({input:pg.stdout})[Symbol.asyncIterator]()
    let closed=false
    pg.stdin.write('SET search_path TO '+schema+'; SET lock_timeout TO 5000;\n')
    return {
      async query(sql,params=[]) {
        // 权限拒绝时 psql 已按 ON_ERROR_STOP 退出，回滚不能再写已关闭的管道。
        if(closed)throw Error('测试库连接结束')
        const tag = '$v' + randomBytes(16).toString('hex') + '$'
        const bound = sql.replace(/\$(\d+)/g,(_,index)=>{
          const value = params[Number(index)-1]
          return typeof value==='string' ? tag+value+tag : value===null ? 'NULL' : String(value)
        })
        const explain = /^\s*EXPLAIN\b/i.test(sql)
        const result = !explain && (/^\s*SELECT\b/i.test(sql) || /\bRETURNING\b/i.test(sql))
        const command = result ? 'WITH records AS (' + bound + ') SELECT row_to_json(records) FROM records' : bound
        pg.stdin.write(command+';\n\\echo end\n')
        const rows = []
        while (true) {
          const line = await lines.next()
          if (line.done) {
            closed=true
            throw Error('测试库连接结束')
          }
          if (line.value==='end') break
          // EXPLAIN 不支持包装成记录集。按 pg 的文本计划行返回，数据库报错仍由 ON_ERROR_STOP 中止。
          rows.push(explain?{'QUERY PLAN':line.value}:JSON.parse(line.value))
        }
        return {rows}
      },
      release() { pg.stdin.end() }
    }
  }}
}
const pool=connections()

const grant=readFileSync(new URL('../src/runtime-grants.sql',import.meta.url),'utf8')
function applyGrants(role:string) {
  execFileSync('psql',[...args,'-v','os_schema='+schema,'-v','os_runtime='+role],{input:grant,stdio:'pipe'})
}
function createRuntime(role:string):Pool {
  execFileSync('psql',args,{input:newRole(role)})
  applyGrants(role)
  return asRole(role)
}
function asRole(role:string):Pool {
  return {connect:async()=>{
    const db=await connections(role).connect()
    await db.query('SET ROLE '+role)
    return db
  }}
}
function dropRuntime(role:string) {
  if(direct(role))return // Dropping this test's schema removes all object grants.
  execFileSync('psql',args,{input:`REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${role};
    REVOKE USAGE ON SCHEMA ${schema} FROM ${role};
    DROP ROLE ${role};`})
}

function cleanup(roles:string[]){
  const drops=roles.filter(r=>!direct(r)).map(r=>'DROP ROLE IF EXISTS '+r+';').join('\n')
  execFileSync('psql',args,{input:'DROP SCHEMA IF EXISTS '+schema+' CASCADE;\n'+drops,stdio:'pipe'})
}

if (process.env.PGDATABASE === 'openskill_test') test('PostgreSQL 独立连接并发争用同一主体跨宿主的首次交付及最后一次额度', async t => {
  const role=fixtureRole(schema+'_http','api')
  const cashier=fixtureRole(schema+'_settlement','settlement')
  t.after(()=>cleanup([role,cashier]))
  assert.equal(process.env.PGDATABASE,'openskill_test')
  const exec = (input:string) => execFileSync('psql',args,{input})
  exec('CREATE SCHEMA '+schema+'; SET search_path TO '+schema+';\n'+readFileSync(new URL('../src/schema.sql',import.meta.url),'utf8'))
  const upgrade=readFileSync(new URL('../src/upgrade-member-task.sql',import.meta.url),'utf8')
  exec('SET search_path TO '+schema+';\n'+upgrade+'\n'+upgrade)
  let at = 1700000000000
  const runtime=createRuntime(role)
  if(direct(role)){
    process.env.OPENSKILL_TEST_SCHEMA=schema
    const pair=stores()
    try{await contend(pair.map(s=>s.pool));await interrupt();await sharedRead(pair[0].pool,pair[1].pool)}
    finally{
      delete process.env.OPENSKILL_TEST_SCHEMA
      for(const s of pair){
        if('end' in s.pool)await s.pool.end()
        s.sqlite.close()
      }
    }
  }else await contend([runtime,asRole(role)],1)
  const api=httpService(runtime,()=>at)
  const trusted=service(pool,()=>at)
  const trial=trials(runtime,()=>at)
  const data = {database_id:'bank',data_version:'v1',author:'teacher',records:[
    {uid:'a',scope:'chapter',content:'比较 1/3 和 1/2 的大小。'},
    {uid:'b',scope:'chapter',content:'将 1/3 化为分母为 6 的分数。'},
    {uid:'c',scope:'private',content:'写出与 1/3 相等的分数。'}]}
  await trusted.hostDataset({reviewed:true,permitted:true,source_digest:digest(data),
    quality:data.records.map(r=>({record_digest:digest(r),complete:true,safe_for_practice:true}))},data)
  const source_digest = digest(data)
  const manifest = {skill_id:'math',version:'1',name:'分数',category:'business',publisher:'teacher',
    package_digest:digest(sample('math')),sources:[],capabilities:['outline'],dependencies:[],
    datasets:[{database_id:'bank',data_version:'v1',author:'teacher',source_digest,actions:['read']}]}
  const seed = (s:string)=>exec('SET search_path TO '+schema+';\n'+s)
  const bind = async (app:string) => {
    const scope = {channel,app,purpose:'learn'}
    const owner = {host:app,subject:'u',owner_version:1}
    const identity={owner,session:app}
    seed(`INSERT INTO principal_link VALUES ('${app}','u',1,'principal',1);
      INSERT INTO dataset_grant VALUES ('${app}','principal','${app}','math','1','bank','v1',1,'learn','task','read',1900000000000,NULL,0,'u',1,'${channel}');`)
    await trusted.publish({...scope,manifest_digest:digest(manifest),rank:1,reviewed:true,permitted:true},manifest,sample('math'))
    const selected = {...scope,skill_id:'math',version:'1',package_digest:manifest.package_digest}
    const page=await api.catalog({...scope,limit:1})
    assert.equal(page.items[0].skill_id,'math')
    assert.equal(page.next_cursor,null)
    assert.equal(await api.fetch(selected),sample('math'))
    const task = await api.submit(identity,{...selected,operation:'test',capability:'outline',input_ref:'ref'})
    const target = {skill_id:manifest.skill_id,capability:'outline'}
    const late = (await trusted.claimTask({...target,task_id:task.task_id}))!
    await api.cancel(identity,task)
    await assert.rejects(trusted.finishTask(late,{task_id:task.task_id,request_digest:late.request_digest,
      result_ref:'late',artifact_digest:digest('迟到结果'),source_digest}))
    const input = {...selected,operation:'race',capability:'outline',input_ref:'ref'}
    const original = await api.submit(identity,input)
    const requestTask={...target,task_id:original.task_id}
    const attempts=await Promise.all([trusted.claimTask(requestTask),trusted.claimTask(requestTask)])
    const workers=attempts.filter(work=>work!==null)
    assert.equal(workers.length,1)
    const active=workers[0]
    assert.equal(active.task_id,original.task_id)
    const proof={task_id:original.task_id,request_digest:active.request_digest,result_ref:'result',
      artifact_digest:digest('已验证结果'),source_digest}
    const [first,retry]=await Promise.all([trusted.finishTask(active,proof),trusted.finishTask(active,proof)])
    assert.equal(first.state,'ready')
    assert.deepEqual(first,retry)
    assert.deepEqual(await trusted.taskReceipt(active),first)
    const [,status] = await Promise.all([api.submit(identity,input),api.status(identity,original),api.renew(identity,original.task_id)])
    assert.equal(status.state,'ready')
    await trusted.allowScope(app,1,source_digest,'chapter')
    const intent = {operation:'op',task_id:'task',owner_version:1,selections:[{...selected,database_id:'bank',
      action:'read',grant_id:app,grant_version:1}]}
    const request = {...intent,digest:digest(intent)}
    const [a,b] = await Promise.all([api.accept(owner,request),api.accept(owner,request)])
    assert.deepEqual(a,b)
    return {owner,binding_id:a.bindings[0].binding_id}
  }
  const keys = await Promise.all([bind('web'),bind('mobile')])
  const blockedWrite=(sql:string)=>assert.throws(()=>execFileSync('psql',[...args,...loginArgs(role)],{
    input:`SET search_path TO ${schema}; SET ROLE ${role}; BEGIN; ${sql}; ROLLBACK;`,stdio:'pipe'
  }),/运行角色/)
  blockedWrite("UPDATE guest_task SET state='cancelled' WHERE state='ready'")
  blockedWrite("UPDATE guest_task SET operation='changed' WHERE state='cancelled'")
  blockedWrite(`INSERT INTO guest_task(task_id,session_digest,operation,request_digest,skill_id,version,capability,
    input_ref,state,owner_digest) VALUES('other','guest','op','digest','math','1','outline','input','ready','owner')`)
  let ticketTime=at
  const short=httpService(runtime,()=>ticketTime)
  const expired=await short.read(keys[0].owner,{binding_id:keys[0].binding_id,scope:'chapter',action:'read',
    operation:'short'},payload=>{ticketTime++;return JSON.parse(payload)},at+1)
  assert.equal(ticketTime,at+1)
  assert.equal(expired.status,'denied')
  assert.equal(seed('SELECT count(*) FROM delivery;').toString().trim(),'0')
  assert.equal(seed('SELECT count(*) FROM database_trial WHERE started_at IS NOT NULL;').toString().trim(),'0')
  let logical=at
  const worker=service(pool,()=>logical)
  const target={skill_id:'math',capability:'outline'}
  const original=await worker.submit('web',{...target,channel,app:'web',purpose:'learn',
    version:'1',package_digest:manifest.package_digest,operation:'timeout',input_ref:'approved-input'})
  const staleLease=(await worker.claimTask(target))!
  logical=staleLease.expires_at
  const [,...claims]=await Promise.all([
    assert.rejects(worker.renewTask(staleLease)),worker.claimTask(target),worker.claimTask(target)])
  const winners=claims.filter(r=>r!==null)
  assert.equal(winners.length,1)
  const active=winners[0]!
  assert.equal(active.recovering,true)
  assert.equal(active.task_id,original.task_id)
  assert.notEqual(active.attempt_id,staleLease.attempt_id)
  assert.equal((await worker.taskReceipt(staleLease)).state,'obsolete')
  await assert.rejects(worker.failTask(staleLease))
  assert.equal((await worker.cancel('web',original)).state,'cancelled')
  await assert.rejects(worker.renewTask(active))
  assert.equal((await worker.taskReceipt(active)).state,'cancelled')
  const equalLease=service(pool,()=>logical,{leaseMs:60_000,lifetimeMs:60_000})
  const checked=await equalLease.submit('web',{...target,channel,app:'web',purpose:'learn',
    version:'1',package_digest:manifest.package_digest,operation:'recheck',input_ref:'approved-input'})
  let starts=0,verified=0
  const port={
    async inspect() {
      return starts ? {state:'ready' as const,result_ref:'rechecked'} : {state:'absent' as const}
    },
    async start(){ starts++; return {state:'running' as const} },
    async verify(job:{task_id:string,request_digest:string}){
      verified++
      return {task_id:job.task_id,request_digest:job.request_digest,result_ref:'rechecked',
        artifact_digest:digest('读回已核验'),source_digest}
    }
  }
  assert.equal((await runTask(equalLease,target,port))?.state,'running')
  assert.equal(await runTask(equalLease,target,port),null)
  logical+=1_000
  const completions=await Promise.all([runTask(equalLease,target,port),runTask(equalLease,target,port)])
  assert.equal(completions.filter(c=>c?.state==='ready').length,1)
  assert.equal(completions.filter(c=>c===null).length,1)
  assert.equal(starts,1)
  assert.equal(verified,1)
  assert.equal((await equalLease.status('web',checked)).state,'ready')
  const fragment = {source_digest,quality_passed:true,content:'完整题目'}
  const race = (operation:string) => Promise.all(keys.map(key=>trial.reserve(key,
    {operation,query_digest:digest('query'),page:'1'},fragment)))
  const first = await race('first')
  assert.deepEqual(first.map(r=>r.status).sort(),['available','checking'])
  assert.equal(first[0].delivery_id,first[1].delivery_id)
  const receipt = {delivery_id:first[0].delivery_id!,obtained_at:at,fragment_digest:digest(fragment)}
  await Promise.all([trial.confirm(receipt),trial.confirm(receipt)])
  at+=168*3600000
  seed(`INSERT INTO pricing VALUES ('math','bank','teacher','r1',1000,'CNY',1,NULL,700);
    INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial;`)
  const last = await race('next')
  assert.deepEqual(last.map(r=>r.status).sort(),['available','purchase_required'])
  await trial.close(last.find(r=>r.status==='available')!.delivery_id!)
  assert.equal((await trial.inspect(keys[0])).status,'available')
  seed("UPDATE database_entitlement SET state='revoked' WHERE source_id='one';")
  const shop = commerce(runtime,()=>at)
  // 实收和纠错不得依赖建表账号，也不能复用普通接口账号。
  exec(newRole(cashier))
  const authorize=(name:string)=>execFileSync('psql',[...args,'-v','os_schema='+schema,'-v','os_settlement='+name],
    {input:readFileSync(new URL('../src/settlement-grants.sql',import.meta.url),'utf8'),stdio:'pipe'})
  assert.throws(()=>authorize(role),/多余权限/)
  for(const privilege of ['UPDATE(amount) ON payment','SELECT ON private_skill','INSERT ON database_order',
    'UPDATE(remaining) ON database_entitlement','UPDATE(settled) ON allocation','DELETE ON commerce_event']){
    seed(`GRANT ${privilege} TO ${cashier};`)
    assert.throws(()=>authorize(cashier),/多余权限/)
    assert.equal(seed(`SELECT has_table_privilege('${cashier}','payment','INSERT');`).toString().trim(),'f')
    seed(`REVOKE ${privilege} FROM ${cashier};`)
  }
  authorize(cashier)
  authorize(cashier)
  for(const sql of ['SELECT archive FROM private_dataset','SELECT principal_id FROM database_trial',
    'UPDATE payment SET amount=1','UPDATE allocation SET settled=1','UPDATE database_entitlement SET remaining=1',
    'UPDATE offer SET plan=plan','UPDATE database_trial SET started_at=1','DELETE FROM correction',
    "INSERT INTO database_order VALUES('other','intent','scope','pending')"]){
    assert.throws(()=>execFileSync('psql',[...args,...loginArgs(cashier)],{input:`SET search_path TO ${schema}; SET ROLE ${cashier}; BEGIN; ${sql}; ROLLBACK;`,
      stdio:'pipe'}),/permission denied/)
  }
  const settlement=commerce(asRole(cashier),()=>at)
  const [q1,q2] = await Promise.all(keys.map(key=>shop.offer(key)))
  assert.equal(q1.intent,q2.intent)
  const status=(intent=q1.intent)=>api.offerStatus(keys[1].owner,intent,at+1000,'principal')
  assert.equal((await status()).quote_status,'current')
  assert.equal((await status()).order,null)
  assert.equal(Object.hasOwn(q1.plan,'lock_hint'),false)
  const [order,duplicate] = await Promise.all(keys.map(key=>shop.purchase(key,{intent:q1.intent,revision:'r1',confirmed:true})))
  assert.deepEqual(order,duplicate)
  assert.deepEqual((await status()).order,{...order,state:'pending',entitlement:null})
  const events = ['a','b'].map(channel=>({channel,order_id:order.order_id,transaction_id:'t1',amount:1000,
    currency:'CNY',evidence_digest:digest(channel),verified:true}))
  const results = await Promise.all(events.map(event=>settlement.payment(event)))
  assert.deepEqual([...results].sort(),['fulfilled','refund_required'])
  const payment = events[results.indexOf('fulfilled')]
  assert.equal(await settlement.payment(payment),'fulfilled')
  assert.deepEqual((await status()).order,{...order,state:'fulfilled',entitlement:'active'})
  const correction = {...payment,correction_id:'reverse',state:'refunded'}
  await Promise.all([settlement.correct(correction),settlement.correct(correction)])
  assert.equal((await status()).order?.entitlement,'revoked')
  assert.equal((await trial.inspect(keys[0])).status,'purchase_required')
  assert.equal(seed('SELECT SUM(amount) FROM allocation;').toString().trim(),'0')

  const stale = await shop.offer(keys[0])
  seed("UPDATE pricing SET revision='r2';")
  assert.equal((await status(stale.intent)).quote_status,'changed')
  const latest = await shop.offer(keys[1])
  const newest = await shop.purchase(keys[1],{intent:latest.intent,revision:'r2',confirmed:true})
  await assert.rejects(shop.purchase(keys[0],{intent:stale.intent,revision:'r1',confirmed:true}),{statusCode:409})
  assert.equal(seed("SELECT order_id FROM database_order WHERE state='pending';").toString().trim(),newest.order_id)
  await shop.cancel(keys[0],newest.order_id)
  seed("UPDATE pricing SET revision='r3';")

  const pending = await shop.offer(keys[0])
  const old = await shop.purchase(keys[0],{intent:pending.intent,revision:'r3',confirmed:true})
  at+=600000
  const renewed = await shop.offer(keys[1])
  const fresh = await shop.purchase(keys[1],{intent:renewed.intent,revision:'r3',confirmed:true})
  const late = {...events[0],order_id:old.order_id,transaction_id:'late'}
  const current = {...events[1],order_id:fresh.order_id,transaction_id:'current'}
  assert.deepEqual(await Promise.all([settlement.payment(late),settlement.payment(current),settlement.payment(late)]),
    ['refund_required','fulfilled','refund_required'])
  assert.equal(seed('SELECT SUM(amount) FROM allocation;').toString().trim(),'700')
  assert.equal(seed("SELECT COUNT(*) FROM database_entitlement WHERE state='active';").toString().trim(),'1')
  blockedWrite("UPDATE database_order SET state='pending' WHERE state='cancelled'")
  blockedWrite("UPDATE database_order SET state='cancelled' WHERE state='fulfilled'")
  blockedWrite("INSERT INTO database_order VALUES('other','intent','scope','fulfilled')")
  seed(`GRANT INSERT(order_id) ON payment TO ${role};`)
  blockedWrite("UPDATE database_order SET state='pending' WHERE state='fulfilled'")
  seed(`REVOKE INSERT(order_id) ON payment FROM ${role};`)


  // T09 实际托管正文。共享主体的两端只剩一份按次授权，只有成功的一端能继续翻页。
  await Promise.all(keys.map(({owner})=>assert.rejects(trusted.allowScope(owner.host,1,source_digest,'private'),{statusCode:409})))
  const queries = await Promise.all(keys.map(async ({owner,binding_id})=>{
    await trusted.allowScope(owner.host,1,source_digest,'chapter')
    const request = {binding_id,scope:'chapter',action:'read'}
    assert.equal((await api.authorize(owner,request)).status,'available')
    return {...request,operation:'resource',limit:1}
  }))
  const receive = JSON.parse
  const {binding_id,operation,scope,limit} = queries[0]
  const query_digest = digest({binding_id,source_digest,scope,limit})
  const held = await trial.reserve(keys[0],{operation,query_digest,page:'-1'},
    {quality_passed:true,source_digest,content:JSON.stringify([{uid:'a',content:data.records[0].content,source_digest}])})
  assert.ok(held.delivery_id)
  const retries = await Promise.all([0,1].map(()=>api.read(keys[0].owner,queries[0],receive)))
  for (const retry of retries) assert.deepEqual(retry,{status:'checking',database_id:'bank',delivery_id:held.delivery_id})
  await trial.close(held.delivery_id)
  await assert.rejects(api.read(keys[0].owner,queries[0],()=>{throw Error('未接收')}),/未接收/)
  const pages = await Promise.all(keys.map(({owner},i)=>api.read(owner,queries[i],receive)))
  assert.deepEqual(pages.map(r=>r.status).sort(),['available','purchase_required'])
  const index = pages.findIndex(r=>r.status==='available')
  const page = pages[index]
  assert.ok('next_cursor' in page && page.next_cursor)
  const {owner} = keys[index]
  const request = {...queries[index],cursor:page.next_cursor}
  const next = await api.read(owner,request,receive)
  assert.ok('items' in next && next.items[0].uid==='b')
  assert.deepEqual(await api.read(owner,queries[index],receive),page)
  assert.equal(seed('SELECT SUM(consumed) FROM delivery;').toString().trim(),'1')
  {
    // 本人确认后只登记一次，渠道等待不占订单事务。发出后无应答也只能按原单查回。
    const {config:merchant27,signedReply}=await import('./wechat-notice.ts')
    const {processCharge}=await import('../src/settlement.ts')
    const checkout=httpService(runtime,()=>at,undefined,merchant27)
    const requestNative=async()=>{
      const proposal=await shop.offer(keys[0])
      const receipts=await Promise.all(keys.map(({owner,binding_id})=>checkout.confirmOffer(owner,{
        intent:proposal.intent,revision:'r3',binding_id,scope:'chapter',action:'read',payment_method:'wechat_native'
      },at+5000,'principal')))
      assert.deepEqual(receipts[0],receipts[1])
      return {intent:proposal.intent,id:receipts[0].order_id}
    }
    const protectedOffer=await shop.offer(keys[0])
    await assert.rejects(checkout.offerStatus(keys[1].owner,protectedOffer.intent,at+5000,'other'),/原报价关联/)
    await assert.rejects(checkout.confirmOffer(keys[0].owner,{
      intent:protectedOffer.intent,revision:'r3',binding_id:keys[0].binding_id,scope:'chapter',action:'read',
      payment_method:'wechat_native'
    },at+5000,'other'),/原报价关联/)
    assert.equal(seed("SELECT COUNT(*) FROM native_charge;").toString().trim(),'0')
    const pendingNative=await requestNative()
    assert.equal(seed("SELECT COUNT(*) FROM native_charge;").toString().trim(),'1')
    const billing=asRole(cashier)
    const merchantClock=()=>at
    const queryStatus=async (intent:string)=>checkout.offerStatus(keys[1].owner,intent,at+5000,'principal')
    const link='weixin://wxpay/bizpayurl?pr=local'
    let sent=0
    const port={
      async create(id:string,amount:number,expires:number){
        assert.equal(id,pendingNative.id)
        assert.equal(amount,1000)
        assert.ok(expires>at)
        // 外呼时另一连接能立即更新原订单。
        seed(`BEGIN; SELECT order_id FROM database_order WHERE order_id='${id}' FOR UPDATE NOWAIT; ROLLBACK;`)
        sent++
        return link
      },
      query:async()=>({state:'waiting' as const})
    }
    assert.equal(await processCharge(billing,{...merchant27,merchantId:'9999'},port,merchantClock),null)
    const editing=await runtime.connect()
    try {
      await editing.query('BEGIN')
      await editing.query("UPDATE database_order SET state='cancelled' WHERE order_id=$1",[pendingNative.id])
      assert.equal(await processCharge(billing,merchant27,port,merchantClock),null)
      assert.equal(sent,0)
    } finally {
      await editing.query('ROLLBACK')
      editing.release()
    }
    // 两个领取事务都退出后再检查外呼期间的锁。竞争者短暂持有的行锁不能算在发单者头上。
    const release=Promise.withResolvers<void>()
    const racingPort={...port,async create(...args:Parameters<typeof port.create>){
      await release.promise
      return port.create(...args)
    }}
    const attempts=[1,2].map(()=>processCharge(billing,merchant27,racingPort,merchantClock))
    const stalled=new Promise<never>((_,reject)=>{
      setTimeout(()=>reject(Error('等待另一领取者退出超时')),5000).unref()
    })
    try {
      assert.equal(await Promise.race([...attempts,stalled]),null)
    } finally {
      release.resolve()
    }
    const outcomes=await Promise.all(attempts)
    assert.equal(outcomes.filter(Boolean).length,1)
    assert.equal(sent,1)
    assert.equal((await queryStatus(pendingNative.intent)).order?.native?.code_url,link)
    await shop.cancel(keys[0],pendingNative.id)
    assert.equal((await queryStatus(pendingNative.intent)).order?.native,undefined)
    at+=610000
    const closedPort={...port,query:async()=>({state:'closed' as const})}
    await processCharge(billing,merchant27,closedPort,merchantClock)
    const cancelled=await requestNative()
    await shop.cancel(keys[0],cancelled.id)
    const avoid={...port,async create(){sent++;return link}}
    assert.equal(await processCharge(billing,merchant27,avoid,merchantClock),'closed')
    assert.equal(sent,1)
    const paused=await requestNative()
    const delayed={async connect(){
      const db=await billing.connect()
      return {...db,async query(sql:string,params?:(string|number|null)[]){
        const result=await db.query(sql,params)
        if(sql==='COMMIT')at+=31000
        return result
      }}
    }}
    assert.equal(await processCharge(delayed,merchant27,avoid,merchantClock),'stale')
    assert.equal(sent,1)
    await processCharge(billing,merchant27,closedPort,merchantClock)
    await shop.cancel(keys[0],paused.id)
    const other=await requestNative()
    await processCharge(billing,merchant27,avoid,merchantClock)
    const secondChannel={channel:'independent',order_id:other.id,transaction_id:'external-1',
      currency:'CNY',amount:1000,evidence_digest:digest('other'),verified:true}
    assert.equal(await settlement.payment(secondChannel),'fulfilled')
    let queried=0
    at+=61000
    await processCharge(billing,merchant27,{...avoid,async query(order_id:string){
      queried++
      return {state:'paid' as const,notice:{id:'synthetic-27',evidence:'已验证的合成查单',
        fact:{kind:'payment' as const,transaction_id:'extra27',order_id,channel:'wechatpay:'+merchant27.merchantId,
          amount:1000,currency:'CNY' as const}}}
    }},merchantClock)
    assert.equal(queried,1)
    const {processOne:postNative}=await import('../src/settlement.ts')
    assert.equal(await postNative(billing,merchantClock),'done')
    assert.equal(seed("SELECT result FROM payment WHERE transaction_id='extra27';").toString().trim(),'refund_required')
    assert.equal(seed(`SELECT COUNT(*) FROM database_entitlement WHERE source_id='${other.id}';`).toString().trim(),'1')
    assert.equal(seed(`SELECT SUM(amount) FROM allocation WHERE order_id='${other.id}';`).toString().trim(),'700')
    await settlement.correct({...secondChannel,correction_id:'reverse',state:'refunded'})
    assert.equal(sent,2)
    const uncertain=await requestNative()
    const timeoutPort={...port,async create(){sent++;throw Error('等待超时')}}
    await processCharge(billing,merchant27,timeoutPort,merchantClock)
    assert.equal(sent,3)
    at+=61000
    const {paid:paid27,fixture:notify27,key:key27}=await import('./wechat-notice.ts')
    const {wechatNative}=await import('../src/commerce/wechat-native.ts')
    const {generateKeyPairSync}=await import('node:crypto')
    const privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}).toString()
    const amountFact={...paid27,out_trade_no:uncertain.id.replaceAll('-',''),transaction_id:'4200000727'}
    const live=wechatNative(merchant27,{serial:'AB98',publicKeyId:'PUB_KEY_ID_101',
      notifyUrl:'https://store.example/v1/notifications/wechatpay'},privateKey,merchantClock,async (url,options)=>{
        assert.equal(options?.method,'GET')
        assert.ok(String(url).includes(amountFact.out_trade_no))
        return signedReply(amountFact,at)
      })
    await processCharge(billing,merchant27,live,merchantClock)
    assert.equal((await queryStatus(uncertain.intent)).order?.state,'pending')
    const settlementApi=await import('../src/settlement.ts')
    assert.equal(await settlementApi.processOne(billing,merchantClock),'done')
    assert.equal((await queryStatus(uncertain.intent)).order?.state,'fulfilled')
    const webhook=settlementApi.buildReceiver(billing,merchant27,key27,merchantClock)
    const signed=notify27(amountFact,'TRANSACTION.SUCCESS',Math.floor(at/1000)*1000)
    try{
      assert.equal((await webhook.inject({method:'POST',url:'/v1/notifications/wechatpay',headers:{
        ...signed.headers,'content-type':'application/json'},payload:signed.raw})).statusCode,204)
    }finally{await webhook.close()}
    assert.equal(await settlementApi.processOne(billing,merchantClock),'done')
    assert.equal(seed(`SELECT COUNT(*) FROM payment WHERE order_id='${uncertain.id}';`).toString().trim(),'1')
    assert.equal(seed(`SELECT SUM(amount) FROM allocation WHERE order_id='${uncertain.id}';`).toString().trim(),'700')
    await settlement.correct({channel:'wechatpay:'+merchant27.merchantId,transaction_id:amountFact.transaction_id,
      amount:1000,state:'refunded',correction_id:'return-27',verified:true})
  }
  // 游客不借用应用的个人授权。与正式 HTTP 使用相同的受限角色，两个独立事务并发首读。
  const visitor=digest('合成游客')
  let visitorTime=at
  const guestApi=httpService(runtime,()=>visitorTime)
  const inspect={app:'web',channel,purpose:'learn',skill_id:'math',version:'1',
    package_digest:manifest.package_digest,manifest_digest:digest(manifest),database_id:'bank'}
  await administration(pool,()=>visitorTime).openTrial({...inspect,operation:'open',scopes:['chapter'],
    expires_at:1900000000000},{confirmed:true,evidence_digest:digest('已审核')})
  assert.equal((await guestApi.inspectTrial(visitor,inspect)).expires_at,null)
  const visit={...inspect,scope:'chapter',operation:'try',limit:1}
  const copies=await Promise.all([1,2].map(()=>guestApi.guestRead(visitor,visit,JSON.parse)))
  assert.equal(copies[0].status,'available')
  assert.deepEqual(copies[0],copies[1])
  visitorTime+=168*3600000
  await assert.rejects(guestApi.guestRead(visitor,visit,JSON.parse),{code:'guest_trial_expired'})
  assert.equal(seed("SELECT count(*) FROM database_trial WHERE principal_id LIKE 'guest:%';").toString().trim(),'1')
  assert.equal(seed("SELECT count(*) FROM offer o JOIN database_trial t USING(scope_id) WHERE t.principal_id LIKE 'guest:%';").toString().trim(),'0')
  await trusted.isolateDataset('bank','v1')
  assert.equal((await api.read(owner,request,receive)).status,'denied')
  assert.equal(await trusted.revokeGrant(owner.host,1),at)
  assert.equal(await trusted.revokeGrant(owner.host,1),at)

  // 让另一个真实会话在定价行上等待，确认阻塞后再推进可信时钟。
  const blocker = await pool.connect()
  const waiting = await runtime.connect()
  const {rows:[session]} = await waiting.query('SELECT pg_backend_pid() AS pid')
  await blocker.query('BEGIN')
  await blocker.query('SELECT * FROM pricing FOR UPDATE')
  const blockedTrial = trials({connect:async () => waiting},()=>at)
  const blocked = assert.rejects(blockedTrial.reserve(keys[1-index],
    {operation:'after-expiry',query_digest:digest('query'),page:'1'},fragment),/授权/)
  try {
    const timeout = Date.now()+3000
    while (true) {
      const {rows:[state]} = await blocker.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked',
        [Number(session.pid)])
      if (state.blocked) break
      assert.ok(Date.now()<timeout,'未观察到 PostgreSQL 定价行锁等待')
      await new Promise(resolve=>setTimeout(resolve,10))
    }
    at=1900000000000
  } finally {
    await blocker.query('ROLLBACK')
    blocker.release()
    await blocked
  }
  assert.equal(seed("SELECT COUNT(*) FROM database_query WHERE operation='after-expiry';").toString().trim(),'0')
  // 持久收件后先停服务。退款先到时可晚于原支付入账，同一事件只产生一笔权益。
  const {buildReceiver,processOne,verifySettlementRole}=await import('../src/settlement.ts')
  const {config:merchant,key:secret,fixture,now,order:wxOrder,paid,refund}=await import('./wechat-notice.ts')
  const restricted=asRole(cashier)
  await verifySettlementRole(restricted,cashier)
  await assert.rejects(verifySettlementRole(runtime,role))
  seed(`GRANT SELECT ON private_skill TO ${cashier};`)
  await assert.rejects(verifySettlementRole(restricted,cashier))
  seed(`REVOKE SELECT ON private_skill FROM ${cashier}; REVOKE UPDATE(state) ON settlement_notice FROM ${cashier};`)
  await assert.rejects(verifySettlementRole(restricted,cashier))
  authorize(cashier)
  for(const sql of ['SELECT * FROM settlement_notice',"UPDATE settlement_notice SET state='done'"]){
    assert.throws(()=>execFileSync('psql',[...args,...loginArgs(role)],{input:`SET search_path TO ${schema}; SET ROLE ${role}; BEGIN; ${sql}; ROLLBACK;`,
      stdio:'pipe'}),/permission denied for table settlement_notice/)
  }
  seed(`INSERT INTO offer SELECT 'wx-offer',scope_id,plan,expires_at FROM offer WHERE intent='${q1.intent}';
    INSERT INTO database_order SELECT '${wxOrder}',intent,scope_id,'pending' FROM offer WHERE intent='wx-offer';`)
  let time=now
  const clock=()=>time
  const api1=buildReceiver(restricted,merchant,secret,clock)
  const post=({headers,raw}:ReturnType<typeof fixture>)=>api1.inject({method:'POST',url:'/v1/notifications/wechatpay',
    headers:{...headers,'content-type':'application/json'},payload:raw})
  const cancel=fixture(refund,'REFUND.SUCCESS')
  const notice=fixture(paid)
  try {
    assert.equal((await post({...notice,raw:Buffer.from('{"verified":true}')})).statusCode,401)
    assert.equal((await post(cancel)).statusCode,204)
    assert.equal(await processOne(restricted,clock),'pending')
    const receipts=await Promise.all([post(notice),post(notice)])
    assert.deepEqual(receipts.map(r=>r.statusCode),[204,204])
    const clash=fixture({...paid,amount:{...paid.amount,total:900}},'TRANSACTION.SUCCESS',now,secret,
      JSON.parse(notice.raw.toString()).id)
    assert.equal((await post(clash)).statusCode,409)
    assert.equal((await post(fixture(paid))).statusCode,204)
    assert.equal(seed(`SELECT state FROM database_order WHERE order_id='${wxOrder}';`).toString().trim(),'pending')
  } finally {await api1.close()}
  assert.deepEqual(await Promise.all([processOne(restricted,clock),processOne(restricted,clock)]),['done','done'])
  assert.equal(await processOne(restricted,clock),null)
  time+=61000
  assert.equal(await processOne(restricted,clock),null)
  assert.equal(seed("SELECT COUNT(*) FROM settlement_notice WHERE state='done' AND transaction_id='4200000123';").toString().trim(),'3')
  assert.equal(seed(`SELECT COUNT(*) FROM payment WHERE order_id='${wxOrder}';`).toString().trim(),'1')
  assert.equal(seed(`SELECT SUM(amount) FROM allocation WHERE order_id='${wxOrder}';`).toString().trim(),'490')
  assert.equal(seed(`SELECT COUNT(*) FROM database_entitlement WHERE source_id='${wxOrder}';`).toString().trim(),'1')
  // 全额退款已落库但实收迟到，即使退款已经转人工也不允许短暂授予权益。
  for(const manual of [false,true]){
    const id=randomUUID()
    const target={transaction_id:manual?'4200000998':'4200000997',out_trade_no:id.replaceAll('-','')}
    seed(`INSERT INTO offer SELECT '${id}',scope_id,plan,expires_at FROM offer WHERE intent='${q1.intent}';
      INSERT INTO database_order SELECT '${id}',intent,scope_id,'pending' FROM offer WHERE intent='${id}';`)
    const receiver=buildReceiver(restricted,merchant,secret,clock)
    const send=async ({headers,raw}:ReturnType<typeof fixture>)=>{
      const result=await receiver.inject({method:'POST',url:'/v1/notifications/wechatpay',
        headers:{...headers,'content-type':'application/json'},payload:raw})
      assert.equal(result.statusCode,204)
    }
    const early=fixture({...refund,...target,refund_id:id.replaceAll('-',''),out_refund_no:id,
      amount:{total:1000,refund:1000}},'REFUND.SUCCESS')
    try {
      await send(early)
      if(manual)seed("UPDATE settlement_notice SET attempts=15 WHERE state='pending';")
      assert.equal(await processOne(restricted,clock),manual?'review':'pending')
      await send(fixture({...paid,...target}))
      await send(fixture({...paid,...target}))
    } finally {await receiver.close()}
    const states=await Promise.all([processOne(restricted,clock),processOne(restricted,clock)])
    assert.deepEqual(states,['done','done'])
    assert.equal(seed(`SELECT state FROM database_entitlement WHERE source_id='${id}';`).toString().trim(),'revoked')
    assert.equal(seed(`SELECT SUM(amount) FROM allocation WHERE order_id='${id}';`).toString().trim(),'0')
  }
  // 已有实收的支付重放与退款同时领取。模拟退款先锁收件行，随后需为事件外键取订单键共享锁。
  const again=buildReceiver(restricted,merchant,secret,clock)
  try {
    for(const {raw,headers} of [fixture(paid),fixture({...refund,out_refund_no:'part-2',refund_id:'50124',
      amount:{total:1000,refund:700}},'REFUND.SUCCESS')]){
      assert.equal((await again.inject({method:'POST',url:'/v1/notifications/wechatpay',
        headers:{...headers,'content-type':'application/json'},payload:raw})).statusCode,204)
      time+=10
    }
  } finally {await again.close()}
  const returning=await restricted.connect()
  const {rows:[replaySession]}=await returning.query('SELECT pg_backend_pid() AS pid')
  const refundSession=await restricted.connect()
  await refundSession.query('BEGIN')
  const due=await refundSession.query("SELECT notice_id FROM settlement_notice WHERE kind='refund' AND state='pending' FOR UPDATE")
  assert.equal(due.rows.length,1)
  const replay=processOne({connect:async()=>returning},clock)
  try {
    const until=Date.now()+3000
    while(true){
      const {rows:[waiting]}=await refundSession.query('SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked',
        [Number(replaySession.pid)])
      if(waiting.blocked)break
      assert.ok(Date.now()<until,'未观察到重放等待退款行')
      await new Promise(resolve=>setTimeout(resolve,10))
    }
    await refundSession.query('SELECT order_id FROM database_order WHERE order_id=$1 FOR KEY SHARE NOWAIT',[wxOrder])
  } finally {
    await refundSession.query('ROLLBACK').catch(()=>{})
    refundSession.release()
    assert.equal(await replay,'done')
  }
  assert.equal(seed(`SELECT SUM(amount) FROM allocation WHERE order_id='${wxOrder}';`).toString().trim(),'0')
  assert.equal(seed(`SELECT state FROM database_entitlement WHERE source_id='${wxOrder}';`).toString().trim(),'revoked')
  dropRuntime(cashier)
  dropRuntime(role)
})

if (process.env.PGDATABASE==='openskill_test') test('PostgreSQL 私库并发保存、扫描、提审与审核决定只生效一次',async t=>{
  t.after(()=>cleanup([schema+'_runtime',schema+'_isolate']))
  execFileSync('psql',args,{input:'CREATE SCHEMA IF NOT EXISTS '+schema+'; SET search_path TO '+schema+';\n'+
    readFileSync(new URL('../src/schema.sql',import.meta.url),'utf8')})
  const {buildApp}=await import('../src/server.ts')
  const {clamav,scanOne}=await import('../src/registry/scanner.ts')
  const {identity}=await import('../src/accounts/authorization.ts')
  const config={issuer:'https://id.example/realm',audience:'https://store.example',clientId:'api',agentClients:['cli'],
    reviewClient:'console',mfa:'2'}
  const now=1800000000
  const resolve=async(token:string)=>({
    iss:config.issuer,aud:config.audience,sub:token,token_type:'Bearer',active:true,acr:'2',auth_time:now,
    iat:now,exp:now+300,client_id:token==='admin'?'console':'cli',
    scope:token==='admin'?'review:decide':'library:read library:write publication:submit dataset:read dataset:write dataset:submit'
  })
  const clock=()=>now*1000
  const role=schema+'_runtime'
  const admin=(sql:string)=>execFileSync('psql',args,{input:'SET search_path TO '+schema+';'+sql})
  const runtime=createRuntime(role)
  applyGrants(role)
  // 已经持有越权列的旧账号不能冒充新角色，失败时不得追加任何权限。
  for(const permission of ['UPDATE(archive) ON skill_version','INSERT(result_ref) ON guest_task',
    'INSERT(receipt_digest) ON guest_execution','INSERT ON private_skill']) {
    admin(`GRANT ${permission} TO ${role}; REVOKE SELECT ON offer FROM ${role};`)
    assert.throws(()=>applyGrants(role),/授权前/)
    assert.equal(admin(`SELECT has_table_privilege('${role}','offer','SELECT');`).toString().trim(),'f')
    admin(`REVOKE ${permission} FROM ${role};`)
    applyGrants(role)
  }
  const app=buildApp(runtime,{issuers:{}},clock,undefined,{config,resolve})
  const request=async(user:string,path:string,payload?:object)=>app.inject({url:'/v1/'+path,method:payload?'POST':'GET',
    headers:{authorization:'Bearer '+user},...(payload?{payload}:{})})
  const owner=identity(config.issuer,'author'),reviewer=identity(config.issuer,'admin')
  const archive=sample('fractions')
  const data={database_id:'fractions-source',data_version:'1',author:owner,
    records:[{uid:'q1',scope:'第一章',content:'请比较分母相同的两个分数。'}]}
  const manifest={skill_id:'fractions',version:'v1',name:'分数练习',publisher:'平台测试',category:'tool',sources:[],
    package_digest:digest(archive),dependencies:[],datasets:[{database_id:data.database_id,data_version:data.data_version,
      author:owner,source_digest:digest(data),actions:['read']}],capabilities:[]}
  const scope={channel,purpose:'learn',app:'web'}
  const repeat=<T>(work:()=>Promise<T>)=>Promise.all([work(),work()])
  const {transaction}=await import('../src/db.ts')
  try {
    // 对列级授权单独核对。能锁定原件不代表能改写原件、发布主体或收费与授权事实。
    const denied=[
      ['review_admin','active'],['verified_publisher','principal_id'],['principal_link','active'],
      ['dataset_grant','revoked_at'],['skill_version','archive'],['skill_publisher','publisher'],
      ['pricing','amount'],['database_entitlement','state'],['dataset_publisher','author'],
      ['hosted_dataset','isolated'],['private_skill','owner_id'],['private_dataset','archive'],
      ['guest_execution','receipt_digest'],['guest_task','result_ref'],
    ]
    for (const [table,column] of denied)
      assert.equal(admin(`SELECT has_column_privilege('${role}','${table}','${column}','UPDATE');`).toString().trim(),
        'f',table+'.'+column)
    for(const table of ['principal_link','dataset_grant','dataset_scope','review_admin','verified_publisher',
      'pricing','database_entitlement','allocation','correction','payment','commerce_event'])
      assert.equal(admin(`SELECT has_any_column_privilege('${role}','${table}','INSERT');`).toString().trim(),'f',table)
    assert.equal((await app.inject('/ready')).statusCode,200)
    // 业务行锁按整行读取。仅缺一个未展示列的读权，也应在接单前发现。
    for(const [table,columns] of [
      ['database_trial','scope_id,principal_id,skill_id,database_id,first_delivery,started_at,expires_at'],
      ['offer','intent,scope_id,plan,expires_at'],
      ['private_skill','id,owner_id,skill_id,version,manifest,manifest_digest,archive,client,scan,next_scan,scan_digest'],
      ['private_dataset','id,owner_id,database_id,data_version,source_digest,archive,scan,next_scan,scan_digest'],
    ]){
      admin(`REVOKE SELECT ON ${table} FROM ${role}; GRANT SELECT(${columns}) ON ${table} TO ${role};`)
      assert.equal((await app.inject('/ready')).statusCode,503,table)
      admin(`REVOKE SELECT(${columns}) ON ${table} FROM ${role}; GRANT SELECT ON ${table} TO ${role};`)
    }
    // 只在临时隔离角色逐一撤权，确认读权限仍在也不能掩盖缺少的写权限。
    for(const permission of ['UPDATE(started_at) ON database_trial','INSERT ON resource_usage_v1','INSERT ON database_query',
      'UPDATE(obtained_at) ON delivery','UPDATE(remaining) ON database_entitlement',
      'UPDATE(position) ON resource_cursor','UPDATE(lock_hint) ON pricing','INSERT ON offer',
      'UPDATE(state) ON database_order',
      'UPDATE(lease) ON private_skill','UPDATE(scan_digest) ON private_dataset',
      'INSERT(archive) ON private_skill','INSERT(source_digest) ON private_dataset',
      'UPDATE(private_id) ON dataset_head','INSERT ON dataset_append_part','DELETE ON dataset_append_part',
      'INSERT ON dataset_append_receipt']) {
      admin(`REVOKE ${permission} FROM ${role};`)
      assert.equal((await app.inject('/ready')).statusCode,503,permission)
      admin(`GRANT ${permission} TO ${role};`)
    }
    assert.equal((await app.inject('/ready')).statusCode,200)
    await transaction(pool,async db=>{
      await db.query('INSERT INTO review_admin(principal_id,active) VALUES($1,1)',[reviewer])
      await db.query("INSERT INTO verified_publisher(publisher,principal_id,platform,active) VALUES('平台测试',$1,1,1)",[owner])
    })
    const test=await transaction(runtime,db=>db.query(`SELECT
      has_column_privilege('review_admin','active','UPDATE') AS admin_write,
      has_column_privilege('verified_publisher','principal_id','UPDATE') AS brand_write`))
    assert.deepEqual(test.rows[0],{admin_write:false,brand_write:false})
    // 实机扫描使用系统时间校验签名库。业务并发和租约仍使用固定时钟。
    const scanner=live?clamav(path):async()=>({status:'clean' as const,engine:'合成扫描器'})
    const scan=()=>scanOne(runtime,scanner,clock)
    const saved=await request('author','me/datasets',data)
    assert.equal(saved.statusCode,200)
    assert.equal((await repeat(scan)).filter(Boolean).length,1)
    const submitted=await request('author','me/datasets/'+saved.json().id+'/submit',{source_digest:digest(data)})
    assert.equal(submitted.statusCode,200)
    const entry=submitted.json()
    const reviewData={reviewed:true,permitted:true,source_digest:digest(data),
      quality:data.records.map(record=>({record_digest:digest(record),complete:true,safe_for_practice:true}))}
    const approved=await repeat(()=>request('admin','admin/dataset-reviews/'+entry.id+'/decision',
      {decision:'approve',reason:'测试数据审核',review_digest:entry.review_digest,review:reviewData}))
    assert.deepEqual(approved.map(r=>r.statusCode).sort(),[200,409])
    const results=await repeat(()=>request('author','me/skills',{manifest,archive}))
    assert.deepEqual(results.map(r=>r.statusCode),[200,200])
    const {id}=results[0].json()
    assert.equal(results[1].json().id,id)
    assert.equal((await repeat(scan)).filter(Boolean).length,1)
    if(live) {
      const evidence=await transaction(runtime,db=>db.query(
        'SELECT engine FROM private_dataset WHERE id=$1 UNION ALL SELECT engine FROM private_skill WHERE id=$2',
        [saved.json().id,id]))
      assert.equal(evidence.rows.length,2)
      const engines=evidence.rows.flatMap(row=>String(row.engine).split(';'))
      assert.equal(engines.length,3)
      for(const engine of engines) {
        assert.notEqual(engine,'合成扫描器','实机验证不得使用固定测试证明')
        assert.match(engine,/^ClamAV [\w.+-]+\/\d+$/)
      }
    }
    assert.equal((await request('other','me/skills/'+id)).statusCode,404)
    const sharing='me/skills/'+id+'/share'
    const argsForShare={...scope,manifest_digest:digest(manifest),visibility:'public'}
    const preview=await request('author',sharing+'-preview',argsForShare)
    assert.equal(preview.json().effect,'submit')
    assert.equal((await request('other',sharing+'-preview',argsForShare)).statusCode,404)
    const repository='me/repositories/'+id
    assert.equal((await request('author',repository)).json().revision,0)
    const invite={visibility:'private',manifest_digest:digest(manifest),member:identity(config.issuer,'other')}
    assert.equal((await request('author',sharing+'-preview',invite)).json().effect,'invite')
    assert.equal((await request('author',repository)).json().members.length,0)
    assert.equal((await request('author',sharing,invite)).json().member_count,1)
    const [previews,entries]=await Promise.all([
      repeat(()=>request('author',sharing+'-preview',argsForShare)),
      repeat(()=>request('author',sharing,argsForShare))
    ])
    assert.deepEqual(previews.map(r=>r.statusCode),[200,200])
    assert.ok(previews.every(r=>['submit','pending'].includes(r.json().effect)))
    assert.equal((await request('author',sharing+'-preview',argsForShare)).json().effect,'pending')
    assert.equal((await request('author','me/skills/'+id+'/submit',{...scope,manifest_digest:digest(manifest)})).json().id,entries[0].json().id)
    assert.deepEqual(entries.map(r=>r.statusCode),[200,200])
    const review=entries[0].json()
    assert.equal(entries[1].json().id,review.id)
    const actual=httpService(runtime,clock)
    assert.equal((await actual.search(scope,'fractions')).length,0)
    const decisions=await repeat(()=>request('admin','admin/reviews/'+review.id+'/decision',
      {decision:'approve',reason:'合成凭证',review_digest:review.review_digest}))
    assert.deepEqual(decisions.map(r=>r.statusCode).sort(),[200,409])
    assert.equal((await actual.search(scope,'fractions')).length,1)
    const published=(await request('author',repository)).json()
    const hidden=await request('author',repository,{revision:published.revision,visibility:'private'})
    assert.equal(hidden.json().visibility,'private')
    assert.equal((await actual.search(scope,'fractions')).length,0)
    const restored=await request('author',repository,{revision:hidden.json().revision,visibility:'public'})
    assert.equal(restored.json().visibility,'public')
    assert.equal((await actual.search(scope,'fractions')).length,1)
    const action={skill_id:manifest.skill_id,version:manifest.version,manifest_digest:digest(manifest),
      operator:reviewer,reason:'合成样本隔离'}
    const frozen={...scope,skill_id:manifest.skill_id,version:manifest.version,
      manifest_digest:digest(manifest),package_digest:manifest.package_digest}
    assert.deepEqual(await actual.replay(frozen),{replay:true})
    await assert.rejects(actual.isolateSkill(action))
    assert.equal((await actual.search(scope,'fractions')).length,1)
    const appendPath='me/datasets/'+saved.json().id+'/append'
    const records=[{...data.records[0],uid:'q2',content:'请比较分子相同的两个分数。'}]
    const add={base_digest:digest(data),database_id:data.database_id,delta_digest:digest(records),parts:1}
    for(const data_version of ['2','3']){
      const response=await request('author',appendPath,{...add,data_version,action:'part',index:0,records})
      assert.equal(response.statusCode,data_version==='2'?200:409)
    }
    const commit=()=>request('author',appendPath,{...add,data_version:'2',action:'commit'})
    const committed=await repeat(commit)
    assert.deepEqual(committed.map(r=>r.statusCode),[200,200])
    assert.deepEqual(committed[0].json(),committed[1].json())
    const merged=committed[0].json().saved
    assert.equal(merged.source_digest,digest({...data,data_version:'2',records:[...data.records,...records]}))
    const operator=schema+'_isolate'
    admin(`CREATE ROLE ${operator} NOLOGIN;
      GRANT USAGE ON SCHEMA ${schema} TO ${operator};
      GRANT SELECT,UPDATE(isolated) ON skill_version TO ${operator};
      GRANT SELECT ON skill_isolation TO ${operator};`)
    try {
      const trusted=httpService(asRole(operator),clock)
      // 回执落库失败，隔离标志也要回滚。
      await assert.rejects(trusted.isolateSkill(action))
      assert.equal((await actual.search(scope,'fractions')).length,1)
      admin(`GRANT INSERT ON skill_isolation TO ${operator};`)
      const receipts=await repeat(()=>trusted.isolateSkill(action))
      assert.deepEqual(receipts[0],receipts[1])
      assert.equal(receipts[0].reason,action.reason)
      await assert.rejects(actual.replay(frozen),{statusCode:404})
      assert.equal((await actual.search(scope,'fractions')).length,0)
    } finally {
      dropRuntime(operator)
    }
  }finally{
    await app.close()
    dropRuntime(role)
  }
})

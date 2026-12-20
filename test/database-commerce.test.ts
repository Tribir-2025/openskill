import {sample} from './standalone.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { database } from './database.ts'
import { digest } from '../src/db.ts'
import { service } from './approved.ts'
import { trials } from '../src/datasets/trial.ts'

const week = 168*3600000
const start = 1700000000000
const query = {operation:'read',query_digest:digest('query'),page:'first'}
const fragment = {quality_passed:true,content:'完整题目',source_digest:digest('source')}
const proof = (id:string, at:number) => ({delivery_id:id,obtained_at:at,fragment_digest:digest(fragment)})

async function setup() {
  const {pool,sqlite} = database()
  let now = start
  const clock = () => now
  const api = service(pool,clock)
  const trial = trials(pool,clock)
  async function bind(skill_id='math',database_id='bank',host='web',subject='u',version='1') {
    const owner = {host,subject,owner_version:1}
    const scope = {channel:'public',app:host,purpose:'learn'}
    const manifest = {skill_id,version,name:skill_id,category:'business',publisher:'teacher',
      package_digest:digest(sample(skill_id)),sources:[],capabilities:[],dependencies:[],
      datasets:['bank','extra'].map(id => ({database_id:id,data_version:'v1',author:'teacher',
        source_digest:digest('source'),actions:['read']}))}
    await api.publish({...scope,manifest_digest:digest(manifest),rank:1,reviewed:true,permitted:true},manifest,sample(skill_id))
    const grant_id = [host,subject,skill_id,database_id,version].join('/')
    sqlite.prepare('INSERT OR IGNORE INTO principal_link VALUES (?,?,1,?,1)').run(host,subject,subject)
    sqlite.prepare("INSERT INTO dataset_grant VALUES (?,?,?,?,?,?,'v1',1,'learn','task','read',?,NULL,1,?,1,'public')")
      .run(grant_id,subject,host,skill_id,version,database_id,start+week*8,subject)
    const intent = {operation:grant_id,task_id:'task',owner_version:1,selections:[{...scope,skill_id,database_id,
      version,action:'read',grant_id,grant_version:1,package_digest:manifest.package_digest}]}
    const {bindings:[binding]} = await api.accept(owner,{...intent,digest:digest(intent)})
    return {owner,binding_id:binding.binding_id}
  }
  return {pool,clock,bind,trial,sqlite,set:(t:number)=> {now=t}}
}

test('v5_t08 失败和空片段不计时，等待可信取得证明后才起算，重放不延长', async () => {
  const {trial,bind,set} = await setup()
  const key = await bind()
  for (const invalid of [null,{...fragment,content:' '},{...fragment,quality_passed:false}]) {
    assert.equal((await trial.reserve(key,query,invalid)).status,'empty')
  }
  const r = await trial.reserve(key,query,fragment)
  assert.equal(r.status,'available')
  assert.equal((await trial.inspect(key)).started_at,null)
  set(start+3000)
  const receipt = proof(r.delivery_id!,start+2000)
  await assert.rejects(trial.confirm({...receipt,fragment_digest:digest('fake')}))
  await trial.confirm(receipt)
  await trial.confirm(receipt)
  await assert.rejects(trial.confirm({...receipt,obtained_at:start+2500}))
  assert.equal((await trial.inspect(key)).expires_at,start+2000+week)
})

test('v5_t08 仅同人同技能同库跨宿主换版共享，收费仅从第168小时整开始', async () => {
  const {trial,bind,set,sqlite} = await setup()
  const key = await bind()
  const r = await trial.reserve(key,query,fragment)
  await trial.confirm(proof(r.delivery_id!,start))
  for (const other of [await bind('english'),await bind('math','extra'),await bind('math','bank','web','v')]) {
    assert.equal((await trial.inspect(other)).started_at,null)
  }
  const next = await bind('math','bank','mobile','u','2')
  assert.equal((await trial.inspect(next)).started_at,start)
  set(start+week)
  assert.equal((await trial.inspect(next)).status,'available')
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  set(start+week-1)
  assert.equal((await trial.inspect(next)).status,'available')
  set(start+week)
  assert.equal((await trial.inspect(next)).status,'purchase_required')
  assert.equal((await trial.reserve(key,query,fragment)).status,'purchase_required')
})

test('v5_t08 首次并发唯一在途，超时关闭旧通道，迟到证据仅校正最早起点', async () => {
  const {trial,bind,set} = await setup()
  const key = await bind()
  const second = {...query,operation:'next'}
  const [a,b] = await Promise.all([trial.reserve(key,query,fragment),trial.reserve(key,second,fragment)])
  assert.equal(a.status,'available')
  assert.equal(b.status,'checking')
  assert.equal(b.delivery_id,a.delivery_id)
  await assert.rejects(trial.reserve(key,{...query,query_digest:digest('changed')},fragment))
  set(start+120000)
  const c = await trial.reserve(key,second,fragment)
  assert.notEqual(c.delivery_id,a.delivery_id)
  assert.equal((await trial.inspect(key)).started_at,null)
  await assert.rejects(trial.confirm(proof(a.delivery_id!,start+120000)))
  await trial.confirm(proof(c.delivery_id!,start+120000))
  await trial.confirm(proof(a.delivery_id!,start+1))
  assert.equal((await trial.inspect(key)).started_at,start+1)
})

test('v5_t08 原件失效释放待核，撤权后即便旧片段也拒绝', async () => {
  const {trial,bind,sqlite} = await setup()
  const key = await bind()
  const a = await trial.reserve(key,query,fragment)
  await trial.close(a.delivery_id!)
  const b = await trial.reserve(key,query,fragment)
  assert.notEqual(a.delivery_id,b.delivery_id)
  sqlite.exec('UPDATE dataset_grant SET revoked_at=1')
  await assert.rejects(trial.reserve(key,query,fragment))
})

import { commerce } from '../src/commerce/order.ts'

test('v5_t08 旧页面迟到确认不能替换当前报价已经创建的订单', async () => {
  const {key,shop,confirmation,event,sqlite} = await expired()
  sqlite.exec("UPDATE pricing SET revision='r2',amount=900")
  const next = await shop.offer(key)
  const latest = {intent:next.intent,revision:'r2',confirmed:true}
  const order = await shop.purchase(key,latest)
  await assert.rejects(shop.purchase(key,confirmation),{statusCode:409})
  assert.equal(sqlite.prepare('SELECT count(*) n FROM database_order').get()?.n,1)
  sqlite.exec("UPDATE pricing SET revision='r3',amount=800")
  assert.deepEqual(await shop.purchase(key,latest),order)
  assert.equal(await shop.payment({...event(order.order_id),amount:900}),'fulfilled')
})

test('v5_t08 同修订的报价内容发生变化时必须重新确认', async () => {
  const {key,shop,confirmation,sqlite} = await expired()
  sqlite.exec("UPDATE pricing SET units=2")
  await assert.rejects(shop.purchase(key,confirmation),{statusCode:409})
  assert.equal(sqlite.prepare('SELECT count(*) n FROM database_order').get()?.n,0)
})

test('v5_t08 等待连接时不得通过修改原对象补做确认或替换收退款回执', async () => {
  const {key,shop,confirmation,event,sqlite} = await expired()
  const unsigned = {...confirmation,confirmed:false}
  const rejected = shop.purchase(key,unsigned)
  unsigned.confirmed = true
  await assert.rejects(rejected,/本人确认/)
  const {order_id} = await shop.purchase(key,confirmation)
  const receipt = event(order_id)
  const payment = shop.payment(receipt)
  receipt.amount = 1
  assert.equal(await payment,'fulfilled')
  const refund = {...event(order_id),correction_id:'original',state:'pending'}
  const correction = shop.correct(refund)
  refund.state = 'refunded'
  await correction
  assert.equal(sqlite.prepare('SELECT state FROM database_entitlement').get()?.state,'suspended')
  assert.equal(sqlite.prepare('SELECT sum(amount) n FROM allocation').get()?.n,700)
})

async function expired() {
  const {pool,clock,trial,bind,set,sqlite} = await setup()
  const key = await bind()
  const initial = await trial.reserve(key,query,fragment)
  await trial.confirm(proof(initial.delivery_id!,start))
  set(start+week)
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  const shop = commerce(pool,clock)
  const quote = await shop.offer(key)
  assert.ok(quote.intent)
  const confirmation = {intent:quote.intent,revision:'r1',confirmed:true}
  const event = (order_id:string,channel='A') => ({order_id,channel,transaction_id:'tx1',amount:1000,
    currency:'CNY',verified:true,evidence_digest:digest(channel)})
  return {key,trial,set,sqlite,shop,confirmation,event}
}

test('v5_t08 报价需本人确认，同一意图一单，双渠道多收核退，分摊与权益仅一份', async () => {
  const {key,shop,confirmation,event,sqlite} = await expired()
  await assert.rejects(shop.purchase(key,{...confirmation,confirmed:false}))
  const order = await shop.purchase(key,confirmation)
  assert.deepEqual(await shop.purchase(key,confirmation),order)
  const a = event(order.order_id)
  await assert.rejects(shop.payment({...a,verified:false}))
  assert.equal(await shop.payment(a),'fulfilled')
  assert.equal(await shop.payment(a),'fulfilled')
  await assert.rejects(shop.payment({...a,amount:1}))
  assert.equal(await shop.payment(event(order.order_id,'B')),'refund_required')
  assert.equal(sqlite.prepare('SELECT count(*) n FROM database_entitlement').get()?.n,1)
  assert.equal(sqlite.prepare('SELECT sum(amount) n FROM allocation').get()?.n,700)
  assert.equal(sqlite.prepare('SELECT count(*) n FROM commerce_event').get()?.n,2)
  await assert.rejects(shop.offer(key))
})

test('v5_t08 最后一次互斥，无结果返还，分页与重放只消费一次，迟到不追扣', async () => {
  const {key,shop,confirmation,event,trial,set,sqlite} = await expired()
  await shop.payment(event((await shop.purchase(key,confirmation)).order_id))
  const q = {...query,operation:'paid'}
  const next = {...query,operation:'different'}
  assert.equal((await trial.reserve(key,q,null)).status,'empty')
  const first = await trial.reserve(key,q,fragment)
  assert.equal((await trial.reserve(key,next,fragment)).status,'purchase_required')
  set(start+week+120000)
  const second = await trial.reserve(key,next,fragment)
  assert.equal(second.status,'available')
  await trial.confirm(proof(first.delivery_id!,start+week+10))
  await trial.confirm(proof(second.delivery_id!,start+week+120000))
  assert.equal((await trial.reserve(key,next,fragment)).delivery_id,second.delivery_id)
  assert.equal((await trial.reserve(key,{...next,page:'second'},fragment)).status,'available')
  assert.equal(sqlite.prepare('SELECT sum(consumed) n FROM delivery').get()?.n,1)
  assert.equal((await trial.reserve(key,q,fragment)).status,'purchase_required')
})

test('v5_t08 在途全退仅暂停原单，失败恢复，实退幂等，已结分摊冲销，试用不重置', async () => {
  const {key,shop,confirmation,event,trial,sqlite} = await expired()
  const {order_id} = await shop.purchase(key,confirmation)
  await shop.payment(event(order_id))
  sqlite.exec("UPDATE allocation SET settled=1")
  const refund = {channel:'A',transaction_id:'tx1',correction_id:'r1',amount:1000,verified:true}
  await shop.correct({...refund,state:'pending'})
  assert.equal((await trial.inspect(key)).status,'purchase_required')
  await shop.correct({...refund,state:'failed'})
  assert.equal((await trial.inspect(key)).status,'available')
  const done = {...refund,correction_id:'r2',state:'refunded'}
  await shop.correct(done)
  await shop.correct(done)
  await assert.rejects(shop.correct({...done,correction_id:'r3'}))
  assert.equal(sqlite.prepare('SELECT sum(amount) n FROM allocation').get()?.n,0)
  assert.equal((await trial.inspect(key)).started_at,start)
  assert.equal((await trial.inspect(key)).status,'purchase_required')
})

test('v5_t08 取消后到账和金额异常仅核退，不发放权益', async () => {
  const {key,shop,confirmation,event,sqlite} = await expired()
  const {order_id} = await shop.purchase(key,confirmation)
  await shop.cancel(key,order_id)
  assert.equal(await shop.payment(event(order_id)),'refund_required')
  assert.equal(await shop.payment({...event(order_id,'B'),amount:999}),'refund_required')
  assert.equal(sqlite.prepare('SELECT count(*) n FROM database_entitlement').get()?.n,0)
})

test('v5_t08 迟到证据只可核查，已关闭的交付号不得重新发送', async () => {
  const {trial,bind,set} = await setup()
  const key = await bind()
  const first = await trial.reserve(key,query,fragment)
  set(start+120001)
  await trial.confirm(proof(first.delivery_id!,start+50))
  const retry = await trial.reserve(key,query,fragment)
  assert.equal(retry.status,'available')
  assert.notEqual(retry.delivery_id,first.delivery_id)
})

test('v5_t08 部分退款金额累积精确，其他授权继续可用', async () => {
  const {key,shop,confirmation,event,trial,sqlite} = await expired()
  await shop.payment(event((await shop.purchase(key,confirmation)).order_id))
  sqlite.exec("INSERT INTO database_entitlement SELECT 'manual',scope_id,'active',1,NULL FROM database_trial")
  const refund = {channel:'A',transaction_id:'tx1',amount:333,state:'refunded',verified:true}
  await shop.correct({...refund,correction_id:'r1'})
  await shop.correct({...refund,correction_id:'r2'})
  assert.equal(sqlite.prepare('SELECT sum(amount) n FROM allocation').get()?.n,234)
  await shop.correct({...refund,amount:334,correction_id:'r3'})
  assert.equal(sqlite.prepare('SELECT sum(amount) n FROM allocation').get()?.n,0)
  assert.equal((await trial.inspect(key)).status,'available')
})

for (const scenario of ['过期','换方案']) {
  test('v5_t08 '+scenario+'后重新确认只保留一张待支付单，旧单晚到实收仅核退', async () => {
    const {key,shop,confirmation,event,sqlite,set} = await expired()
    const original = await shop.purchase(key,confirmation)
    if (scenario==='过期') set(start+week+600000)
    else sqlite.exec("UPDATE pricing SET revision='r2'")
    const next = await shop.offer(key)
    const updated = await shop.purchase(key,{intent:next.intent,revision:String(next.plan.revision),confirmed:true})
    assert.notEqual(updated.order_id,original.order_id)
    const oldPayment = event(original.order_id,'old')
    const currentPayment = event(updated.order_id,'new')
    assert.deepEqual(await Promise.all([shop.payment(oldPayment),shop.payment(currentPayment)]),
      ['refund_required','fulfilled'])
    assert.equal(await shop.payment(oldPayment),'refund_required')
    assert.equal(sqlite.prepare('SELECT count(*) n FROM database_entitlement').get()?.n,1)
    assert.equal(sqlite.prepare('SELECT sum(amount) n FROM allocation').get()?.n,700)
    assert.equal(sqlite.prepare('SELECT count(*) n FROM commerce_event').get()?.n,2)
  })
}

test('v5_t08 旧单在新确认前实收，禁止再建新单', async () => {
  const {key,shop,confirmation,event,set} = await expired()
  const old = await shop.purchase(key,confirmation)
  set(start+week+600000)
  const quote = await shop.offer(key)
  assert.equal(await shop.payment(event(old.order_id)),'fulfilled')
  await assert.rejects(shop.purchase(key,{...confirmation,intent:quote.intent}))
})

test('v5_t08 等待定价锁跨越绑定期限时禁止提交交付', async () => {
  const {pool,bind,set,trial,sqlite} = await setup()
  const key = await bind()
  const connect = pool.connect
  pool.connect = async () => {
    const db = await connect()
    const run = db.query
    db.query = async (sql,args) => {
      if (sql.includes('FROM pricing')) set(start+week*8)
      return run(sql,args)
    }
    return db
  }
  await assert.rejects(trial.reserve(key,query,fragment),/授权/)
  assert.equal(sqlite.prepare('SELECT count(*) n FROM delivery').get()?.n,0)
})

test('v5_t08 等待权益行锁跨越计时权益截止后不发送旧结果', async () => {
  const {pool,bind,set,trial,sqlite} = await setup()
  const key = await bind()
  const initial = await trial.reserve(key,query,fragment)
  await trial.confirm(proof(initial.delivery_id!,start))
  set(start+week)
  sqlite.exec(`INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',NULL,3600000,700);
    INSERT INTO database_entitlement SELECT 'pass',scope_id,'active',NULL,${start+week+1} FROM database_trial`)
  const connect = pool.connect
  pool.connect = async () => {
    const db = await connect()
    const run = db.query
    db.query = async (sql,args) => {
      if (sql.includes('FROM database_entitlement')) set(start+week+1)
      return run(sql,args)
    }
    return db
  }
  assert.equal((await trial.reserve(key,{...query,operation:'paid'},fragment)).status,'purchase_required')
  assert.equal(sqlite.prepare('SELECT count(*) n FROM delivery').get()?.n,1)
})

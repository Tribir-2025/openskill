import {readFileSync} from 'node:fs'
import fastify from 'fastify'
import {transaction,requireThat,digest,RequestError,type Pool,type Connection} from './db.ts'
import {openPool,type Database} from './postgres.ts'
import {wechat,type Merchant,type Fact,type SignedNotice} from './commerce/wechat.ts'
import {wechatNative,type NativeSettings,type NativePort} from './commerce/wechat-native.ts'
import {runCharge} from './commerce/charge.ts'
import {payment} from './commerce/payment.ts'
import {correct} from './commerce/correction.ts'

// 与 settlement-grants.sql 逐列核对，授权后的撤权和误授都应阻止启动。
export async function verifySettlementRole(pool:Pool,user:string) {
  await transaction(pool,async db=>{
    const {rows:[row]}=await db.query(`SELECT current_user=$1 AND
      has_table_privilege('payment','INSERT') AND NOT has_database_privilege(current_database(),'CREATE')
      AND NOT has_schema_privilege(current_schema(),'CREATE,USAGE WITH GRANT OPTION')
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m
        WHERE m.member=current_user::regrole OR m.roleid=current_user::regrole)
      AND EXISTS (SELECT FROM pg_catalog.pg_roles r WHERE r.rolname=current_user
        AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication))
      AND EXISTS (SELECT FROM pg_catalog.pg_trigger t WHERE t.tgrelid=to_regclass('database_order')
        AND t.tgname='check_order_transition' AND t.tgenabled IN ('O','A')
        AND t.tgfoid=to_regprocedure('check_runtime_transition()'))
      AND (WITH expected(relation,readable,ins,upd) AS (VALUES
  ('settlement_notice','channel,notice_id,transaction_id,kind,fact,fact_digest,received_at,next_attempt,state,attempts',
    'channel,notice_id,transaction_id,kind,fact,fact_digest,evidence,received_at,next_attempt','state,attempts,next_attempt'),
  ('native_charge','order_id,merchant_id,app_id,expires_at,next_attempt,attempts,state,lease,code_url',
    NULL,'next_attempt,attempts,state,lease,code_url'),
  ('database_trial','scope_id',NULL,'lock_hint'),
  ('database_order','order_id,intent,scope_id,state',NULL,'state'),
  ('offer','intent,plan',NULL,'lock_hint'),
  ('payment','channel,transaction_id,order_id,amount,currency,evidence_digest,result,lock_hint','*','lock_hint'),
  ('correction','channel,transaction_id,correction_id,amount,state','channel,transaction_id,correction_id,amount,state','state'),
  ('database_entitlement','source_id','source_id,scope_id,state,remaining,expires_at','state'),
  ('allocation','order_id,entry_id,publisher,amount,settled,lock_hint','order_id,entry_id,publisher,amount','lock_hint'),
  ('commerce_event',NULL,'event_id,kind,order_id',NULL)
      ) SELECT NOT EXISTS (
        SELECT FROM expected e
        CROSS JOIN LATERAL (VALUES ('SELECT',readable),('INSERT',ins),('UPDATE',upd)) AS rights(verb,cols)
        CROSS JOIN LATERAL unnest(string_to_array(nullif(cols,'*'),',')) AS col(name)
        WHERE has_column_privilege(e.relation,col.name,verb) IS NOT TRUE)
      AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        LEFT JOIN expected e ON e.relation=c.relname
        WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind IN ('r','p','v','m','f')
          AND (has_table_privilege(c.oid,'SELECT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_column_privilege(c.oid,a.attnum,
              'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
            OR (has_column_privilege(c.oid,a.attnum,'SELECT')
                AND a.attname::text <> ALL(string_to_array(coalesce(e.readable,''),',')))
            OR (has_column_privilege(c.oid,a.attnum,'INSERT') AND e.ins IS DISTINCT FROM '*'
                AND a.attname::text <> ALL(string_to_array(coalesce(e.ins,''),',')))
            OR (has_column_privilege(c.oid,a.attnum,'UPDATE')
                AND a.attname::text <> ALL(string_to_array(coalesce(e.upd,''),',')))))
      ) AS allowed`,[user])
    requireThat(row?.allowed===true,'请核对独立结算角色授权')
  })
}

// 收到退款和处理实收按同一笔渠道交易排队。只持有事务锁，不等待外部请求。
async function lockTransaction(db:Connection,fact:Fact){
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[digest([fact.channel,fact.transaction_id])])
}

function readFact(row:Record<string,unknown>):Fact {
  const fact:Fact=JSON.parse(String(row.fact))
  requireThat(fact.channel===row.channel && fact.transaction_id===row.transaction_id &&
    fact.kind===row.kind && digest(fact)===row.fact_digest,'请核对原通知内容',409)
  return fact
}

async function applyRefund(db:Connection,fact:Fact) {
  requireThat(fact.kind==='refund','请核对退款通知',409)
  const {rows:[original]}=await db.query('SELECT order_id,amount,currency FROM payment WHERE channel=$1 AND transaction_id=$2',
    [fact.channel,fact.transaction_id])
  requireThat(original,'请先核对原实收')
  requireThat(original.order_id===fact.order_id && Number(original.amount)===fact.total && original.currency==='CNY',
    '退款与实收冲突',409)
  await correct(db,{...fact,verified:true})
}

async function saveNotice(db:Connection,notice:SignedNotice,at:number){
  const {id,fact,evidence}=notice
  const hash=digest(fact)
  if(fact.kind==='refund')await lockTransaction(db,fact)
  await db.query(`INSERT INTO settlement_notice(channel,notice_id,fact,fact_digest,evidence,received_at,next_attempt,transaction_id,kind)
    VALUES($1,$2,$3,$4,$5,$6,$6,$7,$8) ON CONFLICT(channel,notice_id) DO NOTHING`,
    [fact.channel,id,JSON.stringify(fact),hash,evidence,at,fact.transaction_id,fact.kind])
  const {rows:[saved]}=await db.query('SELECT fact_digest FROM settlement_notice WHERE channel=$1 AND notice_id=$2',
    [fact.channel,id])
  return saved?.fact_digest===hash
}

export function processCharge(pool:Pool,merchant:Pick<Merchant,'merchantId'|'appId'>,port:NativePort,clock=Date.now){
  return runCharge(pool,merchant,port,clock,saveNotice)
}

export function buildReceiver(pool:Pool,merchant:Merchant,secret:string|undefined,clock=Date.now) {
  const decode=wechat(merchant,secret,clock)
  const app=fastify({logger:false,bodyLimit:1100000})
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json',{parseAs:'buffer'},(_req,bytes,done)=>done(null,bytes))
  app.setErrorHandler((_err,_req,reply)=>reply.code(503).send({code:'FAIL',message:'请稍后重新发送通知'}))
  app.post('/v1/notifications/wechatpay',async(request,reply)=>{
    let notice
    try {
      if(!Buffer.isBuffer(request.body))throw Error()
      notice=decode(request.headers,request.body)
    } catch {
      return reply.code(401).send({code:'FAIL',message:'请核对通知签名和商户信息'})
    }
    const match=await transaction(pool,db=>saveNotice(db,notice,clock()))
    if(!match)return reply.code(409).send({code:'FAIL',message:'请核对原通知编号和交易'})
    return reply.code(204).send()
  })
  return app
}

// 一次只处理一条已验签通知。账务与收件状态同事务，后台中断后原通知仍可领取。
export function processOne(pool:Pool,clock=Date.now) {
  return transaction(pool,async db=>{
    const {rows:[row]}=await db.query(`SELECT channel,notice_id,transaction_id,kind,fact,fact_digest,attempts FROM settlement_notice
      WHERE state='pending' AND next_attempt<=$1 ORDER BY next_attempt,received_at,notice_id
      LIMIT 1 FOR UPDATE SKIP LOCKED`,[clock()])
    if(!row)return null
    let state='done'
    const attempts=Number(row.attempts)+1
    await db.query('SAVEPOINT posting')
    try {
      const fact=readFact(row)
      if(fact.kind==='payment'){
        await lockTransaction(db,fact)
        // 先锁退款收件行，再锁订单。退款写事件时会经外键请求订单键共享锁。
        // 退款先到时在授权提交前一并核对，不能等下一轮重试。冲突会连同授权一起回滚。
        const {rows}=await db.query(`SELECT channel,notice_id,transaction_id,kind,fact,fact_digest FROM settlement_notice
          WHERE channel=$1 AND transaction_id=$2 AND kind='refund' AND state IN ('pending','review')
          ORDER BY received_at,notice_id FOR UPDATE`,[fact.channel,fact.transaction_id])
        await payment(db,{...fact,verified:true,evidence_digest:String(row.fact_digest)},clock)
        for(const prior of rows){
          await applyRefund(db,readFact(prior))
          await db.query("UPDATE settlement_notice SET state='done',attempts=attempts+1 WHERE channel=$1 AND notice_id=$2",
            [fact.channel,String(prior.notice_id)])
        }
      } else await applyRefund(db,fact)
    } catch(error) {
      if(!(error instanceof RequestError))throw error
      await db.query('ROLLBACK TO SAVEPOINT posting')
      // 退款可能早于支付到达。冲突或多次等待仍未取得原交易时留给人工核对。
      state=error.statusCode===409 || attempts>=16?'review':'pending'
    }
    await db.query(`UPDATE settlement_notice SET state=$3,attempts=$4,next_attempt=$5
      WHERE channel=$1 AND notice_id=$2`,
      [String(row.channel),String(row.notice_id),state,attempts,clock()+Math.min(3600000,5000*2**(attempts-1))])
    return state
  })
}

type Settings={postgres:Database,settlement:{enabled:boolean,port:number,user:string,wechat:Merchant,native?:NativeSettings & {enabled:boolean}}}
async function start(){
  const config:Settings=JSON.parse(readFileSync(new URL('../application.json',import.meta.url),'utf8'))
  const {enabled,port,user,wechat:merchant}=config.settlement
  if(enabled===false){console.info('请先配置独立结算账号与微信支付商户信息，再启用回调');return}
  requireThat(enabled===true && Number.isSafeInteger(port) && port>0 && port<=65535 &&
    user!==config.postgres.user,'请核对结算端口和独立账号')
  const pool=openPool({...config.postgres,user},process.env.OPENSKILL_SETTLEMENT_DB_PASSWORD)
  try {
    await verifySettlementRole(pool,user)
    const app=buildReceiver(pool,merchant,process.env.OPENSKILL_WECHAT_API_V3_KEY)
    const native=config.settlement.native
    const portClient=native?.enabled===true?wechatNative(merchant,native,process.env.OPENSKILL_WECHAT_MERCHANT_KEY):undefined
    let stopped=false
    const timers:ReturnType<typeof setTimeout>[]=[]
    async function poll(index:number,job:()=>Promise<unknown>){
      let busy=false
      try {
        const result=await job()
        if(result==='review')console.error('有渠道通知需要人工核对')
        busy=result!==null
      } catch {console.error('请核对结算数据库连接和授权，稍后自动重试')}
      if(!stopped)timers[index]=setTimeout(()=>void poll(index,job),busy?10:1000)
    }
    const close=async()=>{
      if(stopped)return
      stopped=true
      for(const timer of timers)clearTimeout(timer)
      await app.close()
      await pool.end()
    }
    await app.listen({host:'127.0.0.1',port})
    process.once('SIGTERM',close)
    process.once('SIGINT',close)
    void poll(0,()=>processOne(pool))
    // 渠道网络等待不阻塞已收通知的入账。
    if(portClient)void poll(1,()=>processCharge(pool,merchant,portClient))
  }catch(error){await pool.end();throw error}
}

if(import.meta.main)start().catch(()=>{
  console.error('请核对结算账号、数据库授权、回调端口和微信支付配置')
  process.exitCode=1
})

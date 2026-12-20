import {randomUUID} from 'node:crypto'
import {transaction,type Pool,type Connection} from '../db.ts'
import type {Merchant,SignedNotice} from './wechat.ts'
import {validLink,type NativePort} from './wechat-native.ts'

type Seller=Pick<Merchant,'merchantId'|'appId'>
type Save=(db:Connection,notice:SignedNotice,at:number)=>Promise<boolean>

// 下单是一次性外呼。正式外呼前提交 checking，进程崩溃或网络超时后只查原单。
export async function runCharge(pool:Pool,merchant:Seller,port:NativePort,clock:()=>number,save:Save){
  const token=randomUUID()
  const job=await transaction(pool,async db=>{
    const {rows:[row]}=await db.query(`SELECT n.order_id,n.state,n.expires_at,n.attempts,d.state AS local_state,o.plan
      FROM native_charge n JOIN database_order d ON d.order_id=n.order_id JOIN offer o ON o.intent=d.intent
      WHERE n.merchant_id=$1 AND n.app_id=$2 AND n.state IN ('queued','checking') AND n.next_attempt<=$3
      ORDER BY n.next_attempt,n.order_id LIMIT 1 FOR UPDATE OF n,d SKIP LOCKED`,
      [merchant.merchantId,merchant.appId,clock()])
    if(!row)return null
    const id=String(row.order_id),expires=Number(row.expires_at),create=row.state==='queued'
    const at=clock(),attempt=Number(row.attempts)+1
    const plan=JSON.parse(String(row.plan))
    let stop
    // 其他渠道先履约或原单取消时，已发出的微信交易仍要核账，晚到的实收需登记核退。
    if(create && row.local_state!=='pending')stop='closed'
    else if(!create && (await db.query('SELECT result FROM payment WHERE order_id=$1 AND channel=$2',
      [id,'wechatpay:'+merchant.merchantId])).rows.length)stop='received'
    else if(plan.currency!=='CNY' || !Number.isSafeInteger(plan.amount) || plan.amount<=0 ||
      (create && expires-at<90000) || at>expires+86400000)stop='review'
    if(stop){
      await db.query('UPDATE native_charge SET state=$2,lease=NULL,code_url=NULL WHERE order_id=$1',[id,stop])
      return {stop}
    }
    await db.query(`UPDATE native_charge SET state='checking',lease=$2,next_attempt=$3,attempts=$4
      WHERE order_id=$1`,[id,token,at+30000,attempt])
    return {id,expires,create,attempt,amount:Number(plan.amount),leaseUntil:at+30000}
  })
  if(!job)return null
  if('stop' in job)return job.stop
  // 即使提交已成功，连接恢复时也可能错过本次外呼权限。
  if(clock()>=job.leaseUntil)return 'stale'

  let state='checking',link:string|null=null,notice:SignedNotice|undefined
  try {
    if(job.create){
      const result=await port.create(job.id,job.amount,job.expires)
      if(validLink(result))link=result
    } else {
      const result=await port.query(job.id)
      if(result.state==='paid')notice=result.notice
      else if(result.state!=='waiting')state=result.state
    }
  } catch { /* 网络或验签异常不推断支付结果，也不重发下单请求。 */ }

  return transaction(pool,async db=>{
    const {rows:[row]}=await db.query(`SELECT n.next_attempt,d.state AS local_state FROM native_charge n
      JOIN database_order d ON d.order_id=n.order_id WHERE n.order_id=$1 AND n.lease=$2 FOR UPDATE OF n`,
      [job.id,token])
    const at=clock()
    if(!row || at>=Number(row.next_attempt))return 'stale'
    if(notice){
      const fact=notice.fact
      state=fact.kind==='payment' && fact.order_id===job.id && fact.channel==='wechatpay:'+merchant.merchantId &&
        await save(db,notice,at) ? 'received':'review'
    }
    const hide=state!=='checking' || row.local_state!=='pending' || at>=job.expires
    const next=at+(at>=job.expires?600000:Math.min(60000,5000*2**Math.min(4,job.attempt-1)))
    await db.query(`UPDATE native_charge SET state=$2,lease=NULL,next_attempt=$3,
      code_url=CASE WHEN $4=1 THEN NULL ELSE COALESCE($5,code_url) END WHERE order_id=$1`,
      [job.id,state,next,hide?1:0,link])
    return state
  })
}

import { randomUUID } from 'node:crypto'
import { digest, requireThat, type Connection } from '../db.ts'
import { access, type Key } from '../datasets/trial.ts'

export type NativeMerchant={merchantId:string,appId:string}

export async function offer(db:Connection,key:Key,clock:()=>number) {
  return quoteFor(db,await access(db,key,clock))
}

export async function quoteFor(db:Connection,state:Awaited<ReturnType<typeof access>>) {
  const {scope,status,plan,now,binding} = state
  requireThat(status==='purchase_required' && plan,'当前无需购买数据库访问权')
  const {rows:[source]} = await db.query('SELECT manifest FROM skill_version WHERE skill_id=$1 AND version=$2',
    [binding.skill_id,binding.version])
  requireThat(JSON.parse(String(source.manifest)).publisher===plan.publisher,'请核对数据库方案发布者')
  const {rows:[existing]} = await db.query(`SELECT o.* FROM offer o LEFT JOIN database_order d ON d.intent=o.intent
    WHERE o.scope_id=$1 AND o.expires_at>$2 AND (d.state IS NULL OR d.state='pending')
    ORDER BY o.expires_at DESC LIMIT 1`,[scope,now])
  if (existing && digest(JSON.parse(String(existing.plan)))===digest(plan)) {
    return {intent:String(existing.intent),plan,expires_at:Number(existing.expires_at)}
  }
  const intent = randomUUID()
  const expires_at = now+600000
  await db.query('INSERT INTO offer VALUES($1,$2,$3,$4)',[intent,scope,JSON.stringify(plan),expires_at])
  return {intent,plan,expires_at}
}

// 只读原始报价和该笔订单。任务过期后仍可查账，不能据此访问数据库内容。
export async function offerStatus(db:Connection,principal:string,intent:string,clock:()=>number,merchant?:NativeMerchant) {
  const {rows:[row]}=await db.query(`SELECT o.plan,o.expires_at,t.skill_id,t.database_id,
    p.publisher,p.revision,p.amount,p.currency,p.units,p.duration_ms,p.author_amount,
    d.order_id,d.state,e.state AS entitlement
    FROM offer o JOIN database_trial t ON t.scope_id=o.scope_id
    LEFT JOIN pricing p ON p.skill_id=t.skill_id AND p.database_id=t.database_id
    LEFT JOIN database_order d ON d.intent=o.intent AND d.scope_id=o.scope_id
    LEFT JOIN database_entitlement e ON e.source_id=d.order_id AND e.scope_id=o.scope_id
    WHERE o.intent=$1 AND t.principal_id=$2`,[intent,principal])
  requireThat(row,'请核对原报价和登录账号',404)
  const {plan,expires_at,order_id,state,entitlement,...current}=row
  const original=JSON.parse(String(plan))
  requireThat(original.skill_id===current.skill_id && original.database_id===current.database_id,'请核对原报价范围')
  const {skill_id,database_id,revision,publisher,amount,currency,units,duration_ms}=original
  let native
  if(merchant && state==='pending'){
    const {rows:[charge]}=await db.query(`SELECT n.state,n.code_url,n.expires_at FROM native_charge n
      JOIN database_order d ON d.order_id=n.order_id
      WHERE n.order_id=$1 AND n.merchant_id=$2 AND n.app_id=$3 AND d.state='pending'`,
      [String(order_id),merchant.merchantId,merchant.appId])
    if(charge){
      const expires=Number(charge.expires_at)
      const show=charge.state==='checking' && charge.code_url && clock()<expires
      native={state:charge.state,expires_at:expires,...(show?{code_url:String(charge.code_url)}:{})}
    }
  }
  return {intent,scope:{skill_id,database_id},revision,publisher,amount,currency,units,
    duration_ms:duration_ms===null ? null : Number(duration_ms),expires_at:Number(expires_at),
    quote_status:clock()>=Number(expires_at) ? 'expired' : digest(current)===digest(original) ? 'current':'changed',
    order:order_id===null ? null : {order_id,state,entitlement,...(native?{native}:{})}}
}

export type Confirmation = {intent:string,revision:string,confirmed:boolean}

export async function purchase(db:Connection,key:Key,input:Confirmation,clock:()=>number) {
  requireThat(input.confirmed===true,'请本人确认本次数据库报价')
  const {scope,status,binding,plan} = await access(db,key,clock)
  const {rows:[quote]} = await db.query('SELECT * FROM offer WHERE scope_id=$1 AND intent=$2 FOR UPDATE',[scope,input.intent])
  requireThat(quote && JSON.parse(String(quote.plan)).revision===input.revision,'请核对本次数据库报价')
  const {rows:[existing]} = await db.query('SELECT order_id FROM database_order WHERE intent=$1',[input.intent])
  if (existing) return {order_id:String(existing.order_id)}
  const now = clock()
  requireThat(now<binding.expires_at && now<Number(quote.expires_at) && status==='purchase_required','请刷新数据库访问权和报价')
  // 已建单的重复确认沿用原单。新单须在三元组和价格锁内核对本人看过的完整方案。
  requireThat(plan && digest(JSON.parse(String(quote.plan)))===digest(plan),'数据库报价已变更，请刷新后重新确认',409)
  // 仅确认新意图才替换待支付单。单纯浏览新报价不会中断原支付。
  await db.query("UPDATE database_order SET state='cancelled' WHERE scope_id=$1 AND state='pending'",[scope])
  const order_id = randomUUID()
  await db.query("INSERT INTO database_order VALUES($1,$2,$3,'pending')",[order_id,input.intent,scope])
  return {order_id}
}

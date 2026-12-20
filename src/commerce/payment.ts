import {digest,requireThat,type Connection} from '../db.ts'

export type Payment = {order_id:string,channel:string,transaction_id:string,amount:number,
  currency:string,verified:boolean,evidence_digest:string}

// 渠道适配器验签并核对原始交易后调用，禁止浏览器直接提交。
export async function payment(db:Connection,p:Payment,clock:()=>number) {
  requireThat(p.verified===true && p.channel && p.transaction_id && p.currency && Number.isSafeInteger(p.amount) &&
    p.amount>0 && /^[0-9a-f]{64}$/.test(p.evidence_digest),'请核对渠道交易凭证')
  // 与购买确认采用相同锁序，先按三元组串行，再读取订单当前状态。
  await db.query(`SELECT scope_id FROM database_trial WHERE scope_id=(
    SELECT scope_id FROM database_order WHERE order_id=$1) FOR UPDATE`,[p.order_id])
  const {rows:[order]} = await db.query(`SELECT d.*,o.plan FROM database_order d JOIN offer o ON d.intent=o.intent
    WHERE d.order_id=$1 FOR UPDATE`,[p.order_id])
  requireThat(order,'请核对原始订单')
  const plan = JSON.parse(String(order.plan))
  const result = order.state==='pending' && plan.amount===p.amount && plan.currency===p.currency ? 'fulfilled':'refund_required'
  const {rows} = await db.query(`INSERT INTO payment VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(channel,transaction_id) DO NOTHING RETURNING result`,
    [p.channel,p.transaction_id,p.order_id,p.amount,p.currency,p.evidence_digest,result])
  if (!rows.length) {
    const {rows:[original]} = await db.query('SELECT * FROM payment WHERE channel=$1 AND transaction_id=$2',
      [p.channel,p.transaction_id])
    requireThat(original.order_id===p.order_id && original.amount===p.amount && original.currency===p.currency &&
      original.evidence_digest===p.evidence_digest,'渠道交易与原始回执冲突',409)
    return String(original.result)
  }
  if (result==='fulfilled') {
    await db.query("UPDATE database_order SET state='fulfilled' WHERE order_id=$1",[p.order_id])
    await db.query("INSERT INTO database_entitlement VALUES($1,$2,'active',$3,$4)",
      [p.order_id,String(order.scope_id),plan.units,plan.duration_ms===null ? null : clock()+Number(plan.duration_ms)])
    await db.query("INSERT INTO allocation(order_id,entry_id,publisher,amount) VALUES($1,'initial',$2,$3)",[p.order_id,plan.publisher,plan.author_amount])
  }
  await db.query('INSERT INTO commerce_event(event_id,kind,order_id) VALUES($1,$2,$3)',[digest([p.channel,p.transaction_id]),result,p.order_id])
  return result
}

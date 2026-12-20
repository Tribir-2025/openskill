import { digest, requireThat, type Connection } from '../db.ts'

export type Correction = {channel:string,transaction_id:string,correction_id:string,amount:number,state:string,verified:boolean}

export async function correct(db:Connection,c:Correction) {
  requireThat(c.verified===true && c.correction_id && Number.isSafeInteger(c.amount) && c.amount>0 &&
    ['pending','failed','refunded'].includes(c.state),'请核对渠道退款证明')
  const key = [c.channel,c.transaction_id]
  const {rows:[payment]} = await db.query('SELECT * FROM payment WHERE channel=$1 AND transaction_id=$2 FOR UPDATE',key)
  requireThat(payment,'请先核对原始实收记录')
  const {rows:[old]} = await db.query(`SELECT * FROM correction
    WHERE channel=$1 AND transaction_id=$2 AND correction_id=$3`,[...key,c.correction_id])
  if (old) {
    requireThat(old.amount===c.amount,'退款金额与原申请冲突',409)
    if (old.state===c.state) return
    requireThat(old.state==='pending','退款已经核定',409)
  }
  await db.query(`INSERT INTO correction VALUES($1,$2,$3,$4,$5) ON CONFLICT(channel,transaction_id,correction_id)
    DO UPDATE SET state=excluded.state`,[...key,c.correction_id,c.amount,c.state])
  const {rows:[totals]} = await db.query(`SELECT SUM(CASE WHEN state='refunded' THEN amount ELSE 0 END) refunded,
    SUM(CASE WHEN state='pending' THEN amount ELSE 0 END) pending FROM correction WHERE channel=$1 AND transaction_id=$2`,key)
  const total = Number(payment.amount)
  const refunded = Number(totals.refunded)
  const possible = refunded+Number(totals.pending)
  requireThat(possible<=total,'退款超过该笔实收的可退余额',409)
  const id = String(payment.order_id)
  if (payment.result==='fulfilled') {
    const state = refunded===total ? 'revoked' : possible===total ? 'suspended' : 'active'
    await db.query('UPDATE database_entitlement SET state=$2 WHERE source_id=$1',[id,state])
    if (c.state==='refunded') {
      const {rows:[initial]} = await db.query("SELECT * FROM allocation WHERE order_id=$1 AND entry_id='initial' FOR UPDATE",[id])
      // 按累计实退比例向下取整，整笔退完时合计精确冲平。已结款不改原记录。
      const share = (amount:number)=>Number(BigInt(Number(initial.amount))*BigInt(amount)/BigInt(total))
      const change = share(refunded-c.amount)-share(refunded)
      await db.query('INSERT INTO allocation(order_id,entry_id,publisher,amount) VALUES($1,$2,$3,$4)',[id,digest([...key,c.correction_id]),String(initial.publisher),change])
    }
  }
  await db.query('INSERT INTO commerce_event(event_id,kind,order_id) VALUES($1,$2,$3)',[digest([...key,c.correction_id,c.state]),c.state,id])
}

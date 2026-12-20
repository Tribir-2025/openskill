import { requireThat, transaction, type Pool } from '../db.ts'
import { access, type Key } from '../datasets/trial.ts'
import { offer, purchase, type Confirmation } from './offer.ts'
import { correct, type Correction } from './correction.ts'
import { payment, type Payment } from './payment.ts'

export function commerce(pool:Pool,clock=Date.now) {
  return {
    // 在连接池第一次等待之前固定身份、本人确认和已验签的渠道事件。
    offer(key:Key) {
      const target=structuredClone(key)
      return transaction(pool,db=>offer(db,target,clock))
    },
    purchase(key:Key,input:Confirmation) {
      const approved=structuredClone({key,input})
      return transaction(pool,db=>purchase(db,approved.key,approved.input,clock))
    },
    cancel(key:Key,id:string) {
      const target=structuredClone(key)
      return transaction(pool,async db=>{
        const {scope} = await access(db,target,clock)
        const {rows} = await db.query(`UPDATE database_order SET state='cancelled' WHERE order_id=$1
          AND scope_id=$2 AND state IN ('pending','cancelled') RETURNING order_id`,[id,scope])
        requireThat(rows.length,'请核对原始订单的当前状态')
      })
    },
    payment(event:Payment) {
      const receipt=structuredClone(event)
      return transaction(pool,db=>payment(db,receipt,clock))
    },
    correct(event:Correction) {
      const receipt=structuredClone(event)
      return transaction(pool,db=>correct(db,receipt))
    }
  }
}

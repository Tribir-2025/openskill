import { requireThat, type Connection } from '../db.ts'

// 调用方先锁定来源记录，业务变更与回执同一事务提交。
export async function once<T>(db:Connection, source:string, operation:string, requestDigest:string, work:()=>Promise<T>) {
  requireThat(typeof operation === 'string' && operation.trim(), '请提供操作号',400)
  const {rows:[previous]} = await db.query('SELECT * FROM operation_receipt WHERE source=$1 AND operation=$2',[source,operation])
  if (previous) {
    requireThat(previous.request_digest === requestDigest, '操作号与原请求冲突',409)
    return JSON.parse(String(previous.response)) as T
  }
  const result = await work()
  await db.query('INSERT INTO operation_receipt VALUES($1,$2,$3,$4)',[source,operation,requestDigest,JSON.stringify(result)])
  return result
}

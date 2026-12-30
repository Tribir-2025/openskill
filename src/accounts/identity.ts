import { digest, RequestError, type Connection } from '../db.ts'

// 主体和宿主取自认证中间件。账号关联须事先确认，不能用外部账号名推断平台主体。
export type Owner = { host:string, subject:string, owner_version:number }

// 仅供本地取消作业使用，不能以此代替登录认证。
export function taskOwner({host,subject,owner_version}:Owner) {
  return digest(['member_task',host,subject,owner_version])
}

export class AccountRequired extends RequestError {
  readonly code='OPENSKILL_ACCOUNT_REQUIRED'
  constructor() { super('请重新确认当前账号授权',401) }
}

// 应用账号与独立站账号各有命名空间。签名认证后可重复计算关联，不写入独立账号绑定表。
export function applicationId({host,subject}:Owner) {
  return digest(['openskill:app:v1',host,subject])
}

// 首次关联时还没有可锁的行。核对归属和写入关联在事务结束前共用同一主体锁。
export async function lockIdentity(db:Connection, key:Owner|string) {
  const id=typeof key==='string'?['author',key]:['application',key.host,key.subject]
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[digest(id)])
}

export async function identify(db:Connection, owner:Owner, application=false) {
  const {rows:[link]} = await db.query(`SELECT CASE WHEN active=1 AND owner_version=$3 THEN principal_id END AS principal_id
    FROM principal_link WHERE host=$1 AND subject=$2 FOR UPDATE`,[owner.host,owner.subject,owner.owner_version])
  if (!link && application) return 'app:v1:'+applicationId(owner)
  if (!link?.principal_id) throw new AccountRequired()
  return String(link.principal_id)
}

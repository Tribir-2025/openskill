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

export async function identify(db:Connection, owner:Owner) {
  const {rows:[link]} = await db.query(`SELECT principal_id FROM principal_link
    WHERE host=$1 AND subject=$2 AND owner_version=$3 AND active=1 FOR UPDATE`,
    [owner.host,owner.subject,owner.owner_version])
  if (!link) throw new AccountRequired()
  return String(link.principal_id)
}

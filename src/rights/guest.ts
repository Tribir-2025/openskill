import {digest,requireThat,type Connection} from '../db.ts'
import {resolve,type Selection} from '../registry/version.ts'
import {label} from '../datasets/hosting.ts'
import type {Binding} from './binding.ts'

export type TrialTarget=Selection & {database_id:string,manifest_digest:string}
export const targetFields=['app','channel','purpose','skill_id','version','package_digest','database_id','manifest_digest']

// 模板只由受信审核端写入。独立标识和负代次使其不能匹配任何个人授权。
export function trialPolicy({app,channel,purpose,skill_id,version,package_digest,manifest_digest,database_id}:TrialTarget) {
  return 'guest-policy:'+digest([app,channel,purpose,skill_id,version,package_digest,manifest_digest,database_id])
}

export async function guestBinding(db:Connection,id:string,target:TrialTarget,now:()=>number,scope?:string) {
  const {app,channel,purpose,skill_id,version,package_digest,manifest_digest,database_id}=target
  requireThat(typeof id==='string' && /^[a-f0-9]{64}$/.test(id) &&
    [app,channel,purpose,skill_id,version,package_digest,manifest_digest,database_id].every(label),
    '请从公开目录重新选择数据库',400)
  const {manifest}=await resolve(db,target)
  const data=manifest.datasets.filter(d=>d.database_id===database_id)
  const unavailable='请选择已向游客开放的数据库和章节'
  requireThat(digest(manifest)===manifest_digest && data.length===1 && Array.isArray(data[0].actions) &&
    data[0].actions.includes('read'),unavailable)
  const {author,source_digest,data_version}=data[0]
  const {rows}=await db.query(`SELECT g.grant_id,g.expires_at,f.scopes FROM dataset_grant g
    JOIN hosted_dataset h ON h.database_id=g.database_id AND h.data_version=g.data_version
    JOIN frozen_grant f ON f.grant_id=g.grant_id AND f.grant_version=g.grant_version AND f.source_digest=h.source_digest
    WHERE g.principal_id=$1 AND g.host=$2 AND g.channel=$3 AND g.purpose=$4 AND g.skill_id=$5 AND g.version=$6
      AND g.task_id=$7 AND g.database_id=$8 AND g.data_version=$9 AND h.author=$10 AND h.source_digest=$11
      AND h.isolated=0 AND g.revoked_at IS NULL AND g.expires_at>$12 AND g.action='read'
      AND g.invite_open=1 AND g.subject='guest-policy' AND g.owner_version=-1 AND g.grant_version=1
    FOR SHARE`,[trialPolicy(target),app,channel,purpose,skill_id,version,manifest_digest,
      database_id,data_version,author,source_digest,now()])
  const first=rows[0]
  requireThat(first && rows.length===1 && Number(first.expires_at)>now(),unavailable)
  const frozen=JSON.parse(String(first.scopes))
  requireThat(Array.isArray(frozen),unavailable)
  const allowed=new Set(frozen)
  const {rows:live}=await db.query(`SELECT scope FROM dataset_scope
    WHERE grant_id=$1 AND grant_version=1 AND source_digest=$2 ${scope===undefined?'':'AND scope=$3'}
    ORDER BY scope FOR SHARE`,[String(first.grant_id),source_digest,...(scope===undefined?[]:[scope])])
  const scopes=live.map(r=>String(r.scope)).filter(s=>allowed.has(s))
  requireThat(scopes.length,unavailable)
  const grant_id=String(first.grant_id)
  const principal='guest:'+id
  const binding:Binding={app,channel,purpose,skill_id,version,package_digest,manifest_digest,database_id,
    author,source_digest,data_version,grant_id,grant_version:1,task_id:manifest_digest,action:'read',
    expires_at:Number(first.expires_at),binding_id:digest(['guest-binding:v1',principal,grant_id,manifest_digest])}
  return {binding,principal,scopes,publisher:manifest.publisher}
}

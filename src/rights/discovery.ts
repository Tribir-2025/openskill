import {datasetName} from '../integration.ts'
import {trialPolicy} from './guest.ts'
import {identify,type Owner} from '../accounts/identity.ts'
import {digest,requireThat,type Connection} from '../db.ts'
import {label} from '../datasets/hosting.ts'
import {publicVersion} from '../registry/version.ts'

export type GrantQuery={task_id:string,channel:string,purpose:string,cursor?:string,access?:'application-v1'|'application-v2'}

// 列表仅用于选择来源。每次受理仍按当前授权、完整包摘要和最新隔离状态重新校验。
export async function grants(db:Connection,owner:Owner,input:GrantQuery,now:()=>number) {
  const {task_id,channel,purpose,cursor}=input
  requireThat([task_id,channel,purpose].every(label),'请核对目标和渠道',400)
  const describe=input.access==='application-v2'
  const application=input.access==='application-v1'||describe
  const principal=await identify(db,owner,application)
  const key=digest([principal,owner,task_id,channel,purpose,...(application?[input.access]:[])])
  const args:(string|number)[]=[principal,owner.host,owner.subject,owner.owner_version,task_id,channel,purpose,now()]
  let filter=''
  if(cursor!==undefined) {
    let token
    try {
      if(typeof cursor==='string' && /^[A-Za-z0-9_-]{1,8192}$/.test(cursor))
        token=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'))
    } catch { /* 统一提示重新选择。 */ }
    requireThat(Array.isArray(token) && token.length===3 && token[0]===key && label(token[1]) && label(token[2]),
      '请在原目标中重新选择',400)
    filter='AND (g.grant_id,s.scope)>($9,$10)'
    args.push(token[1],token[2])
  }
  // 仅复用审核端明确公开的版本和范围，个人邀请、定价、限时和私有仓库均不能走此分支。
  const shared=application?`OR (g.owner_version=-1 AND g.subject='guest-policy' AND g.invite_open=1
    AND g.grant_version=1 AND g.task_id=v.manifest_digest
    AND NOT EXISTS (SELECT 1 FROM pricing pr WHERE pr.skill_id=g.skill_id AND pr.database_id=g.database_id AND pr.amount<>0)
    AND NOT EXISTS (SELECT 1 FROM repository_gate gt WHERE gt.skill_id=g.skill_id AND gt.database_id=g.database_id AND gt.mode<>'open')
    AND NOT EXISTS (SELECT 1 FROM repository_profile rp WHERE rp.skill_id=g.skill_id AND rp.published=1 AND rp.visibility<>'public'))`:''
  const {rows}=await db.query(`SELECT g.principal_id,g.owner_version,g.grant_id,g.grant_version,g.expires_at,g.skill_id,g.version,
    ${describe?'(SELECT count(*) FROM dataset_record dr WHERE dr.source_digest=f.source_digest AND dr.scope=s.scope) AS question_count,':''}
    g.database_id,g.data_version,h.author,h.source_digest,f.scopes,s.scope,v.manifest,v.manifest_digest,v.archive,v.isolated
    FROM dataset_grant g JOIN publication p ON p.skill_id=g.skill_id AND p.version=g.version
      AND p.channel=g.channel AND p.app=g.host AND p.purpose=g.purpose
    JOIN skill_version v ON v.skill_id=g.skill_id AND v.version=g.version AND v.manifest_digest=p.approved_digest
    JOIN frozen_grant f ON f.grant_id=g.grant_id AND f.grant_version=g.grant_version
    JOIN dataset_scope s ON s.grant_id=f.grant_id AND s.grant_version=f.grant_version AND s.source_digest=f.source_digest
    JOIN hosted_dataset h ON h.source_digest=f.source_digest AND h.database_id=g.database_id AND h.data_version=g.data_version
    WHERE g.host=$2 AND ((g.principal_id=$1 AND g.subject=$3 AND g.owner_version=$4 AND g.task_id=$5) ${shared})
      AND g.channel=$6 AND g.purpose=$7 AND g.expires_at>$8 AND g.revoked_at IS NULL AND g.action='read'
      AND v.isolated=0 AND h.isolated=0 AND NOT EXISTS (SELECT 1 FROM repository_profile rp WHERE rp.skill_id=v.skill_id AND rp.published=1 AND rp.visibility='private'
        AND rp.owner_id<>g.principal_id AND NOT EXISTS (SELECT 1 FROM repository_member m
          WHERE m.skill_id=rp.skill_id AND m.owner_id=rp.owner_id AND m.principal_id=g.principal_id AND m.active=1)) ${filter} ORDER BY g.grant_id,s.scope LIMIT 21 FOR SHARE`,args)
  const items=rows.slice(0,20).flatMap(r=>{
    const m=publicVersion(r)
    if(!m || !m.datasets.some(d=>d.database_id===r.database_id && d.data_version===r.data_version &&
      d.author===r.author && d.source_digest===r.source_digest && Array.isArray(d.actions) && d.actions.includes('read'))) return []
    const free=r.owner_version===-1
    if(free && r.principal_id!==trialPolicy({app:owner.host,channel,purpose,skill_id:m.skill_id,version:m.version,
      package_digest:m.package_digest,database_id:String(r.database_id),manifest_digest:String(r.manifest_digest)}))return []
    let scopes
    try {scopes=JSON.parse(String(r.scopes))} catch {return []}
    if(!Array.isArray(scopes) || !scopes.includes(r.scope) || Number(r.expires_at)<=now()) return []
    // 未命名的历史版本才按清单内的固定位置区分。
    const index=m.datasets.findIndex(d=>d.database_id===r.database_id&&d.data_version===r.data_version&&d.source_digest===r.source_digest)
    const title=datasetName(String(r.database_id),String(r.data_version)) ?? (m.name+' · 题库 '+(index+1))
    const name=title+(scopes.length>1?' · 范围 '+(scopes.indexOf(r.scope)+1):'')
    return [{...(describe?{bank_name:name,question_count:Number(r.question_count)}:{}),
      ...(free?{public_free:true as const}:{}),skill_id:m.skill_id,version:m.version,package_digest:m.package_digest,manifest_digest:String(r.manifest_digest),
      database_id:String(r.database_id),data_version:String(r.data_version),grant_id:String(r.grant_id),
      grant_version:Number(r.grant_version),scopes:[String(r.scope)]}]
  })
  const last=rows[19]
  return {items,next_cursor:rows.length<=20?null:Buffer.from(JSON.stringify([key,last.grant_id,last.scope])).toString('base64url')}
}

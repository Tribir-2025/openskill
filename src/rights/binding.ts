import {trialPolicy} from './guest.ts'
import {requireMember} from './repository.ts'
import {proofIssuer} from '../integration.ts'
import { randomUUID } from 'node:crypto'
import { AccountRequired, identify, type Owner } from '../accounts/identity.ts'
import { digest, requireThat, type Connection } from '../db.ts'
import { once } from '../operations/receipt.ts'
import { resolve, verify, type Selection } from '../registry/version.ts'

type Restricted = Selection & {grant_id:string, grant_version:number, database_id:string, action:string}
export type Intent = {operation:string, owner_version:number, task_id:string, selections:Restricted[], digest:string}
export type Binding = Restricted & {binding_id:string, task_id:string, author:string, data_version:string,
  source_digest:string, manifest_digest:string, expires_at:number}

async function checkGrant(db:Connection, principal:string, owner:Owner, selection:Restricted, task:string, version:string, now:()=>number) {
  const {rows:[policy]}=await db.query(`SELECT g.principal_id,g.task_id,g.expires_at,f.source_digest FROM dataset_grant g
    JOIN frozen_grant f ON f.grant_id=g.grant_id AND f.grant_version=g.grant_version
    WHERE g.grant_id=$1 AND g.owner_version=-1 AND g.subject='guest-policy' AND g.invite_open=1 AND g.grant_version=1
    AND g.revoked_at IS NULL AND g.action='read' AND g.host=$2 AND g.skill_id=$3 AND g.version=$4
    AND g.database_id=$5 AND g.data_version=$6 AND g.channel=$7 AND g.purpose=$8 FOR SHARE`,
    [selection.grant_id,owner.host,selection.skill_id,selection.version,selection.database_id,version,selection.channel,selection.purpose])
  if(policy) {
    requireThat(selection.grant_version===1 && selection.action==='read' && selection.app===owner.host &&
      Number(policy.expires_at)>now(),'请重新核对公开授权')
    const {manifest}=await resolve(db,selection)
    const target={...selection,manifest_digest:digest(manifest)}
    requireThat(policy.task_id===target.manifest_digest && policy.principal_id===trialPolicy(target) &&
      manifest.datasets.some(d=>d.database_id===selection.database_id && d.data_version===version && d.source_digest===policy.source_digest && d.actions.includes('read')),
      '请核对已批准的公开版本')
    const args=[selection.skill_id,selection.database_id]
    const {rows:[price]}=await db.query('SELECT amount FROM pricing WHERE skill_id=$1 AND database_id=$2 FOR SHARE',args)
    const {rows:[gate]}=await db.query('SELECT mode FROM repository_gate WHERE skill_id=$1 AND database_id=$2 FOR SHARE',args)
    requireThat((!price || Number(price.amount)===0) && (!gate || gate.mode==='open'),'请单独确认当前数据库授权')
    return Number(policy.expires_at)
  }
  if(principal.startsWith('app:v1:'))throw new AccountRequired()
  const {rows:[grant]} = await db.query(`SELECT expires_at FROM dataset_grant WHERE grant_id=$1 AND principal_id=$2
    AND host=$3 AND skill_id=$4 AND version=$5 AND database_id=$6 AND data_version=$7 AND grant_version=$8
    AND purpose=$9 AND task_id=$10 AND action=$11 AND subject=$12 AND owner_version=$13 AND channel=$14 AND revoked_at IS NULL FOR SHARE`,
    [selection.grant_id,principal,selection.app,selection.skill_id,selection.version,selection.database_id,version,
      selection.grant_version,selection.purpose,task,selection.action,owner.subject,owner.owner_version,selection.channel])
  requireThat(grant && Number(grant.expires_at) > now(), '请核对本次任务的数据授权')
  return Number(grant.expires_at)
}

export async function accept(db:Connection, owner:Owner, request:Intent, now:()=>number) {
  const principal = await identify(db,owner,true)
  const {digest:expected,...intent} = request
  requireThat(expected === digest(intent) && intent.owner_version === owner.owner_version &&
    intent.selections?.length && intent.task_id, '请重新确认受限来源及任务摘要',400)
  const namespace=principal.startsWith('app:v1:')?'accept:application-v1':'accept'
  return once(db,digest([namespace,owner.host,owner.subject]),intent.operation,expected,async () => {
    const bindings:Binding[] = []
    for (const s of intent.selections) {
      requireThat(s.app === owner.host, '请在已授权的应用中继续')
      const {manifest} = await resolve(db,s,principal)
      const source = manifest.datasets.find(d => d.database_id === s.database_id)
      requireThat(source && source.actions.includes(s.action),'请选择已审核的数据库操作')
      const expires_at = await checkGrant(db,principal,owner,s,intent.task_id,source.data_version,now)
      // 与追加章节的授权行写锁互斥，首次受理即固定原代次范围。空范围也不可事后补权。
      const {rows:scopes} = await db.query(`SELECT scope FROM dataset_scope WHERE grant_id=$1
        AND grant_version=$2 AND source_digest=$3 ORDER BY scope`,[s.grant_id,s.grant_version,source.source_digest])
      await db.query('INSERT INTO frozen_grant VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
        [s.grant_id,s.grant_version,source.source_digest,JSON.stringify(scopes.map(r=>r.scope))])
      const binding = {binding_id:randomUUID(), task_id:intent.task_id, channel:s.channel, app:s.app, purpose:s.purpose,
        grant_id:s.grant_id, grant_version:s.grant_version, skill_id:manifest.skill_id,version:manifest.version,
        package_digest:manifest.package_digest,manifest_digest:digest(manifest),action:s.action,database_id:source.database_id,
        data_version:source.data_version,author:source.author,source_digest:source.source_digest,expires_at}
      await db.query('INSERT INTO binding VALUES($1,$2,$3,$4)',[binding.binding_id,principal,digest(owner),JSON.stringify(binding)])
      bindings.push(binding)
    }
    return {bindings}
  })
}

export async function authorized(db:Connection, owner:Owner, id:string, now:()=>number) {
  const principal = await identify(db,owner,true)
  const {rows:[row]} = await db.query('SELECT frozen FROM binding WHERE binding_id=$1 AND principal_id=$2 AND owner_digest=$3',
    [id,principal,digest(owner)])
  if(!row && principal.startsWith('app:v1:'))throw new AccountRequired()
  requireThat(row,'请重新授权本次任务')
  const binding:Binding = JSON.parse(String(row.frozen))
  await requireMember(db,binding.skill_id,principal)
  const version = await db.query('SELECT * FROM skill_version WHERE skill_id=$1 AND version=$2 FOR SHARE',
    [binding.skill_id,binding.version])
  requireThat(digest(verify(version.rows[0])) === binding.manifest_digest,'请核对原始版本')
  const currentExpiry = await checkGrant(db,principal,owner,binding,binding.task_id,binding.data_version,now)
  binding.expires_at = Math.min(currentExpiry,binding.expires_at)
  requireThat(binding.expires_at > now(),'绑定已到期，请重新授权')
  return {principal,binding}
}

export type Proof = {binding_id:string, event_id:string, task_id:string, completed:boolean,
  authoritative_answer:boolean, version:string, package_digest:string}

export async function eligible(db:Connection, issuer:string, proof:Proof) {
  if (issuer !== proofIssuer || proof.completed !== true || proof.authoritative_answer !== true) return false
  const {rows:[row]} = await db.query('SELECT frozen FROM binding WHERE binding_id=$1 FOR UPDATE',[proof.binding_id])
  if (!row) return false
  const binding:Binding = JSON.parse(String(row.frozen))
  if (proof.task_id !== binding.task_id || proof.version !== binding.version || proof.package_digest !== binding.package_digest) return false
  return once(db,digest(['practice',issuer]),proof.event_id,digest(proof),async () => true)
}

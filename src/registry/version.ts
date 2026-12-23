import {requireMember} from '../rights/repository.ts'
import {containsSecret} from './checks.ts'
import {validatePublic} from './validation.ts'
import { digest, requireThat, type Connection } from '../db.ts'

export type Scope = { channel:string, app:string, purpose:string }
export type Selection = Scope & { skill_id:string, version:string, package_digest:string }
export type Manifest = {
  skill_id:string, version:string, name:string, category:string, publisher:string,
  material_requirement?:string, sources:string[], dependencies:string[], capabilities:string[],
  package_digest:string,
  datasets:{ database_id:string, data_version:string, author:string, source_digest:string, actions:string[] }[]
}

export function verify(row:Record<string,unknown> | undefined) {
  requireThat(row && row.isolated === 0, '请重新选择已公开的版本', 404)
  const manifest:Manifest = JSON.parse(String(row.manifest))
  requireThat(row.skill_id === manifest.skill_id && row.version === manifest.version &&
    row.manifest_digest === digest(manifest) && digest(row.archive) === manifest.package_digest,
    '内容校验失败，请重新获取版本')
  return manifest
}

export function publicVersion(row:Record<string,unknown>) {
  try {
    const manifest=verify(row)
    validatePublic(String(row.archive),manifest)
    return manifest
  } catch (error) {
    // 已损坏或不再符合发布要求的单个版本不能阻塞同页其他作品。
    if (error instanceof SyntaxError || error instanceof TypeError ||
      [403,404].includes((error as {statusCode:number})?.statusCode)) return null
    throw error
  }
}

export async function resolve(db:Connection, selection:Selection,principal?:string) {
  if(principal!==undefined)await requireMember(db,selection.skill_id,principal)
  const {channel,app,purpose,skill_id,version,package_digest} = selection
  const {rows:[row]} = await db.query(`SELECT v.* FROM publication p JOIN skill_version v
    ON p.skill_id=v.skill_id AND p.version=v.version AND p.approved_digest=v.manifest_digest
    WHERE p.channel=$1 AND p.app=$2 AND p.purpose=$3 AND p.skill_id=$4 AND p.version=$5 AND ($6=1 OR NOT EXISTS (SELECT 1 FROM repository_profile rp WHERE rp.skill_id=v.skill_id AND rp.published=1 AND rp.visibility='private')) FOR SHARE`,
    [channel,app,purpose,skill_id,version,principal===undefined?0:1])
  const manifest = verify(row)
  validatePublic(String(row.archive),manifest)
  requireThat(package_digest === manifest.package_digest,'下载摘要已变化，请刷新目录',409)
  return { manifest, archive:String(row.archive) }
}

export type Isolation={skill_id:string,version:string,manifest_digest:string,operator:string,reason:string}

// 只供独立处置进程。锁住原版，与下载、资源交付和任务回执的共享锁互斥。
export async function isolateSkill(db:Connection,action:Isolation,clock:()=>number) {
  const {skill_id,version,manifest_digest,operator,reason}=action
  const valid=(v:string)=>typeof v==='string' && v.length>0 && v.length<=512 &&
    v.isWellFormed() && v.trim()===v && !/[\x00-\x1f\x7f]/.test(v)
  requireThat([skill_id,version,operator,reason].every(valid) && !containsSecret([operator,reason]) &&
    typeof manifest_digest==='string' && /^[0-9a-f]{64}$/.test(manifest_digest),'请核对版本、处置人和原因',400)
  const key=[skill_id,version]
  const {rows:[row]}=await db.query(
    'SELECT manifest_digest,isolated FROM skill_version WHERE skill_id=$1 AND version=$2 FOR UPDATE',key)
  requireThat(row && row.manifest_digest===manifest_digest,'请核对需要隔离的版本和清单摘要',409)
  if(row.isolated===1) {
    const {rows:[prior]}=await db.query('SELECT * FROM skill_isolation WHERE skill_id=$1 AND version=$2',key)
    requireThat(prior && prior.manifest_digest===manifest_digest && prior.operator_id===operator &&
      prior.reason===reason,'该版本已隔离，请核对原处置记录',409)
    return {skill_id,version,manifest_digest,operator,reason,isolated_at:Number(prior.isolated_at)}
  }
  const isolated_at=clock()
  await db.query('UPDATE skill_version SET isolated=1 WHERE skill_id=$1 AND version=$2',key)
  await db.query('INSERT INTO skill_isolation VALUES($1,$2,$3,$4,$5,$6)',
    [...key,manifest_digest,operator,reason,isolated_at])
  return {skill_id,version,manifest_digest,operator,reason,isolated_at}
}

export type CatalogQuery = Scope & {cursor?:string,limit?:string|number}

export async function search(db:Connection, scope:Scope, skill?:string) {
  return (await catalogPage(db,scope,skill)).items
}

export async function catalogPage(db:Connection, scope:CatalogQuery, skill?:string) {
  const {channel,app,purpose,cursor,limit=20}=scope
  const count=Number(limit)
  requireThat((typeof limit==='string' || typeof limit==='number') && String(count)===String(limit) &&
    Number.isInteger(count) && count>0 && count<=50,'请选择每页 1 至 50 项',400)
  const key=digest([channel,app,purpose])
  const params:(number|string)[]=[channel,app,purpose]
  let filter=''
  if (skill) {
    filter='AND p.skill_id=$4'
    params.push(skill)
  } else if (cursor!==undefined) {
    let data
    try {
      if (typeof cursor==='string' && /^[A-Za-z0-9_-]{1,512}$/.test(cursor))
        data=JSON.parse(Buffer.from(cursor,'base64url').toString('utf8'))
    } catch { /* 统一提示重新查询 */ }
    requireThat(Array.isArray(data) && data.length===3 && data[0]===key &&
      Number.isInteger(data[1]) && data[1]>=-2147483648 && data[1]<=2147483647 &&
      typeof data[2]==='string' && data[2].length<=128 && !data[2].includes('\0'),'请从原目录重新查询',400)
    filter='AND (p.position,p.skill_id)>($4,$5)'
    params.push(data[1],data[2])
  }
  params.push(count+1)
  const {rows} = await db.query(`SELECT p.position,v.* FROM publication p JOIN skill_version v
    ON p.skill_id=v.skill_id AND p.version=v.version AND p.approved_digest=v.manifest_digest
    WHERE p.channel=$1 AND p.app=$2 AND p.purpose=$3 AND v.isolated=0 AND NOT EXISTS (SELECT 1 FROM repository_profile rp WHERE rp.skill_id=v.skill_id AND rp.published=1 AND rp.visibility='private')
    ${filter} ORDER BY p.position,p.skill_id LIMIT $${params.length}`,params)
  const last=rows[count-1]
  const next_cursor=rows.length<=count ? null :
    Buffer.from(JSON.stringify([key,last.position,last.skill_id])).toString('base64url')
  const items=rows.slice(0,count).flatMap(row => {
    const m=publicVersion(row)
    if(!m) return []
    return {skill_id:m.skill_id,version:m.version,name:m.name,category:m.category,publisher:m.publisher,
      material_requirement:m.material_requirement ?? 'required',sources:m.sources,dependencies:m.dependencies,
      capabilities:m.capabilities,package_digest:m.package_digest,manifest_digest:digest(m),
      datasets:m.datasets.map(({database_id,data_version}) => ({database_id,data_version}))}
  })
  return {items,next_cursor}
}

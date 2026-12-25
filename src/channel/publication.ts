import {validatePublic} from '../registry/validation.ts'
import {digest,requireThat,type Connection} from '../db.ts'
import {verify,type Scope,type Selection,type Manifest} from '../registry/version.ts'
import {report} from '../registry/scanner.ts'

type Row=Record<string,unknown>
export function checked(row:Row):Manifest {
  return verify({...row,isolated:0})
}

export function proof(row:Row,target:Scope,id:string) {
  const {channel,app,purpose}=target
  requireThat(row.scan==='clean' && row.scan_digest===report(row) && row.engine,
    '请查看扫描结果，检查通过后再提审',409)
  return digest([id,row.id,row.owner_id,row.manifest_digest,row.scan_digest,channel,app,purpose])
}

export type FrozenSelection=Selection & {manifest_digest:string}

// 只核验宿主已受理的历史结果。切换当前目录不会撤销原审批，隔离后不得再交付。
export async function replay(db:Connection,input:FrozenSelection) {
  const {channel,app,purpose,skill_id,version,manifest_digest,package_digest}=input
  const {rows:[row]}=await db.query(`SELECT v.* FROM skill_version v
    WHERE v.skill_id=$1 AND v.version=$2 AND v.manifest_digest=$3 AND NOT EXISTS (SELECT 1 FROM repository_profile rp WHERE rp.skill_id=v.skill_id AND rp.published=1 AND rp.visibility='private') AND EXISTS (
      SELECT 1 FROM private_skill s JOIN publication_review a ON a.private_id=s.id
      WHERE s.skill_id=v.skill_id AND s.version=v.version AND s.manifest_digest=v.manifest_digest
        AND a.channel=$4 AND a.app=$5 AND a.purpose=$6 AND a.state='approved'
        AND a.reviewer<>s.owner_id AND a.decided_at IS NOT NULL
    ) FOR SHARE`,[skill_id,version,manifest_digest,channel,app,purpose])
  requireThat(verify(row).package_digest===package_digest,'请核对原结果的版本和摘要',404)
  return {replay:true}
}

// 唯一公开目录写入口，必须在管理员决定所在事务内读取已批准的完整记录。
export async function release(db:Connection,id:string,rank:number) {
  const {rows:[a]}=await db.query(`SELECT * FROM publication_review WHERE id=$1 AND state='approved'
    AND reviewer IS NOT NULL AND reason IS NOT NULL FOR UPDATE`,[id])
  requireThat(a,'请取得管理员的发布决定')
  const {rows:[source]}=await db.query('SELECT * FROM private_skill WHERE id=$1 FOR UPDATE',[String(a.private_id)])
  requireThat(source && source.owner_id!==a.reviewer,'本人不能批准自己的版本')
  const channel=String(a.channel),app=String(a.app),purpose=String(a.purpose)
  requireThat(proof(source,{channel,app,purpose},id)===a.review_digest,'审核材料有变化，请重新提交',409)
  const manifest=checked(source)
  const manifest_digest=digest(manifest),archive=String(source.archive)
  const {skill_id,version,material_requirement='required'}=manifest
  requireThat(['required','optional','none'].includes(material_requirement) &&
    (material_requirement === 'required' || manifest.sources.some(source => source.trim())) &&
    new Set(manifest.datasets.map(d => d.database_id)).size === manifest.datasets.length,
    '请核对材料来源和数据库版本')
  validatePublic(archive,manifest)
  // 渠道和版本可变，定价主体不可被其他渠道的同名版本替换。
  await db.query('INSERT INTO skill_publisher VALUES($1,$2) ON CONFLICT DO NOTHING',[skill_id,manifest.publisher])
  const {rows:[registered]}=await db.query('SELECT publisher FROM skill_publisher WHERE skill_id=$1 FOR SHARE',[skill_id])
  requireThat(registered?.publisher===manifest.publisher,'同一技能只能由原发布者继续发布',409)
  await db.query(`INSERT INTO skill_version(skill_id,version,manifest,manifest_digest,archive)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,[skill_id,version,JSON.stringify(manifest),manifest_digest,archive])
  const {rows:[row]} = await db.query('SELECT * FROM skill_version WHERE skill_id=$1 AND version=$2 FOR UPDATE',[skill_id,version])
  requireThat(digest(verify(row)) === manifest_digest,'同一版本的审核内容不可替换',409)
  await db.query(`INSERT INTO publication VALUES($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT(channel,app,purpose,skill_id) DO UPDATE SET version=excluded.version,
    approved_digest=excluded.approved_digest,position=excluded.position`,[channel,app,purpose,skill_id,version,manifest_digest,rank])
  // 首次审批允许公开。之后即使新版本获批，也保留所有者主动设置的私有状态。
  await db.query(`INSERT INTO repository_profile(owner_id,skill_id,visibility,published,revision)
    VALUES($1,$2,'public',1,1) ON CONFLICT(owner_id,skill_id) DO UPDATE SET
    visibility=CASE WHEN repository_profile.published=0 THEN 'public' ELSE repository_profile.visibility END,
    published=1,revision=repository_profile.revision+1`,[String(source.owner_id),skill_id])
  const result = await db.query('INSERT INTO first_publication VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING skill_id',
    [channel,skill_id,version])
  return result.rows.length === 1
}

import {digest,requireThat,transaction,type Connection,type Pool} from '../db.ts'
import {applicationId,identify,lockIdentity,type Owner} from './identity.ts'
import {identity} from './authorization.ts'
import {resolve,type Selection} from '../registry/version.ts'
import {checkInterviewPapers,label,projectRecord,type Dataset} from '../datasets/hosting.ts'
import type {Trust} from './tickets.ts'

type Origin={
  owner:Owner, historical_owner:string, publisher:string, selection:Selection, manifest_digest:string,
  database_id:string, data_version:string, record_count:number, evidence_digest:string, issuer:string
}
export type ArchiveApproval=Origin & {
  mode:'archive-v1',admin:{subject:string,id:string},confirmed:boolean,reviewed?:string
}
export type ArchiveGrant=Origin & {operator:string,signer:string,owner_id:string,source_digest:string}
const invalid='请核对原库、应用作者和本机审批'
const changed='原件、署名或版本与已核验的记录不一致'
const hash=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
const clean=(v:unknown)=>label(v)&&v===v.trim()&&!/[\x00-\x1f\x7f]/.test(v)
function signer(trust:Trust|undefined,host:string){
  requireThat(trust&&Object.hasOwn(trust.issuers,host)&&trust.issuers[host],invalid)
  return digest(trust.issuers[host])
}

// 历史作者摘要只核对原件。私有记录归受信应用主体，不签发个人会话或绑定个人账号。
async function source(db:Connection,input:Origin,operator:string){
  const {owner,selection,database_id,data_version,record_count,publisher,historical_owner}=input
  // 仅承接能按原渠道约定从应用主体复算的作者，署名或单独的审批摘要不足以证明归属。
  requireThat(!selection.channel.includes(':')&&digest(selection.channel+':'+owner.subject)===historical_owner,invalid)
  const owner_id='app:v1:'+applicationId(owner)
  await lockIdentity(db,owner)
  await lockIdentity(db,historical_owner)
  requireThat(owner_id===await identify(db,owner,true)&&operator!==historical_owner,invalid)
  const personal=await db.query(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM principal_link WHERE principal_id=$1) OR
    EXISTS (SELECT 1 FROM private_skill WHERE owner_id=$1) OR
    EXISTS (SELECT 1 FROM private_dataset WHERE owner_id=$1) OR
    EXISTS (SELECT 1 FROM authoring_admin WHERE principal_id=$1) OR
    EXISTS (SELECT 1 FROM review_admin WHERE principal_id=$1)`,[historical_owner])
  requireThat(!personal.rows.length,'原作者标识已有个人记录，请核实原有归属',409)
  const prior=await db.query('SELECT owner_id,approval FROM dataset_archive_grant WHERE historical_owner=$1 FOR SHARE',[historical_owner])
  requireThat(prior.rows.every(r=>r.owner_id===owner_id&&JSON.parse(String(r.approval)).owner.owner_version===owner.owner_version),changed,409)
  const {manifest}=await resolve(db,selection)
  const match=manifest.datasets.filter(d=>d.database_id===database_id)
  const d=match[0]
  requireThat(manifest.category==='business'&&digest(manifest)===input.manifest_digest&&manifest.publisher===publisher&&
    match.length===1&&d.author===historical_owner&&d.data_version===data_version&&hash(d.source_digest)&&
    d.actions?.length===1&&d.actions[0]==='read',changed,409)
  const {rows:[p]}=await db.query('SELECT publisher FROM skill_publisher WHERE skill_id=$1 FOR SHARE',[selection.skill_id])
  const {rows:[repo]}=await db.query('SELECT owner_id,visibility FROM repository_profile WHERE skill_id=$1 AND published=1 FOR SHARE',[selection.skill_id])
  const {rows:[alias]}=await db.query('SELECT active,principal_id FROM verified_publisher WHERE publisher=$1 FOR SHARE',[publisher])
  const owners=[historical_owner,owner_id]
  requireThat(p?.publisher===publisher&&(!hash(publisher)||publisher===historical_owner)&&
    (!repo||repo.visibility==='public'&&owners.includes(String(repo.owner_id)))&&
    (!alias||alias.active===1&&owners.includes(String(alias.principal_id))),changed,409)
  // 运行角色只可首次登记库号，不能改写或删除作者。实际版本由下方共享锁保护。
  const {rows:[bound]}=await db.query('SELECT author FROM dataset_publisher WHERE database_id=$1',[database_id])
  const {rows:versions}=await db.query('SELECT author,data_version,source_digest,isolated,record_count FROM hosted_dataset WHERE database_id=$1 FOR SHARE',[database_id])
  requireThat(bound?.author===historical_owner&&versions.every(r=>r.author===historical_owner)&&
    versions.some(r=>r.data_version===data_version&&r.source_digest===d.source_digest&&
      r.isolated===0&&r.record_count===record_count),changed,409)
  const {rows}=await db.query(`SELECT 1 FROM private_dataset WHERE database_id=$1 AND owner_id<>$2
    AND source_digest=$3 LIMIT 1 FOR SHARE`,[database_id,owner_id,d.source_digest])
  requireThat(!rows.length,'已有归属需先核实，不能另建同号私库',409)
  return {owner_id,source_digest:d.source_digest}
}

const grantId=(grant:ArchiveGrant)=>digest(['dataset-archive-grant-v1',grant])

// 仅由同机登记工具调用，预览和确认都从当前批准版本计算，HTTP 角色无写权限。
export async function registerArchive(pool:Pool,issuer:string,input:ArchiveApproval,trust?:Trust){
  const {owner,admin,selection,publisher,historical_owner,database_id,data_version,manifest_digest,
    record_count,evidence_digest,confirmed}=input
  const url=new URL(issuer)
  requireThat(input.issuer===issuer&&url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&
    clean(admin?.subject)&&admin.id===identity(issuer,admin.subject)&&hash(historical_owner)&&hash(evidence_digest)&&
    clean(owner?.host)&&clean(owner.subject)&&owner.host===selection?.app&&Number.isSafeInteger(owner.owner_version)&&
    owner.owner_version>=0&&owner.owner_version<=2147483647&&hash(manifest_digest)&&hash(selection.package_digest)&&
    [selection.channel,selection.purpose,selection.version,selection.skill_id,publisher,database_id,data_version].every(clean)&&
    Number.isSafeInteger(record_count)&&record_count>0&&record_count<=65536&&typeof confirmed==='boolean',invalid)
  const operator=admin.id
  const key=signer(trust,owner.host)
  return transaction(pool,async db=>{
    const adminRow=await db.query('SELECT 1 FROM authoring_admin WHERE principal_id=$1 AND active=1 FOR SHARE',[operator])
    requireThat(adminRow.rows.length===1,invalid)
    const original=await source(db,input,operator)
    const grant:ArchiveGrant={owner,historical_owner,publisher,selection,manifest_digest,database_id,data_version,
      record_count,evidence_digest,issuer,operator,signer:key,...original}
    const grant_id=grantId(grant)
    const review_digest=digest(['approve-archive-v1',grant_id])
    const preview={review_digest,record_count,source_digest:original.source_digest}
    if(!confirmed)return preview
    requireThat(input.reviewed===review_digest,changed,409)
    await db.query(`INSERT INTO dataset_archive_grant(grant_id,database_id,historical_owner,owner_id,approval,active)
      VALUES ($1,$2,$3,$4,$5,1) ON CONFLICT DO NOTHING`,[grant_id,database_id,historical_owner,original.owner_id,JSON.stringify(grant)])
    await approvedArchive(db,issuer,operator,grant_id,trust)
    return {...preview,grant_id}
  })
}

export async function approvedArchive(db:Connection,issuer:string,operator:string,id:string,trust?:Trust){
  requireThat(hash(id),invalid,400)
  const {rows:[row]}=await db.query('SELECT * FROM dataset_archive_grant WHERE grant_id=$1 AND active=1 FOR SHARE',[id])
  requireThat(row,invalid)
  const grant:ArchiveGrant=JSON.parse(String(row.approval))
  requireThat(grantId(grant)===id&&grant.issuer===issuer&&grant.operator===operator&&
    row.database_id===grant.database_id&&row.owner_id===grant.owner_id&&row.historical_owner===grant.historical_owner&&
    grant.signer===signer(trust,grant.owner.host),invalid)
  const current=await source(db,grant,operator)
  requireThat(current.source_digest===grant.source_digest&&current.owner_id===grant.owner_id,changed,409)
  return grant
}

// 从托管原件逐条验证审核凭证，取原题而非公开投影，复核全库题序和摘要。
export async function archivedDataset(db:Connection,grant:ArchiveGrant){
  const {source_digest,database_id,data_version,historical_owner:author,record_count}=grant
  const {rows}=await db.query(`SELECT uid,scope,position,content,record_digest,quality_digest,question_json
    FROM dataset_record WHERE source_digest=$1 ORDER BY position LIMIT 65537 FOR SHARE`,[source_digest])
  requireThat(rows.length===record_count,changed,409)
  const seen=new Set<string>()
  const records=rows.map((row,i)=>{
    const {uid,scope,content}=row
    requireThat(row.position===i&&label(uid)&&label(scope)&&typeof content==='string'&&!seen.has(uid),changed,409)
    seen.add(uid)
    projectRecord(row,source_digest,scope,author)
    const record={uid,scope,content}
    return row.question_json===null?record:{...record,question:JSON.parse(String(row.question_json)).question}
  })
  const data:Dataset={database_id,data_version,author,records}
  checkInterviewPapers(records)
  requireThat(digest(data)===source_digest,changed,409)
  return data
}

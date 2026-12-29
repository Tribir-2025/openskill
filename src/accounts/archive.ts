import {digest,requireThat,transaction,type Connection,type Pool} from '../db.ts'
import {applicationId,identify,lockIdentity,type Owner} from './identity.ts'
import {identity} from './authorization.ts'
import {report} from '../registry/scanner.ts'
import {resolve,type Selection} from '../registry/version.ts'
import {checkInterviewPapers,label,projectRecord,type Dataset} from '../datasets/hosting.ts'
import {frozenBatches,type FrozenBatch,type FrozenSource} from './frozen.ts'
import type {Trust} from './tickets.ts'

type Origin={
  owner:Owner, historical_owner:string, publisher:string, selection:Selection, manifest_digest:string,
  database_id:string, data_version:string, record_count:number, evidence_digest:string, issuer:string
}
type Receipt={batch:string,manifest:string,receipt:string,scope:Record<string,unknown>,
  extra:Record<string,unknown>|null,uids_digest:string}
type Binding={rights:string,original:string}
export type ArchiveApproval=Origin & {
  admin:{subject:string,id:string},confirmed:boolean,reviewed?:string
} & ({mode:'archive-v1'}|{mode:'archive-receipts-v1',source_digest:string,receipts:Receipt[]}|
  {mode:'archive-frozen-v1',source_digest:string,receipts:Receipt[],frozen:FrozenBatch[]})
export type ArchiveGrant=Origin & {operator:string,signer:string,owner_id:string,source_digest:string,receipts?:Binding}
export const grantId=(grant:ArchiveGrant)=>digest(['dataset-archive-grant-v1',grant])
export const archiveAuthor=(grant:ArchiveGrant)=>grant.receipts?grant.publisher:grant.historical_owner
const invalid='请核对原库、应用作者和本机审批'
const changed='原件、署名或版本与已核验的记录不一致'
const hash=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
const clean=(v:unknown)=>label(v)&&v===v.trim()&&!/[\x00-\x1f\x7f]/.test(v)
function signer(trust:Trust|undefined,host:string){
  requireThat(trust&&Object.hasOwn(trust.issuers,host)&&trust.issuers[host],invalid)
  return digest(trust.issuers[host])
}

// 旧版按批次写入权属摘要。独立核对目标主体与每批完整题号，不能由经办人直接指定权属摘要。
function receiptRoot(input:ArchiveApproval,original?:FrozenSource){
  if(input.mode!=='archive-frozen-v1')requireThat(!original&&!Object.hasOwn(input,'frozen'),invalid)
  if(input.mode==='archive-v1'){
    requireThat(!Object.hasOwn(input,'receipts')&&!Object.hasOwn(input,'source_digest'),invalid)
    return
  }
  const {receipts,historical_owner,record_count}=input
  requireThat(hash(input.source_digest)&&Array.isArray(receipts)&&receipts.length<=record_count,invalid)
  let batches=new Map<string,string>()
  if(input.mode==='archive-frozen-v1'){
    requireThat(original&&Array.isArray(input.frozen)&&input.frozen.length>0&&
      input.frozen.length+receipts.length<=record_count,invalid)
    batches=frozenBatches(original,input.frozen,historical_owner,input.owner.host,input.selection.channel)
  }else requireThat(input.mode==='archive-receipts-v1'&&receipts.length>0,invalid)
  const fields=(v:Record<string,unknown>)=>v&&typeof v==='object'&&!Array.isArray(v)&&
    Object.keys(v).length>0&&Object.keys(v).length<=32&&Object.entries(v).every(([k,x])=>
      clean(k)&&(typeof x==='boolean'||Number.isSafeInteger(x)||clean(x)))
  for(const row of receipts){
    requireThat(row&&Object.keys(row).sort().join(',')==='batch,extra,manifest,receipt,scope,uids_digest'&&
      [row.batch,row.manifest,row.receipt,row.uids_digest].every(hash)&&fields(row.scope)&&
      (row.extra===null||fields(row.extra)),invalid)
    const key=digest([row.batch,historical_owner,row.manifest,row.receipt,row.scope,row.extra])
    requireThat(!batches.has(key),invalid)
    batches.set(key,row.uids_digest)
  }
  return digest(Object.fromEntries(batches))
}

// 署名只用于核对已审原件，不能作为个人账号或应用身份。
function byline(s:string){
  return clean(s)&&s.length<=128&&/\p{L}/u.test(s)&&!/[:@\p{Cc}\p{Cf}]/u.test(s)&&
    !/^[a-f0-9]{64}$/i.test(s)&&s.toLowerCase()!=='self'
}
async function approvedCopy(db:Connection,input:Origin,source:string,operator:string,rights:string){
  const {publisher,database_id,data_version,record_count}=input
  const {rows}=await db.query(`SELECT d.*,a.id AS approval_id,a.review_digest,a.quality_digest,
      a.submitted_by,a.submitted_at,a.reviewer,a.decided_at
    FROM private_dataset d JOIN dataset_head t ON t.private_id=d.id AND t.owner_id=d.owner_id AND t.database_id=d.database_id
    JOIN dataset_review a ON a.private_id=d.id AND a.state='approved'
    WHERE d.owner_id=$1 AND d.database_id=$2 AND d.data_version=$3 AND d.source_digest=$4 FOR SHARE`,[publisher,database_id,data_version,source])
  const d=rows[0]
  requireThat(rows.length===1&&d.scan==='clean'&&label(d.engine)&&report(d)===d.scan_digest&&
    label(d.reviewer)&&label(d.submitted_by)&&
    d.decided_at!==null&&Number(d.decided_at)>=Number(d.submitted_at)&&
    d.review_digest===digest(['dataset-review-v1',d.approval_id,d.id,publisher,source,d.scan_digest]),changed,409)
  // 提交字段可能是客户端名。以同一原私版的代办记录排除审核人与经办人重叠。
  const history=await db.query(`SELECT DISTINCT operator_id FROM delegated_action WHERE private_id=$1
    AND action IN ('dataset.save','dataset.commit')`,[String(d.id)])
  const excluded=new Set([publisher,operator,input.historical_owner,'app:v1:'+applicationId(input.owner),
    ...history.rows.map(r=>String(r.operator_id))])
  requireThat(!excluded.has(d.reviewer),changed,409)
  let data
  try{data=JSON.parse(String(d.archive))}catch{requireThat(false,changed,409)}
  requireThat(digest(data)===source,changed,409)
  const dataset=await readOriginal(db,{source_digest:source,database_id,data_version,record_count,author:publisher},
    {rights,quality:d.quality_digest,excluded})
  const original=digest([d.id,d.approval_id,d.scan_digest,d.review_digest,d.quality_digest,
    d.submitted_by,d.submitted_at,d.reviewer,d.decided_at])
  return {id:String(d.id),binding:{rights,original},dataset}
}

async function checkCopies(db:Connection,grant:ArchiveGrant){
  if(!grant.receipts)return
  const rows=await db.query(`SELECT 1 FROM private_dataset d WHERE d.owner_id=$1 AND d.database_id=$2
    AND NOT EXISTS (SELECT 1 FROM delegated_action l WHERE l.private_id=d.id AND l.owner_id=d.owner_id
      AND l.archive_grant=$3 AND l.operator_id=$4 AND l.action IN ('dataset.save','dataset.commit')) LIMIT 1 FOR SHARE`,
    [grant.owner_id,grant.database_id,grantId(grant),grant.operator])
  requireThat(!rows.rows.length,'已有归属需先核实，不能另建同号私库',409)
}
// 历史作者摘要只核对原件。私有记录归受信应用主体，不签发个人会话或绑定个人账号。
async function source(db:Connection,input:Origin,operator:string,rights?:string){
  const {owner,selection,database_id,data_version,record_count,publisher,historical_owner}=input
  // 仅承接能按原渠道约定从应用主体复算的作者，署名或单独的审批摘要不足以证明归属。
  requireThat(!selection.channel.includes(':')&&digest(selection.channel+':'+owner.subject)===historical_owner,invalid)
  const owner_id='app:v1:'+applicationId(owner)
  const author=rights?publisher:historical_owner
  requireThat(!rights||byline(publisher),invalid)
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
  if(rights){
    await lockIdentity(db,publisher)
    const linked=await db.query(`SELECT 1 WHERE
      EXISTS (SELECT 1 FROM principal_link WHERE principal_id=$1) OR
      EXISTS (SELECT 1 FROM authoring_admin WHERE principal_id=$1) OR
      EXISTS (SELECT 1 FROM review_admin WHERE principal_id=$1)`,[publisher])
    requireThat(!linked.rows.length,changed,409)
  }
  const prior=await db.query('SELECT owner_id,approval FROM dataset_archive_grant WHERE historical_owner=$1 FOR SHARE',[historical_owner])
  requireThat(prior.rows.every(r=>r.owner_id===owner_id&&JSON.parse(String(r.approval)).owner.owner_version===owner.owner_version),changed,409)
  const {manifest}=await resolve(db,selection)
  const match=manifest.datasets.filter(d=>d.database_id===database_id)
  const d=match[0]
  requireThat(manifest.category==='business'&&digest(manifest)===input.manifest_digest&&manifest.publisher===publisher&&
    match.length===1&&d.author===author&&d.data_version===data_version&&hash(d.source_digest)&&
    d.actions?.length===1&&d.actions[0]==='read',changed,409)
  const {rows:[p]}=await db.query('SELECT publisher FROM skill_publisher WHERE skill_id=$1 FOR SHARE',[selection.skill_id])
  const {rows:[repo]}=await db.query('SELECT owner_id,visibility FROM repository_profile WHERE skill_id=$1 AND published=1 FOR SHARE',[selection.skill_id])
  const {rows:[alias]}=await db.query('SELECT active,principal_id FROM verified_publisher WHERE publisher=$1 FOR SHARE',[publisher])
  const owners=[historical_owner,owner_id,author]
  requireThat(p?.publisher===publisher&&(!hash(publisher)||publisher===historical_owner)&&
    (!repo||repo.visibility==='public'&&owners.includes(String(repo.owner_id)))&&
    (!alias||alias.active===1&&owners.includes(String(alias.principal_id))),changed,409)
  // 运行角色只可首次登记库号，不能改写或删除作者。实际版本由下方共享锁保护。
  const {rows:[bound]}=await db.query('SELECT author FROM dataset_publisher WHERE database_id=$1',[database_id])
  const {rows:versions}=await db.query('SELECT author,data_version,source_digest,isolated,record_count FROM hosted_dataset WHERE database_id=$1 FOR SHARE',[database_id])
  requireThat(bound?.author===author&&versions.every(r=>r.author===author)&&
    versions.some(r=>r.data_version===data_version&&r.source_digest===d.source_digest&&
      r.isolated===0&&r.record_count===record_count),changed,409)
  const copy=rights?await approvedCopy(db,input,d.source_digest,operator,rights):undefined
  const {rows}=await db.query(`SELECT 1 FROM private_dataset WHERE database_id=$1 AND owner_id<>$2
    AND source_digest=$3 AND ($4=0 OR id<>$5) LIMIT 1 FOR SHARE`,[database_id,owner_id,d.source_digest,copy?1:0,copy?.id??''])
  requireThat(!rows.length,'已有归属需先核实，不能另建同号私库',409)
  return {origin:{owner_id,source_digest:d.source_digest,...(copy?{receipts:copy.binding}:{})},dataset:copy?.dataset}
}

// 仅由同机登记工具调用，预览和确认都从当前批准版本计算，HTTP 角色无写权限。
export async function registerArchive(pool:Pool,issuer:string,input:ArchiveApproval,trust?:Trust,snapshot?:FrozenSource){
  const {owner,admin,selection,publisher,historical_owner,database_id,data_version,manifest_digest,
    record_count,evidence_digest,confirmed}=input
  const url=new URL(issuer)
  requireThat(input.issuer===issuer&&url.protocol==='https:'&&!url.username&&!url.password&&!url.search&&!url.hash&&
    clean(admin?.subject)&&admin.id===identity(issuer,admin.subject)&&hash(historical_owner)&&hash(evidence_digest)&&
    clean(owner?.host)&&clean(owner.subject)&&owner.host===selection?.app&&Number.isSafeInteger(owner.owner_version)&&
    owner.owner_version>=0&&owner.owner_version<=2147483647&&hash(manifest_digest)&&hash(selection.package_digest)&&
    [selection.channel,selection.purpose,selection.version,selection.skill_id,publisher,database_id,data_version].every(clean)&&
    Number.isSafeInteger(record_count)&&record_count>0&&record_count<=65536&&typeof confirmed==='boolean',invalid)
  const rights=receiptRoot(input,snapshot)
  const evidence=input.mode==='archive-frozen-v1'?digest(['archive-frozen-v1',evidence_digest,snapshot?.sha256,
    input.frozen.map(row=>digest(row)).sort()]):evidence_digest
  const operator=admin.id
  const key=signer(trust,owner.host)
  return transaction(pool,async db=>{
    const adminRow=await db.query('SELECT 1 FROM authoring_admin WHERE principal_id=$1 AND active=1 FOR SHARE',[operator])
    requireThat(adminRow.rows.length===1,invalid)
    const {origin:original}=await source(db,input,operator,rights)
    if(input.mode!=='archive-v1')requireThat(input.source_digest===original.source_digest,changed,409)
    const grant:ArchiveGrant={owner,historical_owner,publisher,selection,manifest_digest,database_id,data_version,
      record_count,evidence_digest:evidence,issuer,operator,signer:key,...original}
    await checkCopies(db,grant)
    const grant_id=grantId(grant)
    if(grant.receipts){
      const {rows:[existing]}=await db.query('SELECT grant_id,active FROM dataset_archive_grant WHERE database_id=$1 FOR SHARE',[database_id])
      requireThat(!existing||existing.active===1&&existing.grant_id===grant_id,changed,409)
    }
    const review_digest=digest(['approve-archive-v1',grant_id])
    const preview={review_digest,record_count,source_digest:original.source_digest,
      ...(grant.receipts?{receipt_binding:grant.receipts}:{})}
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
  const {origin:current,dataset}=await source(db,grant,operator,grant.receipts?.rights)
  requireThat(grantId({...grant,...current})===id&&!!current.receipts===!!grant.receipts,changed,409)
  await checkCopies(db,grant)
  return {grant,dataset}
}

// 从托管原件逐条验证审核凭证，取原题而非公开投影，复核全库题序和摘要。
export async function archivedDataset(db:Connection,grant:ArchiveGrant){
  return readOriginal(db,{...grant,author:archiveAuthor(grant)})
}
async function readOriginal(db:Connection,input:Pick<ArchiveGrant,'source_digest'|'database_id'|'data_version'|'record_count'>
    & {author:string},binding?:{rights:string,quality:unknown,excluded:Set<string>}){
  const {source_digest,database_id,data_version,author,record_count}=input
  const {rows}=await db.query(`SELECT uid,scope,position,content,record_digest,quality_digest,question_json
    FROM dataset_record WHERE source_digest=$1 ORDER BY position LIMIT 65537 FOR SHARE`,[source_digest])
  requireThat(rows.length===record_count,changed,409)
  const batches=new Map<string,string[]>()
  const quality:unknown[]=[]
  const seen=new Set<string>()
  const records=rows.map((row,i)=>{
    const {uid,scope,content}=row
    requireThat(row.position===i&&label(uid)&&label(scope)&&typeof content==='string'&&!seen.has(uid),changed,409)
    seen.add(uid)
    projectRecord(row,source_digest,scope,author)
    const record={uid,scope,content}
    const stored=row.question_json===null?null:JSON.parse(String(row.question_json))
    if(binding){
      const key=stored?.review?.rights_digest
      requireThat(hash(key)&&!binding.excluded.has(stored.review.reviewer),changed,409)
      const uids=batches.get(key)??[]
      uids.push(uid)
      batches.set(key,uids)
      quality.push({record_digest:row.record_digest,complete:true,safe_for_practice:true,question_review:stored.review})
    }
    return stored?{...record,question:stored.question}:record
  })
  const data:Dataset={database_id,data_version,author,records}
  checkInterviewPapers(records)
  requireThat(digest(data)===source_digest,changed,409)
  if(binding){
    const grouped=Object.fromEntries([...batches].map(([key,uids])=>[key,digest(uids.sort())]))
    requireThat(digest(grouped)===binding.rights&&
      digest({source_digest,reviewed:true,permitted:true,quality})===binding.quality,changed,409)
  }
  return data
}

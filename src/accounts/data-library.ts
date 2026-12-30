import {randomUUID} from 'node:crypto'
import {digest,RequestError,requireThat,type Connection,type Pool} from '../db.ts'
import {hostDataset,label,questionShape,validateProvenance,type Dataset,type Review} from '../datasets/hosting.ts'
import {containsSecret,secretPatterns} from '../registry/checks.ts'
import {chargeUpload,type Options} from '../context/operations.ts'
import {report} from '../registry/scanner.ts'
import type {Router} from '../routes.ts'
import type {Trust} from './tickets.ts'
import {archivedDataset,archiveAuthor,grantId,type ArchiveGrant} from './archive.ts'
import {permit,type Accounts} from './authorization.ts'
import {after,createAccess,fields,page,privateRoutes,independentReviewer} from './authoring.ts'

type Row=Record<string,unknown>
const missing='请在自己的数据库中选择已有版本'
const invalid='请核对数据集标识、版本及记录格式'
const text=(v:unknown)=>typeof v==='string' && v.isWellFormed() && !v.includes('\0')

// 仅题库解析内的完整中文术语定义与账号赋值分开判断。原文仍整包扫描、计算摘要和入库。
export function datasetContainsSecret(input:unknown):boolean {
  if(!containsSecret(input))return false
  const pending:[unknown,string][]=[[input,'']]
  while(pending.length){
    const [value,path]=pending.pop()!
    if(value && typeof value==='object'){
      for(const [key,child] of Object.entries(value)){
        const part=Array.isArray(value)?'[]':key
        if(part.includes('.') || (!Array.isArray(value) && part==='[]'))return true
        pending.push([child,path+'.'+part])
      }
    }else if(typeof value==='string'){
      const explanation=path==='.records.[].question.explanation' ||
        path==='.records.[].question.answer_explanation.original_explanation'
      if(!explanation){
        if(containsSecret(value))return true
        continue
      }
      const parts=value.split(/(?<=\b(AES|DES|3DES|SM4) )密码：(?=\1 是一种对称加密算法[，。])/u)
      if(parts.some(part=>containsSecret(part)))return true
    }
  }
  return false
}

// 私库可保存待补原文。只核对归属、字段及文本类型，正式供题仍由 hostDataset 逐条验收。
async function validateDataset(owner:string,input:unknown) {
  fields(input,['database_id','data_version','author','records'])
  requireThat(!datasetContainsSecret(input),'请移除凭据后再保存',400)
  const {database_id,data_version,author,records}=input
  requireThat(author===owner,'请使用当前作者的账号标识')
  requireThat(label(database_id) && label(data_version) && Array.isArray(records),invalid,400)
  for(const record of records) {
    fields(record,['uid','scope','content'],['question'])
    requireThat([record.uid,record.scope,record.content].every(text),invalid,400)
    if(!Object.hasOwn(record,'question'))continue
    const q=record.question
    const format=(q as Row|null)?.format
    if(format==='multi-blank-v1'){
      questionShape(q as Parameters<typeof questionShape>[0],record.content as string)
      continue
    }
    if(format==='short-answer-v1' || format==='written-v1') {
      fields(q,['format','type','difficulty','topic_path','material','answer','scoring_rubric','explanation',
        'answer_explanation','origin_sha256','locator','authority_digest'],format==='written-v1'
          ? ['sub_questions'] : ['interview_paper_position'])
      if(Object.hasOwn(q,'interview_paper_position')){
        const p=q.interview_paper_position
        fields(p,['paper_kind','source_file','paper_id','number','total'])
        requireThat([p.paper_kind,p.source_file,p.paper_id].every(text) &&
          Number.isSafeInteger(p.number) && Number.isSafeInteger(p.total),invalid,400)
      }
      if(Object.hasOwn(q,'sub_questions')){
        requireThat(Array.isArray(q.sub_questions),invalid,400)
        for(const part of q.sub_questions){
          fields(part,['stem','answer','explanation','scoring_rubric'])
          requireThat(Object.values(part).every(text),invalid,400)
        }
      }
      const d=q.answer_explanation
      fields(d,['status','version','original_answer','original_explanation','markdown'])
      requireThat([q.type,q.difficulty,q.material,q.answer,q.scoring_rubric,q.explanation,q.origin_sha256,
        q.locator,q.authority_digest,d.status,d.original_answer,d.original_explanation,d.markdown].every(text) &&
        Number.isInteger(d.version) && Array.isArray(q.topic_path) && q.topic_path.every(text),invalid,400)
      continue
    }
    fields(q,['format','type','difficulty','topic_path','options','correct_ids','origin_sha256','locator','authority_digest'],
      ['explanation','answer_explanation','printed_answer_digest','stem_image','source_topic_path','source_note','provenance'])
    if(Object.hasOwn(q,'provenance')){
      requireThat(q.format==='choice-v1',invalid,400)
      validateProvenance(q.provenance)
    }
    if(Object.hasOwn(q,'stem_image')){
      const image=q.stem_image
      fields(image,['image_id','path','sha256','width','height','bytes_size','original_sha256','registered_svg_sha256'])
      requireThat([image.image_id,image.path,image.sha256,image.original_sha256,image.registered_svg_sha256].every(text) &&
        [image.width,image.height,image.bytes_size].every(Number.isSafeInteger),invalid,400)
    }
    if(Object.hasOwn(q,'printed_answer_digest'))requireThat(typeof q.printed_answer_digest==='string' &&
      /^[a-f0-9]{64}$/.test(q.printed_answer_digest) && q.explanation==='',invalid,400)
    if(Object.hasOwn(q,'explanation') || Object.hasOwn(q,'answer_explanation')) {
      const d=q.answer_explanation
      fields(d,['status','version','original_answer','original_explanation','markdown'])
      requireThat([q.explanation,d.status,d.original_answer,d.original_explanation,d.markdown].every(text) &&
        Number.isInteger(d.version),invalid,400)
    }
    requireThat([q.format,q.type,q.difficulty,q.origin_sha256,q.locator,q.authority_digest].every(text) &&
      Array.isArray(q.topic_path) && q.topic_path.every(text) && Array.isArray(q.correct_ids) &&
      q.correct_ids.every(text) && Array.isArray(q.options),invalid,400)
    for(const option of q.options){
      fields(option,['id','text'])
      requireThat(text(option.id) && text(option.text),invalid,400)
    }
    if(Object.hasOwn(q,'source_topic_path') || Object.hasOwn(q,'source_note')){
      // 旧卷补全的课程路径与卷后原解必须共同遵守托管规则，不接受独立详解替代原文。
      try {questionShape(q as Parameters<typeof questionShape>[0],record.content as string)}
      catch(error){
        if(!(error instanceof RequestError))throw error
        throw new RequestError('请核对原知识点、卷后解析与独立详解',400)
      }
    }
  }
  const archive=JSON.stringify(input)
  requireThat(Buffer.byteLength(archive)<=32*1024*1024,'合并后的数据集超过 32 MiB，请核对原库与增量',413)
  if(Buffer.byteLength(archive)>256*1024)
    requireThat(records.length && records.every(r=>['choice-v1','short-answer-v1','written-v1','multi-blank-v1'].includes(r.question?.format)),
      '超过 256 KiB 的数据集须整卷使用结构化题目',413)
  const source=digest(input)
  const check=await secretPatterns.run({digest:source,files:[{path:'dataset.json'}],read:()=>Buffer.from(archive)},
    AbortSignal.timeout(1000))
  requireThat(check.status==='pass' && !/(?:password|api[_-]?key|token|secret|密码)\s*[:=]|\b(?:Bearer|Guest)\s+[a-z0-9._~-]{12,}/i.test(archive),
    '请移除凭据后再保存',400)
  return {database_id,data_version,source,archive}
}
export async function savePrivateDataset(db:Connection,owner:string,input:unknown,at:number,createOnly=false,grant?:ArchiveGrant) {
  const {database_id,data_version,source,archive}=await validateDataset(grant?archiveAuthor(grant):owner,input)
  if(grant)requireThat(grant.owner_id===owner&&grant.database_id===database_id,missing,404)
  const {rows:[previous]}=await db.query('SELECT private_id FROM dataset_head WHERE owner_id=$1 AND database_id=$2 FOR UPDATE',[owner,database_id])
  const {rows:[added]}=await db.query(`INSERT INTO private_dataset(id,owner_id,database_id,data_version,source_digest,archive,scan,next_scan)
    VALUES($1,$2,$3,$4,$5,$6,'pending',$7) ON CONFLICT DO NOTHING RETURNING id`,
    [randomUUID(),owner,database_id,data_version,source,archive,at])
  if(added && createOnly){
    const {rows}=await db.query(`INSERT INTO dataset_head(owner_id,database_id,private_id) VALUES($1,$2,$3)
      ON CONFLICT DO NOTHING RETURNING private_id`,[owner,database_id,String(added.id)])
    requireThat(rows.length,'已有题库请在核对基线后追加',409)
  }else if(added){
    await db.query(`INSERT INTO dataset_head(owner_id,database_id,private_id) VALUES($1,$2,$3)
      ON CONFLICT(owner_id,database_id) DO UPDATE SET private_id=excluded.private_id`,[owner,database_id,String(added.id)])
    if(previous)await db.query('DELETE FROM dataset_append_part WHERE base_id=$1',[String(previous.private_id)])
  }
  const {rows:[row]}=await db.query('SELECT * FROM private_dataset WHERE owner_id=$1 AND database_id=$2 AND data_version=$3',
    [owner,database_id,data_version])
  requireThat(row?.source_digest===source,'此数据版本已保存，修改内容请另存新版本',409)
  return summary(row)
}

function summary(row:Row) {
  const {id,database_id,data_version,source_digest,scan}=row
  return {id,database_id,data_version,source_digest,scan}
}
function original(row:Row,grant?:ArchiveGrant) {
  if(grant)requireThat(row.owner_id===grant.owner_id&&row.database_id===grant.database_id,missing,404)
  const data:Dataset=JSON.parse(String(row.archive))
  requireThat(data.author===(grant?archiveAuthor(grant):row.owner_id) && data.database_id===row.database_id && data.data_version===row.data_version &&
    digest(data)===row.source_digest,'原件已变化，请重新核对数据版本',409)
  return data
}
function proof(row:Row,id:string) {
  requireThat(row.scan==='clean' && row.engine && report(row)===row.scan_digest,
    '请查看扫描结果，检查通过后再提审',409)
  return digest(['dataset-review-v1',id,row.id,row.owner_id,row.source_digest,row.scan_digest])
}
async function mine(db:Connection,owner:string,id:string,lock=false) {
  const {rows:[row]}=await db.query('SELECT * FROM private_dataset WHERE id=$1 AND owner_id=$2'+(lock?' FOR UPDATE':''),
    [id,owner])
  requireThat(row,missing,404)
  return row
}
async function pending(db:Connection,id:string,reviewer:string) {
  const {rows:[review]}=await db.query("SELECT * FROM dataset_review WHERE id=$1 AND state='pending' FOR UPDATE",[id])
  requireThat(review,'此审核已处理，请刷新队列',409)
  const {rows:[row]}=await db.query('SELECT * FROM private_dataset WHERE id=$1 FOR UPDATE',[String(review.private_id)])
  requireThat(row && row.owner_id!==reviewer,'请由其他管理员审核')
  await independentReviewer(db,String(row.id),reviewer)
  requireThat(review.review_digest===proof(row,id),'审核原件已变化，请重新提审',409)
  return {review,dataset:original(row),scan:{engine:row.engine,at:row.scanned_at,digest:row.scan_digest}}
}

async function approve(db:Connection,data:Dataset,reviewer:string,input:unknown) {
  fields(input,['reviewed','permitted','source_digest','quality'])
  requireThat(Array.isArray(input.quality),'请逐条提交审核凭证',400)
  for(const entry of input.quality) {
    fields(entry,['record_digest','complete','safe_for_practice'],['question_review'])
    if(Object.hasOwn(entry,'question_review')) {
      fields(entry.question_review,['reviewer','review_digest','rights_digest','answer_verified'])
      requireThat(entry.question_review.reviewer===reviewer,'请提交当前审核人核验的答案和传播权凭证')
    }
  }
  await hostDataset(db,input as Review,data)
}

// 私库可有尚未托管的版本。已托管库至少要有一份私有原件，所有同版本原件的摘要都须一致。
async function checkDelegatedDataset(db:Connection,owner:string,databaseId:string,version:string,grant?:ArchiveGrant) {
  const {rows:[state]}=await db.query(`SELECT
    EXISTS (SELECT 1 FROM dataset_publisher WHERE database_id=$1 AND author<>$4)
      OR COUNT(*) FILTER (WHERE h.author<>$4)>0 AS other_author,
    COUNT(*)>0 AND COUNT(p.id)=0 AS missing_source,
    COUNT(*) FILTER (WHERE p.source_digest<>h.source_digest)>0 AS changed_source,
    COUNT(*) FILTER (WHERE h.data_version=$3)>0 AS occupied
    FROM hosted_dataset h LEFT JOIN private_dataset p ON p.owner_id=$2
      AND p.database_id=h.database_id AND p.data_version=h.data_version
    WHERE h.database_id=$1`,[databaseId,owner,version,grant?archiveAuthor(grant):owner])
  requireThat(!state.other_author,'请核对库号和已托管题库的作者',409)
  requireThat(!state.missing_source && !state.changed_source,'请先核对作者私库中与托管版本一致的原件',409)
  requireThat(!state.occupied,'此版本号已经使用，请选择新版本',409)
}

// 分片属于指定作者的某一份基线。只在完整合并通过后生成一份新的待扫描原件。
async function append(db:Connection,owner:string,id:string,input:unknown,at:number,operator?:string,grant?:ArchiveGrant,charge?:()=>Promise<unknown>) {
  const bad='请核对追加操作、基线与分片信息'
  const stale='当前版本已变化，请重新读取原库，核对后再追加'
  const busy='此版本已有不同的补充内容，请先恢复或取消原操作'
  const {rows:[base]}=await db.query(`SELECT id,owner_id,database_id,data_version,source_digest,scan FROM private_dataset
    WHERE id=$1 AND owner_id=$2`,[id,owner])
  requireThat(base&&(!grant||base.database_id===grant.database_id),missing,404)
  const target=[owner,String(base.database_id)]
  const lock=async()=> (await db.query('SELECT private_id FROM dataset_head WHERE owner_id=$1 AND database_id=$2 FOR UPDATE',target)).rows[0]
  const special=(input as Row)?.action
  if(charge && (special==='part'||special==='commit')){
    const row=await mine(db,owner,id)
    requireThat(row.scan==='clean' && row.engine && report(row)===row.scan_digest,'请等待原库扫描通过',409)
  }
  if(special==='select'){
    fields(input,['action','base_digest'])
    requireThat(input.base_digest===base.source_digest,stale,409)
    await db.query('INSERT INTO dataset_head(owner_id,database_id,private_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[...target,id])
    requireThat((await lock())?.private_id===id,stale,409)
    return {head_id:id}
  }
  if(special==='discard'){
    fields(input,['action','operation'])
    requireThat(typeof input.operation==='string' && /^[a-f0-9]{64}$/.test(input.operation),bad,400)
    requireThat((await lock())?.private_id===id,stale,409)
    const removed=await db.query('DELETE FROM dataset_append_part WHERE base_id=$1 AND operation=$2 RETURNING part_no',[id,input.operation])
    requireThat(removed.rows.length,busy,409)
    return {cancelled:true}
  }
  fields(input,['action','database_id','base_digest','data_version','delta_digest','parts'],['index','records'])
  const {action,database_id,base_digest,data_version,delta_digest,parts}=input
  requireThat(['status','part','commit','cancel'].includes(String(action)) && typeof action==='string' &&
    label(database_id) && label(data_version) &&
    (!grant || data_version.trim()===data_version && !/[\x00-\x1f\x7f]/.test(data_version)) && typeof parts==='number' && Number.isInteger(parts) &&
    parts>0 && parts<=192 && typeof delta_digest==='string' && /^[a-f0-9]{64}$/.test(delta_digest) &&
    !containsSecret(data_version),bad,400)
  requireThat(base.database_id===database_id && base.source_digest===base_digest && base.data_version!==data_version,stale,409)
  const key=digest([...(operator?['delegated-append-v1',operator]:['append-v1']),
    ...(grant?.receipts?[grantId(grant)]:[]),owner,id,base_digest,database_id,data_version,delta_digest,parts])
  if(action!=='part')requireThat(!Object.hasOwn(input,'records') && !Object.hasOwn(input,'index'),bad,400)
  // 老库只有一个版本时可直接承接。多个历史版本的先后关系不能从 UUID 推断。
  await db.query(`INSERT INTO dataset_head(owner_id,database_id,private_id)
    SELECT owner_id,database_id,MIN(id) FROM private_dataset WHERE owner_id=$1 AND database_id=$2
    GROUP BY owner_id,database_id HAVING COUNT(*)=1 ON CONFLICT DO NOTHING`,[owner,database_id])
  const head=await lock()
  const {rows:[prior]}=await db.query('SELECT result_id FROM dataset_append_receipt WHERE operation=$1',[key])
  if(prior){
    requireThat(action!=='cancel','此操作已保存，不能取消',409)
    const saved=await mine(db,owner,String(prior.result_id))
    requireThat(saved.database_id===database_id&&(saved.id===base.id||saved.data_version===data_version),stale,409)
    if(grant)original(saved,grant)
    return {saved:summary(saved)}
  }
  requireThat(head?.private_id===id,stale,409)
  const occupied=await db.query('SELECT id FROM private_dataset WHERE owner_id=$1 AND database_id=$2 AND data_version=$3',
    [...target,data_version])
  requireThat(!occupied.rows.length,'此版本号已经使用，请选择新版本',409)
  const {rows}=await db.query('SELECT part_no,operation FROM dataset_append_part WHERE base_id=$1 ORDER BY part_no',[id])
  requireThat(rows.every(row=>row.operation===key),busy,409)
  const clear=()=>db.query('DELETE FROM dataset_append_part WHERE base_id=$1',[id])
  if(action==='cancel'){await clear();return {cancelled:true}}
  if(operator)await checkDelegatedDataset(db,owner,database_id,data_version,grant)
  if(action==='status')return {received:rows.map(r=>r.part_no)}
  if(action==='part'){
    const {index,records}=input
    requireThat(typeof index==='number' && Number.isInteger(index) && index>=0 && index<parts &&
      Array.isArray(records) && records.length>0 && records.every(r=>label(r?.uid)),bad,400)
    const author=grant?archiveAuthor(grant):owner
    const {archive}=await validateDataset(author,{database_id,data_version,author,records})
    requireThat(Buffer.byteLength(archive)<=256*1024,'每片不能超过 256 KiB',413)
    const {rows:[chunk]}=await db.query(`INSERT INTO dataset_append_part(base_id,part_no,operation,archive)
      VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING part_no`,[id,index,key,archive])
    if(chunk)await charge?.()
    else{
      const {rows:[old]}=await db.query('SELECT archive FROM dataset_append_part WHERE base_id=$1 AND part_no=$2',[id,index])
      requireThat(old && digest(JSON.parse(String(old.archive)).records)===digest(records),busy,409)
    }
    return {received:index}
  }
  requireThat(rows.length===parts && rows.every((r,i)=>r.part_no===i),'请先传完全部分片',409)
  const chunks=await db.query('SELECT archive FROM dataset_append_part WHERE base_id=$1 ORDER BY part_no',[id])
  const delta:Dataset['records']=chunks.rows.flatMap(r=>JSON.parse(String(r.archive)).records)
  requireThat(digest(delta)===delta_digest,'补充内容摘要不一致，请取消后重新核对',409)
  const data=original(await mine(db,owner,id),grant)
  const seen=new Map<string,string>()
  const total=data.records.length
  for(const record of data.records){
    requireThat(label(record.uid) && !seen.has(record.uid),'原库存在空题号或重号，请先核对',409)
    seen.set(record.uid,digest(record))
  }
  for(const record of delta){
    const hash=digest(record)
    if(seen.has(record.uid)){
      requireThat(seen.get(record.uid)===hash,'同一题号的内容不同，请单独提交修订审核',409)
      continue
    }
    seen.set(record.uid,hash)
    data.records.push(record)
  }
  requireThat(data.records.length<=65536,'单库超过 65536 条审核容量，请核对内容',413)
  const saved=data.records.length===total?summary(base):
    await savePrivateDataset(db,owner,{...data,data_version},at,false,grant)
  await db.query('INSERT INTO dataset_append_receipt(operation,result_id) VALUES($1,$2)',[key,String(saved.id)])
  await clear()
  return {saved}
}

function archiveProof(grant:ArchiveGrant|undefined,data:Dataset){
  if(!grant?.receipts)return {}
  return {archive_proof:digest(['archive-author-v1',grantId(grant),data.database_id,data.data_version,
    data.author,digest(data),data.records.length])}
}

export function dataLibraryRoutes(app:Router,pool:Pool,accounts:Accounts|undefined,clock:()=>number,trust?:Trust,strict?:Options) {
  const access=createAccess(pool,accounts,clock,trust,strict)
  const library=privateRoutes(app,access)
  app.post('/v1/admin/archives/:grant/recover',access('dataset:read',async(db,user,request,operator,grant,verified)=>{
    requireThat(grant && operator,'请核对本机审批及管理员身份')
    fields(request.body,[],['reviewed'])
    const {reviewed}=request.body
    const {database_id,data_version,source_digest,record_count}=grant
    const author=archiveAuthor(grant)
    const data=verified??await archivedDataset(db,grant)
    const proof=archiveProof(grant,data)
    const review_digest=proof.archive_proof?digest(['recover-receipts-v1',request.params.grant,proof.archive_proof]):
      digest(['recover-archive-v1',request.params.grant,source_digest])
    if(reviewed!==undefined){
      permit(user,'dataset:write',clock)
      requireThat(reviewed===review_digest,'请重新核对本次原库恢复摘要',409)
    }
    // 预览和确认可能由不同版本的客户端发出。每次独立协商回执，不以此授权。
    if(grant.receipts)requireThat(request.headers?.['openskill-archive-receipt']==='archive-author-v1',
      '请升级 SkillPlus 后重新预览原署名历史库，未执行恢复',409)
    const preview={database_id,data_version,source_digest,record_count,review_digest,author,...proof}
    const keys=[user.id,database_id]
    const {rows:copies}=await db.query('SELECT * FROM private_dataset WHERE owner_id=$1 AND database_id=$2 LIMIT 2 FOR SHARE',keys)
    const {rows:[head]}=await db.query('SELECT private_id FROM dataset_head WHERE owner_id=$1 AND database_id=$2 FOR SHARE',keys)
    const prior=copies[0]
    if(prior){
      requireThat(copies.length===1 && prior.source_digest===source_digest && prior.id===head?.private_id &&
        prior.scan!=='infected' && digest(original(prior,grant))===source_digest,'已有私库或更新的版本，请回读当前基线',409)
    }else requireThat(!head,'请核对已有私库的版本',409)
    if(reviewed===undefined)return preview
    const saved=prior?summary(prior):await savePrivateDataset(db,user.id,data,clock(),true,grant)
    if(strict && !prior)await chargeUpload(db,user,strict,saved.id,data)
    return {...preview,saved}
  },'dataset.restore'))
  library('post','datasets/:id/append','dataset:write','dataset.append',async(db,u,r,operator,grant)=>{
    permit(u,'dataset:read',clock)
    return append(db,u.id,r.params.id,r.body,clock(),operator,grant,
      strict?()=>chargeUpload(db,u,strict,randomUUID(),r.body):undefined)
  })
  library('post','datasets','dataset:write','dataset.save',async(db,u,r,operator)=>{
    if(operator){
      const input=r.body as Row
      requireThat(label(input?.database_id) && label(input?.data_version),invalid,400)
      const {rows}=await db.query('SELECT data_version FROM private_dataset WHERE owner_id=$1 AND database_id=$2',[u.id,String(input.database_id)])
      requireThat(!rows.length || rows.some(v=>v.data_version===input.data_version),'已有题库请在核对基线后追加',409)
      if(!rows.length)await checkDelegatedDataset(db,u.id,input.database_id,input.data_version)
    }
    const saved=await savePrivateDataset(db,u.id,r.body,clock(),!!operator)
    if(strict)await chargeUpload(db,u,strict,saved.id,r.body)
    return saved
  })
  library('get','datasets','dataset:read','dataset.list',async(db,u,r,_operator,grant)=>{
    const {rows}=await db.query(`SELECT id,database_id,data_version,source_digest,scan FROM private_dataset
      WHERE owner_id=$1 AND id>$2 AND (database_id=$3 OR $3 IS NULL) ORDER BY id LIMIT 26`,[u.id,after(r.query),grant?.database_id??null])
    return page(rows,summary)
  })
  library('get','datasets/:id','dataset:read','dataset.read',async(db,u,r,_operator,grant)=>{
    const row=await mine(db,u.id,r.params.id)
    if(grant)requireThat(row.database_id===grant.database_id,missing,404)
    const {rows}=await db.query(`SELECT id,state,reason,decided_at FROM dataset_review
      WHERE private_id=$1 ORDER BY submitted_at DESC,id LIMIT 25`,[r.params.id])
    const {rows:[head]}=await db.query('SELECT private_id FROM dataset_head WHERE owner_id=$1 AND database_id=$2',[u.id,String(row.database_id)])
    const {rows:[batch]}=await db.query('SELECT operation FROM dataset_append_part WHERE base_id=$1 LIMIT 1',[r.params.id])
    if(strict && !(row.scan==='clean' && row.engine && report(row)===row.scan_digest))return summary(row)
    const dataset=original(row,grant)
    return {...summary(row),dataset,...archiveProof(grant,dataset),reviews:rows,head_id:head?.private_id??null,pending_append:batch?.operation??null}
  })
  app.post('/v1/me/datasets/:id/submit',access('dataset:submit',async(db,u,r)=>{
    fields(r.body,['source_digest'])
    const row=await mine(db,u.id,r.params.id,true)
    requireThat(row.source_digest===r.body.source_digest,'版本已变化，请重新核对',409)
    original(row)
    const {rows:[prior]}=await db.query("SELECT id,review_digest,state FROM dataset_review WHERE private_id=$1 AND state IN ('pending','approved')",
      [r.params.id])
    requireThat(prior?.state!=='approved','该版本已通过审核，修改内容请另存新版本',409)
    const id=prior?String(prior.id):randomUUID()
    const review_digest=proof(row,id)
    if(prior)requireThat(prior.review_digest===review_digest,'审核原件已变化，请撤回后重新提审',409)
    else await db.query("INSERT INTO dataset_review(id,private_id,review_digest,submitted_by,submitted_at,state) VALUES($1,$2,$3,$4,$5,'pending')",
      [id,r.params.id,review_digest,u.client,clock()])
    return {id,review_digest}
  }))
  app.post('/v1/me/dataset-reviews/:id/withdraw',access('dataset:submit',async(db,u,r)=>{
    fields(r.body??{},[])
    const {rows}=await db.query(`UPDATE dataset_review SET state='withdrawn',decided_at=$1 WHERE id=$2 AND state='pending'
      AND private_id IN (SELECT id FROM private_dataset WHERE owner_id=$3) RETURNING state`,[clock(),r.params.id,u.id])
    requireThat(rows.length,missing,404)
    return rows[0]
  }))
  app.get('/v1/admin/dataset-reviews',access('review:decide',async(db,u,r)=>{
    const {rows}=await db.query(`SELECT a.id,a.submitted_at,d.database_id,d.data_version FROM dataset_review a
      JOIN private_dataset d ON d.id=a.private_id WHERE a.state='pending' AND d.owner_id<>$1 AND a.id>$2
      AND NOT EXISTS (SELECT 1 FROM delegated_action x WHERE x.private_id=d.id AND x.operator_id=$1 AND x.action IN ('dataset.save','dataset.commit'))
      ORDER BY a.id LIMIT 26`,[u.id,after(r.query)])
    return page(rows,row=>row)
  }))
  app.get('/v1/admin/dataset-reviews/:id',access('review:decide',(db,u,r)=>pending(db,r.params.id,u.id)))
  app.post('/v1/admin/dataset-reviews/:id/decision',access('review:decide',async(db,u,r)=>{
    fields(r.body,['decision','reason','review_digest'],['review'])
    const {decision,reason,review_digest,review}=r.body
    if(Buffer.byteLength(JSON.stringify(r.body))>2*1024*1024){
      const quality=(review as Row)?.quality
      requireThat(label(reason) && decision==='approve' && Array.isArray(quality) && quality.length<=65536,
        '请仅上传整库审核凭证，缩短审核说明',413)
    }
    requireThat(!containsSecret(reason),'请移除审核说明中的凭据',400)
    requireThat((decision==='approve'||decision==='reject') && label(reason) &&
      (decision==='approve')===Object.hasOwn(r.body,'review'),'请核对决定、理由及审核凭证',400)
    const {id}=r.params
    const candidate=await pending(db,id,u.id)
    requireThat(review_digest===candidate.review.review_digest,'审核内容已变化，请重新核对',409)
    if(decision==='approve')await approve(db,candidate.dataset,u.id,review)
    const state=decision==='approve'?'approved':'rejected'
    await db.query('UPDATE dataset_review SET state=$1,reason=$2,reviewer=$3,decided_at=$4,quality_digest=$5 WHERE id=$6',
      [state,reason,u.id,clock(),review?digest(review):null,id])
    return {id,state}
  }))
}

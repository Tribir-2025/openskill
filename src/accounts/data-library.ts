import {randomUUID} from 'node:crypto'
import {digest,RequestError,requireThat,type Connection,type Pool} from '../db.ts'
import {hostDataset,label,questionShape,type Dataset,type Review} from '../datasets/hosting.ts'
import {containsSecret,secretPatterns} from '../registry/checks.ts'
import {report} from '../registry/scanner.ts'
import type {Router} from '../routes.ts'
import type {Accounts} from './authorization.ts'
import {after,createAccess,fields,page} from './authoring.ts'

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
export async function savePrivateDataset(db:Connection,owner:string,input:unknown,at:number) {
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
      ['explanation','answer_explanation','printed_answer_digest','stem_image','source_topic_path','source_note'])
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
  if(Buffer.byteLength(archive)>256*1024)
    requireThat(records.length && records.every(r=>['choice-v1','short-answer-v1','written-v1','multi-blank-v1'].includes(r.question?.format)),
      '超过 256 KiB 的数据集须整卷使用结构化题目',413)
  const source=digest(input)
  const check=await secretPatterns.run({digest:source,files:[{path:'dataset.json'}],read:()=>Buffer.from(archive)},
    AbortSignal.timeout(1000))
  requireThat(check.status==='pass' && !/(?:password|api[_-]?key|token|secret|密码)\s*[:=]|\b(?:Bearer|Guest)\s+[a-z0-9._~-]{12,}/i.test(archive),
    '请移除凭据后再保存',400)
  await db.query(`INSERT INTO private_dataset(id,owner_id,database_id,data_version,source_digest,archive,scan,next_scan)
    VALUES($1,$2,$3,$4,$5,$6,'pending',$7) ON CONFLICT DO NOTHING`,
    [randomUUID(),owner,database_id,data_version,source,archive,at])
  const {rows:[row]}=await db.query('SELECT * FROM private_dataset WHERE owner_id=$1 AND database_id=$2 AND data_version=$3',
    [owner,database_id,data_version])
  requireThat(row?.source_digest===source,'此数据版本已保存，修改内容请另存新版本',409)
  return summary(row)
}

function summary(row:Row) {
  const {id,database_id,data_version,source_digest,scan}=row
  return {id,database_id,data_version,source_digest,scan}
}
function original(row:Row) {
  const data:Dataset=JSON.parse(String(row.archive))
  requireThat(data.author===row.owner_id && data.database_id===row.database_id && data.data_version===row.data_version &&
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

export function dataLibraryRoutes(app:Router,pool:Pool,accounts:Accounts|undefined,clock:()=>number) {
  const access=createAccess(pool,accounts,clock)
  app.post('/v1/me/datasets',access('dataset:write',(db,u,r)=>savePrivateDataset(db,u.id,r.body,clock())))
  app.get('/v1/me/datasets',access('dataset:read',async(db,u,r)=>{
    const {rows}=await db.query(`SELECT id,database_id,data_version,source_digest,scan FROM private_dataset
      WHERE owner_id=$1 AND id>$2 ORDER BY id LIMIT 26`,[u.id,after(r.query)])
    return page(rows,summary)
  }))
  app.get('/v1/me/datasets/:id',access('dataset:read',async(db,u,r)=>{
    const row=await mine(db,u.id,r.params.id)
    const {rows}=await db.query(`SELECT id,state,reason,decided_at FROM dataset_review
      WHERE private_id=$1 ORDER BY submitted_at DESC,id LIMIT 25`,[r.params.id])
    return {...summary(row),dataset:original(row),reviews:rows}
  }))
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
      ORDER BY a.id LIMIT 26`,[u.id,after(r.query)])
    return page(rows,row=>row)
  }))
  app.get('/v1/admin/dataset-reviews/:id',access('review:decide',(db,u,r)=>pending(db,r.params.id,u.id)))
  app.post('/v1/admin/dataset-reviews/:id/decision',access('review:decide',async(db,u,r)=>{
    fields(r.body,['decision','reason','review_digest'],['review'])
    const {decision,reason,review_digest,review}=r.body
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

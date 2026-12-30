import { digest, requireThat, type Connection } from '../db.ts'

type StemImage={image_id:string,path:string,sha256:string,width:number,height:number,bytes_size:number}
export type Choice = {
  format:'choice-v1', type:'single_choice'|'multiple_choice', difficulty:'easy'|'medium'|'hard',
  topic_path:string[], source_topic_path?:string[], stem_image?:StemImage, options:{id:string,text:string}[]
}
export type ShortAnswer = {
  format:'short-answer-v1', type:'short_answer', difficulty:Choice['difficulty'],
  topic_path:string[], material:string
}
type Written=Omit<ShortAnswer,'format'|'type'> & {
  format:'written-v1',type:'short_answer'|'case_analysis'|'essay'
}
type Part={stem:string,answer:string,explanation:string,scoring_rubric:string}
export type WrittenOriginal=Omit<ShortAnswerOriginal,'format'|'type'> & Written & {sub_questions?:Part[]}
type Evidence={origin_sha256:string,locator:string,authority_digest:string}
export type PaperPosition={paper_id:string,source_file:string,paper_kind:'practice',number:number,total:number}
export type ShortAnswerOriginal=ShortAnswer & Evidence & {
  interview_paper_position?:PaperPosition
  answer:string, scoring_rubric:string, explanation:string,
  answer_explanation:{status:'ready',version:1,original_answer:string,original_explanation:string,markdown:string}
}
type Provenance={
  version:1,kind:'unknown'|'practice'|'past_exam',exam_year:number|null,priority:number,
  difficulty_basis:string,evidence_digest:string
}
type ChoiceOriginal=Choice & Evidence & {
  provenance?:Provenance
  stem_image?:StemImage & {original_sha256:string,registered_svg_sha256:string}
  source_note?:{status:'source_only',page:number,answer_page:number,number:number,explanation:string}
  correct_ids:string[], printed_answer_digest?:string, explanation?:string, answer_explanation?:ShortAnswerOriginal['answer_explanation']
}
type Blank={index:number,options:Choice['options']}
export type MultiBlank={
  format:'multi-blank-v1',type:'multi_blank_choice',difficulty:Choice['difficulty'],topic_path:string[],blanks:Blank[]
}
type MultiBlankOriginal=MultiBlank & Evidence & {
  correct_ids:string[],explanation:string,answer_explanation:ShortAnswerOriginal['answer_explanation']
}
type Question = MultiBlankOriginal | ChoiceOriginal | ShortAnswerOriginal | WrittenOriginal
type QuestionReview = {reviewer:string,review_digest:string,rights_digest:string,answer_verified:boolean}
type RecordInput = {uid:string, scope:string, content:string, question?:Question}
export type Dataset = {database_id:string, data_version:string, author:string, records:RecordInput[]}
type Quality = {record_digest:string,complete:boolean,safe_for_practice:boolean,question_review?:QuestionReview}
export type Review = {source_digest:string, reviewed:boolean, permitted:boolean,quality:Quality[]}

// 结构检查只能拦截显式风险。语义完整性和是否泄题仍须由可信审核服务逐条确认。
export function readable(content:unknown):content is string {
  if (typeof content!=='string' || !content.isWellFormed() || !content.trim() || content.includes('\0')) return false
  // 限制可见字段中的本机来源路径，避免把个人目录交付给读者。保留分数、公式和公开链接。
  const path=/(?:^|[\s"'“‘(<【\[,:;=]|\p{Script=Han}(?=file:\/|[a-z]:[\\/]|~[\\/]|\\\\|\/(?:home|users|root|tmp|private|mnt|var)\/))(?:file:\/|[a-z]:[\\/]|~[\\/]|\\\\[^\\\s]+\\|\/(?:[^/\s]+\/|[^/\s]+\.[a-z0-9]{1,12}\b))/iu
  // 换行标签不属于目录名，指标列表中的单位分隔符也不构成本机路径。
  const prose=content.normalize('NFKC').replace(/<br\s*\/?>/giu,' ')
    .replace(/([A-Z]{2,}) +\/(?=[\p{Script=Han}]+、)/gu,'$1/')
  if(path.test(prose))return false
  const text = normal(content)
  return !!text && !/(加载中|暂无详细解析|待补充|待完善|占位|已截断|内容不完整|\.{3,}$|\[truncated\])/iu.test(text) &&
    !/(?:答案|正确选项|解析|解答|解题思路|answer|explanation)(?:[:=】\]]|是|为)/iu.test(text) &&
    !/[(【\[](?:正确|正确答案|参考答案|正确选项|答案|correct(?:answer)?)[)】\]]/iu.test(text) &&
    !/(?:答案|正确选项)[(【\[]?[a-z]/iu.test(text)
}

const reason = '请核对题型、完整选项、权威答案、来源和独立审核凭证'

// 题干引用课堂对话中的作答时，须有后续独立提问，且引文不能指明任何本题选项。
function classroomStem(value:unknown,question:Question|undefined):value is string {
  if(readable(value))return true
  if(typeof value==='string' && question?.format==='written-v1' && question.type==='case_analysis' &&
    /备选答案[：:]/u.test(value) && /从[^。]*选答案[a-z][~～][a-z]/u.test(value) &&
    readable(value.replace(/备选答案[：:]/gu,'待选条目').replace(/(?:各选|备选)答案(?=[a-z][~～][a-z])/gu,'待选条目')))return true
  if(typeof value!=='string'||question?.format!=='choice-v1'||!Array.isArray(question.options))return false
  const text=normal(value)
  let quoted=false,unsafe=false
  const rest=text.replace(/(老师的标准|学生可能给出的|最后得出)答案是:?([\p{Script=Han}\d、]{2,64})(?=[。,])/gu,
    (match,_who,reply,offset)=>{
      const follow=text.slice(offset+match.length)
      if(!/。.{1,90}(?:是|方式|一项)[(【?]/u.test(follow))return match
      quoted=true
      if(!readable(reply)||/正确|选项|第[一二三四五六七八九十0-9]+项/u.test(reply)||question.options.some(o=>typeof o?.text!=='string'||reply.includes(normal(o.text))))unsafe=true
      return reply
    })
  return quoted&&!unsafe&&readable(rest)
}

// 协议转换术语、标准系统配置文件名只在完整选项中识别，其他路径仍拒绝。
function optionText(value:unknown):value is string {
  if(readable(value))return true
  return typeof value==='string' && (/^将(?:域名|主机名|MAC地址|IP地址)解析为(?:IP地址|MAC地址)$/u.test(value) ||
    /^\/(?:etc|dev)\/[a-z]+(?: *\.conf)?$/u.test(value) && /^(?:hostname|host\.conf|resolv\.conf|name\.conf)$/.test(value.split('/')[2].replace(/ +(?=\.conf$)/u,'')))
}

function exact(value:unknown,fields:string[]):boolean {
  return !!value && typeof value==='object' && !Array.isArray(value) &&
    Object.keys(value).length===fields.length && fields.every(key=>Object.hasOwn(value,key))
}

function normal(value:string) {
  return value.normalize('NFKC').replace(/[\s\u001c-\u001f\u0085\u200b-\u200d\ufeff]/gu,'')
}

// 普通分数不视作文件路径。隐私字段同样不能夹带解题提示。
function safeBasis(text:string){
  const prose=text.normalize('NFKC').replace(/\b\d+\/\d+\b(?!\.\w)/gu,'分数')
  return !/[\\/]|file:/iu.test(prose) &&
    !/(?:选[择项]?[a-z](?:项|正确|为正确|[。,.，]|$)|[a-z]项?[是为]?正确(?:答案|选项)|(?:answer|correctoption)is[a-z])/iu.test(normal(text))
}

// 私库可保存来源待核的记录。依据随原件摘要冻结，仅供复核，不能代替独立审核。
export function validateProvenance(value:unknown):asserts value is Provenance {
  const error='请核对来源类别、考试年份、重点、难度依据和证据摘要'
  requireThat(exact(value,['version','kind','exam_year','priority','difficulty_basis','evidence_digest']),error,400)
  const {version,kind,exam_year,priority,difficulty_basis,evidence_digest}=value as Record<string,unknown>
  requireThat(version===1 && (kind==='past_exam'
    ? typeof exam_year==='number' && Number.isInteger(exam_year) && exam_year>=1900 && exam_year<=new Date().getUTCFullYear()
    : (kind==='unknown'||kind==='practice') && exam_year===null) &&
    typeof priority==='number' && Number.isInteger(priority) && priority>=1 && priority<=5 &&
    typeof evidence_digest==='string' && /^[a-f0-9]{64}$/.test(evidence_digest) &&
    typeof difficulty_basis==='string' && difficulty_basis.length<=256 && difficulty_basis.trim()===difficulty_basis &&
    readable(difficulty_basis) &&
    !/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(difficulty_basis) &&
    safeBasis(difficulty_basis),error,400)
}

function hasBody(v:unknown):v is string {
  return typeof v==='string' && v.isWellFormed() && !v.includes('\0') && !!normal(v) &&
    !/(?:待补充|暂无详细解析|占位(?!物补|子|数|符(?:顶替|表示|指代))|已截断|\[truncated\])/iu.test(normal(v))
}

// 仅绑定受限迁移已核对的原件、修订、题面与原答。来源真实性和许可仍须独立复审。
export function printedAnswerDigest(q:ChoiceOriginal,stem:string) {
  return digest([q.origin_sha256,q.locator,q.authority_digest,stem,q.options,q.correct_ids,q.topic_path])
}

// 题面与判分依据同版冻结，原解析和独立详解分开核对，任何读取入口只投影可见字段。
function publicQuestion(question:Question,review:QuestionReview,author:string,stem:string):Choice|MultiBlank|ShortAnswer|Written {
  requireThat(exact(review,['reviewer','review_digest','rights_digest','answer_verified']) &&
    label(review.reviewer) && normal(review.reviewer)!==normal(author) && review.answer_verified===true &&
    [review.review_digest,review.rights_digest].every(h=>typeof h==='string' && /^[a-f0-9]{64}$/.test(h)),reason)
  const result=questionShape(question,stem)
  requireThat(question.format!=='choice-v1' || question.provenance?.kind!=='unknown','请核实来源类别后再托管',400)
  return result
}

// 仅做题型与内容检查，不能替代独立审核。复审前和交付时共用同一字段边界。
export function questionShape(question:Question,stem:string):Choice|MultiBlank|ShortAnswer|Written {
  const common=['format','type','difficulty','topic_path','origin_sha256','locator','authority_digest']
  requireThat(classroomStem(stem,question) && label(question?.locator) && [question.origin_sha256,question.authority_digest]
      .every(h=>typeof h==='string' && /^[a-f0-9]{64}$/.test(h)) &&
    ['easy','medium','hard'].includes(question.difficulty) &&
    Array.isArray(question.topic_path) && question.topic_path.length>=2 && question.topic_path.length<=12 &&
    question.topic_path.every(x=>label(x) && readable(x)),reason)
  if(question.format==='multi-blank-v1'){
    const {format,type,difficulty,topic_path,blanks,correct_ids,explanation,answer_explanation:d}=question
    requireThat(exact(question,[...common,'blanks','correct_ids','explanation','answer_explanation']) &&
      type==='multi_blank_choice' && Array.isArray(blanks) && blanks.length>=2 &&
      Array.isArray(correct_ids) && correct_ids.length===blanks.length && !stem.includes('[图片#'),reason)
    // 不同空可以有相同答案。每空独立核对顺序和四个选项，原答不进入题面。
    const visible=blanks.map((blank,i)=>{
      requireThat(exact(blank,['index','options']) && blank.index===i+1 &&
        Array.isArray(blank.options) && blank.options.length===4 &&
        blank.options.every((o,j)=>exact(o,['id','text']) && o.id===String.fromCharCode(65+j) &&
          readable(o.text) && !o.text.includes('[图片#')) &&
        new Set(blank.options.map(o=>normal(o.text))).size===4 &&
        blank.options.some(o=>o.id===correct_ids[i]),reason)
      return {index:blank.index,options:blank.options.map(({id,text})=>({id,text}))}
    })
    const body=normal([stem,...topic_path,...visible.flatMap(b=>b.options.map(o=>o.text))].join('\n'))
    requireThat(hasBody(explanation) && exact(d,['status','version','original_answer','original_explanation','markdown']) &&
      d.status==='ready' && d.version===1 && d.original_answer===correct_ids.join('；') &&
      d.original_explanation===explanation && hasBody(d.markdown) &&
      ![explanation,d.original_answer].some(v=>normal(v)===normal(d.markdown)) &&
      ![explanation,d.markdown].some(v=>body.includes(normal(v))),reason)
    return {format,type,difficulty,topic_path,blanks:visible}
  }
  if(question.format==='short-answer-v1' || question.format==='written-v1'){
    const {format,type,difficulty,topic_path,material,answer,scoring_rubric,explanation,answer_explanation:detail}=question
    const split=Object.hasOwn(question,'sub_questions')
    const fields=[...common,'material','answer','scoring_rubric','explanation','answer_explanation']
    if(Object.hasOwn(question,'interview_paper_position')){
      const p=question.interview_paper_position
      requireThat(format==='short-answer-v1' && p && exact(p,['paper_id','source_file','paper_kind','number','total']) &&
        p.paper_kind==='practice' && typeof p.paper_id==='string' && /^[a-f0-9]{64}$/.test(p.paper_id) &&
        label(p.source_file) && readable(p.source_file) && Number.isSafeInteger(p.total) && p.total<=999 &&
        Number.isSafeInteger(p.number) && p.number>=1 && p.number<=p.total,reason)
      fields.push('interview_paper_position')
    }
    requireThat(exact(question,split ? [...fields,'sub_questions'] : fields) &&
      (type==='short_answer' || (format==='written-v1' && (type==='essay' || type==='case_analysis'))) &&
      classroomStem(material,question) &&
      exact(detail,['status','version','original_answer','original_explanation','markdown']) &&
      detail.status==='ready' && detail.version===1 && detail.original_answer===answer &&
      detail.original_explanation===explanation && [answer,scoring_rubric,explanation,detail.markdown].every(hasBody) &&
      ![answer,explanation].some(text=>normal(text)===normal(detail.markdown)),reason)
    const visible=normal([stem,material,...topic_path].join('\n'))
    requireThat([answer,scoring_rubric,explanation,detail.markdown].every(text=>!visible.includes(normal(text))),reason)
    if(split) {
      requireThat(question.format==='written-v1' && question.type==='case_analysis' &&
        Array.isArray(question.sub_questions) && question.sub_questions.length,reason)
      // 题干必须已按原顺序包含全部小问，答前无需再次拼接，避免带出小问的评分依据。
      let offset=0
      for(const part of question.sub_questions){
        requireThat(exact(part,['stem','answer','explanation','scoring_rubric']) && readable(part.stem) &&
          [part.answer,part.explanation,part.scoring_rubric].every(v=>hasBody(v) && !visible.includes(normal(v))),reason)
        const at=stem.indexOf(part.stem,offset)
        requireThat(at>=0,reason)
        offset=at+part.stem.length
      }
    }
    if(format==='written-v1') return {format,type,difficulty,topic_path,material}
    return {format,type,difficulty,topic_path,material}
  }
  const {format,type,difficulty,topic_path,options,correct_ids}=question
  const annotated=Object.hasOwn(question,'answer_explanation') || Object.hasOwn(question,'explanation')
  const printed=Object.hasOwn(question,'printed_answer_digest')
  const notes=annotated ? ['explanation','answer_explanation',...(printed?['printed_answer_digest']:[])] : []
  if(Object.hasOwn(question,'provenance')){
    validateProvenance(question.provenance)
    notes.push('provenance')
  }
  const illustrated=Object.hasOwn(question,'stem_image')
  const scoped=Object.hasOwn(question,'source_topic_path')
  if(scoped) {
    const path=question.source_topic_path
    requireThat(annotated && !printed && !illustrated && type==='single_choice' && topic_path.length===2 &&
      normal(topic_path[0])!==normal(topic_path[1]) && Array.isArray(path) && path.length===1 && path[0]===topic_path[1],reason)
    notes.push('source_topic_path')
  }
  const note=question.source_note
  if(Object.hasOwn(question,'source_note')) {
    requireThat(scoped && note && exact(note,['status','page','answer_page','number','explanation']) &&
      note.status==='source_only' && [note.page,note.answer_page,note.number].every(n=>Number.isSafeInteger(n) && n>0) &&
      note.answer_page>note.page && hasBody(note.explanation) && question.explanation==='',reason)
    notes.push('source_note')
  }
  let image:StemImage|undefined
  requireThat(illustrated===stem.includes('[图片#'),reason)
  if(illustrated){
    const i=question.stem_image
    requireThat(i && annotated && !printed && type==='single_choice' &&
      /^[^\r\n]+\n\[图片#1\]$/u.test(stem) && stem.indexOf('[图片#')===stem.lastIndexOf('[图片#') &&
      exact(i,['image_id','path','sha256','width','height','bytes_size','original_sha256','registered_svg_sha256']) &&
      i.image_id==='img_1' && [i.width,i.height,i.bytes_size].every(n=>Number.isSafeInteger(n) && n>0) &&
      [i.original_sha256,i.registered_svg_sha256,i.sha256].every(h=>typeof h==='string' && /^[a-f0-9]{64}$/.test(h)) &&
      typeof i.path==='string' && /^\/api\/v1\/cloud\/question-assets\/[a-f0-9]{32}\/[a-f0-9]{64}\.png$/.test(i.path) &&
      i.path.endsWith('/'+i.sha256+'.png'),reason)
    const {image_id,path,sha256,width,height,bytes_size}=i
    image={image_id,path,sha256,width,height,bytes_size}
  }
  requireThat(exact(question,[...common,'options','correct_ids',...notes,...(illustrated?['stem_image']:[])]) &&
    format==='choice-v1' && (type==='single_choice'||type==='multiple_choice') &&
    Array.isArray(options) && options.length>=2 && options.length<=26 &&
    options.every((o,i)=>exact(o,['id','text']) && o.id===String.fromCharCode(65+i) && optionText(o.text)) &&
    new Set(options.map(o=>normal(o.text))).size===options.length &&
    Array.isArray(correct_ids) && new Set(correct_ids).size===correct_ids.length &&
    (type==='single_choice' ? correct_ids.length===1 : correct_ids.length>=2) &&
    correct_ids.every(id=>options.some(o=>o.id===id)),reason)
  if(annotated) {
    const {explanation,answer_explanation:d}=question
    // 旧版单选详解记录“选项号. 选项正文”，多选记录按来源顺序拼接的选项号。
    const answer=type==='single_choice'
      ? correct_ids[0]+'. '+options.find(o=>o.id===correct_ids[0])!.text : correct_ids.join('')
    requireThat(typeof explanation==='string' && (printed
      ? explanation==='' && question.printed_answer_digest===printedAnswerDigest(question,stem)
      : !!note || hasBody(explanation)),reason)
    requireThat(d && exact(d,['status','version','original_answer','original_explanation','markdown']) &&
      d.status==='ready' && d.version===1 && d.original_answer===answer && d.original_explanation===explanation &&
      hasBody(d.markdown) && ![answer,explanation].some(v=>normal(v)===normal(d.markdown)),reason)
    const visible=normal([stem,...topic_path,...options.map(o=>o.text)].join('\n'))
    const original=note?.explanation??explanation
    requireThat((printed || !visible.includes(normal(original))) && !visible.includes(normal(d.markdown)) &&
      (!note || normal(original)!==normal(d.markdown)),reason)
  }
  return {format,type,difficulty,topic_path,...(scoped?{source_topic_path:question.source_topic_path}:{}),...(image?{stem_image:image}:{}),options:options.map(({id,text})=>({id,text}))}
}

export function qualityDigest(source_digest:string,record_digest:string,review?:QuestionReview) {
  return digest({source_digest,record_digest,complete:true,safe_for_practice:true,
    ...(review ? {question_review:review} : {})})
}

export function projectRecord(row:Record<string,unknown>,source_digest:string,scope:string,author:string) {
  const {uid,content,question_json}=row
  const error='原件校验失败，请重新核对数据版本'
  requireThat(label(uid) && readable(uid) && readable(scope),error)
  const base={uid,content,source_digest}
  if (question_json===null) {
    requireThat(readable(content),error)
    const hash=digest({uid,content,scope})
    requireThat(hash===row.record_digest && qualityDigest(source_digest,hash)===row.quality_digest,error)
    return base
  }
  requireThat(typeof question_json==='string',error)
  let stored
  try {stored=JSON.parse(question_json)} catch {requireThat(false,error)}
  requireThat(exact(stored,['question','review']),error)
  const {question,review}=stored
  requireThat(classroomStem(content,question),error)
  const hash=digest({uid,content,scope,question})
  requireThat(hash===row.record_digest && qualityDigest(source_digest,hash,review)===row.quality_digest,error)
  const item={...base,question:publicQuestion(question,review,author,content)}
  return {...item,projection_digest:digest({...item,scope})}
}

export function label(value:unknown):value is string {
  return typeof value==='string' && value.isWellFormed() && value.length<=512 && !!normal(value) && !value.includes('\0')
}

// 卷次只在受限记录中留存。不得根据导入顺序补号，也不得将不同授权范围拼成整卷。
export function checkInterviewPapers(records:RecordInput[]){
  const papers=new Map<string,{identity:string,total:number,positions:Set<number>}>()
  for(const {question:q,scope} of records){
    if(q?.format!=='short-answer-v1' || !q.interview_paper_position)continue
    const p=q.interview_paper_position
    const identity=digest([scope,q.origin_sha256,p.source_file,p.total])
    const group=papers.get(p.paper_id)??{identity,total:p.total,positions:new Set<number>()}
    requireThat(group.identity===identity && !group.positions.has(p.number),reason)
    group.positions.add(p.number)
    papers.set(p.paper_id,group)
  }
  for(const group of papers.values())requireThat(group.positions.size===group.total,reason)
}

// 审核端先确认来源和传播权，再按摘要导入仅含可交付正文的清单。
export async function hostDataset(db:Connection,review:Review,input:Dataset) {
  const {database_id,data_version,author,records} = input
  const {source_digest} = review
  requireThat(review.reviewed===true && review.permitted===true && source_digest===digest(input) &&
    [database_id,data_version,author].every(label) && Array.isArray(records) && records.length &&
    Array.isArray(review.quality) && review.quality.length===records.length && Object.keys(input).length===4,'请核对来源、传播许可和数据版本')
  const seen = new Set<string>()
  for (const [index,record] of records.entries()) {
    const proof = review.quality[index]
    const typed=Object.hasOwn(record??{},'question')
    requireThat(exact(record,typed ? ['uid','scope','content','question'] : ['uid','scope','content']) &&
      label(record.uid) && readable(record.uid) && label(record.scope) && readable(record.scope) &&
      classroomStem(record.content,record.question) && proof?.record_digest===digest(record) &&
      proof.complete===true && proof.safe_for_practice===true &&
      !seen.has(record.uid),'请提交完整且编号唯一的获准正文',400)
    if(typed) {
      requireThat(record.question && proof.question_review,reason,400)
      publicQuestion(record.question,proof.question_review,author,record.content)
    } else requireThat(!Object.hasOwn(proof,'question_review'),reason,400)
    seen.add(record.uid)
  }
  checkInterviewPapers(records)
  // 不同版本共用同一库号的试用键。首次正式托管时锁定作者，也核对迁移前的历史归属。
  await db.query('INSERT INTO dataset_publisher(database_id,author) VALUES($1,$2) ON CONFLICT DO NOTHING',[database_id,author])
  const {rows:publisherRows}=await db.query(`SELECT 1 FROM dataset_publisher WHERE database_id=$1 AND author=$2
    AND NOT EXISTS (SELECT 1 FROM hosted_dataset WHERE database_id=$1 AND author<>$2)`,[database_id,author])
  requireThat(publisherRows.length,'此库号已有其他作者，请核对来源或更换库号',409)
  const {rows} = await db.query(`INSERT INTO hosted_dataset(database_id,data_version,author,source_digest,record_count)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING source_digest`,
    [database_id,data_version,author,source_digest,records.length])
  if (!rows.length) {
    const prior = await db.query(`SELECT 1 FROM hosted_dataset WHERE database_id=$1 AND data_version=$2
      AND author=$3 AND source_digest=$4 AND isolated=0 FOR SHARE`,[database_id,data_version,author,source_digest])
    requireThat(prior.rows.length,'原始版本不可替换，请提交新修订',409)
    return
  }
  for (const [position,r] of records.entries()) {
    const hash = digest(r)
    const approval=review.quality[position].question_review
    const question=r.question ? JSON.stringify({question:r.question,review:approval}) : null
    await db.query(`INSERT INTO dataset_record
      (source_digest,uid,scope,position,content,record_digest,quality_digest,question_json)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [source_digest,r.uid,r.scope,position,r.content,hash,qualityDigest(source_digest,hash,approval),question])
  }
}

export async function allowScope(db:Connection,id:string,version:number,source:string,scope:string,clock:()=>number) {
  const {rows:[grant]} = await db.query(`SELECT g.expires_at FROM dataset_grant g JOIN hosted_dataset h
    ON g.database_id=h.database_id AND g.data_version=h.data_version
    WHERE g.grant_id=$1 AND g.grant_version=$2 AND g.revoked_at IS NULL AND g.action='read'
    AND h.source_digest=$3 AND h.isolated=0 AND EXISTS
    (SELECT 1 FROM dataset_record WHERE source_digest=$3 AND scope=$4) FOR UPDATE`,[id,version,source,scope])
  requireThat(grant && Number(grant.expires_at)>clock(),'请核对授权、版本和章节范围')
  const {rows:[frozen]} = await db.query('SELECT * FROM frozen_grant WHERE grant_id=$1 AND grant_version=$2',[id,version])
  if (frozen) {
    const existing = await db.query('SELECT 1 FROM dataset_scope WHERE grant_id=$1 AND grant_version=$2 AND source_digest=$3 AND scope=$4',
      [id,version,source,scope])
    requireThat(existing.rows.length && frozen.source_digest===source && JSON.parse(String(frozen.scopes)).includes(scope),
      '原授权已绑定，请用新代次重新授权',409)
    return
  }
  await db.query('INSERT INTO dataset_scope VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[id,version,source,scope])
}

export async function revokeGrant(db:Connection,id:string,version:number,clock:()=>number) {
  const {rows:[grant]} = await db.query(`SELECT revoked_at FROM dataset_grant
    WHERE grant_id=$1 AND grant_version=$2 FOR UPDATE`,[id,version])
  requireThat(grant,'请核对授权代次')
  if (grant.revoked_at!==null) return Number(grant.revoked_at)
  const now = clock()
  await db.query('UPDATE dataset_grant SET revoked_at=$2 WHERE grant_id=$1',[id,now])
  return now
}

export async function isolateDataset(db:Connection,id:string,version:string) {
  const {rows} = await db.query(`UPDATE hosted_dataset SET isolated=1
    WHERE database_id=$1 AND data_version=$2 RETURNING database_id`,[id,version])
  requireThat(rows.length,'请核对需要隔离的数据版本')
}

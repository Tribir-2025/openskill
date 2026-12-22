import {createHash} from 'node:crypto'
import {isAbsolute,join} from 'node:path'
import {lstat,mkdir,readFile,realpath,writeFile} from 'node:fs/promises'
import {containsSecret} from './privacy.ts'
import {AssistError} from './assist.ts'

// 版本和来源校验复用 Tribir-2025 的 MIT 校验组件 0.1.0 的 package-format，MIT，许可见随附 LICENSE。
export function isReleaseVersion(value: string): boolean {
  return value.length <= 64 && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(value) &&
    value.split('.').every(part => Number.isSafeInteger(Number(part)));
}
export function isReleaseSource(value: string): boolean {
  return ['session', 'manual', 'import'].includes(value);
}

function check(ok:unknown,message='请核对会话提炼结果和数据库字段'):asserts ok {
  if(!ok)throw new AssistError(message)
}
function sha(value:string|Buffer){
  return createHash('sha256').update(value).digest('hex')
}
export function digest(value:unknown) {
  return sha(JSON.stringify(value,(_,v)=>v&&typeof v==='object'&&!Array.isArray(v)?
    Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v))
}
type Row=Record<string,unknown>
function record(value:unknown,fields:string[]):asserts value is Row {
  check(value && typeof value==='object' && !Array.isArray(value) && Object.keys(value).every(k=>fields.includes(k)),
    '只保留已选择的字段，请移除原始会话、用户标识与额外附件')
}
// 路径可嵌在句中。识别分隔符后的路径以及紧邻中文的明确本机路径，保留分数、域名和公式。
const localPath=/(?:^|[\s"'“‘(<【\[,:;=]|\p{Script=Han}(?=file:\/|[a-z]:[\\/]|~[\\/]|\\\\|\/(?:home|users|root|tmp|private|mnt|var)\/))(?:file:\/|[a-z]:[\\/]|~[\\/]|\\\\[^\\\s]+\\|\/(?:[^/\s]+\/|[^/\s]+\.[a-z0-9]{1,12}\b))/iu
function clean(value:unknown,max=512):string {
  check(typeof value==='string' && value.isWellFormed() && value.trim().length && value.length<=max && !localPath.test(value.normalize('NFKC')) &&
    !/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(value) &&
    !/(?:https?:\/\/|\]\s*\(|file:|[A-Z]:\\|\.\.[/\\]|localhost|teacher_id|owner_user_id|\/api\/internal|BEGIN [\w ]*PRIVATE KEY|(?:password|api[_-]?key|token|secret|密码)\s*[:=]|(?:gh[pousr]_|github_pat_)[\w-]{24,}|[\w.+-]+@[\w.-]+\.[a-z]{2,})/iu.test(value),
    '请补齐内容，移除外部链接、账号、路径与凭据')
  return value.trim()
}
type Choice={
  format:'choice-v1',type:'single_choice'|'multiple_choice',difficulty:'easy'|'medium'|'hard',
  topic_path:string[],options:{id:string,text:string}[],correct_ids:string[],
  origin_sha256:string,locator:string,authority_digest:string
}
type Data={database_id:string,data_version:string,author:string,records:{uid:string,scope:string,content:string,question?:Choice}[]}

// 独立安装时不依赖服务端文件。与 src/datasets/hosting.ts 的题面校验对齐，不改写原题或推断答案。
function normal(text:string) {
  return text.normalize('NFKC').replace(/[\s\u001c-\u001f\u0085\u200b-\u200d\ufeff]/gu,'')
}
function recordText(input:unknown,max=512,preserve=true) {
  const value=clean(input,max)
  const text=normal(value)
  check((!preserve || value===input) && text &&
    !/(加载中|暂无详细解析|待补充|待完善|占位|已截断|内容不完整|\.{3,}$|\[truncated\])/iu.test(text) &&
    !/(?:答案|正确选项|解析|解答|解题思路|answer|explanation)(?:[:=】\]]|是|为)/iu.test(text) &&
    !/[(【\[](?:正确|正确答案|参考答案|正确选项|答案|correct(?:answer)?)[)】\]]/iu.test(text) &&
    !/(?:答案|正确选项)[(【\[]?[a-z]/iu.test(text),'请核对原件，移除残缺内容、私有路径、题前答案与解析')
  return value
}
function choice(raw:unknown):Choice {
  record(raw,['format','type','difficulty','topic_path','options','correct_ids','origin_sha256','locator','authority_digest'])
  const {format,type,difficulty,topic_path,options,correct_ids,origin_sha256,authority_digest}=raw
  check(format==='choice-v1' && (type==='single_choice'||type==='multiple_choice') &&
    (difficulty==='easy'||difficulty==='medium'||difficulty==='hard') &&
    Array.isArray(topic_path) && topic_path.length>=2 && topic_path.length<=12,
    '请提供自包含单选或多选题，核对难度和知识点路径')
  check(typeof origin_sha256==='string' && /^[a-f0-9]{64}$/.test(origin_sha256) &&
    typeof authority_digest==='string' && /^[a-f0-9]{64}$/.test(authority_digest),
    '请提供可核验的原件摘要和权威答案依据摘要')
  const locator=recordText(raw.locator)
  check(Array.isArray(options) && options.length>=2 && options.length<=26,'请保留完整的 2 至 26 个选项')
  const entries=options.map((option,index)=>{
    record(option,['id','text'])
    const id=String.fromCharCode(65+index)
    check(option.id===id,'请核对选项顺序，编号须从 A 连续递增')
    return {id,text:recordText(option.text,8192)}
  })
  check(new Set(entries.map(o=>normal(o.text))).size===entries.length,'选项内容重复，请核对原题')
  check(Array.isArray(correct_ids) && new Set(correct_ids).size===correct_ids.length &&
    (type==='single_choice'?correct_ids.length===1:correct_ids.length>=2) &&
    correct_ids.every(id=>entries.some(o=>o.id===id)),'请核对权威答案，单选须有一个答案，多选须有至少两个不同答案')
  return {format,type,difficulty,topic_path:topic_path.map(part=>recordText(part)),options:entries,
    correct_ids:[...correct_ids],origin_sha256,locator,authority_digest}
}
function database(raw:unknown,author:string):Data {
  record(raw,['database_id','data_version','records'])
  const database_id=clean(raw.database_id),data_version=clean(raw.data_version)
  check(Array.isArray(raw.records) && raw.records.length)
  const ids=new Set<string>()
  const records=raw.records.map(r=>{
    record(r,['uid','scope','content','question'])
    const question=Object.hasOwn(r,'question')?choice(r.question):undefined
    const scope=recordText(r.scope,512,!!question)
    const content=recordText(r.content,8192,!!question)
    const uid=r.uid===undefined
      ?digest(question?[database_id,question.origin_sha256,question.locator]:[database_id,scope,content])
      :recordText(r.uid,512,!!question)
    check(!ids.has(uid),'数据库内有重复记录，请核对编号')
    ids.add(uid)
    return question?{uid,scope,content,question}:{uid,scope,content}
  })
  const data={database_id,data_version,author,records}
  return data
}

function combined(base:unknown,delta:Data) {
  const prior=base as {id:string,source_digest:string,dataset:Data}
  const data=prior?.dataset
  check(typeof prior?.id==='string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(prior.id) &&
    data && Array.isArray(data.records) && data.author===delta.author && data.database_id===delta.database_id &&
    data.data_version!==delta.data_version && digest(data)===prior.source_digest,
    '请核对原库回执、作者和来源摘要，并指定尚未使用的新版本')
  const records=data.records.slice()
  const head=(base as Row).head_id
  check(!head || head===prior.id,'当前基线已变化，请取回最新版本')
  const seen=new Map(records.map(r=>[r.uid,digest(r)]))
  check(seen.size===records.length,'原库题号重复，请先核对')
  for(const row of delta.records){
    const old=seen.get(row.uid)
    if(old)check(old===digest(row),'同题号内容不同，请单独修订')
    else records.push(row)
  }
  check(records.length>data.records.length,'没有新增记录，请继续使用原版本')
  return {...data,data_version:delta.data_version,records}
}

// 输入仅含本机挑选、改写、脱敏后的方法与可选记录，不遍历会话历史或宿主工作目录。
export function pack(raw:unknown,base?:unknown) {
  check(!containsSecret(raw),'请先移除会话中的凭据')
  record(raw,['source','skill_id','version','name','description','publisher','materials','steps','database_notes',
    'output','example','recovery','data','author','sources','category'])
  const skill_id=clean(raw.skill_id,128),version=clean(raw.version,64),name=clean(raw.name)
  const publisher=clean(raw.publisher),description=clean(raw.description,1024),material=clean(raw.materials)
  const entry=skill_id.split('.').at(-1)!
  check(isReleaseVersion(version) && isReleaseSource(clean(raw.source)) && /^[\w.+-]+$/.test(skill_id) &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry) && entry.length<=64 && !/[:#<>{}\[\]]/.test(description),
    '请核对技能标识、三段版本号、来源和触发说明')
  const category=raw.category??'business'
  check(category==='business'||category==='tool','请明确标注业务或工具分类')
  const material_requirement=material.startsWith('必须提供')?'required':material.startsWith('可选上传')?'optional':
    material.startsWith('无需上传')?'none':null
  const sources=raw.sources??[]
  check(Array.isArray(sources) && material_requirement &&
    (material_requirement==='required' || sources.length>0 && /缺少|缺源|没有|无法/.test(material)),
    '请说明材料要求。可选或无需上传时注明来源和缺源影响')
  check(Array.isArray(raw.steps) && raw.steps.length)
  const steps=raw.steps.map((step,i)=>String(i+1)+'. '+clean(step,2048)).join('\n')
  const archive=['---\nname: '+entry+'\ndescription: '+description+'\n---','# '+name,
    '## 材料来源',material,'## 步骤',steps,'## 可选数据库',clean(raw.database_notes),
    '## 输出',clean(raw.output,1024),'## 示例',clean(raw.example,1024),'## 失败与恢复',clean(raw.recovery)].join('\n\n')+'\n'
  check(Buffer.byteLength(archive)<=8192 && !/<\s*\/?\w+|~~~|SkillBridge|skill\.json|购买技能|付费激活|补差价/i.test(archive),
    '请保持单文件正文不超过 8 KB，移除内部引用和技能付费条件')
  const dataset=raw.data===undefined?null:database(raw.data,raw.author===undefined?publisher:clean(raw.author))
  check(base===undefined || dataset,'追加时请提供增量数据')
  const full=base===undefined?dataset:combined(base,dataset!)
  if(full){
    if(base)check(full.records.length<=65536,'合并后的记录数量超过 65536 条，请核对内容')
    const bytes=Buffer.byteLength(JSON.stringify(full))
    check(bytes<=256*1024 || full.records.every(r=>r.question),'超过 256 KiB 的数据库须全部为结构化题目')
    check(bytes<=(base===undefined?2:32)*1024*1024,base===undefined?
      '请先保存首批完整题目，再用 --base-file 向同一库追加':'合并后的完整库超过 32 MiB，请核对基线和增量')
  }
  const datasets=full?[{database_id:full.database_id,data_version:full.data_version,author:full.author,
    source_digest:digest(full),actions:['read']}]:[]
  const manifest={skill_id,version,name,publisher,category,material_requirement,sources:sources.map(s=>clean(s)),
    package_digest:sha(archive),dependencies:[] as string[],capabilities:[] as string[],datasets}
  check(Buffer.byteLength(JSON.stringify(manifest))<=60*1024)
  return {draft:{archive,manifest},dataset}
}

export async function exportDraft(input:string,root?:string,baseFile?:string) {
  check(input && isAbsolute(input) && root && isAbsolute(root),'请指定整理稿和输出目录的绝对路径')
  const info=await lstat(input)
  check(info.isFile() && info.size<=33*1024*1024 && (await lstat(root)).isDirectory())
  const read=async(path:string)=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readFile(path)))
  let base
  if(baseFile!==undefined){
    check(isAbsolute(baseFile),'请指定原库回执的绝对路径')
    const stat=await lstat(baseFile)
    check(stat.isFile() && stat.size<=33*1024*1024)
    base=await read(baseFile)
  }
  const result=pack(await read(input),base)
  const {draft,dataset}=result
  const directory=join(await realpath(root),draft.manifest.skill_id.split('.').at(-1)!+'-'+draft.manifest.version)
  await mkdir(directory,{mode:0o700})
  async function output(name:string,data:string) {
    const path=join(directory,name)
    await writeFile(path,data,{flag:'wx',mode:0o600})
    return {path,sha256:sha(data)}
  }
  const skill=await output('SKILL.md',draft.archive)
  const content=await output('draft.json',JSON.stringify(draft))
  const append_to=base?{id:base.id,source_digest:base.source_digest}:undefined
  const data=dataset?await output(base?'delta.json':'dataset.json',JSON.stringify({...dataset,append_to})):null
  return {skill,draft:content,dataset:data,records:dataset?.records.length??0,
    ...(base?{base:{id:base.id,source_digest:base.source_digest}}:{}),
    message:base?'仅写入本机。使用 data-append 追加增量，回读整库摘要与草稿一致后再提审。':
      '仅保存到本机。请分别核对拟公开正文和私有数据，再决定是否上传。'}
}

// 本机预检只显示摘要和计数，服务端提交时仍从权威版本重新校验。
export function previewDelta(original:any,delta:any) {
  if(original?.dataset){
    const {id,source_digest,head_id,dataset}=original
    check(typeof id==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)&&
      (!head_id||head_id===id)&&source_digest===digest(dataset)&&delta?.append_to?.id===id&&
      delta.append_to.source_digest===source_digest,'请核对原库回执、当前头版本和目标库摘要')
    original=dataset
  }else check(!delta?.append_to,'请用完整回执预览追加')
  check(original&&delta&&typeof original.author==='string'&&original.author.trim()&&
    original.author===delta.author&&typeof original.database_id==='string'&&original.database_id.trim()&&
    original.database_id===delta.database_id&&typeof original.data_version==='string'&&typeof delta.data_version==='string'&&
    original.data_version!==delta.data_version&&Array.isArray(original.records)&&Array.isArray(delta.records)&&
    delta.records.length>0,'请确认相同作者、同一原库和不同版本')
  const known=new Map<string,string>()
  let conflicts=0,skipped=0,added=0
  for(const source of [original,delta]){
    for(const row of source.records){
      check(typeof row?.uid==='string'&&row.uid.trim()&&row.uid.trim()===row.uid,'请核对稳定题号')
      const hash=digest(row)
      const seen=known.get(row.uid)
      if(source===original)check(!seen,'原库重号，请先核对')
      else if(!seen)added++
      else if(seen===hash)skipped++
      else conflicts++
      if(!seen)known.set(row.uid,hash)
    }
  }
  return {base_digest:digest(original),normalized_digest:digest(delta),delta_digest:digest(delta.records),
    added,skipped,conflicts,commit:added>0&&conflicts===0&&known.size<=65536,records:known.size,
    database_id:original.database_id,version:delta.data_version}
}

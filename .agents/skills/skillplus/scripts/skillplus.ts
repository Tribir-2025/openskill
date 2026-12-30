import {createHash,randomUUID} from 'node:crypto'
import {BundleError} from './bundles.ts'
import {selectMethods,withAssist,AssistError} from './assist.ts'
import {exportDraft,previewDelta} from './share.ts'
import {AccountError,login,logout,openSession} from './account.ts'
import {parseArgs} from 'node:util'
import {isAbsolute,join,resolve} from 'node:path'
import {lstat,mkdir,readFile,readdir,realpath,rename,rmdir,unlink,writeFile} from 'node:fs/promises'
import {pathToFileURL} from 'node:url'

type Scope={origin:string,channel:string,app:string,purpose:string}
type Entry={
  skill_id:string,version:string,name:string,publisher:string,category:'business'|'tool'
  material_requirement:'required'|'optional'|'none',sources:string[],dependencies:string[],capabilities:string[]
  datasets:{database_id:string,data_version:string}[],package_digest:string,manifest_digest:string
}
type Receipt=Scope & Pick<Entry,'skill_id'|'version'|'publisher'|'category'|'material_requirement'|'package_digest'|'manifest_digest'>
class Problem extends Error {}
function check(ok:unknown,message='请刷新目录并核对版本'):asserts ok{
  if(!ok) throw new Problem(message)
}
const sha=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex')
const hash=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
const segment=(s:unknown)=>typeof s==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/.test(s)
const label=(s:unknown)=>typeof s==='string' && s.length>0 && s.length<=512 && s.trim()===s &&
  s.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(s)
const cursor=(s:unknown)=>typeof s==='string' && /^[a-zA-Z0-9_-]{1,512}$/.test(s)
function originOf(input?:string){
  const message='请提供已核实的 OpenSkill HTTPS 源地址，不附带账户、路径或查询参数'
  check(input && /^https:\/\/[^/?#@\\\s]+\/?$/.test(input),message)
  try{return new URL(input).origin}catch{throw new Problem(message)}
}
function nameFor(id:string,local=false){
  check(segment(id),'请使用目录中的完整技能标识')
  const name=id.split('.').at(-1)!
  check(name.length<=64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name),'请核对技能入口名')
  if(local)check(!/^(skillplus|con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name),'请保留管理工具及系统目录')
  return name
}
function entry(m:Entry){
  check(m && segment(m.skill_id) && segment(m.version) && label(m.name) && label(m.publisher) &&
    ['business','tool'].includes(m.category) && hash(m.manifest_digest) && hash(m.package_digest) &&
    ['required','optional','none'].includes(m.material_requirement) &&
    [m.sources,m.dependencies,m.capabilities].every(a=>Array.isArray(a)&&a.every(label)) &&
    (m.material_requirement==='required'||m.sources.length) && Array.isArray(m.datasets) &&
    m.datasets.every(d=>d && label(d.database_id) && label(d.data_version)))
  nameFor(m.skill_id)
  return m
}
function receipt(scope:Scope,m:Receipt|Entry):Receipt{
  const {skill_id,version,publisher,category,material_requirement,package_digest,manifest_digest}=m
  const {origin,channel,app,purpose}=scope
  return {origin,channel,app,purpose,skill_id,version,publisher,category,material_requirement,package_digest,manifest_digest}
}
export function client(scope:Scope,send:typeof fetch=fetch){
  check(originOf(scope.origin)===scope.origin && [scope.channel,scope.app,scope.purpose].every(segment))
  const {origin,channel,app,purpose}=scope
  async function get(path:string,params:Record<string,string>,max:number){
    const url=new URL(path,origin)
    url.search=new URLSearchParams({channel,app,purpose,...params}).toString()
    const res=await send(url,{signal:AbortSignal.timeout(10000),redirect:'error',credentials:'omit'})
    if(res.status!==200 || !res.body){
      await res.body?.cancel()
      throw new Problem([400,404,409].includes(res.status)?'请刷新目录并核对渠道或版本':'请检查 OpenSkill 服务连接')
    }
    const parts:Buffer[]=[]
    let size=0
    for await(const chunk of res.body){
      size+=chunk.byteLength
      check(size<=max,'内容超过约定大小，请联系发布者')
      parts.push(Buffer.from(chunk))
    }
    return Buffer.concat(parts)
  }
  const text=(bytes:Buffer)=>new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)
  async function show(id:string){
    nameFor(id)
    const item=entry(JSON.parse(text(await get('/v1/skills/'+id,{},64*1024))))
    check(item.skill_id===id)
    return item
  }
  return {
    show,
    async search(term:string,limit:string,after?:string){
      check(/^(?:[1-9]|[1-4]\d|50)$/.test(limit) && (after===undefined||cursor(after)),'请核对页大小和原目录游标')
      const page=JSON.parse(text(await get('/v1/catalog',{limit,...(after && {cursor:after})},4*1024*1024)))
      check(Array.isArray(page?.items) && page.items.length<=Number(limit) &&
        (page.next_cursor===null || cursor(page.next_cursor) && page.next_cursor!==after))
      const items=page.items.map(entry).filter((m:Entry)=>
        [m.skill_id,m.name,m.publisher,...m.capabilities].some(field=>field.toLowerCase().includes(term.toLowerCase())))
      return {items,next_cursor:page.next_cursor}
    },
    async download(id:string){
      const m=await show(id)
      const bytes=await get('/v1/skills/'+id+'/'+m.version+'/package',{package_digest:m.package_digest},8192)
      check(sha(bytes)===m.package_digest,'下载摘要不符，请重新取得已审核的版本')
      const body=text(bytes)
      check(body.startsWith('---\nname: '+nameFor(id)+'\ndescription: ') && !body.includes('\0'))
      const stamp=receipt(scope,m)
      return {item:m,review_id:sha(JSON.stringify(stamp)),text:body}
    }
  }
}

const meta='.skillplus.json'
const file='SKILL.md'
async function exists(path:string){
  try{return await lstat(path)}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e}
}
async function directory(path?:string){
  check(path && isAbsolute(path),'请明确指定 Agent 使用的技能目录绝对路径')
  const base=resolve(path)
  const id=await identity(base)
  return {base,id}
}
async function identity(path:string){
  const st=await lstat(path,{bigint:true})
  check(st.isDirectory() && await realpath(path)===path,'请选择已存在的实际技能目录，不能使用链接')
  return [st.dev,st.ino,st.birthtimeNs].join('/')
}
function encoded(r:Receipt){
  const current=receipt(r,r)
  return JSON.stringify({...current,review_id:sha(JSON.stringify(current))})
}
async function local(path:string,name:string){
  check((await exists(path))?.isDirectory(),'请检查目录归属或链接')
  const files=await readdir(path)
  if(!files.includes(meta))return undefined
  check(files.length===2 && files.includes(file),'目录有额外文件或缺少入口，请先核对本地更改')
  for(const f of files){
    const st=await lstat(join(path,f))
    check(st.isFile() && st.nlink===1 && st.size<=8192,'请核对文件大小和链接')
  }
  const raw=await readFile(join(path,meta),'utf8')
  const r:Receipt=JSON.parse(raw)
  check(r && nameFor(r.skill_id,true)===name && hash(r.package_digest) && hash(r.manifest_digest) &&
    ['business','tool'].includes(r.category) && ['required','optional','none'].includes(r.material_requirement) &&
    encoded(r)===raw && label(r.publisher) && segment(r.version) && originOf(r.origin)===r.origin &&
    [r.channel,r.app,r.purpose].every(segment) && sha(await readFile(join(path,file)))===r.package_digest,
    '文件已修改或记录不完整，请先核对本地更改')
  return r
}
async function list(base:string){
  const items=[]
  for(const dir of await readdir(base,{withFileTypes:true})){
    if(dir.name.startsWith('.') || !dir.isDirectory())continue
    const path=join(base,dir.name)
    try{
      const r=await local(path,dir.name)
      if(r)items.push({name:dir.name,state:'managed',skill_id:r.skill_id,version:r.version,publisher:r.publisher})
      else if(await exists(join(path,file)))items.push({name:dir.name,state:'unmanaged'})
    }catch{items.push({name:dir.name,state:'modified'})}
  }
  return items
}
function sameSource(r:Receipt,scope:Scope,m:Entry){
  check(r.skill_id===m.skill_id && r.publisher===m.publisher &&
    r.origin===scope.origin && r.channel===scope.channel && r.app===scope.app && r.purpose===scope.purpose,
    '同名技能的来源不同，已保留原文件')
  if(r.version===m.version)check(r.package_digest===m.package_digest && r.manifest_digest===m.manifest_digest,
    '同一版本内容已改变，请联系发布者核查')
  return r.version===m.version
}
type Change={scope:Scope,item:Entry,text:string}
async function change(root:Awaited<ReturnType<typeof directory>>,id:string,command:string,data?:Change){
  const {base}=root
  const name=nameFor(id,true),path=join(base,name)
  const lock=join(base,'.skillplus-'+name+'.lock')
  const changed='技能目录已变化，请重新确认目录并核对原文件'
  check(await identity(base)===root.id,changed)
  try{await mkdir(lock,{mode:0o700})}catch{throw new Problem('请检查写入权限或尚未完成的操作，保留临时目录以便恢复')}
  const lockId=await identity(lock)
  async function verify(){
    check(await identity(base)===root.id && await identity(lock)===lockId,changed)
  }
  const old=join(lock,'previous'),next=join(lock,'next')
  try{
    await verify()
    const occupied=await exists(path)
    const previous=occupied && await local(path,name)
    if(occupied)check(previous && previous.skill_id===id,'仅能管理本工具安装的原技能')
    if(command!=='install')check(previous,'请先选择本工具已安装的技能')
    if(data){
      if(previous && sameSource(previous,data.scope,data.item))return {state:'unchanged',skill_id:id,version:previous.version}
      check(!previous || command==='update','此技能已安装，请核对新版本并使用更新操作')
      await verify()
      await mkdir(next,{mode:0o700})
      await writeFile(join(next,meta),encoded(receipt(data.scope,data.item)),{flag:'wx',mode:0o600})
      await writeFile(join(next,file),data.text,{flag:'wx',mode:0o600})
      await local(next,name)
    }
    // 在同一文件系统暂存。换出后再核一次，出错保留原件，不递归删除未知文件。
    await verify()
    if(previous)await rename(path,old)
    try{
      if(previous)check(JSON.stringify(await local(old,name))===JSON.stringify(previous),'本地内容已变化，请重新核对')
      if(data){
        await verify()
        check(!await exists(path),'目录已被占用，请检查同名技能')
        await rename(next,path)
      }
    }catch(error){
      await verify()
      if(previous && !await exists(path))await rename(old,path)
      throw error
    }
    if(previous){
      await verify()
      await unlink(join(old,file))
      await unlink(join(old,meta))
      await rmdir(old)
    }
    return {state:data?(previous?'updated':'installed'):'removed',skill_id:id,version:data?.item.version??previous?.version}
  }finally{
    // 残留目录可能包含中断前的原件。只清理本次新建的空锁。
    await verify()
    await rmdir(lock).catch(()=>{})
  }
}

// 试读只接受公开版本坐标和分页参数，不读取文件、会话、账号或付款信息。
async function trial(read:boolean,origin:string,raw:string,send:typeof fetch){
  const message='请用已公开的技能和数据库标识提供试读参数，不要填写会话内容。'
  check(typeof raw==='string' && Buffer.byteLength(raw)<=16384,message)
  let input
  try{input=JSON.parse(raw)}catch{throw new Problem(message)}
  check(input && typeof input==='object' && !Array.isArray(input) &&
    [input.app,input.channel,input.purpose,input.skill_id,input.version].every(segment) &&
    hash(input.package_digest) && hash(input.manifest_digest) && label(input.database_id),message)
  if(read)check(label(input.scope) && label(input.operation) && (input.uid===undefined||label(input.uid)) &&
    (input.cursor===undefined||cursor(input.cursor)) && (input.format===undefined||input.format==='choice-v1'||input.format==='multi-blank-v1'||input.format==='written-v1'||input.format==='short-answer-v1') &&
    (input.limit===undefined||Number.isSafeInteger(input.limit)&&input.limit>0&&input.limit<=50),message)
  const result=await (await openSession(origin,send)).trial(read,input)
  const invalid='请核对数据库和本次试读结果。'
  check(result.database_id===input.database_id,invalid)
  if(read && (result.status==='empty'||result.status==='checking'))
    return {status:result.status,database_id:result.database_id}
  const {status,database_id,expires_at}=result
  check(status==='available' && (expires_at===null || Number.isSafeInteger(expires_at)&&expires_at>0),invalid)
  if(!read){
    check(typeof result.free==='boolean' && Array.isArray(result.scopes) && result.scopes.every(label),invalid)
    return {status,database_id,expires_at,scopes:result.scopes,free:result.free}
  }
  const {delivery_id,items,next_cursor}=result
  check(label(delivery_id) && Array.isArray(items) && items.length>0 && items.length<=(input.limit??50) &&
    items.every(item=>item && label(item.uid) && typeof item.content==='string' && item.content.trim() &&
      (!input.uid || item.uid===input.uid)) && (next_cursor===null||cursor(next_cursor)),invalid)
  return {status,database_id,expires_at,delivery_id,items,next_cursor}
}

export async function run(args:string[],send:typeof fetch=fetch){
  const {positionals,values:v,tokens}=parseArgs({args,allowPositionals:true,strict:true,tokens:true,options:{
    private:{type:'boolean'},public:{type:'boolean'},member:{type:'string'},'dry-run':{type:'boolean'},
    'examples-file':{type:'string'},'examples-digest':{type:'string'},'example-id':{type:'string'},'example-locale':{type:'string'},
    base:{type:'string'},'base-digest':{type:'string'},'base-file':{type:'string'},
    datasets:{type:'boolean'},admin:{type:'boolean'},owner:{type:'string'},archive:{type:'string'},profile:{type:'string'},origin:{type:'string'},root:{type:'string'},reviewed:{type:'string'},cursor:{type:'string'},
    limit:{type:'string',default:'20'},channel:{type:'string',default:'public'},
    app:{type:'string',default:'web'},purpose:{type:'string',default:'learn'}
  }})
  const [cmd,id]=positionals
  check(!v.admin || cmd==='login','仅登录时可以请求管理员授权')
  if(v.archive!==undefined || cmd==='data-restore'){
    const names=tokens.filter(t=>t.kind==='option').map(t=>t.name)
    check(new Set(names).size===names.length,'请为历史库操作的每个参数仅指定一个值')
    check(hash(v.archive) && v.owner===undefined && v.profile &&
      ['data-restore','data-mine','data-reuse','data-append','data-cancel'].includes(cmd),
      '请仅为历史库恢复、读取、追加或取消指定 --archive 批准编号和 --profile 管理员会话，不能同时指定 --owner')
    check(positionals.length===(cmd==='data-restore'||cmd==='data-mine'?1:2) &&
      (v.reviewed===undefined || (hash(v.reviewed) && ['data-restore','data-append','data-cancel'].includes(cmd))) &&
      (v.cursor===undefined || cmd==='data-mine'),'请核对历史库命令、版本编号和确认摘要')
  }
  check(v.owner===undefined || (['mine','reuse','save','data-mine','data-reuse','data-save','data-append','data-cancel'].includes(cmd) && /^[a-f0-9]{64}$/.test(v.owner) && v.profile),'请核对作者标识和个人会话')
  if(cmd==='context'){
    check(positionals.length===2 && id && isAbsolute(id) && v.profile && hash(v.reviewed),'请指定个人会话、请求文件及核对过的 SHA-256')
    const file=await lstat(id)
    check(file.isFile() && file.size<=262144,'请检查请求文件')
    const bytes=await readFile(id)
    check(sha(bytes)===v.reviewed,'请求已变更')
    const {name,args}=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
    const account=await openSession(originOf(v.origin),send,v.profile,true)
    return account.context().command(name,args)
  }
  check(!(v.private && v.public),'--private 和 --public 只能选择一个')
  const visibility=v.private?'private':v.public?'public':undefined
  check(!visibility||cmd==='share','仅分享时选择仓库可见性')
  const version=cmd==='share' && /^[0-9a-f-]{36}$/i.test(id??'')
  check(!v['dry-run'] || version,'仅已保存的版本可预检分享范围')
  const options=[v['examples-file'],v['examples-digest'],v['example-id'],v['example-locale']]
  const selecting=options.some(x=>x!==undefined)
  check(!selecting || (cmd==='pack' && options.slice(0,3).every(Boolean)),'仅打包可指定示例文件、原始摘要和编号')
  check(v.member===undefined || (version && visibility==='private' && hash(v.member)),'请为私有仓库指定有效的团队成员标识')
  if(cmd==='share' && (version || v.reviewed!==undefined)){
    check(version && positionals.length===2 && visibility && v.reviewed && hash(v.reviewed) && !v['base-file'] && !v.base && !v['base-digest'],
      '请提供已保存的版本编号、清单摘要和 --private 或 --public')
    const account=await openSession(originOf(v.origin),send,v.profile,false)
    return account.share(id,v.reviewed,visibility,{channel:v.channel,app:v.app,purpose:v.purpose},v.member,v['dry-run'])
  }
  if(cmd==='data-preview'){
    const base=v['base-file']
    check(positionals.length===2&&base&&!v.profile&&!v.origin,'请提供原库与本地增量文件')
    const local=async(name:string)=>{
      const info=await lstat(name)
      check(info.isFile()&&!info.isSymbolicLink()&&info.size<=32*1024*1024,'请核对本机数据文件')
      const bytes=await readFile(name)
      return {value:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)),hash:sha(bytes)}
    }
    const input=await local(id)
    return {...previewDelta((await local(base)).value,input.value),reviewed:input.hash}
  }
  check(v['base-file']===undefined || cmd==='pack'||cmd==='repo-set','仅打包和仓库设置可指定核对文件')
  check((v.base===undefined && v['base-digest']===undefined) || ['data-append','data-cancel'].includes(cmd),
    '请使用 data-append 向原库追加，或用 data-cancel 取消暂存')
  if(cmd==='data-intent'){
    check(positionals.length===2 && !v.profile && !v.origin,'请提供本地待核对的数据操作文件')
    const file=await lstat(id)
    check(file.isFile() && !file.isSymbolicLink() && file.size<=65536,'请核对输入文件')
    const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(await readFile(id)))
    const action=data?.action
    check(['library','query','inspect','create','update','grant','revoke','rollback','artifact'].includes(action),'请核对操作')
    const canonical=(x:unknown)=>sha(JSON.stringify(x,(_,item)=>item && typeof item==='object'&&!Array.isArray(item)?
      Object.fromEntries(Object.keys(item).sort().map(k=>[k,item[k]])):item))
    const op=action==='artifact'?data.op:action
    if(action==='artifact')check(['stage','promote','rollback','withdraw','grant','revoke','describe','play','source','chunk'].includes(op),'请核对演示操作')
    const write=!['library','query','inspect','play','source','chunk','describe'].includes(op)
    const upload=action==='create'||action==='update'
    if(upload)check(label(data.title)&&typeof data.content==='string'&&data.content.trim()&&data.content.length<=400,'请核对文档')
    return {action,op,write,input_ref:canonical(data),bytes:file.size,reviewed:action==='create'?canonical([data.title,data.content]):canonical(data),
      ...(['source','play'].includes(data.scope)?{scope:data.scope}:{}),
      ...(hash(data.doc)||segment(data.doc)?{doc:data.doc}:{}),...(hash(data.sha)?{sha:data.sha}:{}),...(hash(data.target_sha)?{target_sha:data.target_sha}:{}),...(hash(data.base_sha)?{base_sha:data.base_sha}:{}),
      ...(Number.isSafeInteger(data.epoch)?{epoch:data.epoch}:{}),...(segment(data.reader)?{reader:data.reader}:{})}
  }
  if(cmd==='guest-inspect'||cmd==='guest-read'){
    check(positionals.length===2 && v.profile===undefined,'请提供试读查询参数，不要附带登录会话。')
    return trial(cmd==='guest-read',originOf(v.origin),id,send)
  }
  if(cmd==='assist' || cmd==='share'){
    check(id && positionals.length===2,'请简述需要提炼的任务类型，不要填写原始会话或个人资料')
    const api=client({origin:originOf(v.origin),channel:v.channel,app:v.app,purpose:v.purpose},send)
    const taskId=randomUUID(),sessionId=randomUUID(),methods=selectMethods(id)
    return withAssist({taskId,sessionId,methods},api,borrowed=>({
      ...(visibility?{requested_visibility:visibility,uploaded:false}:{}),
      methods:methods.map(method=>({method,instructions:borrowed.read(taskId,sessionId,method)})),
      message:'请在当前任务内提炼所选片段，核对后用 pack 本地打包。不要把原始会话传给 OpenSkill。'
    }))
  }
  if(cmd==='pack'){
    check(positionals.length===2,'请指定脱敏后的整理稿')
    return exportDraft(id,v.root,v['base-file'],selecting?{
      file:v['examples-file']!,sha256:v['examples-digest']!,id:v['example-id']!,locale:v['example-locale']
    }:undefined)
  }
  if(['repo-get','repo-set','shared','shared-reuse','account','login','logout','mine','reuse','save','submit','withdraw',
    'data-restore','data-save','data-append','data-cancel','data-select','data-discard','data-submit','data-withdraw','data-reuse','data-mine'].includes(cmd)){
    const origin=originOf(v.origin)
    check(positionals.length<=2,'请核对操作参数')
    if(cmd==='login'){
      if(!process.stdin.isTTY || !process.stderr.isTTY || !process.stdout.isTTY){
        check(/^https:\/\/[a-z0-9.:[\]-]+$/.test(origin),'请核对登录服务域名')
        throw new AccountError('请打开 '+origin+'/login 查看是否已开放注册或登录。如未开放，请联系管理员，你仍可下载公开技能。已开放时，为避免验证码被记录，请在本人的个人终端进入 SkillPlus 目录，运行\n'+
          'node scripts/skillplus.ts login --origin '+origin+(v.datasets?' --datasets':'')+(v.admin?' --admin':'')+
          '\n在浏览器核对设备码和授权范围。完成后在本人终端按本次登录结果带 --profile 重试，或在同一可信 Agent 中选择本次个人会话再重试。请勿在对话中发送验证码、密码或令牌。')
      }
      return login(origin,send,text=>console.error(text),v.datasets,v.admin)
    }
    if(cmd==='logout')return logout(origin,v.profile)
    const account=await openSession(origin,send,v.profile,cmd.startsWith('data-'),v.owner,v.archive)
    if(cmd==='data-restore')return account.restoreData(v.reviewed)
    if(cmd==='account')return account.account()
    if(cmd==='shared')return account.shared(v.cursor)
    if(cmd==='shared-reuse')return account.sharedVersion(id)
    if(cmd==='repo-get')return account.repository(id)
    if(cmd==='repo-set'){
      check(positionals.length===2 && v['base-file'] && hash(v.reviewed),'请提供仓库版本编号、变更文件和确认摘要')
      const file=v['base-file']!
      const info=await lstat(file)
      check(info.isFile() && info.size<=65536,'请核对仓库变更文件')
      const bytes=await readFile(file)
      check(bytes.length<=65536 && sha(bytes)===v.reviewed,'请重新核对仓库变更文件的 SHA-256')
      const body=JSON.parse(bytes.toString('utf8'))
      check(body?.id===id && Number.isSafeInteger(body.revision),'请核对本次变更的目标仓库和基线')
      const {id:_,...change}=body
      return account.repository(id,change)
    }
    if(cmd==='mine')return account.mine(v.cursor)
    if(cmd==='reuse')return account.reuse(id)
    if(cmd==='submit')return account.submit(id,v.reviewed??'',{channel:v.channel,app:v.app,purpose:v.purpose})
    if(cmd==='withdraw')return account.withdraw(id)
    if(cmd==='data-submit')return account.submitData(id,v.reviewed??'')
    if(cmd==='data-withdraw')return account.withdrawData(id)
    if(cmd==='data-mine')return account.datasets(v.cursor)
    if(cmd==='data-reuse')return account.data(id)
    if(cmd==='data-select'||cmd==='data-discard')return account.manageAppend(id,v.reviewed??'',cmd==='data-select'?'select':'discard')
    const append=cmd==='data-append'||cmd==='data-cancel'
    if(!append)await account.allow(cmd==='save'?'library:write':'dataset:write')
    check(id && isAbsolute(id),'请指定已核对的私库草稿文件绝对路径')
    const file=await lstat(id)
    check(file.isFile() && file.size<=(append?32*1024*1024:cmd==='data-save'?2*1024*1024:256*1024),
      append?'增量文件上限为 32 MiB，请核对完整题目':
      cmd==='data-save'?'请使用不超过 2 MiB 的数据文件':'请使用不超过 256 KiB 的技能草稿文件')
    const bytes=await readFile(id)
    check(hash(v.reviewed) && v.reviewed===sha(bytes),'请核对拟上传草稿，并指定该文件的 SHA-256 摘要')
    const draft=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))
    if(append){
      const {append_to,...delta}=draft
      if(append_to)check((!v.base || v.base===append_to.id) && (!v['base-digest'] || v['base-digest']===append_to.source_digest),
        '原库回执与参数不一致，请重新核对')
      return account.appendData(v.base??append_to?.id??'',v['base-digest']??append_to?.source_digest??'',delta,cmd==='data-cancel')
    }
    check(!draft?.append_to,'增量只能使用 data-append 追加到原库')
    return cmd==='save'?account.save(draft):account.saveData(draft)
  }
  check(positionals.length<=2 && ['search','show','download','check','install','update','remove','list'].includes(cmd),
    '请选择 search、show、download、check、install、update、remove 或 list')
  if(cmd==='list'){
    check(!id,'列举本地技能不需要标识')
    return list((await directory(v.root)).base)
  }
  if(cmd!=='search')nameFor(id,!['show','download'].includes(cmd))
  if(cmd==='remove')return change(await directory(v.root),id,cmd)
  const scope={origin:originOf(v.origin),channel:v.channel,app:v.app,purpose:v.purpose}
  check([scope.channel,scope.app,scope.purpose].every(segment),'请核对渠道、应用和用途')
  const api=client(scope,send)
  if(cmd==='search')return api.search(id??'',v.limit,v.cursor)
  if(cmd==='show')return api.show(id)
  if(cmd==='download')return api.download(id)
  const root=await directory(v.root)
  if(cmd==='check'){
    const name=nameFor(id,true)
    const r=await local(join(root.base,name),name)
    check(r && r.skill_id===id,'请选择本工具已安装的技能')
    const m=await api.show(id)
    return {state:sameSource(r,scope,m)?'unchanged':'update_available',version:r.version,published:m.version}
  }
  check(hash(v.reviewed),'请先下载并核对来源和正文，再提供审核过的版本标识')
  const data=await api.download(id)
  check(v.reviewed===data.review_id,'版本或来源已变化，请重新下载并核对')
  return change(root,id,cmd,{scope,item:data.item,text:data.text})
}

if(process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{console.log(JSON.stringify(await run(process.argv.slice(2))))}
  catch(e){
    console.error(e instanceof Problem || e instanceof AccountError || e instanceof AssistError || e instanceof BundleError?e.message:'操作未完成，请核对命令、目录、网络和版本，若有临时目录请先检查原件')
    process.exitCode=1
  }
}

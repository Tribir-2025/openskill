import {createHash,randomBytes} from 'node:crypto'
import {containsSecret} from './privacy.ts'
import {bundles,mcp} from './bundles.ts'
import {digest} from './share.ts'
import {homedir} from 'node:os'
import {lstat,mkdir,mkdtemp,readFile,realpath,rename,rmdir,unlink,writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

export class AccountError extends Error {}
type Access={origin:string,access_token:string}
type Mine={id:string,scan:string,manifest_digest:string}
type Draft={manifest:Record<string,unknown>,archive:string}
type Profile={id:string,role:'guest'|'author'|'admin',permissions:string[]}
const sha=(s:string)=>createHash('sha256').update(s).digest('hex')
const fresh=()=>randomBytes(32).toString('base64url')
const hash=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s)
const label=(s:unknown)=>typeof s==='string' && s.length>0 && s.length<=512 && s.trim()===s && s.isWellFormed() && !/[\x00-\x1f\x7f]/.test(s)
const id=(s:string)=>/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s)
const archiveAuthor=(s:unknown)=>typeof s==='string' && s.length>=1 && s.length<=128 && s.trim()===s && s.isWellFormed() && /\p{L}/u.test(s) && !/[:@\p{Cc}\p{Cf}]/u.test(s) && !/^[a-f0-9]{64}$/i.test(s) && s.toLowerCase()!=='self'
function archiveProof(grant:string,row:Record<string,unknown>,author:unknown,count:unknown){
  if(hash(author))return !Object.hasOwn(row,'archive_proof')
  return archiveAuthor(author) && row.archive_proof===digest(['archive-author-v1',grant,row.database_id,row.data_version,author,row.source_digest,count])
}
function archiveSummary(row:Record<string,unknown>){
  return row && Object.keys(row).length===5 && typeof row.id==='string' && id(row.id) &&
    label(row.database_id) && label(row.data_version) && hash(row.source_digest) &&
    typeof row.scan==='string' && ['pending','checking','clean','infected','error'].includes(row.scan)
}
// 按服务端顺序保留每个题号的首条记录。完全重复的增量沿用基线，不生成新版本。
function archiveAppendDigest(data:{records:{uid:string}[]},delta:{uid:string}[],data_version:string){
  const records=new Map<string,{uid:string}>()
  for(const group of [data.records,delta]){
    for(const row of group){
      // 原件按托管时的题号规则核验，保留空白参与摘要计算。增量仍用新版本规则。
      const key=row?.uid
      check(group===delta?label(key):typeof key==='string' && key.isWellFormed() && key.length<=512 &&
        !key.includes('\0') && !!key.normalize('NFKC').replace(/[\s\u001c-\u001f\u0085\u200b-\u200d\ufeff]/gu,''),
        '请核对历史库及增量的题号')
      const prior=records.get(row.uid)
      if(prior)check(group===delta && digest(prior)===digest(row),'原库题号重复或增量内容冲突，请核对原件')
      else records.set(row.uid,row)
    }
  }
  check(records.size<=65536,'合并后的记录数量超过 65536 条，请核对内容')
  return records.size===data.records.length?null:digest({...data,data_version,records:[...records.values()]})
}
function check(value:unknown,message='请检查 OpenSkill 的服务地址、授权和网络'):asserts value {
  if(!value)throw new AccountError(message)
}
function url(value:string) {
  const parsed=new URL(value)
  check(parsed.protocol==='https:'&&!parsed.username&&!parsed.password&&!parsed.search&&!parsed.hash)
  return parsed
}
const unavailable='请联系管理员确认本站是否已开通注册和登录。你仍可下载公开技能。'
const appLogin='若登录页提供受信应用入口，可用该应用账号授权登录，无需另行注册 OpenSkill。已有本站账号请先登录原账号，在账号页关联其他登录方式。'
export function guide(origin:string,datasets=false) {
  const action=datasets?'登录 OpenSkill 并授权数据库':'登录 OpenSkill'
  check(url(origin).origin===origin)
  return '请注册或登录 OpenSkill 后再试。\n登录网址 '+origin+'/login\n'
    +'1. '+appLogin+'也可用本站账号登录或注册。如未开放，请联系管理员，你仍可下载公开技能。\n'
    +'2. 返回 Agent，发送“'+action+'”，在浏览器核对设备码和授权范围。\n'
    +'3. 选择本次个人会话，或在本人终端带 --profile 重新发起刚才的操作。请勿在对话中发送验证码、密码或令牌。'
}
async function json(send:typeof fetch,path:string,options:RequestInit={},limit=512*1024) {
  const response=await send(path,{...options,redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(12000)})
  const chunks:Buffer[]=[]
  let size=0
  if(response.body)for await(const part of response.body){
    size+=part.length
    check(size<=limit)
    chunks.push(Buffer.from(part))
  }
  let data
  try {data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))}
  catch {check(false,'未收到有效回复，请核对服务地址')}
  check(data && typeof data==='object' && !Array.isArray(data))
  return {status:response.status,data}
}

// 每个宿主用户各建一个实例，未登录时不使用共享缓存，也不向公开目录附送身份。
export function session(origin:string,send:typeof fetch=fetch,credentials?:Access,owner?:string,archive?:string) {
  return createSession(origin,send,credentials,false,owner,archive)
}

function createSession(origin:string,send:typeof fetch,credentials:Access|undefined,personal:boolean,owner?:string,archive?:string) {
  check(url(origin).origin===origin)
  check(archive===undefined || (hash(archive) && credentials && owner===undefined),'请单独指定历史库批准编号及管理员会话')
  check(owner===undefined || (/^[a-f0-9]{64}$/.test(owner) && credentials),'请核对作者标识及个人会话')
  if(credentials)check(credentials.origin===origin && typeof credentials.access_token==='string' &&
    /^[a-zA-Z0-9._~+/-]+=*$/.test(credentials.access_token) && credentials.access_token.length<=8185,
    '登录凭据与当前服务不一致，请在正确的服务上重新登录')
  let guest=credentials||personal?undefined:fresh()
  function signedIn(datasets=false) {check(credentials,guide(origin,datasets))}
  const datasetHelp='若要授权数据库，请向 Agent 发送“登录 OpenSkill 并授权数据库”，或在个人终端使用 login --datasets，随后用新会话的 --profile 重试。'
  async function request(path:string,body?:object,datasets=path.startsWith('/me/dataset')){
    const originalPath=path
    if(archive && path!=='/account'){
      const target=path.split('?')[0]
      const recover=path==='/recover'
      const append=/^\/me\/datasets\/[a-f0-9-]+\/append$/.test(target)
      const action=(body as {action?:string})?.action
      check(recover || (append ? typeof action==='string' && ['part','status','commit','cancel'].includes(action)
        : !body && /^\/me\/datasets(?:\/[a-f0-9-]+)?$/.test(target)),'历史库仅支持核对恢复、读取、追加和取消本人增量')
      const current=await allow('authoring:delegate')
      const write=append || (recover && Object.hasOwn(body!,'reviewed'))
      check(current.role==='admin' && current.permissions.includes('dataset:read') &&
        (!write || current.permissions.includes('dataset:write')),'请核对管理员代办和历史库读写权限')
      path='/admin/archives/'+archive+(recover?path:path.slice(3))
    }else if(owner && path.startsWith('/me/')){
      const target=path.split('?')[0]
      const append=/^\/me\/datasets\/[a-f0-9-]+\/append$/.test(target)
      check(append ? ['part','status','commit','cancel'].includes(String((body as {action?:string})?.action))
        : /^\/me\/(datasets|skills)$/.test(target) || (!body && /^\/me\/(datasets|skills)\/[a-f0-9-]+$/.test(target)),
        '代办仅支持私库读取、保存和增量追加')
      const current=await allow('authoring:delegate')
      check(current.role==='admin' && current.id!==owner,'请核对代办权限及目标作者')
      const resource=path.startsWith('/me/datasets')?'dataset':'library'
      const required=resource+(body?':write':':read')
      check(current.permissions.includes(required),'请核对本次授权范围 '+required)
      path='/admin/owners/'+owner+path.slice(3)
    }
    const trial=path==='/trials/inspect'||path==='/trials/read'
    if(trial)check(personal&&!credentials,'请在个人终端使用游客试读命令，不要附带登录会话。')
    else if(path!=='/account')signedIn(datasets)
    if(body)check(!containsSecret(body),'请先移除凭据再上传')
    if(!credentials&&!guest)guest=await storedGuest(origin)
    const authorization=credentials?'Bearer '+credentials.access_token:'Guest '+guest
    // 整卷读回另含审核历史。其他接口保持原响应上限。
    const fullDataset=!body && originalPath.startsWith('/me/datasets/') && id(originalPath.slice('/me/datasets/'.length))
    const {data,status}=await json(send,origin+'/v1'+path,{method:body?'POST':'GET',headers:{authorization,
      ...(archive && originalPath==='/recover'?{'openskill-archive-receipt':'archive-author-v1'}:{}),
      ...(body?{'content-type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})},fullDataset?33*1024*1024:undefined)
    if(fullDataset && status===200){
      const {dataset,...metadata}=data
      check(Buffer.byteLength(JSON.stringify(metadata))<=256*1024 &&
        Buffer.byteLength(JSON.stringify(dataset??null))<=32*1024*1024,'数据集或审核信息超出限制')
    }
    if(archive && originalPath==='/recover' && status===409 && data.message==='请升级 SkillPlus 后重新预览原署名历史库，未执行恢复')
      throw new AccountError('请升级 SkillPlus 并核对回执格式后重新预览原署名历史库，勿重复写入。')
    if(archive && [403,404,409].includes(status))
      throw new AccountError('请核对历史库批准范围、原件和基线版本。若授权或原件有变化，请停止写入并重新核对。')
    if(owner && body && originalPath.startsWith('/me/datasets') && status===409)
      throw new AccountError('请核对目标作者、库号、托管原件和私库版本。追加时还需核对分片和题号，确认一致后用原操作重试。')
    if(path.endsWith('/append') && status===409)throw new AccountError('基线版本、分片或题号冲突。请核对当前版本与原增量，必要时取消原操作。')
    if(path.endsWith('/append') && status===413)throw new AccountError('合并后最多 65536 条，结构化题库上限 32 MiB，普通数据上限 256 KiB。')
    if(trial && status===403){
      if(data.code!=='guest_trial_expired')throw new AccountError('请核对当前公开技能、数据库及试读范围。')
      const reason='本库的 7 天游客试用已到期，游客不能继续读取或付款。'
      if(data.login_url!==origin+'/login')throw new AccountError(reason+unavailable)
      throw new AccountError(reason+'\n请注册或登录 OpenSkill。登录网址 '+origin+'/login\n'+
        '1. '+appLogin+'第三方账号与已有本站账号不会自动合并。也可直接用本站账号登录或注册。\n'+
        '2. 返回原应用重新授权，联系作者。如需购买，核对数据库和最新价格，由本人确认是否购买。请勿在对话中发送验证码、密码或令牌。')
    }
    if(trial && (status===404 || status===409))
      throw new AccountError('请刷新公开技能版本，核对试读范围和原查询参数。')
    if(status===401 && (owner || archive))throw new AccountError('请在本人终端重新使用 login --admin 完成多因素验证，题库操作需加 --datasets。')
    if(status===401)throw new AccountError(data.login_url===origin+'/login'?guide(origin,datasets):unavailable)
    if(status===403 && !body && originalPath.startsWith('/me/datasets'))
      throw new AccountError('请核对当前会话的 dataset:read 权限。'+datasetHelp)
    if(status===403)throw new AccountError('请核对当前作者、技能归属和本次操作的授权范围')
    if(status===404)throw new AccountError('请从当前账号的私库选择已有版本')
    if(status===413 && originalPath==='/me/datasets')throw new AccountError('请核对数据大小，整卷结构化题目上限 2 MiB，其他数据上限 256 KiB。')
    if(status===409)throw new AccountError('请核对版本、扫描结果和审核进度，再用原操作重试')
    check(status===200)
    check(!containsSecret(data) && (!guest || !JSON.stringify(data).includes(guest)),'回复可能含有凭据，已停止展示。请联系管理员核对该记录。')
    return data
  }
  async function account(datasets=false):Promise<Profile> {
    const user=await request('/account',undefined,datasets)
    check((guest?user.role==='guest':user.role==='author'||user.role==='admin') && /^[a-f0-9]{64}$/.test(user.id) &&
      Array.isArray(user.permissions) && user.permissions.every((s:unknown)=>typeof s==='string'))
    if(guest)check(user.id===sha(JSON.stringify(['openskill:guest:v1',guest])))
    return {id:user.id,role:user.role,permissions:user.permissions}
  }
  async function allow(scope:string){
    const datasets=scope.startsWith('dataset:')
    signedIn(datasets)
    const current=await account(datasets)
    check(current.permissions.includes(scope),'请重新授权 SkillPlus，缺少 '+scope+' 权限。'+(datasets?datasetHelp:''))
    return current
  }
  async function readData(key:string,expected?:{digest:string,delta:Record<string,unknown>}){
    signedIn(true)
    check(typeof key==='string' && id(key),'请核对数据集编号')
    const row=await request('/me/datasets/'+key)
    if(archive){
      const mismatch='历史库原件与版本回执不一致，请重新核对'
      check(row.id===key,mismatch)
      const hasDataset=Object.hasOwn(row,'dataset')
      if(hasDataset){
        const original=row.dataset
        check(label(row.database_id) && label(row.data_version) && original &&
          row.database_id===original.database_id && row.data_version===original.data_version &&
          Array.isArray(original.records) && row.source_digest===digest(original) &&
          archiveProof(archive,row,original.author,original.records.length),mismatch)
      }else check(archiveSummary(row),mismatch)
      if(expected){
        const {delta}=expected
        check(row.source_digest===expected.digest && delta.database_id===row.database_id &&
          label(delta.data_version) && delta.data_version!==row.data_version && (!hasDataset || delta.author===row.dataset.author),
          '请核对历史库原作者、基线版本、来源摘要和增量版本')
      }
      if(!hasDataset)throw new AccountError('历史库原件暂不可取，请用 data-mine 核对扫描状态，勿重复写入。')
    }
    return row
  }
  return {
    account,allow,data:(key:string)=>readData(key),
    context(){
      check(owner===undefined && archive===undefined,'代办不支持个人上下文')
      signedIn(true)
      return bundles(mcp(origin+'/mcp',credentials!.access_token,send))
    },
    async restoreData(reviewed?:string){
      check(archive && (reviewed===undefined || hash(reviewed)),'请核对历史库批准编号和预览摘要')
      const result=await request('/recover',reviewed===undefined?{}:{reviewed})
      const {database_id,data_version,author,source_digest,review_digest,record_count,saved}=result
      check(label(database_id) && label(data_version) && hash(source_digest) &&
        Number.isSafeInteger(record_count) && record_count>0 && archiveProof(archive,result,author,record_count) &&
        review_digest===(hash(author)?digest(['recover-archive-v1',archive,source_digest]):
          digest(['recover-receipts-v1',archive,result.archive_proof])) &&
        Object.keys(result).length===(reviewed===undefined?6:7)+(hash(author)?0:1),
        '请核对历史库恢复预览回执')
      if(reviewed!==undefined)check(review_digest===reviewed && archiveSummary(saved) &&
        saved.database_id===database_id && saved.data_version===data_version && saved.source_digest===source_digest,
        '恢复结果与核对的原件不一致，请停止并复核')
      return result
    },
    async share(key:string,manifest_digest:string,visibility:'private'|'public',scope:{channel:string,app:string,purpose:string},member?:string,preview=false){
      check(id(key) && /^[a-f0-9]{64}$/.test(manifest_digest) && ['private','public'].includes(visibility) &&
        (member===undefined||visibility==='private'&&/^[a-f0-9]{64}$/.test(member)),'请核对分享目标和范围')
      await allow('library:write')
      if(visibility==='public')await allow('publication:submit')
      const result=await request('/me/skills/'+key+(preview?'/share-preview':'/share'),{manifest_digest,visibility,...(visibility==='public'?scope:{member})})
      if(preview){
        check(result.status==='preview' && result.id===key && result.manifest_digest===manifest_digest &&
          result.requested_visibility===visibility && ['private','public'].includes(result.current_visibility) &&
          (visibility==='public'?['pending','submit']:['invite','private']).includes(result.effect) &&
          [result.revision,result.versions,result.member_count,result.datasets].every(n=>Number.isSafeInteger(n)&&n>=0) &&
          Array.isArray(result.warnings),'请核对分享预检回执')
        return result
      }
      check(visibility==='private'?result.id===key && result.visibility==='private' && Number.isSafeInteger(result.member_count):
        result.status==='pending' && result.requested_visibility==='public' && id(result.id) && /^[0-9a-f]{64}$/.test(result.review_digest),
        '请核对分享回执')
      return result
    },
    async repository(key:string,change?:Record<string,unknown>){
      signedIn()
      check(id(key),'请核对仓库内本人的技能版本编号')
      if(change)await allow('data' in change?'dataset:write':'library:write')
      const result=await request('/me/repositories/'+key,change)
      check(typeof result.skill_id==='string' && Number.isSafeInteger(result.revision) &&
        ['private','public'].includes(result.visibility)&&Array.isArray(result.members)&&Array.isArray(result.data),
        '请核对仓库设置回执')
      return result
    },
    async shared(after?:string){
      signedIn()
      check(!after||id(after),'请使用团队目录返回的游标')
      return request('/me/shared-skills'+(after?'?after='+after:''))
    },
    async sharedVersion(key:string){
      signedIn()
      check(id(key),'请核对团队共享的版本编号')
      const result=await request('/me/shared-skills/'+key)
      check(result.id===key && typeof result.archive==='string' && sha(result.archive)===result.manifest?.package_digest,
        '团队共享的版本摘要不符')
      return result
    },
    trial(read:boolean,input:object){
      // 将查询冻结为仅含公开标识的普通对象。直接调用客户端也不能附送正文或私有路径。
      const allowed=['app','channel','purpose','skill_id','version','package_digest','manifest_digest','database_id']
      if(read)allowed.push('scope','operation','uid','cursor','limit','format')
      const query=Object.fromEntries(Object.entries(input))
      const path=/(?:^|[\s"'“‘(<【\[,;=]|\p{Script=Han})(?:file:\/|[a-z]:[\\/]|~[\\/]|\\\\[^\\\s]+\\|\/(?:home|users|root|tmp|private|mnt|var)\/)/iu
      check(!read || (typeof query.operation==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(query.operation)),
        '请用不超过 64 位的字母、数字、下划线或短横线作为试读操作号。')
      check(Object.entries(query).every(([field,v])=>allowed.includes(field) && (field==='limit'
        ? Number.isSafeInteger(v) && v>0 && v<=50
        : typeof v==='string' && v.length>0 && v.length<=512 && v.trim()===v && v.isWellFormed() &&
          !/[\x00-\x1f\x7f]/.test(v) && !path.test(v))) && !containsSecret(query),
        '仅可发送试读标识和分页参数，请移除正文、凭据和个人路径。')
      return request(read?'/trials/read':'/trials/inspect',query)
    },
    async manageAppend(key:string,reviewed:string,action:'select'|'discard'){
      const user=await allow('dataset:write')
      check(user.permissions.includes('dataset:read') && id(key) && /^[a-f0-9]{64}$/.test(reviewed),
        '请核对原私有版本编号和本次操作摘要')
      return request('/me/datasets/'+key+'/append',action==='select'?{action,base_digest:reviewed}:{action,operation:reviewed})
    },
    async appendData(base:string,base_digest:string,delta:unknown,cancel=false){
      const input=(archive?structuredClone(delta):delta) as Record<string,unknown>
      const user=await allow('dataset:write')
      check(user.permissions.includes('dataset:read') && id(base) && /^[a-f0-9]{64}$/.test(base_digest),
        '请核对数据库读写权限、原私有版本编号和来源摘要')
      check(input && Object.keys(input).length===4 && (archive?(hash(input.author)||archiveAuthor(input.author)):input.author===(owner??user.id)) &&
        typeof input.database_id==='string' && typeof input.data_version==='string' &&
        Array.isArray(input.records) && input.records.length>0 && !containsSecret(input),
        '请核对增量文件的作者、库名、版本和内容')
      const original=archive?await readData(base,{digest:base_digest,delta:input}):undefined
      const chunks:unknown[][]=[]
      let bytes=0
      for(const record of input.records){
        const size=Buffer.byteLength(JSON.stringify(record))+1
        check(size<=192*1024,'单条记录超过 192 KiB，请核对内容，不要拆开完整题目')
        if(!chunks.length || bytes+size>192*1024){chunks.push([]);bytes=0}
        chunks.at(-1)!.push(record)
        bytes+=size
      }
      check(chunks.length<=192 && Buffer.byteLength(JSON.stringify(input))<=32*1024*1024,
        '增量过大，请分次追加到同一数据库')
      const path='/me/datasets/'+base+'/append'
      const meta={database_id:input.database_id,data_version:input.data_version,base_digest,
        delta_digest:digest(input.records),parts:chunks.length}
      if(cancel)return request(path,{...meta,action:'cancel'})
      const merged=original?archiveAppendDigest(original.dataset,input.records,input.data_version):null
      const status=await request(path,{...meta,action:'status'})
      const result=(saved:Record<string,unknown>)=>{
        if(original){
          check(archiveSummary(saved) && saved.database_id===input.database_id && (merged
            ? saved.id!==base && saved.data_version===input.data_version && saved.source_digest===merged
            : saved.id===base && saved.data_version===original.data_version && saved.source_digest===base_digest),
            '历史库追加回执与原件及增量不一致，请停止并复核')
          return saved
        }
        check(saved && saved.database_id===input.database_id &&
          (saved.data_version===input.data_version || saved.id===base && saved.source_digest===base_digest) &&
          typeof saved.id==='string' && id(saved.id) && typeof saved.source_digest==='string' &&
          /^[0-9a-f]{64}$/.test(saved.source_digest),'请核对返回的数据库、版本及摘要')
        return saved
      }
      if(status.saved)return result(status.saved)
      // 已提交操作可重放回执，头版本前移后不能继续上传旧增量。
      if(original)check(original.head_id===base || original.head_id===null,'历史库基线已变化，请重新核对原件')
      check(Array.isArray(status.received) && status.received.every((n:number)=>Number.isInteger(n)&&n>=0&&n<chunks.length))
      for(const [index,records] of chunks.entries()){
        if(status.received.includes(index))continue
        const ack=await request(path,{...meta,action:'part',index,records})
        if(ack.saved)return result(ack.saved)
        check(ack.received===index,'分片回执不匹配，请使用原参数重试')
      }
      return result((await request(path,{...meta,action:'commit'})).saved)
    },
    async saveData(data:unknown){
      const user=await allow('dataset:write')
      check(data && typeof data==='object' && (data as {author:string}).author===(owner??user.id),
        '请先核对当前登录账号和数据作者。')
      return request('/me/datasets',data)
    },
    async datasets(after?:string){
      signedIn(true)
      check(!after || id(after),'请使用数据集返回的下一页标识')
      const page=await request('/me/datasets'+(after?'?after='+after:''))
      if(archive)check(Object.keys(page).length===2 && Array.isArray(page.items) &&
        page.items.every((row:Record<string,unknown>)=>archiveSummary(row) && row.database_id===page.items[0].database_id) &&
        (page.next===null || typeof page.next==='string' && id(page.next)),'请核对历史库范围及版本列表')
      return page
    },
    async submitData(key:string,source_digest:string){
      await allow('dataset:submit')
      check(id(key)&&/^[a-f0-9]{64}$/.test(source_digest),'请核对数据集和来源摘要')
      return request('/me/datasets/'+key+'/submit',{source_digest})
    },
    async withdrawData(key:string){
      await allow('dataset:submit')
      check(id(key),'请核对数据集审核编号')
      return request('/me/dataset-reviews/'+key+'/withdraw',{})
    },
    async mine(after?:string):Promise<{items:Mine[],next:string|null}> {
      signedIn()
      check(!after||id(after),'请使用私库返回的下一页标识')
      return request('/me/skills'+(after?'?after='+after:''))
    },
    async reuse(key:string):Promise<Mine&Draft> {
      signedIn()
      check(id(key),'请核对私库版本编号')
      const item=await request('/me/skills/'+key)
      if(item.scan && item.scan!=='clean' && !item.archive)
        throw new AccountError('文件暂不可取回，请在个人库核对扫描状态。')
      check(item.id===key && typeof item.archive==='string' && Buffer.byteLength(item.archive)<=8192 &&
        sha(item.archive)===item.manifest?.package_digest,'取回的版本摘要不符，请重试')
      return item
    },
    async save(data:Draft):Promise<Mine> {
      await allow('library:write')
      check(typeof data.archive==='string' && Buffer.byteLength(data.archive)<=8192 &&
        sha(data.archive)===data.manifest?.package_digest,'正文有变化，请重新打包')
      return request('/me/skills',{archive:data.archive,manifest:data.manifest})
    },
    async submit(key:string,manifest_digest:string,scope:{channel:string,app:string,purpose:string}){
      await allow('publication:submit')
      check(id(key) && /^[a-f0-9]{64}$/.test(manifest_digest),'请核对拟提审的私库版本和清单摘要')
      return request('/me/skills/'+key+'/submit',{manifest_digest,channel:scope.channel,app:scope.app,purpose:scope.purpose})
    },
    async withdraw(key:string) {
      await allow('publication:submit')
      check(id(key),'请核对待审核编号')
      return request('/me/reviews/'+key+'/withdraw',{})
    }
  }
}

export async function deviceLogin(origin:string,send:typeof fetch,display:(text:string)=>void,
  wait:(ms:number)=>Promise<void>=sleep,datasets=false,admin=false):Promise<Access> {
  check(url(origin).origin===origin)
  const settings=await json(send,origin+'/v1/account/login')
  check(settings.status!==503,unavailable)
  const {issuer,client_id}=settings.data
  check(settings.status===200 && settings.data.login_url===origin+'/login' && typeof issuer==='string' && url(issuer).href===issuer &&
    typeof client_id==='string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(client_id),'请管理员核对登录服务与设备授权配置')
  const post=(endpoint:string,params:Record<string,string>)=>json(send,issuer+'/protocol/openid-connect/'+endpoint,
    {method:'POST',body:new URLSearchParams({client_id,...params})})
  const scope='library:read library:write'+(admin?' authoring:delegate':' publication:submit')+
    (datasets?' dataset:read dataset:write'+(admin?'':' dataset:submit'):'')
  const result=await post('auth/device',{scope})
  if(result.status!==200 || Object.hasOwn(result.data,'error')){
    const {error}=result.data
    if(error==='invalid_scope')throw new AccountError('未取得设备码。请联系管理员核对 SkillPlus 本次申请的授权范围。')
    if(error==='invalid_client' || error==='unauthorized_client')
      throw new AccountError('未取得设备码。请联系管理员核对 SkillPlus 客户端配置并确认已开启设备授权。')
    if(result.status===429 || result.status>=500 || error==='temporarily_unavailable' || error==='slow_down')
      throw new AccountError('暂未取得设备码，请稍后重试登录。')
    throw new AccountError('未取得设备码。请联系管理员核对 SkillPlus 设备授权配置。')
  }
  const {user_code,verification_uri,device_code,expires_in,interval=5}=result.data
  check(typeof verification_uri==='string' && URL.canParse(verification_uri) &&
    url(verification_uri).origin===url(issuer).origin && typeof user_code==='string' &&
    /^[a-zA-Z0-9-]{4,32}$/.test(user_code) && typeof device_code==='string' && device_code.length>0 &&
    Number.isSafeInteger(interval) && interval>0 && Number.isSafeInteger(expires_in) && expires_in>0,
    '设备授权地址或登录信息异常，请联系管理员核对设备授权配置。')
  display('请打开 '+verification_uri+' 。'+(admin?'请使用管理员账号登录。':appLogin)+'仅为你发起的登录输入 '+user_code+
    ' ，核对 SkillPlus 的技能'+(datasets?'和数据库':'')+
    (admin?'私库代办读写权限，完成多因素验证后授权。':'私库读写和提审权限后授权。')+'完成后返回 Agent。')
  const until=Date.now()+Math.min(900,expires_in)*1000
  let delay=interval*1000
  while(Date.now()+delay<until){
    await wait(delay)
    if(Date.now()>=until)break
    const {status,data}=await post('token',{grant_type:'urn:ietf:params:oauth:grant-type:device_code',device_code})
    if(status===400 && data.error==='authorization_pending')continue
    if(status===400 && data.error==='slow_down'){delay+=5000;continue}
    if(status===400 && data.error==='access_denied')throw new AccountError('已取消授权，没有上传内容。')
    check(status===200 && data.token_type==='Bearer' && typeof data.access_token==='string' &&
      Number.isSafeInteger(data.expires_in) && data.expires_in>0 && data.expires_in<=900,
      '设备授权未完成，请重新发起 SkillPlus 登录。')
    return {origin,access_token:data.access_token}
  }
  throw new AccountError('验证码已过期，请重新发起 SkillPlus 登录。')
}


async function privateDirectory(path:string){
  const dir=await lstat(path)
  check(dir.isDirectory() && !dir.isSymbolicLink() && (process.platform==='win32' ||
    (dir.uid===process.getuid?.() && !(dir.mode & 0o077))),'请使用仅当前用户可访问的 SkillPlus 目录')
  return path
}
async function personalRoot(create:boolean){
  const root=join(await realpath(homedir()),'.skillplus')
  if(create)await mkdir(root,{mode:0o700,recursive:true})
  return privateDirectory(root)
}
async function privateFile(path:string){
  const item=await lstat(path)
  check(item.isFile() && item.nlink===1 && item.size<16384 && (process.platform==='win32' ||
    (item.uid===process.getuid?.() && !(item.mode & 0o077))),'请检查个人登录文件权限')
  return path
}

// 个人命令按服务源隔离游客。先完成私有目录内的写入，再原子发布整个非空目录。
// 并发首建只采用胜出者，损坏、链接、无权限均不可当成新用户。
async function storedGuest(origin:string){
  try {
    const root=await personalRoot(true)
    const slot=join(root,'guest-'+sha(origin))
    try {await lstat(slot)}
    catch(e){
      if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e
      const staging=await mkdtemp(join(root,'.pending-'))
      const path=join(staging,'identity.json'),key=fresh()
      try {
        await writeFile(path,JSON.stringify({origin,key,checksum:sha(JSON.stringify([origin,key]))}),
          {flag:'wx',mode:0o600})
        await rename(staging,slot)
      }catch(e){
        await unlink(path).catch(()=>{})
        await rmdir(staging).catch(()=>{})
        if(!['EEXIST','ENOTEMPTY','EPERM','EACCES'].includes((e as NodeJS.ErrnoException).code??''))throw e
      }
    }
    const path=await privateFile(join(await privateDirectory(slot),'identity.json'))
    const value=JSON.parse(await readFile(path,'utf8'))
    check(value?.origin===origin && typeof value.key==='string' && /^[\w-]{43}$/.test(value.key) &&
      Buffer.from(value.key,'base64url').toString('base64url')===value.key &&
      value.checksum===sha(JSON.stringify([origin,value.key])))
    return value.key as string
  }catch{
    throw new AccountError('无法读取本人的游客身份，请检查个人目录权限或恢复原游客文件。')
  }
}

// 仅保存短期访问令牌。每次登录使用独立引用，命令行不携带口令或令牌。
async function file(origin:string,profile:string,create=false){
  check(/^[0-9a-f]{32}$/.test(profile),'请用登录时返回的个人会话编号')
  const path=join(await personalRoot(create),sha(origin)+'-'+profile+'.json')
  return create?path:privateFile(path)
}
export async function login(origin:string,send:typeof fetch,display:(text:string)=>void,datasets=false,admin=false){
  const access=await deviceLogin(origin,send,display,sleep,datasets,admin)
  const user=await session(origin,send,access).account(datasets)
  if(admin)check(user.role==='admin' && user.permissions.includes('authoring:delegate'),'需要管理员委托授权')
  const profile=randomBytes(16).toString('hex')
  await writeFile(await file(origin,profile,true),JSON.stringify(access),{flag:'wx',mode:0o600})
  return {...user,profile,message:'已登录。下一条私库命令使用 --profile '+profile+' ，请重新发起原操作。'}
}
export async function openSession(origin:string,send:typeof fetch,profile?:string,datasets=false,owner?:string,archive?:string){
  if(archive!==undefined)check(hash(archive) && profile && owner===undefined,'请单独指定历史库批准编号及管理员会话')
  if(owner!==undefined)check(/^[a-f0-9]{64}$/.test(owner) && profile,'请核对作者标识及个人会话')
  if(profile===undefined)return createSession(origin,send,undefined,true)
  try{
    const access=JSON.parse(await readFile(await file(origin,profile),'utf8'))
    check(access && typeof access==='object')
    return createSession(origin,send,access,false,owner,archive)
  }
  catch {throw new AccountError(guide(origin,datasets))}
}
export async function logout(origin:string,profile?:string){
  check(profile,'请明确指定本次登录的个人会话编号')
  await unlink(await file(origin,profile))
  return {message:'已清除本地授权。需要立即撤销服务端授权时请进入账号页。'}
}

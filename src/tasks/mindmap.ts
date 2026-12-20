import https from 'node:https'
import type {service} from '../service.ts'
import {reference,validDigest,type TaskResult} from './delivery.ts'
import {runTask,type ToolPort} from './worker.ts'

const target={skill_id:'official.mindmap-generator',capability:'mindmap-generator'}
type Job=Parameters<ToolPort['inspect']>[0]
type Response=Record<string,unknown>|null
const uncertain=()=>Error('暂未核实脑图处理结果，请按原任务号重查')

function decode(raw:Buffer):Response {
  const text=new TextDecoder('utf-8',{fatal:true}).decode(raw)
  const value=JSON.parse(text)
  if (value===null) return null
  // 协议只有一层字符串字段。剔除字符串后，每个键必须只对应一个分隔符，拒绝重名覆盖。
  if (typeof value!=='object' || Array.isArray(value) ||
      text.replace(/"(?:[^"\\]|\\.)*"/g,'').split(':').length!==Object.keys(value).length+1)
    throw uncertain()
  return value
}

function progress(value:Response):Awaited<ReturnType<ToolPort['inspect']>> {
  if (!value) throw uncertain()
  const {state,result_ref}=value
  const count=Object.keys(value).length
  if (count===1 && (state==='absent'||state==='running'||state==='failed')) return {state}
  if (count===2 && state==='ready' && typeof result_ref==='string' && reference(result_ref)) return {state,result_ref}
  throw uncertain()
}

export function mindmapPort({origin,ca}:{origin:string,ca?:string},key:string|undefined):ToolPort {
  const base=new URL(origin)
  if (base.protocol!=='https:' || base.origin!==origin || !key || !/^[A-Za-z0-9._~+/-]+=*$/.test(key) ||
      key.length<32 || key.length>1024) throw Error('请核对宿主 HTTPS 地址和专用执行密钥')
  const authorization='Bearer '+key
  async function post(action:'inspect'|'start'|'verify',job:Job,signal:AbortSignal,ref?:string) {
    // 只投递三种固定请求，不转发凭据、租约或材料，不跟随任何重定向。
    const {task_id,request_digest,skill_id,version,capability,deadline}=job
    if (skill_id!==target.skill_id || capability!==target.capability || !reference(task_id) ||
        !validDigest(request_digest) || !Number.isSafeInteger(deadline) || deadline<=0 ||
        typeof version!=='string' || !/^[A-Za-z0-9][A-Za-z0-9_.+-]{0,127}$/.test(version) ||
        (action!=='inspect' && !reference(ref!))) throw uncertain()
    const body={task_id,request_digest,skill_id,version,capability,deadline,
      input_ref:action==='start'?ref:undefined,result_ref:action==='verify'?ref:undefined}
    const url=new URL('/api/v1/internal/openskill/mindmap/'+action,base)
    try {
      const bytes=await new Promise<Buffer>((resolve,reject)=>{
        const request=https.request(url,{
          method:'POST',ca,agent:false,rejectUnauthorized:true,maxHeaderSize:8192,joinDuplicateHeaders:true,
          headers:{authorization,'content-type':'application/json',accept:'application/json'},
          signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])
        },response=>{
          const stop=()=>{response.destroy();reject(uncertain())}
          response.on('error',reject)
          if (response.statusCode!==200 || response.headers['content-encoding'] ||
              !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(response.headers['content-type']??'')) {
            stop()
            return
          }
          const chunks:Buffer[]=[]
          let size=0
          response.on('data',(part:Buffer)=>{
            size+=part.length
            if (size>4096) stop()
            else chunks.push(part)
          })
          response.on('end',()=>response.complete ? resolve(Buffer.concat(chunks)) : stop())
        })
        request.on('error',reject)
        request.end(JSON.stringify(body))
      })
      return decode(bytes)
    } catch {throw uncertain()}
  }
  return {
    async inspect(job,signal) {return progress(await post('inspect',job,signal))},
    async start(job,signal) {
      const result=progress(await post('start',job,signal,job.input_ref))
      if (result.state==='absent') throw uncertain()
      return result
    },
    async verify(job,ref,signal):Promise<TaskResult|null> {
      const proof=await post('verify',job,signal,ref)
      if (proof===null) return null
      const {task_id,request_digest,result_ref,artifact_digest,source_digest}=proof
      if (Object.keys(proof).length!==5 || task_id!==job.task_id || request_digest!==job.request_digest ||
          result_ref!==ref || typeof artifact_digest!=='string' || typeof source_digest!=='string' ||
          !validDigest(artifact_digest) || !validDigest(source_digest)) throw uncertain()
      return {task_id,request_digest,result_ref,artifact_digest,source_digest}
    }
  }
}

export function runMindmapTask(api:ReturnType<typeof service>,host:string,port:ToolPort,task_id?:string) {
  if (!host?.trim() || host.trim()!==host) throw Error('请指定签发任务票据的应用宿主')
  return runTask(api,{...target,host,task_id},port)
}

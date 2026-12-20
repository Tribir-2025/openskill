import type {service} from '../service.ts'
import {reference, type TaskFilter, type TaskResult} from './delivery.ts'

type Job = Readonly<{
  task_id:string, request_digest:string, skill_id:string, version:string, capability:string, deadline:number
}>
type Progress = {state:'running'} | {state:'failed'} | {state:'ready',result_ref:string}
export type ToolPort = {
  inspect(job:Job,signal:AbortSignal): Promise<Progress | {state:'absent'}>
  start(job:Job & {input_ref:string},signal:AbortSignal): Promise<Progress>
  verify(job:Job,result_ref:string,signal:AbortSignal): Promise<TaskResult | null>
}

// 每次调度只处理一个任务。外部服务按任务号幂等，核对请求摘要及输入授权。
// 断流或状态不明时保留原号，下轮先核对，不让数据库事务跨越外部调用。
export async function runTask(api:ReturnType<typeof service>,target:TaskFilter,port:ToolPort) {
  const lease=await api.claimTask(target)
  if (!lease) return null
  const {task_id,request_digest,skill_id,version,capability,deadline}=lease
  const job=Object.freeze({task_id,request_digest,skill_id,version,capability,deadline})

  const external=async <T>(expiresAt:number,call:(signal:AbortSignal)=>Promise<T>)=>{
    const controller=new AbortController()
    let timer:ReturnType<typeof setTimeout>|undefined
    try {
      const remaining=Math.min(deadline,expiresAt)-api.taskNow()
      const timeout=Error('外部调用超时，请按原任务号核对')
      if (remaining<=0) throw timeout
      // 保留一半余量给核对和交回尝试。即使外部服务忽略中止信号，也要退出等待。
      const wait=Math.min(10_000,Math.max(1,Math.floor(remaining/2)))
      const limit=new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>{
          reject(timeout)
          controller.abort(timeout)
        },wait)
      })
      const response=Promise.resolve().then(()=>call(controller.signal))
      return await Promise.race([limit,response])
    } catch (error) {
      await api.deferTask(lease)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
  let progress=await external(lease.expires_at,signal=>port.inspect(job,signal))
  if (progress.state==='absent') {
    const renewed=await api.renewTask(lease)
    progress=await external(renewed.expires_at,signal=>port.start({...job,input_ref:lease.input_ref},signal))
  }
  if (progress.state==='running') return api.deferTask(lease)
  if (progress.state==='failed') return api.failTask(lease)
  if (progress.state!=='ready') throw Error('请按原任务号核对执行状态')
  const ref=progress.result_ref
  if (!reference(ref)) return api.failTask(lease)
  const renewed=await api.renewTask(lease)
  // 受信服务须独立读取并核对归属、来源和完整性。仅明确无效返回空，暂时无法核实则抛错。
  const proof=await external(renewed.expires_at,signal=>port.verify(job,ref,signal))
  if (!proof || proof.result_ref!==ref) return api.failTask(lease)
  return api.finishTask(lease,proof)
}

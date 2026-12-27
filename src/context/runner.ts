import {Worker} from 'node:worker_threads'
import {once} from 'node:events'
import {BundleError,check,hash,tools,type Bundle,type Row} from '../../.agents/skills/skillplus/scripts/bundles.ts'

export type ReadHook=((tool:string,signal:AbortSignal,runId:string)=>Promise<void>) & {
  timeoutMs?:(tool:string)=>number|undefined
}
export type Trace={tool:string,args:string,result:string,ms:number,status:string}
export const runner='decision/2'
export const timeout=30000
export async function run(prompt:string,input:Row,allow:string[],deadline:number,trace:Trace[],
  reload:()=>Promise<Bundle>,beforeRead:ReadHook|undefined,runId:string){
  // Reserve time inside the lease for terminating the worker and confirming delivery.
  const stopAt=deadline-Math.min(50,Math.ceil((deadline-Date.now())/10))
  check(Date.now()<stopAt,'timeout')
  const worker=new Worker(new URL('./decision.ts',import.meta.url),{
    workerData:{prompt,input},env:{},execArgv:[],resourceLimits:{maxOldGenerationSizeMb:32,stackSizeMb:2}
  })
  const controller=new AbortController()
  const {signal}=controller
  let timer:ReturnType<typeof setTimeout>
  const limit=new Promise<never>((_,reject)=>{
    timer=setTimeout(()=>{
      const error=new BundleError('timeout')
      controller.abort(error)
      reject(error)
    },Math.max(0,stopAt-Date.now()))
  })
  const pending=()=>{check(!signal.aborted && Date.now()<stopAt,'timeout')}
  try{
    for(;;){
      const [message]=await Promise.race([once(worker,'message',{signal}),limit])
      pending()
      if(message.output){
        check(trace.length===2 || (trace.length===0 && message.output.decision==='invalid'),'tool_error')
        if(!trace.length)trace.push({tool:'validate',args:hash(input),result:hash('invalid'),status:'rejected',ms:0})
        return message.output
      }
      const {tool,args}=message
      check(tool===tools[trace.length] && allow.includes(tool),'tool_denied')
      const start=performance.now()
      const event={tool,args:hash(args),result:'',ms:0,status:'error'}
      trace.push(event)
      let toolTimer:ReturnType<typeof setTimeout>|undefined
      try{
        // A read may have a shorter budget. It starts on entry and never extends the lease.
        const ms=beforeRead?.timeoutMs?.(tool)
        const budget=ms===undefined?limit:new Promise<never>((_,reject)=>{
          toolTimer=setTimeout(()=>{
            const error=new BundleError('timeout')
            controller.abort(error)
            reject(error)
          },ms)
        })
        if(beforeRead)await Promise.race([beforeRead(tool,signal,runId),limit,budget])
        pending()
        const bundle=await Promise.race([reload(),limit,budget])
        pending()
        const {document,snapshot}=bundle.manifest
        const response=tool==='document.read'?{ref:document,rule:bundle.document}:
          {ref:snapshot,row:bundle.snapshot.rows.find(row=>bundle.snapshot.keys.every(k=>row[k]===args[k]))??null}
        event.result=hash(response)
        event.status='row' in response && response.row===null?'empty':'ok'
        worker.postMessage(response)
      }finally{
        clearTimeout(toolTimer)
        if(signal.aborted)event.status='cancelled'
        event.ms=performance.now()-start
      }
    }
  }catch(error){
    if(signal.aborted)throw signal.reason
    throw error
  }finally{
    clearTimeout(timer!)
    controller.abort()
    await worker.terminate()
  }
}

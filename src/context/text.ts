import {spawn} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {fileURLToPath} from 'node:url'
import {BundleError,check,hash,plainText,rawDigest,textFormat,textTools,
  type Bundle,type Row} from '../../.agents/skills/skillplus/scripts/bundles.ts'
import type {Trace} from './runner.ts'

export type TextRequest={
  instruction:string,goal:string,question:string,input:Row,source:Bundle['manifest'],
  material:{document:Bundle['document'],snapshot:Bundle['snapshot']},references:object[]
}
import type {Action,Profile,Usage,parameters,Observe} from './model.ts'
export type PlannerInput={instruction:string,goal:string,question:string,input:Row,document:Bundle['document'],keys:string[]}
export type TextHost={
  model?:Profile
  plan?:(request:PlannerInput,signal:AbortSignal,observe?:Observe)=>Promise<{action:Action,usage?:Usage,parameters?:ReturnType<typeof parameters>}>
  id:string
  complete(request:TextRequest,signal:AbortSignal,observe?:Observe):Promise<string|{text:string,usage?:Usage,parameters?:ReturnType<typeof parameters>}>
}
export const textInput=(bundle:Bundle,question:string,input:Row):TextRequest=>({
  instruction:bundle.prompt,goal:bundle.manifest.goal,question,input,source:bundle.manifest,
  material:{document:bundle.document,snapshot:bundle.snapshot},
  references:[bundle.manifest.document,bundle.manifest.snapshot]
})

// The entry point comes from trusted service configuration, never from an upload.
// One JSON document in, one JSON result out. Node 26 denies networking by default.
export function isolatedHost(entry:URL):TextHost{
  const path=fileURLToPath(entry)
  const digest=rawDigest(readFileSync(path,'utf8'))
  return {id:'node-'+digest,async complete(request,signal){
    check(Number(process.versions.node.split('.')[0])>=26 && rawDigest(readFileSync(path,'utf8'))===digest,'host_unavailable')
    signal.throwIfAborted()
    return new Promise<string>((resolve,reject)=>{
      const child=spawn(process.execPath,['--permission','--allow-fs-read='+path,path],{
        windowsHide:true,env:{},stdio:['pipe','pipe','ignore'],signal,killSignal:'SIGKILL'
      })
      let size=0
      const output:Buffer[]=[]
      const fail=()=>reject(new BundleError('host_error'))
      child.once('error',fail)
      child.stdin.on('error',fail)
      child.stdout.on('data',chunk=>{
        size+=chunk.length
        if(size>262144){child.kill('SIGKILL');fail()}
        else output.push(chunk)
      })
      child.once('close',code=>{
        if(code!==0)return fail()
        try{
          const reply=JSON.parse(Buffer.concat(output).toString('utf8'))
          if(reply.unsupported===true)return reject(new BundleError('host_unsupported'))
          if(!plainText(reply.text))return fail()
          resolve(reply.text)
        }catch{fail()}
      })
      child.stdin.end(JSON.stringify(request))
    })
  }}
}

export function planning(b:Bundle,question:string,input:Row):PlannerInput{
  return {instruction:b.prompt,goal:b.manifest.goal,question,input,document:b.document,keys:b.snapshot.keys}
}
export function selectRows(b:Bundle,action:Action,input:Row){
  check(action==='match'||action==='all','invalid_action')
  const {keys,rows}=b.snapshot
  check(action==='all'||keys.every(k=>Object.hasOwn(input,k)),'missing_key')
  const where=action==='all'?{}:Object.fromEntries(keys.map(k=>[k,input[k]]))
  return {where,content:{keys,rows:action==='all'?rows:rows.filter(r=>keys.every(k=>r[k]===input[k]))}}
}
export function selectedInput(b:Bundle,question:string,input:Row,action:Action){
  const {where,content}=selectRows(b,action,input)
  const request=textInput(b,question,input)
  request.material.snapshot=content
  request.references=[b.manifest.document,{...b.manifest.snapshot,where,rows:hash(content.rows)}]
  return request
}

export async function runText(host:TextHost|undefined,question:string,input:Row,deadline:number,
  trace:Trace[],reload:()=>Promise<Bundle>,cancel?:AbortSignal){
  check(host,'host_unavailable')
  const controller=new AbortController()
  const signal=cancel?AbortSignal.any([cancel,controller.signal]):controller.signal
  const timer=setTimeout(()=>controller.abort(new BundleError('timeout')),Math.max(0,deadline-Date.now()))
  const limit=new Promise<never>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
  const live=()=>{signal.throwIfAborted();check(Date.now()<deadline,'timeout')}
  const load=async()=>{
    live()
    const b=await Promise.race([reload(),limit])
    live()
    check(b.manifest.format===textFormat,'wrong_version')
    return b
  }
  const observe=(e:Trace):Observe=>phase=>{
    if(!e.timeline)e.timeline=[]
    e.timeline.push({phase,at:Date.now()})
  }
  async function step<T>(tool:string,args:object,invoke:(event:Trace)=>Promise<T>){
    live()
    const start=performance.now()
    const event:Trace={tool,args:hash(args),result:'',ms:0,status:'error'}
    trace.push(event)
    try{
      const result=await Promise.race([invoke(event),limit])
      live()
      event.result=hash(result)
      event.status='ok'
      return result
    }finally{
      if(signal.aborted)event.status='cancelled'
      event.ms=performance.now()-start
    }
  }
  try{
    const b=await load()
    await step(textTools[0],{},async()=>({ref:b.manifest.document,content:b.document}))
    let action:Action|undefined
    if(host.model){
      const p=planning(await load(),question,input)
      action=await step('model.plan',p,async event=>{
        check(host.plan,'host_unavailable')
        const result=await host.plan(structuredClone(p),signal,observe(event))
        live()
        event.usage=result.usage
        event.parameters=result.parameters
        check(result.parameters?.stop!=='length','model_truncated')
        check(['match','all','refuse'].includes(result.action),'invalid_action')
        event.action=result.action
        return result.action
      })
      check(action!=='refuse','model_refused')
    }
    const fresh=await load()
    const selection=action?selectRows(fresh,action,input):{where:{},content:fresh.snapshot}
    await step(textTools[1],selection.where,async()=>({ref:fresh.manifest.snapshot,content:selection.content}))
    const pkg=await load()
    const request=action?selectedInput(pkg,question,input,action):textInput(pkg,question,input)
    const text=await step('host.complete',request,async event=>{
      const result=await host.complete(structuredClone(request),signal,observe(event))
      live()
      if(typeof result==='string')return result
      event.usage=result.usage
      event.parameters=result.parameters
      check(result.parameters?.stop!=='length','model_truncated')
      return result.text
    })
    check(plainText(text),'host_error')
    check(!host.model || text.trim().toUpperCase()!=='REFUSE','model_refused')
    return {text,references:request.references}
  }finally{clearTimeout(timer)}
}

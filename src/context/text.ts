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
export type TextHost={
  id:string
  complete(request:TextRequest,signal:AbortSignal):Promise<string>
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

export async function runText(host:TextHost|undefined,question:string,input:Row,deadline:number,
  trace:Trace[],reload:()=>Promise<Bundle>){
  check(host,'host_unavailable')
  const controller=new AbortController()
  const {signal}=controller
  const abort=()=>controller.abort(new BundleError('timeout'))
  const timer=setTimeout(abort,Math.max(0,deadline-Date.now()))
  const limit=new Promise<never>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
  const live=()=>check(!signal.aborted && Date.now()<deadline,'timeout')
  async function step<T>(tool:string,args:object,invoke:()=>Promise<T>){
    live()
    const start=performance.now()
    const event={tool,args:hash(args),result:'',ms:0,status:'error'}
    trace.push(event)
    try{
      const result=await Promise.race([invoke(),limit])
      live()
      event.result=hash(result)
      event.status='ok'
      return result
    }finally{event.ms=performance.now()-start}
  }
  try{
    for(const tool of textTools){
      await step(tool,{},async()=>{
        const b=await reload()
        check(b.manifest.format===textFormat,'wrong_version')
        return tool===textTools[0]?{ref:b.manifest.document,content:b.document}:
          {ref:b.manifest.snapshot,content:b.snapshot}
      })
    }
    const request=textInput(await Promise.race([reload(),limit]),question,input)
    const text=await step('host.complete',request,()=>host.complete(structuredClone(request),signal))
    check(plainText(text),'host_error')
    return {text,references:request.references}
  }finally{clearTimeout(timer)}
}

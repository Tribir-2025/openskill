// Synthetic service/host load. Never attach this module to an existing database.
import {readFileSync,writeSync} from 'node:fs'
import {availableParallelism,cpus,freemem,totalmem} from 'node:os'
import {sandbox} from './context.ts'
import {prepare} from './model.ts'
import {localModel} from '../src/context/model.ts'
import {bundles,hash,mcp,textTools} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {database} from '../test/database.ts'
import type {Options} from '../src/context/operations.ts'
import type {TextHost} from '../src/context/text.ts'
import pg from 'pg'

export function stores(){
  const {PGHOST,PGDATABASE,OPENSKILL_TEST_ROLE_PREFIX:prefix,OPENSKILL_TEST_SCHEMA:schema}=process.env
  if(!schema){
    // SQLite's empty filename creates a private temporary database that can
    // spill pages to disk. Keep all receipts until the last client closes.
    const shared=database('')
    return [shared,shared]
  }
  if(!PGHOST?.startsWith('/')||PGDATABASE!=='openskill_test'||!/^fixture_[a-f0-9]{16}$/.test(prefix??'')||
    !/^openskill_[a-f0-9]{20}$/.test(schema))throw Error('disposable database required')
  return [0,1].map(()=>({...database(),pool:new pg.Pool({host:PGHOST,user:prefix+'_api',database:PGDATABASE,
    max:4,ssl:false,options:'-c search_path='+schema,lock_timeout:4000,statement_timeout:8000})}))
}

export async function twin(host:TextHost,options:Options){
  const [a,b]=stores()
  const first=await sandbox(undefined,host,undefined,options,a)
  try{
    const second=await sandbox(undefined,host,undefined,options,b)
    return {nodes:[first,second],async close(){await first.close();await second.close()}}
  }catch(e){await first.close();throw e}
}

type Resources={processCPU:number,machineCPU:number,free:number,rss:number}
export function protection(){
  let hot=0,duration=0,stop=false
  return (values:Resources,interval:number)=>{
    const triggers=(Object.keys(values) as (keyof Resources)[]).filter(k=>
      k==='free'?values[k]<0.15:k==='rss'?values[k]>=0.85*3*2**30:values[k]>=0.85)
    hot=triggers.length?hot+1:0
    duration=hot?duration+interval:0
    if(hot>=15)stop=true
    return {triggers,hot,duration,stop}
  }
}

async function campaign(){
  const [kind='service',file,seconds='60',rounds='2',profile='all']=process.argv.slice(2)
  if(!['service','model'].includes(kind)||!(Number(seconds)>0&&Number(rounds)>0))throw Error('invalid load')
  const real=kind==='model'
  const host=real?await localModel(JSON.parse(readFileSync(file,'utf8'))):
    {id:'protocol-only',async complete(request:any){return hash(request)}}
  const {nodes,close}=await twin(host,{limits:{maxOperations:1000000,maxWriteBytes:1e9,budget:1e9,maxConcurrent:2,globalConcurrent:4}})
  try{
    const clients=[]
    for(const subject of ['author','other']){
      const pins=[]
      for(const padding of [0,real?175:1600])pins.push(await prepare(nodes[0],subject,padding))
      const api=nodes.map(n=>bundles(mcp(n.endpoint,subject)))
      clients.push({api,pins})
    }
    const guard=protection()
    let stop=false,stoppedAt=0
    async function stage(path:string,n:number,ms:number,round:number){
      if(stop)throw Error('resource limit')
      let total=0
      const start=performance.now(),cpu=process.cpuUsage(),rows:any[]=[]
      const machine=()=>cpus().reduce(([total,idle],c)=>[total+Object.values(c.times).reduce((a,b)=>a+b,0),idle+c.times.idle],[0,0])
      let last=start,prev=cpu,initial=machine()
      const sample=setInterval(()=>{
        const now=performance.now(),usage=process.cpuUsage(prev)
        const busy=(usage.user+usage.system)/(1000*(now-last)*availableParallelism())
        const next=machine()
        const load=1-(next[1]-initial[1])/Math.max(1,next[0]-initial[0])
        const values={processCPU:busy,machineCPU:load,free:freemem()/totalmem(),rss:process.memoryUsage().rss}
        const state=guard(values,now-last)
        if(state.stop&&!stop){stop=true;stoppedAt=now}
        // One small synchronous line per second, even with a slow log consumer.
        writeSync(1,JSON.stringify({sample:Date.now(),path,n,round,...values,...state})+'\n')
        initial=next
        prev=process.cpuUsage();last=now
      },1000)
      try{
        await Promise.all(Array.from({length:n},async(_,i)=>{
          do{
            const k=total++,light=path==='solo'||path==='mixed'&&k%10===4
            const large=Math.floor(k/10)%10===k%10
            const {api,pins}=clients[Number(light)]
            const version=path==='mixed'?(k+Math.floor(k/10))%2:Number(path!=='original')
            const begin=performance.now()
            let error='',elapsedMs=0,toolsMs=0,charged=0,admissionMs=0
            try{
              const r=await api[k%2].execute(pins[Number(large)][version],{title:'Maps'},textTools)
              error=r.error??''
              admissionMs=r.admissionMs
              elapsedMs=r.elapsedMs
              toolsMs=r.trace.reduce((total:number,e:any)=>total+e.ms,0)
              charged=r.charged
            }catch(e){error=(e as Error).message}
            rows.push({group:[light?'light':'heavy',large?'large':'small',version].join('-'),ms:performance.now()-begin,error,elapsedMs,toolsMs,charged,admissionMs})
          }while(!stop && performance.now()<start+ms)
        }))
      }finally{
        clearInterval(sample)
        if(stop)console.log(JSON.stringify({drained:Date.now(),drainMs:performance.now()-stoppedAt}))
      }
      const duration=performance.now()-start,usage=process.cpuUsage(cpu)
      for(const [group,values] of Object.entries(Object.groupBy(rows,r=>r.group))){
        const complete=values!.filter(x=>!x.error).sort((a,b)=>a.ms-b.ms)
        const errors=Object.fromEntries(Object.entries(Object.groupBy(values!.filter(x=>x.error),r=>r.error))
          .map(([name,list])=>[name,list!.length]))
        console.log(JSON.stringify({kind,path,round,n,group,total:values!.length,completed:complete.length,errors,
          admissionMs:complete.reduce((s,x)=>s+x.admissionMs,0),serverMs:complete.reduce((s,x)=>s+x.elapsedMs,0),toolsMs:complete.reduce((s,x)=>s+x.toolsMs,0),
          charged:values!.reduce((s,x)=>s+x.charged,0),p95:complete[Math.ceil(complete.length*.95)-1]?.ms??null,duration,throughput:complete.length*1000/duration,
          cpuMs:(usage.user+usage.system)/1000,rss:process.memoryUsage().rss,stop}))
      }
    }
    await stage('mixed',1,Math.min(30,Number(seconds))*1000,0)
    for(const path of profile==='all'?['original','direct','solo','mixed']:[profile]){
      for(let round=1;round<=Number(rounds);round++){
        for(const n of path==='solo'?[1]:[1,2,4,8]){
          await stage(path,n,Number(seconds)*1000,round)
        }
        await stage(path,1,1000,-round)
      }
    }
  }finally{
    await close()
    console.log(JSON.stringify({closed:Date.now(),free:freemem()/totalmem(),rss:process.memoryUsage().rss}))
  }
}
if(import.meta.main)await campaign()

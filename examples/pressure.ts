// Synthetic end-to-end admission accounting. The output contains opaque attempt hashes, no payloads.
import {randomUUID} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {cpus,freemem,totalmem} from 'node:os'
import assert from 'node:assert/strict'
import {setTimeout as wait} from 'node:timers/promises'
import {hash,textTools} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {localModel} from '../src/context/model.ts'
import {transaction} from '../src/db.ts'
import {principal} from './context.ts'
import {prepare} from './model.ts'
import {twin} from './load.ts'

const [file,mode='continuous',duration='60']=process.argv.slice(2)
assert.ok(['continuous','paced','burst'].includes(mode) && Number(duration)>0)
const model=await localModel(JSON.parse(readFileSync(file,'utf8')))
const {nodes,close}=await twin(model,{limits:{maxOperations:1000000,maxWriteBytes:1e9,budget:1e9,maxConcurrent:2,globalConcurrent:4}})
const samples=new Map<string,{stage:string,start:number,end:number,status:string}>()
const tenant=hash(['tenant','a'])
let stop=false,hot=0
const consumption=()=>cpus().reduce(([total,idle],c)=>[total+Object.values(c.times).reduce((s,x)=>s+x,0),idle+c.times.idle],[0,0])
let previous=consumption()
const monitor=setInterval(()=>{
  const current=consumption()
  const busy=1-(current[1]-previous[1])/Math.max(1,current[0]-previous[0])
  previous=current
  hot=busy>=0.85||freemem()/totalmem()<0.15||process.memoryUsage().rss>0.85*3*2**30?hot+1:0
  if(hot>=15)stop=true
},1000)
try{
  const pins=[(await prepare(nodes[0]))[0],(await prepare(nodes[0],'author',175))[0]]
  async function step(stage:string,k:number){
    const large=Math.floor(k/10)%10===k%10
    const operation=randomUUID(),id=hash([tenant,principal('author'),operation])
    assert.ok(!samples.has(id))
    const row={stage,start:Date.now(),end:0,status:''}
    samples.set(id,row)
    try{
      const result=await nodes[k%2].api.execute(pins[Number(large)],{title:'Maps'},textTools,{operation})
      row.status=result.error??'done'
    }catch(e){
      row.status=(e as Error).message==='overloaded'?'overloaded':'unconfirmed'
    }
    row.end=Date.now()
  }
  const warm=Date.now()
  let k=0
  do{await step('warm',k++)}while(!stop&&Date.now()-warm<30000)
  const start=Date.now()
  let n=0
  await Promise.all(Array.from({length:4},async(_,i)=>{
    if(mode==='paced')await wait(i*250)
    while(!stop&&Date.now()-start<Number(duration)*1000){
      const begin=Date.now()
      await step('load',n++)
      if(mode==='burst')break
      if(mode==='paced')await wait(Math.max(0,1000-(Date.now()-begin)))
    }
  }))
  const drained=Date.now()
  if(!stop)await step('recovery',1)
  const ended=Date.now()
  const [meter,events]=await transaction(nodes[0].pool,async db=>Promise.all([
    db.query("SELECT * FROM context_meter WHERE category='execution'"),
    db.query("SELECT id,kind,payload FROM context_event WHERE kind IN ('result','rejection')")
  ]))
  const admitted=new Map(meter.rows.map(r=>[r.id,r]))
  const records=new Map(),rejections=new Map()
  for(const r of events.rows){
    const data=JSON.parse(String(r.payload))
    if(r.kind==='result')records.set(r.id,data)
    else rejections.set(data.operation,data)
  }
  let completed=0,active=0,refused=0,accepted=0,unknown=0,mismatch=0,charged=0
  for(const [id,sample] of samples){
    const job=admitted.get(id),rec=records.get(job?.run_id),denial=rejections.get(id)
    const status=rec?.error??(rec?.output?'done':denial?.code??'unknown')
    if(sample.stage==='load'){
      if(job){
        accepted++
        if(!job.finished||!rec)active++
        if(status==='done')completed++
        charged+=Number(job.units)
      }else if(denial?.code==='overloaded')refused++
      else unknown++
      if(status!==sample.status||job&&Number(job.units)!==rec?.charged||job&&denial)mismatch++
    }
    console.log(JSON.stringify({id,...sample,server:status,deniedAt:denial?.at,received:job?.started,
      admittedAt:rec?rec.started+rec.admissionMs:undefined,reserved:job?.reserved,deadline:job?.deadline,
      phases:rec?.trace.map((e:any)=>({tool:e.tool,status:e.status,ms:e.ms,usage:e.usage,timeline:e.timeline})),
      terminal:job?.state,releasedAt:job?.finished,charged:job?.units}))
  }
  const recovered=[...samples.values()].find(s=>s.stage==='recovery')
  console.log(JSON.stringify({mode,stop,requests:n,rps:1000*n/(drained-start),accepted,completed,refused,unknown,
    acceptedCompletion:accepted?completed/accepted:null,rejectionRate:n?refused/n:null,active,mismatch,charged,
    recovery:recovered?.status,recoveryMs:ended-drained}))
  assert.equal(active+mismatch+unknown,0)
  assert.equal(accepted+refused,n)
  assert.ok(!stop&&completed>0&&recovered?.status==='done'&&ended-drained<=60000)
}finally{clearInterval(monitor);await close()}

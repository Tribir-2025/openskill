import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {transaction,type Pool} from '../src/db.ts'
import {limits,metrics,price,recover,reserve,scope,settle,type Options} from '../src/context/operations.ts'
import {hash} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {prepare} from './model.ts'
import {readFileSync} from 'node:fs'
import {localModel} from '../src/context/model.ts'
import {textTools} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {stores,twin} from './load.ts'

// Run against two independent runtime pools. No application data or preloaded ledger is required.
export async function contend(pools:Pool[],rounds=3){
  const alerts:string[]=[]
  for(let round=0;round<rounds;round++){
    for(const limit of ['budget','write','operations','tenant','global']){
      const tenant=randomUUID()
      const opts:Options={tenants:{a:tenant,b:tenant},alert:event=>alerts.push(event.code),
        limits:{windowMs:60000,maxOperations:limit==='operations'?10:100,maxWriteBytes:1048576,
          budget:1000,maxConcurrent:limit==='global'?10:2,globalConcurrent:4,inputRate:1,outputRate:1}}
      const l=limits(opts)
      const actors=['a','b'].map(id=>scope({id,client:'web',role:'author',permissions:[],expires:Date.now()+60000},opts))
      const start=Date.now()
      const claim=(i:number,amount=1)=>transaction(pools[i%2],db=>reserve(db,actors[i%2],opts,{
        operation:String(i),category:limit,fingerprint:hash([i,amount]),started:start,deadline:start+30000,
        units:limit==='budget'?amount:0,bytes:limit==='write'?amount:0,done:limit==='operations'||limit==='write'}))
      const count=limit==='operations'?9:limit==='global'?3:1
      const accepted=[]
      for(let j=0;j<count;j++)accepted.push(await claim(j,limit==='write'?1048575:limit==='budget'?999:1))
      const results=await Promise.allSettled(Array.from({length:20},(_,i)=>claim(i+10)))
      const ok=results.filter(v=>v.status==='fulfilled')
      const failures=results.filter(v=>v.status==='rejected')
      const code=({budget:'budget_exceeded',operations:'quota_exceeded',write:'write_limit'} as Record<string,string>)[limit]??'overloaded'
      assert.equal(ok.length,1)
      assert.equal(failures.length,19)
      assert.ok(failures.every(v=>v.reason.message===code))
      const winner=ok[0].value
      const replay=await claim(10+results.findIndex(v=>v.status==='fulfilled'))
      assert.equal(replay.previous?.id,winner.id)
      const m=await transaction(pools[0],db=>metrics(db,actors[0].tenant,start,l))
      assert.equal(m.operations,count+1)
      if(limit==='budget'){
        assert.equal(m.units,1000)
        const crossing=await transaction(pools[1],db=>metrics(db,actors[0].tenant,start+l.windowMs,l))
        assert.equal(crossing.units,1000)
      }
      if(limit==='write')assert.equal(m.bytes,1048576)
      if(m.active){
        for(const item of [...accepted,winner])await transaction(pools[0],db=>settle(db,item.id,Date.now(),'done'))
        await assert.rejects(transaction(pools[1],db=>settle(db,winner.id,Date.now(),'done')),/settled/)
      }
      console.log(JSON.stringify({round,limit,winners:ok.length,denied:failures.length,code,...m}))
    }
  }
  assert.ok(alerts.includes('budget_warning')&&alerts.includes('budget_exhausted'))
  assert.throws(()=>price(limits({}),1,1),/unknown_price/)
}

export async function interrupt(file?:string){
  const entered=Promise.withResolvers<void>()
  const model=file?await localModel(JSON.parse(readFileSync(file,'utf8'))):{
    id:'protocol',model:{modelSha256:hash('protocol'),executableSha256:hash('test'),contextSize:2048,maxTokens:64,threads:2,seed:1},
    async plan(_:unknown,signal:AbortSignal){
      entered.resolve()
      return new Promise<never>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))
    },
    async complete(){throw Error('unexpected completion')}
  }
  const {nodes:[a,b],close}=await twin(model,{limits:{budget:8}})
  try{
    const [privatePin,direct]=await prepare(a)
    const operation=randomUUID(),input={title:'Maps'}
    const first=a.api.execute(privatePin,input,textTools,{operation})
    if(file){
      // Detect admission from the peer, without assuming a fixed model startup time.
      const until=Date.now()+30000
      while(!(await b.call('bundle.metrics',{})).active){
        if(Date.now()>=until)throw Error('missing admission')
        await new Promise(resolve=>setTimeout(resolve,25))
      }
    }else await entered.promise
    await assert.rejects(b.api.execute(direct,input,textTools),/budget_exceeded/)
    await b.call('bundle.cancel',{operation})
    const terminal=await first
    assert.equal(terminal.error,'cancelled')
    const replay=await b.api.execute(privatePin,input,textTools,{operation})
    assert.equal(replay.runId,terminal.runId)
    const metrics=await b.call('bundle.metrics',{})
    assert.equal(metrics.active,0)
    assert.equal(metrics.units,8)
    console.log(JSON.stringify({host:file?'model':'protocol',cancelled:true,charged:terminal.charged,
      trace:terminal.trace.map((x:any)=>[x.tool,x.status]),...metrics}))
  }finally{await close()}
}

if(import.meta.main){
  await interrupt(process.argv[2])
  const pair=stores()
  try{
    await contend(pair.map(s=>s.pool))
    console.log(JSON.stringify({expired:await recover(pair[0].pool)}))
  }finally{
    for(const s of new Set(pair)){
      if('end' in s.pool)await s.pool.end()
      s.sqlite.close()
    }
  }
}

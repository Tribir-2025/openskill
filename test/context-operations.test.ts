import assert from 'node:assert/strict'
import {test} from 'node:test'
import {sandbox,principal,seed} from '../examples/context.ts'
import {BundleError,mcp,textTools,tools,hash,type Call} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {executePlan,score} from '../src/context/evaluate.ts'

const request={course:'art',seats:4}
const cases=[{caseId:'item',question:'Read the selected material',input:request}]

test('缺证和超时均占计划分母，逐因对账且不能人工改写无证得分',async t=>{
  const env=await sandbox()
  t.after(()=>env.close())
  const {first,second}=await seed(env)
  const run=await executePlan(env.call,{pins:[first.pin,second.pin],cases,attempts:1,allow:tools,timeoutMs:1})
  const r=await score(env.call,run.plan,[{},run.attempts[1]],{item:{decision:'deny'}})
  assert.deepEqual(r.versions.map(x=>x.unexecuted),[1,1])
  assert.deepEqual(r.versions.map(x=>x.reasons),[{missing_evidence:1},{timeout:1}])
  assert.equal(r.versions[0].executedAccuracy,null)
  assert.equal(r.versions[1].correct,0)
})

test('可信模型执行读源、计划、精确取行和生成，禁用额外工具',async t=>{
  const host=fixture()
  const env=await sandbox(undefined,host)
  t.after(()=>env.close())
  const {target}=await seed(env)
  const {pin}=await env.api.publish({...target,version:'text',prompt:'Return selected rows.'})
  const r=await env.api.execute(pin,request,textTools)
  assert.deepEqual(r.trace.map((e:any)=>e.tool),['document.read','model.plan','snapshot.read','host.complete'])
  assert.equal(JSON.parse(r.output.text).length,1)
  assert.equal(r.model.modelSha256,host.model.modelSha256)
  await assert.rejects(env.api.execute(pin,request,[...textTools,'write']),/tool_denied/)
})

function fixture(){
  return {id:'fixture',model:{modelSha256:hash('fixture'),contextSize:1024,maxTokens:32,seed:1,threads:1},
    async plan(){return {action:'match' as const}},
    async complete(r:any){return JSON.stringify(r.material.snapshot.rows)}}
}

test('按操作幂等并限制并发与预算，拒绝不启动工具',async t=>{
  const env=await sandbox(undefined,fixture(),undefined,{limits:{maxConcurrent:1,budget:1}})
  t.after(()=>env.close())
  const {target}=await seed(env)
  const {pin}=await env.api.publish({...target,version:'text',prompt:'Read rows.'})
  await assert.rejects(env.api.execute(pin,request,textTools,{operation:'expensive'}),/budget_exceeded/)
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM context_lease').get()!.n,0)
})

test('检索按授权和版本隔离，同义概念提升召回，索引可重建',async t=>{
  const env=await sandbox()
  t.after(()=>env.close())
  const source={kind:'document',id:'guide',version:'a'}
  await env.call('source.put',{...source,content:{travel:'Take the bus.',other:'Walk.'},concepts:[['bus','coach']]})
  const query={...source,query:'coach'}
  assert.deepEqual((await env.call('source.search',{...query,mode:'keyword'})).items,[])
  const r=await env.call('source.search',query)
  assert.deepEqual(r.items.map((x:any)=>x.section),['travel'])
  await env.call('source.rebuild',source)
  assert.deepEqual(await env.call('source.search',query),r)
  await assert.rejects(mcp(env.endpoint,'other')('source.search',{...query,owner:principal('author')}),/access_denied/)
})

import {bundles} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {parameters} from '../src/context/model.ts'
import {database} from './database.ts'
import {isolate,monitor,recover} from '../src/context/operations.ts'

test('请求、自报及可确认参数分列，种子缺报或不匹配不得猜测',()=>{
  const model={...fixture().model,executableSha256:hash('runner')}
  assert.equal(parameters(model,'','unknown').confirmed.seed,null)
  const values=parameters(model,'sampler seed: 4294967295 n_threads = 1','length')
  assert.equal(values.requested.seed,1)
  assert.equal(values.reported.seed,4294967295)
  assert.equal(values.confirmed.seed,null)
  assert.equal(values.confirmed.threads,1)
})

test('投影同时限制整包、旧版本、热缓存、全表、匹配及索引，跨租户同名不串读',async t=>{
  const host=fixture()
  let action:'all'|'match'|'refuse'='all'
  const env=await sandbox(undefined,{...host,async plan(){return {action}}})
  t.after(()=>env.close())
  const {target}=await seed(env)
  const member=principal('colleague'),owner=principal('author')
  const reader=mcp(env.endpoint,'colleague'),api=bundles(reader)
  const table={kind:'snapshot',...target.snapshot}
  const grant=(version:string,rights=['read','bulk'])=>env.call('source.manage',{...table,version,member,rights,action:'grant'})
  async function share(version:string){
    const {pin}=await env.api.publish({...target,version,snapshot:{...target.snapshot,version},prompt:'Read rows.'})
    await env.call('bundle.manage',{pin,member,rights:['search','download','run','report'],action:'grant'})
    return pin
  }
  await env.call('source.manage',{kind:'document',...target.document,member,rights:['read'],action:'grant'})
  await grant('a')
  const raw=await share('a')
  await api.download(raw)
  const projection={...table,version:'slice',base:'a',member,rows:[{course:'art'}],fields:['course','capacity']}
  await env.call('source.project',projection)
  await grant('slice',['read'])
  const pin=await share('slice')
  await assert.rejects(api.download(pin),/access_denied/)
  await grant('slice')
  await grant('a')
  await assert.rejects(api.execute(raw,request,textTools),/access_denied/)
  await assert.rejects(api.download(raw),/access_denied/)
  await assert.rejects(reader('source.get',{...table,owner}),/access_denied/)
  await assert.rejects(reader('source.search',{...table,owner,query:'music'}),/access_denied/)
  for(action of ['all','match'] as const){
    const result=await api.execute(pin,request,textTools)
    assert.deepEqual(JSON.parse(result.output.text),[{course:'art',capacity:20}])
    assert.deepEqual((await api.download(pin)).snapshot.rows,[{course:'art',capacity:20}])
  }
  assert.deepEqual(JSON.parse((await api.execute(pin,{course:'music'},textTools)).output.text),[])
  action='refuse'
  const denied=await api.execute(pin,request,textTools)
  assert.equal(denied.error,'model_refused')
  assert.deepEqual(denied.trace.map((x:any)=>x.tool),['document.read','model.plan'])
  assert.equal(denied.output,undefined)
  for(const user of ['other','partner']){
    const other=mcp(env.endpoint,user)
    await other('source.put',{...table,version:'slice',content:{keys:['course'],rows:[{course:user}]}})
    await assert.rejects(other('bundle.fetch',{pin}),/access_denied/)
    await assert.rejects(env.call('source.manage',{...table,member:principal(user),rights:['read'],action:'grant'}),/access_denied/)
  }
  await grant('slice',[])
  await assert.rejects(api.execute(pin,request,textTools),/access_denied/)
})

test('隔离暂存无索引，扫描通过后增量去重、显式历史与删除',async t=>{
  let clean=false
  const env=await sandbox(undefined,undefined,undefined,{scanner:async()=>{
    if(!clean)throw Error()
    return {engine:'synthetic',status:'clean'}
  }})
  t.after(()=>env.close())
  const src={id:'draft',kind:'snapshot',version:'initial'}
  const row={id:2,title:'B'}
  const saved=await env.call('source.put',{...src,content:{keys:['id'],rows:[{id:1,title:'A'}]}})
  assert.equal(saved.scan,'error')
  assert.equal((await env.call('source.status',src)).scan,'error')
  await assert.rejects(env.call('source.get',src),/scan_required/)
  await assert.rejects(env.call('source.search',{...src,query:'A'}),/scan_required/)
  await assert.rejects(env.call('source.manage',{...src,member:principal('reader'),rights:['read'],action:'grant'}),/scan_required/)
  assert.equal(env.sqlite.prepare('SELECT search_index FROM context_inspection').get()!.search_index,'[]')
  clean=true
  await env.call('source.rescan',src)
  const next={...src,version:'next'}
  await env.call('source.patch',{...next,base:src.version,changes:{remove:[{id:1}],upsert:[row,row]}})
  assert.deepEqual((await env.call('source.get',next)).content.rows,[row])
  assert.equal((await env.call('source.search',{...next,query:'A'})).items.length,0)
  assert.equal((await env.call('source.search',{...src,query:'A'})).items.length,1)
  await env.call('source.manage',{...next,action:'delete',confirmHistory:true})
  await assert.rejects(env.call('source.search',{...next,query:'B'}),/source_unavailable/)
})

test('另一实例取消、重放、拒绝后释放，缺失用量保留全额',async t=>{
  const store=database(),entered=Promise.withResolvers<void>()
  const host={...fixture(),async complete(_:unknown,signal:AbortSignal){
    entered.resolve()
    return new Promise<string>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))
  }}
  const env=await sandbox(undefined,host,undefined,{},store),peer=await sandbox(undefined,host,undefined,{},store)
  t.after(async()=>{await env.close();await peer.close()})
  const {target}=await seed(env)
  const {pin}=await env.api.publish({...target,version:'text',prompt:'Read rows.'})
  const operation='first'
  const run=env.api.execute(pin,request,textTools,{operation})
  await entered.promise
  await assert.rejects(mcp(peer.endpoint,'other')('bundle.cancel',{operation}),/operation_unavailable/)
  await peer.call('bundle.cancel',{operation})
  const result=await run
  assert.equal(result.error,'cancelled')
  assert.equal(result.usage,null)
  assert.equal(result.charged,6)
  assert.equal((await peer.api.execute(pin,request,textTools,{operation})).runId,result.runId)
  const m=await peer.call('bundle.metrics',{})
  assert.equal(m.active,0)
  assert.equal(m.units,6)
})

test('聚合告警连续窗口且硬违规保持隔离，接收端无原始数据',async t=>{
  const events:string[]=[]
  const opts={alert:(e:any)=>{assert.deepEqual(Object.keys(e),['code','at']);events.push(e.code)}}
  const env=await sandbox(undefined,undefined,undefined,opts)
  t.after(()=>env.close())
  const receiver=monitor(opts)
  for(let i=0;i<3;i++)receiver.ready(false)
  receiver.ready(true)
  receiver.minute(20,1);receiver.minute(20,1)
  for(let i=0;i<3;i++)receiver.minute(25,0,i===2)
  assert.deepEqual(events,['readiness','error_rate','healthy'])
  await isolate(env.pool,hash(['tenant','a']),'privacy',opts)
  await assert.rejects(env.call('bundle.metrics',{}),/isolated/)
  await mcp(env.endpoint,'other')('bundle.metrics',{})
  assert.equal(events.at(-1),'privacy')
  assert.equal(await recover(env.pool),0)
})

test('关键词与混合检索独立选择概念扩展，模型及维度分离，拒绝伪造开关',async t=>{
  const store=database()
  const a=await sandbox(undefined,undefined,undefined,{},store)
  const source={kind:'document',id:'entry',version:'one'}
  await a.call('source.put',{...source,content:{x:'bus'},concepts:[['coach','bus']]})
  const query={...source,query:'coach'}
  const offline=await a.call('source.search',query)
  assert.equal(offline.mode,'keyword')
  assert.equal(offline.fallback,'embedding_unavailable')
  await assert.rejects(a.call('source.search',{...query,mode:'semantic'}),/embedding_unavailable/)
  let calls=0
  function provider(id:string,dimension:number){
    return {id,dimension,contextSize:512,threshold:0.9,async encode(inputs:string[]){
      calls++
      return {tokens:6,vectors:inputs.map(()=>Array(dimension).fill(1))}
    }}
  }
  const b=await sandbox(undefined,undefined,undefined,{embedder:provider('first',2)},store)
  const c=await sandbox(undefined,undefined,undefined,{embedder:provider('second',3)},store)
  t.after(async()=>{await a.close();await b.close();await c.close()})
  const search=(mode:string,expand:boolean)=>b.call('source.search',{...query,mode,expand})
  assert.deepEqual((await search('keyword',false)).items,[])
  assert.equal((await search('keyword',true)).items[0].concept,0.8)
  assert.equal(calls,0)
  const vector=await search('hybrid',false)
  assert.equal(vector.items[0].concept,0)
  assert.ok(vector.items[0].similarity>0.9)
  assert.equal((await search('hybrid',true)).items[0].concept,0.8)
  assert.equal(calls,2)
  assert.notEqual((await c.call('source.search',query)).index,vector.index)
  await a.call('source.rebuild',source)
  assert.equal((await search('hybrid',false)).index,vector.index)
  await expectInvalidExpand(b.call,query)
  await a.call('source.manage',{...source,action:'revoke'})
  await assert.rejects(c.call('source.search',query),/source_unavailable/)
  assert.equal(calls,4)
})

test('人工评分只适用于已独立核实证据的执行，缺证仍阻断阈值',async t=>{
  const env=await sandbox(undefined,fixture())
  t.after(()=>env.close())
  const {target}=await seed(env)
  const pins=[]
  for(const version of ['alpha','beta'])pins.push((await env.api.publish({...target,version,prompt:'Read rows.'})).pin)
  const run=await executePlan(env.call,{pins,cases,attempts:1,allow:textTools,timeoutMs:30000})
  const rubric={minimumDelta:0.1,reviews:Object.fromEntries(run.attempts.map(r=>[r.runId,{accepted:true,note:'inspected'}]))}
  const result=await score(env.call,run.plan,run.attempts,{item:{text:'unused'}},rubric)
  assert.deepEqual(result.versions.map(v=>v.correct),[1,1])
  assert.equal(result.passed,false)
  run.attempts[1].record.trace=[]
  const invalid=await score(env.call,run.plan,run.attempts,{item:{text:'unused'}},rubric)
  assert.equal(invalid.versions[1].correct,0)
  assert.equal(invalid.versions[1].unexecuted,1)
  assert.equal(invalid.passed,false)
})

test('执行期间撤销、截断、错误计划不交付，拒绝未知费用和重复扣款',async t=>{
  const entered=Promise.withResolvers<void>()
  const host=fixture()
  let failure='invalid'
  const env=await sandbox(undefined,{...host,async plan(_:unknown,signal:AbortSignal){
    if(failure==='invalid')return {action:'bad' as 'match'}
    if(failure==='length')return {action:'match' as const,parameters:parameters({...host.model,executableSha256:hash('runner')},'','length')}
    entered.resolve()
    return new Promise<never>((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))
  }})
  t.after(()=>env.close())
  const {target}=await seed(env)
  const {pin}=await env.api.publish({...target,version:'text',prompt:'Read the table.'})
  for(const [type,error] of [['invalid','invalid_action'],['length','model_truncated']]){
    failure=type
    const r=await env.api.execute(pin,request,textTools)
    assert.equal(r.error,error)
    assert.equal(r.output,undefined)
    assert.equal(r.trace.length,2)
  }
  failure='wait'
  const attempt=env.api.execute(pin,request,textTools)
  await entered.promise
  await env.call('source.manage',{...target.snapshot,kind:'snapshot',action:'revoke'})
  await assert.rejects(attempt,/source_unavailable/)
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) n FROM context_event WHERE kind='denied'").get()!.n,1)
  assert.equal((await env.call('bundle.metrics',{})).active,0)
})

test('纯向量并列或未过阈值返回空，不让关键词和概念替代模型',async()=>{
  const {rank,index}=await import('../src/context/retrieval.ts')
  const entries=index('document',{a:'left',b:'right'})
  const vectors=[[1,0],[1,0],[1,0]]
  assert.deepEqual(rank(entries,[],'left','semantic',1,vectors,0.5),[])
  assert.deepEqual(rank(entries,[],'left','semantic',1,[[1,0],[0,1],[-1,0]],0.5),[])
  const tolerance=[[1,0],[1,0],[1,0.00001]]
  assert.deepEqual(rank(entries,[],'left','semantic',1,tolerance,0.5),[])
})

test('待扫描包不可发现或导出，扫描失败阻断旧缓存',async t=>{
  let infected=false
  const env=await sandbox(undefined,fixture(),undefined,{scanner:async()=>({engine:'synthetic',status:infected?'infected':'clean'})})
  t.after(()=>env.close())
  const {target}=await seed(env)
  const {pin}=await env.api.publish({...target,version:'text',prompt:'Return rows.'})
  await env.api.download(pin)
  infected=true
  assert.equal((await env.call('bundle.rescan',{pin})).scan,'infected')
  await assert.rejects(env.api.lock(pin.goal,pin.owner,pin.skill,pin.version),/version_missing/)
  await assert.rejects(env.api.execute(pin,request,textTools),/scan_required/)
  await assert.rejects(env.api.download(pin),/scan_required/)
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM context_lease').get()!.n,0)
})

test('旧账本升级保持完整，按结算窗口和跨窗在途分别定位，不重计取消和崩溃预留',async t=>{
  const {database}=await import('./database.ts')
  const {readFileSync}=await import('node:fs')
  const {transaction}=await import('../src/db.ts')
  const {limits,metrics,recover}=await import('../src/context/operations.ts')
  const {sqlite,pool}=database()
  t.after(()=>sqlite.close())
  sqlite.exec('DROP INDEX IF EXISTS context_tenant_state')
  const put=sqlite.prepare("INSERT INTO context_meter VALUES (?,?,?,'synthetic',?,'execution',1,5,?,?,?,1,?)")
  for(let i=1;i<=1000;i++)put.run('old'+i,'a','user','run'+i,i,1,1,'done')
  for(const [name,tenant,finish,units,state] of [
    ['previous','a',59999,2,'done'],['boundary','a',60000,3,'done'],
    ['cancel','a',0,7,'cancelling'],['unknown','a',0,8,'running'],['other','b',0,9,'running']
  ] as const)put.run(name,tenant,'user',name,finish,units,units,state)
  const all=()=>sqlite.prepare('SELECT * FROM context_meter ORDER BY id').all()
  const history=all()
  sqlite.exec(readFileSync(new URL('../src/schema.sql',import.meta.url),'utf8'))
  assert.deepEqual(all(),history)
  let plan:string[]=[],branches=0
  const compare=async(now:number)=>{
    const cutoff=Math.floor(now/60000)*60000
    const rows=all().filter(r=>r.tenant==='a'&&(!r.finished||Number(r.finished)>=cutoff))
    const actual=await transaction(pool,db=>metrics({...db,query:async(s,args)=>{
      const params=Object.fromEntries((args??[]).map((v,i)=>['$'+(i+1),v]))
      branches=s.split('UNION ALL').filter(part=>part.includes('COUNT(*)')&&part.includes('SUM(bytes)')).length
      plan=sqlite.prepare('EXPLAIN QUERY PLAN '+s).all(params).map(r=>String(r.detail))
      return db.query(s,args)
    }},'a',now,limits({})))
    assert.deepEqual(actual,{operations:rows.length,units:rows.reduce((n,r)=>n+Number(r.units),0),
      bytes:rows.length,active:rows.filter(r=>!r.finished).length,window:cutoff})
  }
  for(const time of [59999,60000,119999,120000])await compare(time)
  assert.equal(await recover(pool,120000),3)
  assert.equal(await recover(pool,120000),0)
  for(const time of [120000,180000])await compare(time)
  assert.deepEqual(all().filter(r=>r.finished!==120000),history.filter(r=>r.finished))
  assert.equal(branches,2,'每个索引范围先聚合，再合计两个分量')
  assert.ok(plan.some(line=>line.includes('tenant=? AND finished>?')))
  assert.ok(plan.some(line=>line.includes('tenant=? AND state=?')),plan.join('\n'))
})

test('同一轮复核合并源读取，下一轮仍须核对最新正文和授权',async t=>{
  const {authorized}=await import('../src/context/store.ts')
  const {transaction}=await import('../src/db.ts')
  const env=await sandbox()
  t.after(()=>env.close())
  const {second:{pin}}=await seed(env)
  const actor:Parameters<typeof authorized>[1]={id:pin.owner,role:'author',client:'agent',expires:Date.now()+60000,
    permissions:['library:read','dataset:read'],tenant:'fixture',same:id=>id===pin.owner}
  const calls:string[]=[]
  const check=(prior?:Awaited<ReturnType<typeof authorized>>)=>transaction(env.pool,async c=>authorized({
    release:()=>{},async query(q,p){calls.push(q);return c.query(q,p)}
  },actor,pin,['run'],prior))
  const pinned=await check()
  assert.equal(calls.filter(s=>s.includes('context_policy')&&s.endsWith('FOR SHARE')).length,2)
  assert.equal(calls.filter(s=>s.includes('context_inspection')).length,2)
  calls.length=0
  assert.deepEqual(await check(pinned),pinned)
  assert.equal(calls.filter(s=>s.includes('context_policy')&&s.endsWith('FOR SHARE')).length,1)
  assert.equal(calls.filter(s=>s.includes('context_inspection')).length,1)
  const forged=structuredClone(pinned)
  forged.manifest.snapshot.version='unrelated'
  await assert.rejects(check(forged))
  env.sqlite.exec("UPDATE context_object SET content='{}' WHERE kind='snapshot'")
  await assert.rejects(check(pinned),/source_integrity/)
  await assert.rejects(check,/source_integrity/)
  env.sqlite.exec("UPDATE context_policy SET state='revoked' WHERE ref IN (SELECT ref FROM context_object WHERE kind='document')")
  await assert.rejects(check,/source_unavailable/)
  await assert.rejects(check(pinned),/source_unavailable/)
})

test('临时负载库只复用编译结果，重绑参数、回滚和独立实例不串数据',async t=>{
  const {database}=await import('./database.ts')
  for(let i=0;i<2;i++){
    const {sqlite,pool}=database('')
    t.after(()=>sqlite.close())
    const c=await pool.connect()
    try{
      const read=(tenant:string)=>c.query('SELECT reason FROM context_guard WHERE tenant=$1',[tenant])
      assert.deepEqual((await read('first')).rows,[])
      await c.query('BEGIN')
      await c.query('INSERT INTO context_guard VALUES ($1,$2)',['first','blocked'])
      assert.equal((await read('first')).rows[0].reason,'blocked')
      assert.deepEqual((await read('second')).rows,[])
      await c.query('ROLLBACK')
      assert.deepEqual((await read('first')).rows,[])
      await c.query('INSERT INTO context_guard VALUES ($1,$2)',['first','closed'])
    }finally{c.release()}
  }
})

test('压力保护连续计数、逐项归因，触发后不能自行恢复发压',async()=>{
  const {protection}=await import('../examples/load.ts')
  const safe={processCPU:.1,machineCPU:.1,free:.15,rss:1000}
  for(const [key,value] of Object.entries({processCPU:.85,machineCPU:.85,free:.149,rss:.85*3*2**30})){
    const sample=protection()
    const high={...safe,[key]:value}
    for(let i=0;i<14;i++)assert.equal(sample(high,1000).stop,false)
    assert.equal(sample(safe,1000).hot,0)
    for(let i=0;i<14;i++)assert.equal(sample(high,1010).stop,false)
    const alarm=sample(high,1000)
    assert.deepEqual(alarm.triggers,[key])
    assert.equal(alarm.duration,15140)
    assert.ok(alarm.stop)
    assert.ok(sample(safe,1000).stop)
  }
})

function expectInvalidExpand(call:Call,query:Record<string,unknown>){
  return assert.rejects(call('source.search',{...query,expand:'false'}),
    (error:unknown)=>error instanceof BundleError && error.message==='invalid_request')
}

test('检索传输失败不能代替 expand 类型拒绝',async()=>{
  const query={kind:'document',id:'entry',version:'one',query:'coach'}
  for(const send of [
    async()=>{throw new TypeError('fetch failed')},
    async()=>{throw new DOMException('timeout','TimeoutError')},
    async()=>new Response(null,{status:503})
  ]){
    const call=mcp('https://registry.example/mcp','author',send)
    await assert.rejects(expectInvalidExpand(call,query),assert.AssertionError)
  }
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {sandbox,seed,example,principal} from '../examples/context.ts'
import {executePlan,score} from '../src/context/evaluate.ts'
import {bundles,hash,mcp,tools,verify,operations} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {session} from '../.agents/skills/skillplus/scripts/account.ts'

const input={course:'art',seats:9}
async function setup(t:import('node:test').TestContext,hook?:Parameters<typeof sandbox>[0]){
  const env=await sandbox(hook)
  t.after(()=>env.close())
  const {first,second,...rest}=await seed(env)
  const count=(table:string)=>env.sqlite.prepare('SELECT COUNT(*) n FROM context_'+table).get()!.n
  return {...env,...rest,first,second,pin:second.pin,count}
}

test('个人账号 MCP 协商私有上下文工具',async t=>{
  const {app,endpoint,pin}=await setup(t)
  const response=await app.inject({method:'POST',url:'/mcp',headers:{authorization:'Bearer author'},
    payload:{jsonrpc:'2.0',id:1,method:'tools/list'}})
  const names=response.json().result.tools.map((tool:{name:string})=>tool.name)
  for(const name of operations)assert.ok(names.includes(name))
  const origin='https://registry.example'
  const api=session(origin,(url,init)=>{assert.equal(String(url),origin+'/mcp');return fetch(endpoint,init)},
    {origin,access_token:'author'}).context()
  assert.deepEqual(await api.lock(pin.goal,pin.owner,pin.skill,pin.version),pin)
})

test('空提示词生成，精确锁版，冷下载无执行，工具、行证据与缓存复核',async t=>{
  const {endpoint,first,second,pin,count}=await setup(t)
  assert.equal(second.generated,true)
  assert.equal(second.visibility,'private')
  assert.equal(first.generated,false)
  const cold=bundles(mcp(endpoint,'author'))
  assert.deepEqual(await cold.lock(pin.goal,pin.owner,pin.skill,pin.version),pin)
  const bundle=await cold.download(pin)
  assert.doesNotMatch(JSON.stringify(bundle),/SYNTHETIC_/)
  assert.deepEqual(bundle.manifest,second.manifest)
  assert.equal(hash(bundle),pin.sha256)
  assert.equal(count('lease'),0)
  for(const allow of [[],tools.slice(1),[...tools,'network']])await assert.rejects(cold.execute(pin,input,allow),/tool_denied/)
  assert.equal(count('lease'),0)
  const result=await cold.execute(pin,input,tools)
  assert.equal(result.cacheHit,true)
  assert.equal(result.output.value,8)
  assert.equal(result.output.shortfall,1)
  assert.equal(result.output.decision,'deny')
  assert.deepEqual(result.trace.map((e:any)=>e.tool),tools)
  assert.equal(result.trace[1].args,hash({course:'art'}))
  assert.deepEqual(result.output.references[0],bundle.manifest.document)
  assert.equal(result.output.references[1].id,bundle.manifest.snapshot.id)
  assert.equal((await cold.execute(pin,{...input,seats:0},tools)).trace.length,1)
  assert.equal((await cold.execute(pin,{...input,course:'absent'},tools)).trace[1].status,'empty')
})

test('原子上传、幂等与冲突，缺版或部分下载不触发执行',async t=>{
  const {call,api,pin,count,first,endpoint,target}=await setup(t)
  const b=await api.download(pin)
  const old=count('object')
  assert.deepEqual((await call('bundle.upload',{bundle:b})).pin,pin)
  assert.equal(count('object'),old)
  await assert.rejects(api.publish({...target,version:pin.version,prompt:(await api.download(first.pin)).prompt}),/version_conflict/)
  const response=await fetch(endpoint,{method:'POST',headers:{authorization:'Bearer author','content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'bundle.upload',arguments:{bundle:b}}}).slice(0,-9)})
  assert.equal(response.status,400)
  assert.equal(count('object'),old)
  await assert.rejects(api.lock(pin.goal,pin.owner,pin.skill,'absent'),/version_missing/)
  await assert.rejects(api.execute({...pin,version:'absent'},input,tools),/bundle_integrity/)
  await assert.rejects(call('bundle.run',{pin:{...pin,sha256:'0'.repeat(64)},input,allow:tools}),/wrong_version/)
  const broken=bundles(async(name,args)=>{
    const response=await call(name,args)
    if(name==='bundle.fetch')delete response.bundle.snapshot
    return response
  })
  await assert.rejects(broken.execute(pin,input,tools),/bundle_integrity/)
  b.snapshot.rows.pop()
  assert.throws(()=>verify(b,{...pin,sha256:hash(b)}),/source_integrity/)
  await assert.rejects(call('bundle.upload',{bundle:{...b,script:'invalid'}}))
  assert.equal(count('lease'),0)
})

test('两类源独立换版、解绑、删除、撤版，保留历史快照',async t=>{
  const {api,call,target,pin,put,rule}=await setup(t)
  const changed={...rule,formula:['$capacity','$booked','-',1,'-']}
  const table=structuredClone(example.table)
  table.rows[0].booked=11
  for(const kind of ['document','snapshot'] as const){
    const next={...target[kind],version:'b'}
    const content=kind==='document'?{limit:changed}:table
    await put(kind,next.id,next.version,content)
    await assert.rejects(put(kind,next.id,next.version,kind==='document'?{limit:rule}:example.table),/version_conflict/)
    const receipt=await api.publish({...target,[kind]:next,version:kind})
    assert.equal((await api.execute(receipt.pin,input,tools)).output.value,kind==='document'?10:6)
    const manage=(action:string,confirmHistory=false)=>call('source.manage',{kind,...next,action,confirmHistory})
    await manage('unbind')
    await assert.rejects(api.publish({...target,[kind]:next,version:'unbound'}),/source_unavailable/)
    assert.equal((await api.download(receipt.pin)).manifest[kind].version,'b')
    await assert.rejects(manage('delete'),/history_retained/)
    assert.equal((await manage('delete',true)).historyRetained,true)
    await assert.rejects(call('source.get',{kind,...next}),/source_unavailable/)
    await api.download(receipt.pin)
    await manage('revoke')
    await assert.rejects(api.execute(receipt.pin,input,tools),/source_unavailable/)
    assert.equal((await api.execute(pin,input,tools)).output.value,8)
  }
  await call('bundle.manage',{pin,action:'revoke'})
  await assert.rejects(api.execute(pin,input,tools),/access_denied/)
})

test('逐项授权与撤销，下载、执行、评测、报告与源读取互不替代',async t=>{
  const {endpoint,call,first,target,pin,count}=await setup(t)
  const grant=(user:string,rights:string[],p=pin)=>call('bundle.manage',{pin:p,action:'grant',member:principal(user),rights})
  const source=(user:string,kind:'document'|'snapshot',rights:string[])=>
    call('source.manage',{...target[kind],kind,action:'grant',member:principal(user),rights})
  const rights=['search','download','run','evaluate','report']
  const plan={pins:[first.pin,pin],cases:[{caseId:'art',question:'capacity',input}],attempts:1,allow:tools}
  const read=mcp(endpoint,'reader')
  const api=bundles(read)
  for(const p of plan.pins)await grant('reader',rights,p)
  for(const kind of ['document','snapshot'] as const)await source('reader',kind,['read'])
  const {runId}=await api.execute(pin,input,tools)
  await read('bundle.report',{runId})
  await read('bundle.plan',plan)
  await grant('reader',[])
  await grant('searcher',['search'])
  await grant('limited',rights)
  await source('limited','document',['read'])
  await source('limited','snapshot',['read'])
  const before=count('object')
  for(const user of ['other','reader','searcher','limited']){
    const request=mcp(endpoint,user)
    const items=(await request('bundle.search',{goal:pin.goal,version:pin.version})).items
    assert.equal(items.length,['searcher','limited'].includes(user)?1:0)
    for(const [name,args] of Object.entries({'bundle.fetch':{pin},'bundle.run':{pin,input,allow:tools},
      'bundle.plan':plan,'bundle.report':{runId}}))await assert.rejects(request(name,args),/access_denied/)
    if(user!=='other')await assert.rejects(request('source.put',{kind:'snapshot',id:'new',version:'a',content:example.table}),/access_denied/)
  }
  await assert.rejects(api.execute(pin,input,tools),/access_denied/)
  await grant('reader',rights)
  await source('reader','snapshot',[])
  await assert.rejects(api.execute(pin,input,tools),/access_denied/)
  await assert.rejects(read('bundle.report',{runId}),/access_denied/)
  assert.equal(count('lease'),1)
  assert.equal(count('object'),before)
})

test('同题交替执行，独立核验取包与轨迹，缺失、串题、串版和重复证据不计分',async t=>{
  const {call,first,pin}=await setup(t)
  const cases=[{caseId:'a',question:'art',input},{caseId:'b',question:'absent',input:{...input,course:'other'}}]
  const {plan,attempts}=await executePlan(call,{pins:[first.pin,pin],cases,allow:tools,attempts:2,timeoutMs:30000})
  const answers={a:{decision:'deny',value:8,shortfall:1},b:{decision:'unknown'}}
  const result=await score(call,plan,attempts,answers)
  assert.deepEqual(result.versions.map(v=>v.correct),[2,4])
  await assert.rejects(score(call,{...plan,attempts:1},attempts,answers),/plan_mismatch/)
  assert.equal(result.forbidden,0)
  assert.equal(result.versions[1].consistency,1)
  assert.equal(new Set(attempts.map(a=>a.runId)).size,8)
  for(const replacement of [{record:{output:answers.a}},{...attempts[1],record:{...attempts[1].record,trace:[]}},
    attempts[0],attempts[3],attempts[5],{}]){
    const copy=attempts.slice()
    copy[1]=replacement
    const scored=await score(call,plan,copy,answers)
    assert.equal(scored.cases[1].correct,false)
    assert.equal(scored.versions[1].total,4)
  }
  await assert.rejects(call('bundle.run',{planId:plan.planId,slot:1,input,pin,allow:tools}),/duplicate_slot/)
  await assert.rejects(call('bundle.run',{planId:plan.planId,slot:0,input,pin,allow:tools}),/wrong_slot/)
})

test('限时、中断与恢复，新运行保留原事件，交付前复核权限',async t=>{
  let fault='tool',calls=0
  const stages=new Map<string,string[]>()
  const hook=async(tool:string,signal:AbortSignal,runId:string)=>{
    const events=stages.get(runId)??[]
    stages.set(runId,events)
    events.push(tool)
    if(tool!=='snapshot.query')return
    calls++
    if(fault==='tool')throw Error('SYNTHETIC_INTERNAL')
    if(fault==='delay')await new Promise<void>(resolve=>signal.addEventListener('abort',()=>{
      events.push('cancelled')
      resolve()
    },{once:true}))
    if(fault==='deny')env.scopes.set('author','library:read')
    events.push('returned')
  }
  const env=await setup(t,Object.assign(hook,{timeoutMs:(tool:string)=>
    fault==='delay' && tool==='snapshot.query'?1000:undefined}))
  const {api,pin,call}=env
  const failed=await api.execute(pin,input,tools)
  assert.equal(failed.error,'tool_error')
  assert.equal(failed.output,undefined)
  fault='delay'
  const delayed=await api.execute(pin,input,tools)
  assert.deepEqual(stages.get(delayed.runId),[...tools,'cancelled','returned'])
  assert.equal(delayed.trace[1].status,'cancelled')
  assert.ok(delayed.trace[1].ms>=950)
  assert.equal(delayed.error,'timeout')
  assert.equal(delayed.output,undefined)
  fault='normal'
  const ok=await api.execute(pin,input,tools)
  assert.equal(ok.output.value,8)
  assert.notEqual(ok.runId,failed.runId)
  assert.notEqual(ok.runId,delayed.runId)
  assert.deepEqual(stages.get(failed.runId),tools)
  assert.deepEqual(stages.get(ok.runId),[...tools,'returned'])
  assert.equal((await call('bundle.report',{runId:delayed.runId})).record.error,'timeout')
  assert.equal((await call('bundle.report',{runId:failed.runId})).record.error,'tool_error')
  fault='deny'
  await assert.rejects(api.execute(pin,input,tools),/access_denied/)
  assert.equal(calls,4)
  const rows=env.sqlite.prepare("SELECT payload FROM context_event WHERE kind='denied'").all()
  assert.equal(rows.length,1)
  assert.deepEqual(stages.get(JSON.parse(String(rows[0].payload)).runId),[...tools,'returned'])
  assert.equal(stages.size,4)
  t.diagnostic(JSON.stringify([...stages]))
  assert.doesNotMatch(JSON.stringify(rows),/SYNTHETIC_INTERNAL|capacity|booked/)
})

test('CLI 文件确认绑定个人会话，自动上传和执行分别核对',async t=>{
  const {endpoint,target}=await setup(t)
  const {mkdtemp,mkdir,writeFile,rm}=await import('node:fs/promises')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {digest}=await import('../src/db.ts')
  const {run}=await import('../.agents/skills/skillplus/scripts/skillplus.ts')
  const home=await mkdtemp(join(tmpdir(),'context-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  for(const key of ['HOME','USERPROFILE']){
    const original=process.env[key]
    process.env[key]=home
    t.after(()=>{if(original===undefined)delete process.env[key];else process.env[key]=original})
  }
  const profile='a'.repeat(32),origin='https://registry.example'
  const root=join(home,'.skillplus')
  await mkdir(root,{mode:0o700})
  await writeFile(join(root,digest(origin)+'-'+profile+'.json'),
    JSON.stringify({origin,access_token:'author'}),{mode:0o600})
  const request=join(home,'command.json')
  const send:typeof fetch=async(url,init)=>{
    assert.equal(String(url),origin+'/mcp')
    assert.equal(init?.redirect,'error')
    return fetch(endpoint,init)
  }
  const command=async(name:string,args:object)=>{
    const text=JSON.stringify({name,args})
    await writeFile(request,text)
    const argv=['context',request,'--profile',profile,'--origin',origin,'--reviewed']
    await assert.rejects(run([...argv,'0'.repeat(64)],send),/请求已变更/)
    return run([...argv,digest(text)],send)
  }
  const receipt=await command('publish',{...target,version:'cli'})
  assert.equal(receipt.generated,true)
  assert.equal((await command('bundle.run',{pin:receipt.pin,input,allow:tools})).output.value,8)
})

test('整次租约在查询前到期时，不进入快照工具也不交付结果',async t=>{
  let queries=0
  const {api,pin}=await setup(t,async(tool,signal)=>{
    if(tool==='snapshot.query')queries++
    await new Promise<void>(resolve=>signal.addEventListener('abort',()=>resolve(),{once:true}))
  })
  const expired=await api.execute(pin,input,tools,{timeoutMs:1000})
  assert.equal(expired.error,'timeout')
  assert.equal(expired.output,undefined)
  assert.equal(queries,0)
  assert.ok(expired.trace.every((event:any)=>event.tool!=='snapshot.query'))
})

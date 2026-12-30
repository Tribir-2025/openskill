import {test} from 'node:test'
import assert from 'node:assert/strict'
import {sandbox,seed,example,principal} from '../examples/context.ts'
import {executePlan,score} from '../src/context/evaluate.ts'
import {bundles,hash,instruction,mcp,textTools,tools,verify,operations,type Call} from '../.agents/skills/skillplus/scripts/bundles.ts'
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
  await assert.rejects(api.download(pin),/access_denied/)
  await source('reader','snapshot',['read','bulk'])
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

test('决策线程启动时已到截止点，不发起首次读取',async t=>{
  const {Worker}=await import('node:worker_threads')
  const {once}=await import('node:events')
  const prompt=instruction(example.goal,example,example.table)
  const worker=new Worker(new URL('../src/context/decision.ts',import.meta.url),{
    workerData:{prompt,input,stopAt:0},env:{},execArgv:[]
  })
  t.after(async()=>{await worker.terminate()})
  assert.deepEqual(await once(worker,'message'),[{error:'timeout'}])
})

for(const outcome of ['done','timeout','cancelled']){
  test('交付复核与唯一结算 '+outcome,async t=>{
    const {database}=await import('./database.ts')
    const {contextHandler}=await import('../src/context/service.ts')
    const {transaction}=await import('../src/db.ts')
    const {settle}=await import('../src/context/operations.ts')
    const {pool,sqlite}=database()
    t.after(()=>sqlite.close())
    let now=119000,completed=false,completions=0
    t.mock.method(Date,'now',()=>now)
    const operation='trial',issuer='https://identity.example',audience='https://registry.example'
    const accounts={
      config:{issuer,audience,clientId:'api',agentClients:['agent'],reviewClient:'staff',mfa:'2'},
      async resolve(){
        // Interleave at the first authorization refresh after the host returned a valid answer.
        if(completed){
          completed=false
          now=outcome==='done'?120000:149000
          if(outcome==='cancelled')await call('bundle.cancel',{operation})
          const pending=await call('bundle.metrics',{})
          assert.equal(pending.active,1)
          assert.equal(pending.units,6)
        }
        return {active:true,token_type:'Bearer',iss:issuer,aud:audience,sub:'author',iat:119,exp:239,
          client_id:'agent',scope:'library:read library:write dataset:read dataset:write'}
      }
    }
    const host={id:'fixture',model:{modelSha256:hash('fixture'),contextSize:1024,maxTokens:32,seed:1,threads:1},
      async plan(){return {action:'match' as const,usage:{input:100,output:2}}},
      async complete(){
        completed=true
        completions++
        return {text:'ok',usage:{input:200,output:3}}
      }}
    const handle=contextHandler(pool,accounts,Date.now,undefined,host,{
      limits:{inputRate:1,outputRate:1,budget:6},scanner:async()=>({status:'clean',engine:'synthetic'})
    })
    const call:Call=(name,body)=>handle({params:{name},query:{requestId:name},body,
      transport:{params:{},query:{},body:{},headers:{authorization:'Bearer author'}}})
    const {document,snapshot,table,goal,skill}=example
    await call('source.put',{kind:'document',id:document.id,version:document.version,content:{limit:'Read rows.'}})
    await call('source.put',{kind:'snapshot',...snapshot,content:table})
    const api=bundles(call)
    const {pin}=await api.publish({owner:principal('author'),skill,version:'one',goal,document,snapshot,prompt:'Read rows.'})
    const result=await api.execute(pin,input,textTools,{operation})
    const ok=outcome==='done'
    assert.equal(result.error,ok?undefined:outcome)
    if(ok)assert.equal(result.output.text,'ok')
    else assert.equal(result.output,undefined)
    assert.equal(result.finished,ok?120000:result.deadline)
    assert.equal(result.reserved,6)
    assert.equal(result.charged,ok?4:6)
    assert.deepEqual(result.usage,ok?{input:300,output:5,units:4}:null)
    await assert.rejects(call('bundle.cancel',{operation}),/operation_unavailable/)
    assert.equal((await api.execute(pin,input,textTools,{operation})).runId,result.runId)
    assert.equal(completions,1)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM context_lease').get()!.n,1)
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM context_event WHERE kind='result'").get()!.n,1)
    const meter=sqlite.prepare('SELECT id,state FROM context_meter WHERE run_id=?').get(result.runId)!
    assert.equal(meter.state,ok?'done':'failed')
    await assert.rejects(transaction(pool,db=>settle(db,String(meter.id),now,'done',0)),/settled/)
    assert.deepEqual(await call('bundle.metrics',{}),{active:0,operations:1,bytes:0,units:ok?4:6,window:120000})
    now=180000
    assert.equal((await call('bundle.metrics',{})).units,0)
  })
}

async function localConnections(t:import('node:test').TestContext){
  let tick=0
  const env=await sandbox(undefined,undefined,undefined,undefined,undefined,()=>tick)
  const sockets:import('node:net').Socket[]=[]
  env.app.server.on('request',req=>sockets.push(req.socket))
  t.after(()=>env.close())
  const read=()=>env.call('bundle.metrics',{})
  function start(){
    const arrived=Promise.withResolvers<void>()
    env.app.server.once('request',()=>arrived.resolve())
    const result=read()
    return {result,entered:Promise.race([arrived.promise,result])}
  }
  return {env,sockets,read,start,at(ms:number){tick=ms}}
}

test('回环连接短闲复用，到通告边界或更晚时首次派发换新',async t=>{
  const lifetime=5000
  function observe(env:Awaited<ReturnType<typeof sandbox>>){
    t.after(()=>env.close())
    assert.equal(env.app.server.keepAliveTimeout,lifetime)
    const sockets:import('node:net').Socket[]=[]
    const arrived:number[]=[],finished:number[]=[]
    env.app.server.on('request',(req,res)=>{
      const index=sockets.length
      arrived.push(performance.now())
      sockets.push(req.socket)
      res.once('finish',()=>{finished[index]=performance.now()})
    })
    return {sockets,arrived,finished,read:()=>env.call('bundle.metrics',{})}
  }

  // 默认时钟。首读完成后等到实际通告边界，换新后连续读，派发间不做校验。
  const live=observe(await sandbox())
  const first=await live.read()
  const deadline=live.finished[0]+lifetime
  while(performance.now()<deadline){
    await new Promise(resolve=>setTimeout(resolve,Math.ceil(deadline-performance.now())))
  }
  assert.ok(performance.now()>=deadline)
  const second=await live.read()
  const third=await live.read()
  assert.equal(first.active,0)
  assert.equal(second.active,0)
  assert.equal(third.active,0)
  assert.equal(live.sockets.length,3)
  assert.ok(live.sockets[0]!==live.sockets[1])
  assert.ok(live.sockets[1]===live.sockets[2])
  const idle=live.arrived[2]-live.finished[1]
  assert.ok(idle>=0 && idle<lifetime)

  // 精确推进选池时钟。若实际窗口耗尽，让旧连接到期，短闲断言仍须通过。
  let tick=0,started=Infinity
  const controlled=observe(await sandbox(undefined,undefined,undefined,undefined,undefined,()=>{
    if(tick<lifetime && performance.now()-started>=lifetime)return lifetime
    return tick
  }))
  const results=[]
  started=performance.now()
  for(const ms of [0,100,5100,11000]){
    tick=ms
    results.push(await controlled.read())
  }
  const {sockets}=controlled
  assert.ok(controlled.arrived[1]-started<lifetime)
  assert.equal(sockets.length,4)
  assert.ok(!sockets.slice(0,2).includes(sockets[2]))
  assert.ok(!sockets.slice(0,3).includes(sockets[3]))
  assert.ok(sockets[0]===sockets[1])
  for(const result of results)assert.equal(result.active,0)
})

test('回环连接逐条计时，迟到的读完和另一条请求都不能刷新旧连接',async t=>{
  const {env,read,start,sockets,at}=await localConnections(t)
  const hold=await env.pool.connect()
  const first=start()
  let second
  try{
    await first.entered
    at(4000)
    second=start()
    await second.entered
  }finally{hold.release()}
  await Promise.all([first.result,second.result])
  at(5000)
  await read()
  assert.equal(sockets.length,3)
  assert.ok(sockets[0]!==sockets[1] && sockets[2]===sockets[1])
})

test('回环连接并发清理等待在途完成且不影响另一实例',async t=>{
  const mainEnv=await sandbox()
  t.after(()=>mainEnv.close())
  const peerEnv=await sandbox()
  t.after(()=>peerEnv.close())

  async function heldRead(env:typeof mainEnv){
    const sockets:import('node:net').Socket[]=[]
    const entered=Promise.withResolvers<import('node:http').ServerResponse>()
    env.app.server.on('request',(req,res)=>{
      sockets.push(req.socket)
      entered.resolve(res)
    })
    const read=()=>env.call('bundle.metrics',{})
    const hold=await env.pool.connect()
    try{
      const result=read()
      const response=await Promise.race([entered.promise,result.then(()=>null)])
      assert.ok(response,'请求必须先入站')
      return {sockets,read,result,response,release:hold.release}
    }catch(error){
      hold.release()
      throw error
    }
  }

  const peer=await heldRead(peerEnv)
  try{
    const main=await heldRead(mainEnv)
    let drained
    try{
      for(const request of [main,peer]){
        assert.equal(request.response.writableEnded,false)
        assert.equal(request.sockets[0].destroyed,false)
      }
      const closing=mainEnv.close()
      assert.strictEqual(mainEnv.close(),closing)
      drained=closing.then(()=>assert.equal(main.response.writableFinished,true))
    }finally{main.release()}
    const completed=await Promise.race([
      Promise.all([main.result,drained]),
      peer.result.then(()=>null)
    ])
    assert.ok(completed,'另一实例的请求应跨越主实例关停')
    assert.equal(completed[0].active,0)
    assert.equal(mainEnv.app.server.listening,false)
    assert.equal(mainEnv.sqlite.isOpen,false)
    await assert.rejects(main.read(),{message:'transport_error'})
    assert.equal(main.sockets.length,1)
    assert.equal(peerEnv.app.server.listening,true)
    assert.equal(peer.response.writableEnded,false)
    assert.ok(peer.response.socket===peer.sockets[0])
    assert.equal(peer.sockets[0].destroyed,false)
  }finally{peer.release()}
  assert.equal((await peer.result).active,0)
  assert.equal(peer.response.writableFinished,true)
  assert.equal(peer.sockets.length,1)
  assert.equal((await peer.read()).active,0)
  assert.equal(peer.sockets.length,2)
})

test('回环连接取消或断开后不重发',async t=>{
  const {env,sockets}=await localConnections(t)
  const cancel=new AbortController()
  const send=env.send??fetch
  const call=mcp(env.endpoint,'author',(url,init)=>send(url,{...init,
    signal:AbortSignal.any([init!.signal!,cancel.signal])}))
  env.app.server.once('request',()=>cancel.abort())
  await assert.rejects(call('bundle.metrics',{}),{name:'AbortError'})
  assert.equal(sockets.length,1)
  await assert.rejects(call('bundle.metrics',{}),{name:'AbortError'})
  assert.equal(sockets.length,1)
  env.app.server.once('request',req=>req.socket.destroy())
  const write=env.call('source.put',{kind:'snapshot',id:'single',version:'one',content:example.table})
  await assert.rejects(write,(e:any)=>['ECONNRESET','UND_ERR_SOCKET'].includes(e.cause?.code??e.code))
  assert.equal(sockets.length,2)
})

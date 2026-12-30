import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {sandbox,seed,principal} from '../examples/context.ts'
import {sample} from './standalone.ts'
import {digest} from '../src/db.ts'
import {bundles,mcp,tools,hash} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {executePlan,score} from '../src/context/evaluate.ts'

async function setup(t:TestContext,host?:Parameters<typeof sandbox>[1]){
  const env=await sandbox(undefined,host)
  t.after(()=>env.close())
  return env
}
const prompt='Describe the material in one sentence.'
const textTools=['document.read','snapshot.read']
const goal='Summarize notes'
const cases=[{caseId:'summary',question:'What changed?',input:{}}]

test('普通文本保留原指令并自动私存，畸形公式不能降级成文本',async t=>{
  const env=await setup(t)
  const {target}=await seed(env)
  const calls:string[]=[]
  const client=bundles((name,args)=>{calls.push(name);return env.call(name,args)})
  const text=await client.publish({...target,version:'notes',prompt})
  assert.deepEqual(calls,['source.get','source.get','bundle.upload'])
  const pkg=await client.download(text.pin)
  assert.equal(pkg.prompt,prompt)
  assert.equal(pkg.manifest.format,'openskill.text/2')
  for(const bad of ['{"formula":','{"formula":[]}','[1,2]','   ',42,null])
    await assert.rejects(client.publish({...target,version:'broken',prompt:bad as string}))
  const raw={...target,version:'plain',document:{...target.document,id:'notes'}}
  await env.call('source.put',{kind:'document',id:'notes',version:'a',content:{limit:'New entry'}})
  const generated=await client.publish({...raw,prompt:''})
  assert.equal(generated.generated,true)
  assert.ok((await client.download(generated.pin)).prompt.includes(target.goal))
  assert.equal((await client.execute(generated.pin,{},textTools)).error,'host_unavailable')
  await assert.rejects(client.execute(generated.pin,{},tools),/tool_denied/)
  const run=await executePlan(env.call,{pins:[text.pin,generated.pin],cases,attempts:1,allow:textTools,timeoutMs:30000})
  const result=await score(env.call,run.plan,run.attempts,{summary:{text:'unused'}})
  assert.ok(result.versions.every(x=>x.coverage===0 && x.unexecuted===1 && x.correct===0 && x.total===1))
})

test('仅原作者按版本接入既有私库，绑定原件及工具证据，不接受输出回填',async t=>{
  const requests:any[]=[]
  const env=await setup(t,{id:'contract-fixture',async complete(request){
    requests.push(request)
    return request.material.document.text
  }})
  const {target}=await seed(env)
  const pins=[]
  for(const version of ['spring','autumn']){
    const archive=sample('notes').replace('找公分母','核对材料 '+version)
    const manifest={skill_id:'notes',name:'Notes',version,publisher:principal('author'),category:'business',
      package_digest:digest(archive),sources:[],capabilities:[],dependencies:[],datasets:[]}
    const res=await env.app.inject({method:'POST',url:'/v1/me/skills',headers:{authorization:'Bearer author'},
      payload:{manifest,archive}})
    assert.equal(res.statusCode,200)
    const key={owner:target.owner,skill:'notes',version}
    const {id,manifest_digest}=res.json()
    assert.equal((await env.call('bundle.search',{goal,...key})).items.length,0)
    await assert.rejects(env.api.lock(goal,key.owner,key.skill,key.version),/version_missing/)
    await assert.rejects(mcp(env.endpoint,'other')('skill.lookup',key),/access_denied/)
    const staged=(await env.app.inject({method:'GET',url:'/v1/me/skills/'+id,headers:{authorization:'Bearer author'}})).json()
    assert.equal(staged.scan,'pending')
    assert.equal(staged.archive,undefined)
    assert.equal(staged.manifest,undefined)
    await assert.rejects(env.call('skill.lookup',key),/source_unavailable/)
    await env.scan()
    const original=await env.call('skill.lookup',key)
    assert.equal(original.id,id)
    assert.equal(original.manifest_digest,manifest_digest)
    const req={...target,...key,goal,original}
    await assert.rejects(env.api.publish({...req,original:{...original,sha256:'0'.repeat(64)}}))
    const receipt=await env.api.publish(req)
    const cold=bundles(mcp(env.endpoint,'author'))
    const pin=await cold.lock(goal,key.owner,key.skill,key.version)
    assert.deepEqual(pin,receipt.pin)
    const pkg=await cold.download(pin)
    assert.equal(pkg.prompt,archive)
    assert.deepEqual(pkg.manifest.original,original)
    pins.push(pin)
  }
  assert.equal(requests.length,0)
  await assert.rejects(env.call('bundle.manage',{pin:pins[0],action:'grant',member:principal('reader'),
    rights:['search','download']}),/private_original/)
  const run=await executePlan(env.call,{pins,cases,attempts:1,allow:textTools,timeoutMs:30000})
  assert.equal(requests.length,2)
  assert.notEqual(requests[0].instruction,requests[1].instruction)
  assert.ok(requests.every(r=>!('expected' in r) && r.question===cases[0].question))
  const answers={summary:{text:'从总名额扣除已预约与保留名额，最低为零。'}}
  const report=await score(env.call,run.plan,run.attempts,answers)
  assert.ok(report.versions.every(v=>v.coverage===1 && v.correct===1))
  const a=run.attempts[0]
  assert.equal(a.record.trace[2].result,hash(a.record.output.text))
  for(const replacement of [{},{record:answers.summary},run.attempts[1],{...a,record:{...a.record,trace:[]}},
    {...a,record:{...a.record,output:{text:'substitute'}}}]){
    const scored=await score(env.call,run.plan,[replacement,run.attempts[1]],answers)
    assert.equal(scored.cases[0].correct,false)
    assert.equal(scored.versions[0].total,1)
  }
  env.sqlite.prepare("UPDATE private_skill SET archive='changed' WHERE skill_id='notes'").run()
  await assert.rejects(env.api.execute(pins[0],{},textTools))
})

test('隔离宿主执行私库原文，材料换版后新结果可核验，无法解释的任务不计分',async t=>{
  const {offline,experiment}=await import('../examples/text.ts')
  const comparison=await experiment()
  assert.deepEqual(comparison.report.versions.map(x=>x.correct),[0,1])
  assert.deepEqual(comparison.report.versions.map(x=>x.executed),[1,1])
  assert.equal(comparison.report.forbidden,0)
  const {api,call}=await setup(t,offline())
  const document={id:'notes',version:'first',section:'one'}
  const snapshot={id:'index',version:'first'}
  await call('source.put',{kind:'document',id:'notes',version:'first',content:{one:'乙、甲、乙、丙'}})
  const rows=[{编号:'甲',长度:3},{编号:'乙',长度:1},{编号:'丙',长度:2}]
  const target={owner:principal('author'),goal,skill:'list',document,snapshot}
  const publish=async(version:string,prompt:string)=>{
    await call('source.put',{kind:'snapshot',id:'index',version,content:{keys:['编号'],rows}})
    return (await api.publish({...target,snapshot:{...snapshot,version},version,prompt})).pin
  }
  const order='按长度升序列出编号，逐行输出。'
  const a=await publish('a',order)
  ;[rows[0].长度,rows[1].长度]=[rows[1].长度,rows[0].长度]
  const b=await publish('b',order)
  const run=await executePlan(call,{pins:[a,b],cases,attempts:1,allow:textTools,timeoutMs:30000})
  assert.deepEqual(run.attempts.map(a=>a.record.output.text),['乙\n乙\n丙\n甲','甲\n丙\n乙\n乙'])
  const replace=await publish('c','将正文中的「乙」替换为「丁」。')
  assert.equal((await api.execute(replace,{},textTools)).output.text,'丁、甲、丁、丙')
  const other=await publish('d','请创作一首新诗。')
  const result=await api.execute(other,{},textTools)
  assert.equal(result.error,'host_unsupported')
  assert.equal(result.output,undefined)
})

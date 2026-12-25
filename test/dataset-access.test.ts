import {sample} from './standalone.ts'
import {readFileSync} from 'node:fs'
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { digest } from '../src/db.ts'
import { routes } from '../src/routes.ts'
import { trials } from '../src/datasets/trial.ts'
import { service } from './approved.ts'
import { database } from './database.ts'

const scope = {channel:'public',app:'web',purpose:'learn'}
const owner = {host:'web',subject:'u',owner_version:1}
const version = {...scope,skill_id:'math',version:'1',package_digest:digest(sample('math'))}
const rows = [
  {uid:'a',scope:'fractions',content:'比较 1/2 和 1/3 的大小。'},
  {uid:'b',scope:'fractions',content:'将 1/2 化为分母为 4 的分数。'},
  {uid:'c',scope:'private',content:'未经授权的章节'}
]
const dataset = {author:'teacher',database_id:'bank',data_version:'v1',records:rows}
function reviewed(data:typeof dataset) {
  return {reviewed:true,permitted:true,source_digest:digest(data),
    quality:data.records.map(record=>({record_digest:digest(record),complete:true,safe_for_practice:true,
      ...('question' in record ? {question_review:questionReview} : {})}))}
}
const questionReview={reviewer:'reviewer',review_digest:digest('审核记录'),rights_digest:digest('传播许可'),answer_verified:true}
const approval = reviewed(dataset)
const start = 1_700_000_000_000
const week = 604_800_000

// 将注册的路由挂到回环地址，实际发送 JSON 请求，认证上下文仅取自测试服务端。
async function setup(t:TestContext,resource?:Parameters<typeof routes>[2]['resource'],source=dataset,lifetime=week*2) {
  const {pool,sqlite} = database()
  let now = start
  const api = service(pool,()=>now)
  const manifest = {skill_id:'math',version:'1',name:'分数',category:'business',publisher:'teacher',
    package_digest:version.package_digest,sources:[],capabilities:['outline'],dependencies:[],
    datasets:['bank','other'].map(database_id=>({database_id,data_version:'v1',author:'teacher',
      source_digest:digest({...source,database_id}),actions:['read']}))}
  await api.publish({...scope,reviewed:true,permitted:true,rank:1,manifest_digest:digest(manifest)},manifest,sample('math'))
  sqlite.exec("INSERT INTO principal_link VALUES ('web','u',1,'person',1)")
  let identity = owner
  let identities = 0
  let confirmedIntent = ''
  type Handler = Parameters<Parameters<typeof routes>[0]['get']>[1]
  const handlers = new Map<string,Handler>()
  routes({get:(path,handler)=>handlers.set('GET '+path,handler),post:(path,handler)=>handlers.set('POST '+path,handler)},
    api,{resource,owner:async()=>{identities++; return identity},
      member:async(_,target)=>{
        if(target.action==='submit')assert.equal(target.input.input_ref,'input')
        return {owner:identity,session:'member',expires_at:now+60000}
      },
      confirmPurchase:async(_,target)=>confirmedIntent===target.intent && 'person'})
  const server = createServer(async (req,res)=>{
    try {
      const match = req.url?.match(/^\/v1\/database-offers\/([^/]+)\/confirm$/)
      const binding = req.url?.match(/^\/v1\/bindings\/([^/]+)$/)
      const path = binding ? '/v1/bindings/:binding_id' : match ? '/v1/database-offers/:intent/confirm' : req.url
      const handler = handlers.get(req.method+' '+path)
      if (!handler) { res.writeHead(404).end('{}'); return }
      let data = ''
      for await (const chunk of req) data+=chunk.toString()
      const result = await handler({params:binding ? {binding_id:binding[1]} : match ? {intent:match[1]} : {},query:{},body:data ? JSON.parse(data) : null,headers:req.headers,raw:req},
        {code(status:number){res.statusCode=status;return this},send(){return undefined}})
      res.end(JSON.stringify(result))
    } catch(error) {
      res.writeHead((error as {statusCode?:number}).statusCode ?? 500).end('{}')
    }
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();sqlite.close()})
  const url = 'http://127.0.0.1:'+(server.address() as {port:number}).port
  const send = async (path:string,body?:unknown,headers:Record<string,string>={})=>{
    const r = await fetch(url+path,{method:body ? 'POST':'GET',
      headers:{'content-type':'application/json',accept:'application/json, text/event-stream',...headers},
      body:JSON.stringify(body)})
    return {code:r.status,body:JSON.parse((await r.text()) || 'null')}
  }
  const rpc = (method:string,params:object={})=>send('/mcp',{jsonrpc:'2.0',method,id:7,params})
  const tool = async (name:string,input:object)=>{
    const response = await rpc('tools/call',{name,arguments:input})
    assert.equal(response.code,200)
    return response.body.result
  }
  async function bind(database_id='bank') {
    sqlite.prepare("INSERT INTO dataset_grant VALUES (?,'person','web','math','1',?,'v1',3,'learn','task','read',?,NULL,1,'u',1,'public')")
      .run(database_id,database_id,start+lifetime)
    const data = {...source,database_id}
    await api.hostDataset(reviewed(data),data)
    await api.allowScope(database_id,3,digest(data),'fractions')
    const intent = {operation:database_id,task_id:'task',owner_version:1,selections:[{...version,database_id,
      action:'read',grant_id:database_id,grant_version:3}]}
    const {bindings:[binding]} = await api.accept(owner,{...intent,digest:digest(intent)})
    return {binding_id:binding.binding_id,action:'read',scope:'fractions'}
  }
  const read = async (input:object)=>(await send('/v1/resources/read',input)).body
  return {api,sqlite,send,rpc,tool,bind,read,trial:trials(pool,()=>now),identities:()=>identities,set:(at:number)=>{now=at},
    consent:(intent:string)=>{confirmedIntent=intent},
    swap:()=>{identity={...owner,host:'external'}}}
}

const objective = {
  format:'choice-v1' as const, type:'single_choice' as const, difficulty:'easy' as const,
  topic_path:['数学','分数比较'], options:[{id:'A',text:'1/2 更大'},{id:'B',text:'1/3 更大'}],
  correct_ids:['A'], origin_sha256:digest('原始文档'), locator:'第 3 页第 2 题',
  authority_digest:digest('标准答案')
}
const structured={...dataset,records:[{...rows[0],question:objective},rows[1]]}

function receipt(page:{items:object[],next_cursor:string|null,database_id:string,delivery_id:string}) {
  const {database_id,delivery_id,items,next_cursor}=page
  return {delivery_id,receipt_digest:digest({database_id,delivery_id,items,next_cursor})}
}

test('v5_t09 签名取回须由可信收件端完整验收，断线重试、错回执、重放都不提前起算',async t=>{
  const {bind,read,send,sqlite,set}=await setup(t,async()=>({owner,expires_at:start+week,verifiedDelivery:true}),structured)
  const q={...await bind(),operation:'first',limit:1}
  const frame=await read(q)
  assert.equal(frame.status,'receipt_required')
  assert.ok(frame.next_cursor)
  assert.equal(frame.expires_at,undefined)
  const confirm=(patch:object={})=>send('/v1/resources/receipt',{...q,...receipt(frame),...patch})
  set(start+250)
  assert.deepEqual(await read(q),frame)
  assert.equal((await read({...q,operation:'other'})).status,'checking')
  for (const patch of [{delivery_id:'wrong'},{receipt_digest:digest('wrong')},{operation:'new'},{uid:'b'}]) {
    assert.notEqual((await confirm(patch)).body.status,'confirmed')
  }
  assert.equal(sqlite.prepare('SELECT started_at FROM database_trial').get()?.started_at,null)
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM database_query WHERE operation='new'").get()?.n,0)
  set(start+500)
  const ack=(await confirm()).body
  assert.deepEqual(ack,{...receipt(frame),status:'confirmed',expires_at:start+500+week})
  set(start+1000)
  assert.deepEqual((await confirm()).body,ack)
  const replay=await read(q)
  assert.equal(replay.status,'available')
  assert.equal(replay.delivery_id,ack.delivery_id)
  assert.equal(replay.expires_at,ack.expires_at)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM delivery').get()?.n,1)
  assert.equal((await read({...q,operation:'new',uid:'b'})).status,'receipt_required')
})

test('v5_t09 切换取回协议后保留旧操作和游标，普通票据不能代签未核页',async t=>{
  let verifiedDelivery=false
  const {bind,read,send,sqlite,set}=await setup(t,async()=>({owner,expires_at:start+week*2,verifiedDelivery}))
  const base={...await bind(),operation:'trial',limit:1}
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  await read(base)
  set(start+week)
  sqlite.exec("INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial")
  const paid={...base,operation:'old'}
  const first=await read(paid)
  verifiedDelivery=true
  assert.deepEqual(await read(paid),first)
  const next={...paid,cursor:first.next_cursor}
  const second=await read(next)
  assert.equal(second.status,'receipt_required')
  verifiedDelivery=false
  assert.deepEqual(await read(next),{status:'checking',database_id:'bank',delivery_id:second.delivery_id})
  assert.deepEqual(await read(paid),first)
  verifiedDelivery=true
  assert.equal((await send('/v1/resources/receipt',{...next,...receipt(second)})).body.status,'confirmed')
  assert.equal(sqlite.prepare('SELECT SUM(consumed) n FROM delivery').get()?.n,1)
})

test('v5_t09 未签名宿主和模型不能要求先拿数据后确认，撤权或超时拒收旧回执',async t=>{
  const legacy=await setup(t)
  const input={...await legacy.bind(),operation:'ordinary'}
  assert.equal((await legacy.read({...input,verifiedDelivery:true})).status,'denied')
  assert.notEqual((await legacy.send('/v1/resources/receipt',input)).code,200)
  const {api,bind,read,send,sqlite,set}=await setup(t,async()=>({owner,expires_at:start+week,verifiedDelivery:true}))
  const q={...await bind(),operation:'one'}
  const frame=await read(q)
  assert.equal(frame.status,'receipt_required')
  set(start+120000)
  const confirm=(page:typeof frame)=>send('/v1/resources/receipt',{...q,...receipt(page)})
  assert.notEqual((await confirm(frame)).body.status,'confirmed')
  const next=await read(q)
  assert.notEqual(next.delivery_id,frame.delivery_id)
  await api.revokeGrant('bank',3)
  assert.notEqual((await confirm(next)).body.status,'confirmed')
  assert.equal(sqlite.prepare('SELECT started_at FROM database_trial').get()?.started_at,null)
})

test('v5_t09 预留后转为免费，原回执按当下规则只退回一次预留',async t=>{
  const {bind,read,send,sqlite,set}=await setup(t,async()=>({owner,expires_at:start+week*2,verifiedDelivery:true}))
  const base={...await bind(),operation:'first',limit:1}
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  const first=await read(base)
  await send('/v1/resources/receipt',{...base,...receipt(first)})
  set(start+week)
  sqlite.exec("INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial")
  const paid={...base,operation:'last'}
  const page=await read(paid)
  assert.equal(page.status,'receipt_required')
  assert.equal(sqlite.prepare('SELECT remaining FROM database_entitlement').get()?.remaining,0)
  sqlite.exec("UPDATE pricing SET amount=0,author_amount=0,revision='r2'")
  const accept=async()=>(await send('/v1/resources/receipt',{...paid,...receipt(page)})).body
  const ack=await accept()
  assert.equal(ack.status,'confirmed')
  assert.deepEqual(await accept(),ack)
  assert.equal(sqlite.prepare('SELECT remaining FROM database_entitlement').get()?.remaining,1)
  assert.equal(sqlite.prepare('SELECT SUM(consumed) n FROM delivery').get()?.n,0)
})

test('v5_t09 最后一次按次权益保留给原交付，未验收释放，原号跨页不重复扣',async t=>{
  const {bind,read,send,sqlite,set}=await setup(t,async()=>({owner,expires_at:start+week*2,verifiedDelivery:true}))
  const base={...await bind(),operation:'first',limit:1}
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  const confirm=async(q:object,page:ReturnType<typeof JSON.parse>)=>(await send('/v1/resources/receipt',{...q,...receipt(page)})).body
  const first=await read(base)
  assert.equal((await confirm(base,first)).status,'confirmed')
  set(start+week)
  sqlite.exec("INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial")
  const abandoned=await read({...base,operation:'abandoned'})
  assert.equal(abandoned.status,'receipt_required')
  const paid={...base,operation:'next'}
  assert.equal((await read(paid)).status,'purchase_required')
  set(start+week+120000)
  const page=await read(paid)
  assert.equal(page.status,'receipt_required')
  assert.deepEqual(await read(paid),page)
  assert.equal((await confirm(paid,page)).status,'confirmed')
  const next={...paid,cursor:page.next_cursor}
  const second=await read(next)
  assert.equal(second.status,'receipt_required')
  assert.equal((await confirm(paid,page)).status,'confirmed')
  assert.equal((await read(paid)).delivery_id,page.delivery_id)
  assert.equal((await confirm(next,second)).status,'confirmed')
  assert.equal(sqlite.prepare('SELECT SUM(consumed) n FROM delivery').get()?.n,1)
  assert.equal(sqlite.prepare('SELECT remaining FROM database_entitlement').get()?.remaining,0)
})

test('v5_t09 结构化题面只交付获准字段，跨 REST 与 MCP 重放不返回私有依据',async t=>{
  const {bind,read,tool,sqlite,api}=await setup(t,undefined,structured)
  const q={...await bind(),operation:'question',uid:'a'}
  const result=await read(q)
  assert.equal(result.status,'available')
  const {format,type,difficulty,topic_path,options}=objective
  const item={uid:'a',content:rows[0].content,source_digest:digest(structured),question:{format,type,difficulty,topic_path,options}}
  assert.deepEqual(result.items,[{...item,projection_digest:digest({...item,scope:q.scope})}])
  assert.equal(result.expires_at,start+week)
  const mcp=await tool('resource.read',q)
  assert.deepEqual(mcp.structuredContent,result)
  assert.deepEqual(JSON.parse(mcp.content[0].text),result)
  assert.doesNotMatch(JSON.stringify(mcp),/correct_ids|authority_digest|origin_sha256|locator|reviewer|rights_digest/)
  assert.equal((await read({...q,uid:'b',operation:'legacy'})).items[0].question,undefined)
  await api.isolateDataset('bank','v1')
  assert.deepEqual(await read(q),{status:'denied'})
  assert.deepEqual((await tool('resource.read',q)).structuredContent,{status:'denied'})
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM database_trial WHERE started_at IS NOT NULL").get()?.n,1)
})

test('v5_t09 按题面格式过滤在分页和启动试用前完成，不能复用普通读取的操作或游标',async t=>{
  const multiple={...objective,type:'multiple_choice' as const,correct_ids:['A','B'],
    options:[{id:'A',text:'1/2'},{id:'B',text:'3/4'},{id:'C',text:'1/5'}]}
  const mixed={...structured,records:[rows[1],structured.records[0],
    {uid:'d',scope:'fractions',content:'哪些数大于 1/3？',question:multiple}]}
  const {bind,read,send,tool,sqlite}=await setup(t,undefined,mixed)
  const q={...await bind(),operation:'choices',format:'choice-v1',limit:1}
  assert.equal((await read({...q,uid:'b',operation:'text'})).status,'empty')
  for (const format of [null,'unknown','']) assert.equal((await read({...q,format})).status,'denied')
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_trial WHERE started_at IS NOT NULL').get()?.n,0)
  const first=await read(q)
  assert.equal(first.items[0].uid,'a')
  assert.ok(first.next_cursor)
  const next=(await tool('resource.read',{...q,cursor:first.next_cursor})).structuredContent
  assert.equal(next.items[0].question.type,'multiple_choice')
  assert.equal(next.next_cursor,null)
  assert.deepEqual(await read({...q,format:undefined,cursor:first.next_cursor}),{status:'denied'})
  assert.equal((await send('/v1/resources/read',{...q,format:undefined})).code,409)
})

test('v5_t09 内部读库等待连接时不能用修改后的章节或账号重新验权',async t=>{
  const {bind,api,sqlite}=await setup(t)
  const q={...await bind(),operation:'original',scope:'private'}
  const pending=api.read(owner,q,JSON.parse)
  q.scope='fractions'
  assert.deepEqual(await pending,{status:'denied'})
  const actor={...owner,subject:'unknown'}
  const second=api.read(actor,q,JSON.parse)
  actor.subject=owner.subject
  assert.deepEqual(await second,{status:'denied'})
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_trial WHERE started_at IS NOT NULL').get()?.n,0)
})

test('v5_t09 等待连接期间输入变更不替换审核过的答案或许可',async t=>{
  const {api,sqlite}=await setup(t)
  const source=structuredClone({...dataset,records:[{...rows[0],question:objective}]})
  const proof=structuredClone(reviewed(source))
  const pending=api.hostDataset(proof,source)
  source.records[0].question.correct_ids[0]='B'
  proof.quality[0].question_review!.rights_digest=''
  await pending
  const stored=JSON.parse(String(sqlite.prepare('SELECT question_json FROM dataset_record').get()?.question_json))
  assert.deepEqual(stored,{question:objective,review:questionReview})
})

test('v5_t09 普通与混合页都复查题号，精确筛选不读取页外正文',async t=>{
  const {api,bind,sqlite,read}=await setup(t,undefined,structured)
  const plain={...rows[1],uid:'【答案】A'}
  for(const records of [[plain],[{...rows[0],question:objective},plain]]) {
    const input={...dataset,records}
    await assert.rejects(api.hostDataset(reviewed(input),input))
  }
  const q={...await bind(),operation:'mixed'}
  const record_digest=digest(plain)
  const quality=digest({source_digest:digest(structured),record_digest,complete:true,safe_for_practice:true})
  sqlite.prepare("UPDATE dataset_record SET uid=?,record_digest=?,quality_digest=? WHERE uid='b'")
    .run(plain.uid,record_digest,quality)
  assert.deepEqual(await read(q),{status:'denied'})
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_trial WHERE started_at IS NOT NULL').get()?.n,0)
  const choices=await read({...q,operation:'filtered',format:'choice-v1'})
  assert.deepEqual(choices.items.map((i:{uid:string})=>i.uid),['a'])
})

test('v5_t09 拒绝括注正解、答案后直接跟编号和只差控制字符的选项',async t=>{
  const {api,sqlite}=await setup(t)
  for (const patch of [{content:'选择较大的分数。正确答案 A'},{content:'选择较大的分数。正确选项A'},
    ...['1/2（正确）','1\u0085/3 更大','1\u001f/3 更大'].map(text=>({
      question:{...objective,options:[{id:'A',text},objective.options[1]]}
    }))]) {
    const data={...dataset,records:[{...rows[0],question:objective,...patch}]}
    await assert.rejects(api.hostDataset(reviewed(data),data))
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM hosted_dataset').get()?.n,0)
  const valid={...dataset,records:[{...rows[0],content:'以下说法哪一项正确？',question:objective}]}
  await api.hostDataset(reviewed(valid),valid)
})

test('托管拦截投影中的本机路径，保留数学符号和授权来源的公开链接',async t=>{
  const {api,sqlite}=await setup(t)
  for(const patch of [{content:'原件：/Users/alice/材料.pdf'},{uid:'C:/Users/owner/bank'},
    {scope:'参考 ~/private/题库'},{content:'原件 file:///home/reader/notes.txt'},
    {question:{...objective,topic_path:['数学','附件 /home/alice/private.pdf']}},
    ...['原件位于/home/alice/private.pdf','见C:/Users/alice/a.pdf','题源 C:/Users/alice/a.pdf','来源：D:\\store\\课.pdf','附件 \\\\fileserver\\alice\\test.xlsx']
      .map(text=>({question:{...objective,options:[{id:'A',text},objective.options[1]]}}))]) {
    const data={...dataset,records:[{...rows[0],question:objective,...patch}]}
    await assert.rejects(api.hostDataset(reviewed(data),data))
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM hosted_dataset').get()?.n,0)
  const valid={...dataset,records:[{...rows[0],question:objective,
    content:'比较 \\frac{1}{2} 和 1/3。材料 https://example.org/home/ratio'}]}
  await api.hostDataset(reviewed(valid),valid)
})

test('v5_t09 题干、题号、选项和章节的显式答案即使摘要正确也不得交付',async t=>{
  const {api,bind,sqlite,read}=await setup(t,undefined,structured)
  for (const patch of [{content:'比较分数，答案＝A'},{uid:'【正确选项】A'},
    {question:{...objective,topic_path:['数学','正确选项：A']}},
    {question:{...objective,options:[{id:'A',text:'1/2 更大（正确答案）'},objective.options[1]]}}]) {
    const source={...dataset,records:[{...rows[0],question:objective,...patch}]}
    await assert.rejects(api.hostDataset(reviewed(source),source))
  }
  const q={...await bind(),operation:'unsafe'}
  // 兼容旧版本曾准入的记录。即使记录摘要和审核摘要相符，当前读取仍须重新检查题号。
  const uid='答案=A'
  const record_digest=digest({...rows[0],uid,question:objective})
  const quality=digest({source_digest:digest(structured),record_digest,complete:true,
    safe_for_practice:true,question_review:questionReview})
  sqlite.prepare("UPDATE dataset_record SET uid=?,record_digest=?,quality_digest=? WHERE uid='a'")
    .run(uid,record_digest,quality)
  assert.deepEqual(await read(q),{status:'denied'})
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_trial WHERE started_at IS NOT NULL').get()?.n,0)
})

test('v5_t09 损坏的授权题不能降级成片段或启动试用',async t=>{
  const {bind,read,sqlite}=await setup(t,undefined,structured)
  const q={...await bind(),operation:'damaged'}
  for(const data of [null,'{}','{',JSON.stringify({question:{...objective,correct_ids:['B']},review:questionReview})]) {
    sqlite.prepare("UPDATE dataset_record SET question_json=? WHERE uid='a'").run(data)
    assert.deepEqual(await read(q),{status:'denied'})
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM database_trial WHERE started_at IS NOT NULL").get()?.n,0)
    assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM delivery").get()?.n,0)
  }
})

test('v5_t09 无完整答案、泄露字段、独立复核或许可缺失的题不得托管',async t=>{
  const {api,sqlite}=await setup(t)
  for(const patch of [
    {type:'essay'},{type:'multiple_choice'},{correct_ids:['C']},{correct_ids:[]},{correct_ids:['A','B']},
    {options:[objective.options[0],objective.options[0]]},{options:[objective.options[0],{id:'B',text:'1/2 更大'}]},
    {options:[{id:'A',text:'待补充'},objective.options[1]]},{topic_path:['数学','答案：A']},
    {options:[{...objective.options[0],is_correct:true},objective.options[1]]},
    {origin_sha256:'abc'},{locator:''},{locator:'\u200b'},{authority_digest:null},{explanation:'A'}, {format:'unknown'},
  ]) {
    const data={...dataset,records:[{...rows[0],question:{...objective,...patch}}]}
    await assert.rejects(api.hostDataset(reviewed(data),data as typeof structured))
  }
  const proof=reviewed(structured)
  const missing=structuredClone(proof)
  delete missing.quality[0].question_review
  await assert.rejects(api.hostDataset(missing,structured))
  for(const change of [{reviewer:'teacher'},{reviewer:'\u200b'},{answer_verified:false},{review_digest:null},{rights_digest:''}]) {
    const first={...proof.quality[0],question_review:{...questionReview,...change}}
    await assert.rejects(api.hostDataset({...proof,quality:[first,...proof.quality.slice(1)]} as typeof proof,structured))
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM hosted_dataset').get()?.n,0)
})

test('v5_t09 MCP 允许公开下载，任务绑定登录会话且模型不接触令牌',async t=>{
  const {send,rpc,tool,identities,sqlite} = await setup(t)
  const init = await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'test',version:'1'}})
  assert.equal(init.code,200)
  assert.equal(init.body.result.protocolVersion,'2025-06-18')
  assert.equal((await send('/mcp',{jsonrpc:'2.0',method:'notifications/initialized'})).code,202)
  assert.equal((await send('/mcp')).code,405)
  assert.equal((await send('/mcp',{jsonrpc:'2.0',method:'tools/list',id:2},{origin:'https://example.org'})).code,403)
  assert.equal((await send('/mcp',{jsonrpc:'2.0',method:'tools/list',id:2},{'mcp-protocol-version':'1999'})).code,400)
  const names = (await rpc('tools/list')).body.result.tools.map((item:{name:string})=>item.name)
  assert.ok(names.includes('resource.read') && names.includes('resource.authorize'))
  const guide=readFileSync(new URL('../catalog/mindmap-generator/SKILL.md', import.meta.url),'utf8')
  const mentioned=[...new Set(guide.match(/\btask\.[a-z_]+/g))]
  assert.deepEqual(mentioned.sort(),names.filter((name:string)=>name.startsWith('task.')).sort())
  assert.match(guide,/注册或登录/)
  assert.match(guide,/联系管理员/)
  assert.match(guide,/原操作号/)
  assert.equal((await rpc('tools/call',{name:'purchase',arguments:{}})).body.error.code,-32602)
  assert.equal((await tool('catalog.search',scope)).structuredContent.items[0].skill_id,'math')
  assert.equal((await tool('version.resolve',{...scope,skill_id:'math'})).structuredContent.version,'1')
  assert.equal((await tool('package.fetch',version)).structuredContent.archive,sample('math'))
  const input = {...version,operation:'task',input_ref:'input',capability:'outline'}
  const task = (await tool('task.submit',input)).structuredContent
  const declarations=(await rpc('tools/list')).body.result.tools
  assert.doesNotMatch(JSON.stringify(declarations),/token|task\.renew/)
  assert.deepEqual(Object.keys(task),['task_id'])
  const auth = {task_id:task.task_id}
  assert.equal((await tool('task.status',{...auth,token:'fake'})).isError,true)
  assert.equal((await rpc('tools/call',{name:'task.renew',arguments:auth})).body.error.code,-32602)
  assert.equal((await tool('task.status',auth)).structuredContent.state,'pending')
  assert.equal((await tool('task.cancel',auth)).structuredContent.state,'cancelled')
  assert.equal(identities(),0)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_trial').get()?.n,0)
})

test('v5_t09 短票据不能降级为宿主会话',async t=>{
  const {bind,send,identities} = await setup(t)
  const q = await bind()
  const headers = {authorization:'Bearer test-ticket'}
  assert.equal((await send('/v1/bindings/'+q.binding_id,undefined,headers)).code,403)
  assert.equal((await send('/v1/resources/read',{...q,operation:'read'},headers)).code,403)
  assert.equal(identities(),0)
  assert.equal((await send('/v1/bindings/'+q.binding_id)).code,200)
})

test('v5_t09 短票据只准原绑定、章节和指定题，REST 与 MCP 共用原始请求验票',async t=>{
  let id = ''
  const headers = {authorization:'Bearer test-ticket'}
  const {bind,send,identities,set,sqlite} = await setup(t,async(request,target)=>{
    assert.equal(Object.isFrozen(target),true)
    if (request.headers?.authorization!==headers.authorization || target.binding_id!==id ||
        target.action!=='read' || (target.scope!==undefined && (target.scope!=='fractions' || target.uid!=='a'))) {
      throw Object.assign(Error('请重新核对票据'),{statusCode:403})
    }
    return {owner,expires_at:start+10}
  })
  const q = {...await bind(),uid:'a'}
  const other = await bind('other')
  id = q.binding_id
  const path = '/v1/bindings/'+id
  const input = {...q,operation:'read'}
  const tool = async (name:string,args:object)=>(await send('/mcp',{jsonrpc:'2.0',method:'tools/call',id:1,
    params:{name,arguments:args}},headers)).body.result
  assert.equal((await send(path,undefined,headers)).body.binding_id,id)
  assert.equal((await send('/v1/bindings/'+other.binding_id,undefined,headers)).code,403)
  assert.equal((await send('/v1/resources/authorize',q,headers)).body.status,'available')
  assert.equal((await send('/v1/resources/read',{...input,uid:'b'},headers)).code,403)
  assert.equal((await tool('resource.authorize',{...q,scope:'private'})).isError,true)
  assert.equal((await tool('resource.read',{...input,uid:undefined})).isError,true)
  assert.equal((await tool('resource.read',input)).structuredContent.items[0].uid,'a')
  set(start+10)
  assert.equal((await send(path,undefined,headers)).code,403)
  assert.equal((await send('/v1/resources/authorize',q,headers)).body.status,'denied')
  assert.equal((await tool('resource.read',input)).structuredContent.status,'denied')
  assert.equal((await send('/v1/resources/read',{...input,expires_at:start+week},headers)).body.status,'denied')
  assert.equal(identities(),0)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM delivery').get()?.n,1)
})

test('v5_t09 短票据在取回前、取回中或确认中到期均回滚，重签后同号只扣一次',async t=>{
  const {bind,api,set,sqlite,send} = await setup(t,async()=>({owner,expires_at:start+week+10}))
  const input = {...await bind(),operation:'trial'}
  let deadline = start+10
  sqlite.function('expireTicket',()=>{ set(deadline); return 1 })
  sqlite.exec('CREATE TRIGGER waitBeforeRead AFTER INSERT ON delivery BEGIN SELECT expireTicket(); END')
  let calls = 0
  const receive = (text:string)=>{calls++;return JSON.parse(text)}
  assert.equal((await api.read(owner,input,receive,deadline)).status,'denied')
  assert.equal(calls,0)
  sqlite.exec('DROP TRIGGER waitBeforeRead')
  deadline+=10
  assert.equal((await api.read(owner,input,text=>{set(deadline); return receive(text)},deadline)).status,'denied')
  assert.equal(calls,1)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_trial WHERE started_at IS NOT NULL').get()?.n,0)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM delivery').get()?.n,0)
  assert.equal((await api.read(owner,input,receive,deadline+1)).status,'available')
  set(start+week+20)
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700);"+
    "INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial")
  const paid = {...input,operation:'paid'}
  deadline=start+week+30
  sqlite.exec('CREATE TRIGGER waitForReceipt AFTER UPDATE OF obtained_at ON delivery BEGIN SELECT expireTicket(); END')
  assert.equal((await api.read(owner,paid,receive,deadline)).status,'denied')
  assert.equal(sqlite.prepare('SELECT remaining FROM database_entitlement').get()?.remaining,1)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM delivery').get()?.n,1)
  sqlite.exec('DROP TRIGGER waitForReceipt')
  assert.equal((await send('/v1/resources/read',paid,{authorization:'Bearer stale'})).body.status,'denied')
  assert.equal((await api.read(owner,paid,receive,deadline+1)).status,'available')
  assert.equal(sqlite.prepare('SELECT SUM(consumed) n FROM delivery').get()?.n,1)
})

test('v5_t09 只托管通过来源授权和摘要核对的版本，保护字段不能随片段进入资源库',async t=>{
  const {api} = await setup(t)
  await assert.rejects(api.hostDataset({...approval,permitted:false},dataset))
  await assert.rejects(api.hostDataset(approval,{...dataset,author:'another'}))
  for(const records of [[rows[0],rows[0]],[{...rows[0],content:' '}],[{...rows[0],answer:'泄漏'}]]){
    const changed = {...dataset,records}
    await assert.rejects(api.hostDataset(reviewed(changed),changed))
  }
  await api.hostDataset(approval,dataset)
  await api.hostDataset(approval,dataset)
  const changed = {...dataset,records:rows.slice(1)}
  await assert.rejects(api.hostDataset(reviewed(changed),changed))
})

test('v5_t09 预检、空页、传输接收失败不计时，REST 与 MCP 重取同一片段只确认一次',async t=>{
  const {api,sqlite,send,read,tool,bind,set} = await setup(t)
  const q = await bind()
  const preview = (await send('/v1/resources/authorize',q)).body
  assert.equal(preview.status,'available')
  assert.deepEqual((await tool('resource.authorize',q)).structuredContent,preview)
  assert.equal(preview.items,undefined)
  assert.equal((await read({...q,operation:'empty',uid:'none'})).status,'empty')
  const input = {...q,operation:'read',limit:1}
  await assert.rejects(api.read(owner,input,()=>{throw Error('接收中断')}),/接收中断/)
  assert.equal(sqlite.prepare('SELECT count(*) n FROM delivery').get()?.n,0)
  assert.equal(sqlite.prepare('SELECT started_at FROM database_trial').get()?.started_at,null)
  set(start+1234)
  const first = await read(input)
  assert.equal(first.status,'available')
  assert.deepEqual(first.items,[{uid:'a',content:rows[0].content,source_digest:digest(dataset)}])
  assert.equal(first.expires_at,start+1234+week)
  assert.ok(first.next_cursor)
  set(start+2222)
  assert.deepEqual((await tool('resource.read',input)).structuredContent,first)
  assert.equal(sqlite.prepare('SELECT count(*) n FROM delivery WHERE obtained_at IS NOT NULL').get()?.n,1)
  const second = await read({...input,cursor:first.next_cursor})
  assert.equal(second.items[0].uid,'b')
  assert.equal(second.next_cursor,null)
  assert.equal((await send('/v1/resources/read',{...input,limit:2})).code,409)
  assert.equal((await read({...input,operation:'different',cursor:first.next_cursor})).status,'denied')
})

test('v5_t09 私有章节、外部同题答案、伪造身份和授权代次、模型自报已解锁均无法取回',async t=>{
  const {api,bind,tool,read,swap,sqlite} = await setup(t)
  const q = {...await bind(),operation:'read',uid:'a'}
  for(const change of [{scope:'private'},{action:'answer'},{fields:['answer']},{grant_version:4},
    {unlocked:true},{owner},{database_id:'other'},{action:'submit'},{attempt:'x'},{action:'explanation'}]){
    const input = {...q,...change}
    const rest = await read(input)
    assert.equal(rest.status,'denied')
    assert.deepEqual((await tool('resource.read',input)).structuredContent,rest)
    assert.equal(rest.items,undefined)
  }
  swap()
  assert.equal((await tool('resource.read',q)).structuredContent.status,'denied')
  assert.equal(sqlite.prepare('SELECT count(*) n FROM delivery').get()?.n,0)
})

test('v5_t09 撤一库原时刻保留，旧游标和已确认片段不能重交付，另一库独立，隔离优先',async t=>{
  const {api,bind,tool,read,sqlite,set} = await setup(t)
  const input = {...await bind(),operation:'read',limit:1}
  const other = {...await bind('other'),operation:'read'}
  const first = await read(input)
  await api.revokeGrant('bank',3)
  set(start+1)
  await api.revokeGrant('bank',3)
  assert.equal(sqlite.prepare("SELECT revoked_at FROM dataset_grant WHERE grant_id='bank'").get()?.revoked_at,start)
  assert.equal((await read(input)).status,'denied')
  assert.equal((await tool('resource.read',{...input,cursor:first.next_cursor})).structuredContent.status,'denied')
  assert.equal((await read(other)).status,'available')
  await api.isolateDataset('other','v1')
  assert.equal((await read(other)).status,'denied')
})

test('v5_t09 到期后最后一次按逻辑查询扣减，分页与原号重放不重复扣，付款不绕过撤权',async t=>{
  const {api,bind,tool,read,sqlite,set} = await setup(t)
  const input = {...await bind(),operation:'first',limit:1}
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  await read(input)
  set(start+week-1)
  assert.equal((await read(input)).status,'available')
  set(start+week)
  const paid = {...input,operation:'next'}
  assert.equal((await read(paid)).status,'purchase_required')
  sqlite.exec("INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial")
  const page = (await tool('resource.read',paid)).structuredContent
  assert.equal(page.status,'available')
  assert.equal((await read({...paid,cursor:page.next_cursor})).items[0].uid,'b')
  assert.deepEqual(await read(paid),page)
  assert.equal((await read({...paid,operation:'different'})).status,'purchase_required')
  assert.equal(sqlite.prepare('SELECT SUM(consumed) n FROM delivery').get()?.n,1)
  await api.revokeGrant('bank',3)
  assert.equal((await read(paid)).status,'denied')
})

test('v5_t09 受控端按收到的正文校验落账，原件漂移和跨越授权截止不能交付',async t=>{
  const {api,bind,sqlite,set} = await setup(t)
  const input = {...await bind(),operation:'protected',limit:1}
  const first = await api.read(owner,input,JSON.parse)
  assert.equal(first.status,'available')
  // 已经签发的交付号不能延长被收短的授权时限。
  sqlite.prepare('UPDATE dataset_grant SET expires_at=?').run(start+100)
  await assert.rejects(api.read(owner,input,content=>{
    set(start+100)
    return JSON.parse(content)
  }),{statusCode:409})
  set(start+50)
  sqlite.exec("UPDATE dataset_record SET content='篡改正文' WHERE uid='a'")
  assert.equal((await api.read(owner,input,JSON.parse)).status,'denied')
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM delivery').get()?.n,1)
})

test('v5_t09 同一代次绑定后不能再追加章节，REST 与 MCP 并发读取均受原范围约束',async t=>{
  const {api,bind,read,tool,sqlite} = await setup(t)
  const original = {...await bind(),operation:'old'}
  const added = {...original,scope:'private'}
  await api.allowScope('bank',3,digest(dataset),'fractions')
  const [change,rest,mcp] = await Promise.all([
    api.allowScope('bank',3,digest(dataset),'private').then(()=>true,()=>false),
    read(added), tool('resource.read',added)
  ])
  assert.equal(change,false)
  assert.equal(rest.status,'denied')
  assert.equal(mcp.structuredContent.status,'denied')
  // 即使实时许可表被外部误增，旧绑定仍只拥有受理时的范围。
  sqlite.prepare("INSERT INTO dataset_scope VALUES('bank',3,?,'private')").run(digest(dataset))
  assert.equal((await read(added)).status,'denied')
  assert.equal((await tool('resource.read',added)).structuredContent.status,'denied')
  assert.equal((await read(original)).status,'available')
})

test('v5_t09 来源授权不能代替逐条原文的完整性和题前安全证明',async t=>{
  const {api} = await setup(t)
  for (const quality of [[],approval.quality.slice(1),
    ...[{complete:false},{safe_for_practice:false},{record_digest:digest('其他正文')}]
      .map(change=>[{...approval.quality[0],...change},...approval.quality.slice(1)])]) {
    await assert.rejects(api.hostDataset({...approval,quality},dataset))
  }
  await api.hostDataset(approval,dataset)
})

test('v5_t09 占位、截断、直接给出答案的正文即使误获审核也不能托管',async t=>{
  const {api} = await setup(t)
  for(const content of ['解析加载中','此题暂无详细解析','材料待补充','比较 1/2 和…',
    '题目（已截断）','比较 1/2 和 1/3。正确答案：前者大','【答案】A','解析：先通分。']){
    const changed = {...dataset,records:[{...rows[0],content}]}
    await assert.rejects(api.hostDataset(reviewed(changed),changed))
  }
  await api.hostDataset(approval,dataset)
})

test('v5_t09 读取再核质量证明，重算记录摘要也不能用占位或未审核正文启动试用或扣次',async t=>{
  const {bind,read,tool,sqlite,set} = await setup(t)
  const input = {...await bind(),operation:'invalid',uid:'a'}
  const replace = (content:string)=>sqlite.prepare("UPDATE dataset_record SET content=?,record_digest=? WHERE uid='a'")
    .run(content,digest({...rows[0],content}))
  for(const content of ['解析加载中','此题暂无详细解析','比较 3/5 和 4/5 的大小。']){
    replace(content)
    assert.equal((await read(input)).status,'denied')
    assert.equal((await tool('resource.read',input)).structuredContent.status,'denied')
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_trial WHERE started_at IS NOT NULL').get()?.n,0)
  replace(rows[0].content)
  assert.equal((await read(input)).status,'available')
  set(start+week)
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700);"+
    "INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial")
  replace('未完成的正文…')
  assert.equal((await read({...input,operation:'paid'})).status,'denied')
  assert.equal(sqlite.prepare('SELECT remaining FROM database_entitlement').get()?.remaining,1)
})

for (const pending of [false,true]) test('v5_t09 免费转收费后跨过试用截止不可重交付'+(pending?'待核':'已确认')+'片段',async t=>{
  const {api,bind,read,sqlite,set} = await setup(t)
  const first = {...await bind(),operation:'first'}
  await read(first)
  set(start+week-30000)
  const input = {...first,operation:'old'}
  const page = await read(input)
  if (pending) sqlite.prepare('UPDATE delivery SET obtained_at=NULL WHERE delivery_id=?').run(page.delivery_id)
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700);"+
    "INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial")
  set(start+week-1)
  await assert.rejects(api.read(owner,input,content=>{
    set(start+week)
    return JSON.parse(content)
  }),{statusCode:409})
  assert.equal(sqlite.prepare('SELECT remaining FROM database_entitlement').get()?.remaining,1)
})

test('试用到期后手动刷新只更新过期报价，预检不下单、不扣费或延长试用',async t=>{
  const {bind,send,read,sqlite,set}=await setup(t)
  const q=await bind()
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  const inspect=async()=>(await send('/v1/resources/authorize',q)).body
  assert.deepEqual(await inspect(),{status:'available',database_id:'bank',expires_at:null})
  set(start+1234)
  const first=await read({...q,operation:'first'})
  const trialEnd=start+1234+week
  assert.equal(first.expires_at,trialEnd)
  set(trialEnd-1)
  assert.deepEqual(await inspect(),{status:'available',database_id:'bank',expires_at:trialEnd})
  set(trialEnd)
  const expired=await inspect()
  assert.equal(expired.status,'purchase_required')
  assert.equal(expired.expires_at,trialEnd)
  assert.equal(expired.offer.expires_at,trialEnd+600000)
  set(expired.offer.expires_at-1)
  assert.deepEqual(await inspect(),expired)
  set(expired.offer.expires_at)
  const refreshed=await inspect()
  assert.equal(refreshed.status,'purchase_required')
  assert.equal(refreshed.expires_at,trialEnd)
  assert.notEqual(refreshed.offer.intent,expired.offer.intent)
  assert.equal(refreshed.offer.expires_at,expired.offer.expires_at+600000)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_query').get()?.n,1)
  assert.deepEqual(await read({...q,operation:'after'}),refreshed)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM delivery').get()?.n,1)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_order').get()?.n,0)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM payment').get()?.n,0)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_entitlement').get()?.n,0)
})

test('v5_t09 过期只提示本人该库的报价，模型和伪造确认均不能代为下单',async t=>{
  const {api,bind,read,send,tool,sqlite,set,consent} = await setup(t)
  const q = await bind()
  await read({...q,operation:'first'})
  set(start+week)
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  const decision = (await tool('resource.authorize',q)).structuredContent
  assert.equal(decision.status,'purchase_required')
  const {offer} = decision
  assert.ok(offer?.intent)
  assert.equal(offer.amount,1000)
  assert.equal(offer.currency,'CNY')
  assert.equal(offer.units,1)
  assert.deepEqual(offer.scope,{skill_id:'math',database_id:'bank'})
  assert.equal(offer.confirm_url,'/v1/database-offers/'+offer.intent+'/confirm')
  assert.deepEqual((await read({...q,operation:'next'})).offer,offer)
  const body = {...q,revision:offer.revision}
  assert.equal((await send(offer.confirm_url,{...body,confirmed:true})).code,403)
  assert.equal((await send(offer.confirm_url,body)).code,403)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_order').get()?.n,0)
  consent(offer.intent)
  assert.equal((await send(offer.confirm_url,{...body,scope:'private'})).code,403)
  const [order,concurrent] = await Promise.all([send(offer.confirm_url,body),send(offer.confirm_url,body)])
  assert.deepEqual(concurrent,order)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_order').get()?.n,1)
  assert.equal(order.code,200)
  assert.ok(order.body.order_id)
  assert.deepEqual(await send(offer.confirm_url,body),order)
  await api.revokeGrant('bank',3)
  assert.equal((await send(offer.confirm_url,body)).code,403)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_entitlement').get()?.n,0)
})

test('v5_t09 待购库的原查询不许换条件，过期报价不能确认',async t=>{
  const {bind,read,send,sqlite,set,consent} = await setup(t)
  const q = await bind()
  await read({...q,operation:'first'})
  set(start+week)
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  const original = {...q,operation:'next',uid:'a'}
  const {offer} = await read(original)
  assert.deepEqual((await read(original)).offer,offer)
  consent(offer.intent)
  set(offer.expires_at)
  assert.equal((await send(offer.confirm_url,{...q,revision:offer.revision})).code,403)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_order').get()?.n,0)
  assert.equal((await send('/v1/resources/read',{...original,uid:'b'})).code,409)
})

for (const end of ['撤权','超时','关闭','确认']) test('v5_t09 末次预留的原号双入口待核，不重复报价，'+end+'后复核',async t=>{
  const {api,trial,read,bind,send,tool,sqlite,set} = await setup(t)
  const request = {...await bind(),operation:'last',limit:1}
  await read({...request,operation:'first'})
  set(start+week)
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700);"+
    "INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial")
  const {binding_id,scope,operation,limit} = request
  const source_digest = digest(dataset)
  const query_digest = digest({binding_id,source_digest,scope,limit})
  const fragment = {quality_passed:true,source_digest,content:JSON.stringify([{uid:'a',content:rows[0].content,source_digest}])}
  const held = await trial.reserve({owner,binding_id},{operation,query_digest,page:'-1'},fragment)
  const delivery_id = held.delivery_id!
  assert.ok(delivery_id)
  set(start+week+119999)
  const [rest,mcp] = await Promise.all([read(request),tool('resource.read',request)])
  assert.deepEqual(rest,{status:'checking',delivery_id,database_id:'bank'})
  assert.deepEqual(mcp.structuredContent,rest)
  assert.equal((await send('/v1/resources/read',{...request,limit:2})).code,409)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM offer').get()?.n,0)
  assert.equal(sqlite.prepare('SELECT remaining FROM database_entitlement').get()?.remaining,0)
  if (end==='撤权') {
    await api.revokeGrant('bank',3)
    assert.deepEqual(await read(request),{status:'denied'})
    assert.deepEqual((await tool('resource.read',request)).structuredContent,{status:'denied'})
  } else {
    if (end==='超时') set(start+week+120000)
    if (end==='关闭') await trial.close(delivery_id)
    if (end==='确认') await trial.confirm({delivery_id,obtained_at:start+week+1,fragment_digest:digest(fragment)})
    const next = await read(request)
    assert.equal(next.status,'available')
    assert.equal(next.delivery_id===delivery_id,end==='确认')
    assert.deepEqual((await tool('resource.read',request)).structuredContent,next)
    assert.equal(sqlite.prepare('SELECT SUM(consumed) n FROM delivery').get()?.n,1)
    assert.equal(sqlite.prepare('SELECT remaining FROM database_entitlement').get()?.remaining,0)
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM offer').get()?.n,0)
})

const shortAnswer={
  format:'short-answer-v1' as const,type:'short_answer' as const,topic_path:['面试','沟通'],
  difficulty:'medium' as const,material:'居民反映办理流程不清。',answer:'核实需求并及时回复。',
  scoring_rubric:'说明办理步骤与跟进时间。',explanation:'先听取诉求才能判断原因。',
  origin_sha256:digest('原卷'),locator:'原卷第三页',authority_digest:digest('原判分依据'),
  answer_explanation:{status:'ready',version:1,original_answer:'核实需求并及时回复。',
    original_explanation:'先听取诉求才能判断原因。',markdown:'可以把问题分成受理、协调与反馈三步，逐项确定责任人。'}
}
const oral={uid:'oral',scope:'fractions',content:'你会怎样沟通？',question:shortAnswer}

test('受信排课只读已授权卷次，不交付题目或启动试用，撤权后原请求失效',async t=>{
  const position={paper_id:digest('一卷'),source_file:'一卷.pdf',paper_kind:'practice',number:1,total:1}
  const indexed={...oral,question:{...shortAnswer,interview_paper_position:position}}
  const source={...dataset,records:[indexed,{...indexed,scope:'private',uid:'other',
    question:{...shortAnswer,interview_paper_position:{...position,paper_id:digest('二卷')}}}]}
  let trusted=false
  const {bind,send,sqlite,api}=await setup(t,async()=>({owner,expires_at:start+week,verifiedDelivery:trusted}),source)
  const q=await bind()
  const index=(patch:object={})=>send('/v1/resources/interview-papers',{...q,...patch})
  assert.equal((await index()).code,403)
  trusted=true
  for(const patch of [{scope:'private'},{uid:'oral'},{action:'write'},{operation:'read'}])
    assert.deepEqual((await index(patch)).body,{status:'denied'})
  assert.deepEqual((await index()).body,{status:'available',scope:q.scope,database_id:'bank',data_version:'v1',
    source_digest:digest(source),positions:[{uid:'oral',revision_id:shortAnswer.locator,
      content_digest:shortAnswer.authority_digest,position}]})
  assert.equal(sqlite.prepare('SELECT started_at FROM database_trial').get()?.started_at,null)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_query').get()?.n,0)
  await api.revokeGrant('bank',3)
  assert.deepEqual((await index()).body,{status:'denied'})
})

test('核对卷次期间试用到期时不返回索引，按次权益不被排课消耗',async t=>{
  const position={paper_id:digest('一卷'),source_file:'一卷.pdf',paper_kind:'practice',number:1,total:1}
  const source={...dataset,records:[{...oral,question:{...shortAnswer,interview_paper_position:position}}]}
  let trusted=false
  const {bind,read,send,sqlite,set}=await setup(t,async()=>({owner,expires_at:start+week*2,verifiedDelivery:trusted}),source)
  const q=await bind()
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  assert.equal((await read({...q,operation:'first'})).status,'available')
  trusted=true
  set(start+week-1)
  const path='/v1/resources/interview-papers'
  const prepare=sqlite.prepare.bind(sqlite)
  const original=sqlite.prepare
  let delayed=false
  sqlite.prepare=((sql:string)=>{
    if(sql.includes('interview_paper_position')){
      delayed=true
      set(start+week)
    }
    return prepare(sql)
  }) as typeof sqlite.prepare
  try{
    assert.deepEqual((await send(path,q)).body,{status:'denied'})
    assert.equal(delayed,true)
  }finally{sqlite.prepare=original}
  sqlite.exec("INSERT INTO database_entitlement SELECT 'one',scope_id,'active',1,NULL FROM database_trial")
  assert.equal((await send(path,q)).body.status,'available')
  assert.equal(sqlite.prepare('SELECT remaining FROM database_entitlement').get()?.remaining,1)
})

test('简答和选择题在混合库按格式分页，答题前只交付材料和题面',async t=>{
  const source={...dataset,records:[oral,...structured.records,{...oral,uid:'second'}]}
  const {bind,read,tool,sqlite}=await setup(t,undefined,source)
  const q={...await bind(),operation:'interview',limit:1,format:'short-answer-v1'}
  const page=await read(q)
  assert.equal(page.status,'available')
  assert.ok(page.next_cursor)
  const {format,type,difficulty,material,topic_path}=shortAnswer
  const visible={uid:oral.uid,content:oral.content,source_digest:digest(source),question:{format,type,difficulty,material,topic_path}}
  assert.deepEqual(page.items,[{...visible,projection_digest:digest({...visible,scope:q.scope})}])
  assert.equal((await read({...q,uid:'a',operation:'absent'})).status,'empty')
  const next=(await tool('resource.read',{...q,cursor:page.next_cursor})).structuredContent
  assert.equal(next.items[0].uid,'second')
  assert.deepEqual(next.items[0].question,visible.question)
  assert.equal(next.next_cursor,null)
  const choice=await read({...q,operation:'choice',format:'choice-v1'})
  assert.equal(choice.items[0].uid,'a')
  assert.equal((await read({...q,format:'choice-v1',cursor:page.next_cursor})).status,'denied')
  sqlite.prepare("UPDATE dataset_record SET question_json=replace(question_json,?,?) WHERE uid='oral'")
    .run(shortAnswer.scoring_rubric,'另一套评分规则')
  assert.equal((await read({...q,operation:'altered'})).status,'denied')
})

test('简答题缺少权威依据、答前泄漏或解析错配时拒绝托管',async t=>{
  const {api,sqlite}=await setup(t)
  for(const change of [
    {type:'essay'},{material:'答案：不应可见'},{material:shortAnswer.answer},{answer:''},{scoring_rubric:''},
    {answer_explanation:null},{answer_explanation:{...shortAnswer.answer_explanation,original_answer:'错配'}},
    {answer_explanation:{...shortAnswer.answer_explanation,markdown:shortAnswer.explanation}},
    {answer_explanation:{...shortAnswer.answer_explanation,status:'pending'}},{options:[]},
  ]) {
    const data={...dataset,records:[{...oral,question:{...shortAnswer,...change}}]}
    await assert.rejects(api.hostDataset(reviewed(data),data as typeof dataset))
  }
  assert.equal(sqlite.prepare('SELECT count(*) n FROM hosted_dataset').get()?.n,0)
})

test('完整交付按唯一回执记录覆盖量，未确认和重放均不增加',async t=>{
 const {bind,read,send,sqlite}=await setup(t,async()=>({owner,expires_at:start+week,verifiedDelivery:true}),structured)
 const q={...await bind(),operation:'meter',limit:1}
 const frame=await read(q)
 const usage=()=>sqlite.prepare('SELECT count(*) n FROM resource_usage_v1').get()?.n
 assert.equal(usage(),0)
 for(let i=0;i<2;i++){
  assert.equal((await send('/v1/resources/receipt',{...q,...receipt(frame)})).body.status,'confirmed')
  assert.equal(usage(),1)
 }
 const stored=sqlite.prepare('SELECT * FROM resource_usage_v1').get()!
 assert.equal(stored.uid_hash,digest(['teacher','bank','a']))
 assert.ok(Number(stored.bytes)>0)
 assert.doesNotMatch(JSON.stringify(stored),/比较|分数|correct_ids|fractions/)
})

test('公开库默认无期限，独立启用七天授权，仅确认交付启动，授权撤销及恢复公开实时生效',async t=>{
  const {bind,read,sqlite,set,api}=await setup(t,undefined,dataset,week*4)
  const a=await bind(),b=await bind('other')
  const fetchPage=(base:typeof a,operation:string)=>read({...base,operation,limit:1})
  assert.equal((await fetchPage(a,'free')).status,'available')
  set(start+week+1)
  assert.equal((await fetchPage(a,'still-free')).status,'available')
  set(start+week+5)
  sqlite.exec("INSERT INTO repository_gate VALUES ('math','bank','after_7_days')")
  assert.equal((await api.authorize(owner,a)).status,'available')
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM repository_window').get()?.n,0)
  assert.equal((await fetchPage(a,'start')).status,'available')
  const end=start+week*2+5
  set(end-1)
  assert.equal((await fetchPage(a,'before')).status,'available')
  set(end)
  assert.equal((await fetchPage(a,'end')).status,'denied')
  assert.equal((await fetchPage(b,'other')).status,'available')
  sqlite.exec("INSERT INTO repository_reader VALUES ('math','bank','person',1)")
  assert.equal((await fetchPage(a,'granted')).status,'available')
  sqlite.exec('UPDATE repository_reader SET active=0')
  assert.equal((await fetchPage(a,'granted')).status,'denied')
  sqlite.exec("UPDATE repository_gate SET mode='open'")
  assert.equal((await fetchPage(a,'reopened')).status,'available')
  sqlite.exec("UPDATE repository_profile SET visibility='private'")
  assert.equal((await fetchPage(a,'hidden')).status,'denied')
})

test('受信 v2 预检、取回与回执区分永久开放和按库授权，兼容历史 v1 收件端',async t=>{
  const {bind,send,set,sqlite}=await setup(t,async()=>({owner,expires_at:start+week*4,verifiedDelivery:true}),structured,week*4)
  const base=await bind()
  const q={...base,operation:'a',limit:1}
  const call=async(action:string,data:object)=>(await send('/v2/resources/'+action,data)).body
  const deliver=async(input:object)=>{
    const r=await call('read',input)
    assert.equal(r.status,'receipt_required')
    const ack=await call('receipt',{...input,...receipt(r)})
    assert.equal(ack.status,'confirmed')
    return ack
  }
  assert.equal((await deliver(q)).expires_at,null)
  assert.equal((await call('read',q)).expires_at,null)
  set(start+week+1)
  assert.equal((await call('authorize',base)).expires_at,null)
  assert.equal((await deliver({...q,operation:'still-open'})).expires_at,null)
  sqlite.exec("INSERT INTO repository_gate VALUES ('math','bank','after_7_days')")
  assert.equal((await call('authorize',base)).expires_at,null)
  assert.equal((await deliver({...q,operation:'timed'})).expires_at,start+2*week+1)
  set(start+2*week+1)
  assert.equal((await call('authorize',base)).status,'denied')
  assert.equal((await call('read',q)).status,'denied')
})
test('私库不对外检索，当前团队可发现本人已授权章节并新建绑定，移除成员后原绑定失效',async t=>{
  const {api,sqlite,bind,read}=await setup(t)
  sqlite.exec("UPDATE repository_profile SET visibility='private';INSERT INTO repository_member VALUES('teacher','math','person',1)")
  assert.deepEqual(await api.search(scope),[])
  await assert.rejects(api.fetch(version))
  const bound=await bind()
  const discover=()=>api.grants(owner,{task_id:'task',channel:'public',purpose:'learn'})
  assert.equal((await discover()).items.length,1)
  assert.equal((await read({...bound,operation:'shared'})).status,'available')
  sqlite.exec("UPDATE repository_member SET active=0")
  assert.equal((await discover()).items.length,0)
  assert.equal((await read({...bound,operation:'shared'})).status,'denied')
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync,sign} from 'node:crypto'
import {database} from './database.ts'
import {sample} from './standalone.ts'
import {identity} from '../src/accounts/authorization.ts'
import {digest,transaction} from '../src/db.ts'
import {service} from './approved.ts'
import {buildApp,openPool} from '../src/server.ts'
import {administration} from '../src/rights/administration.ts'

const appKey=generateKeyPairSync('ed25519')
const payKey=generateKeyPairSync('ed25519')
const pem=(key=appKey)=>key.publicKey.export({type:'spki',format:'pem'}).toString()
const keys={issuers:{web:pem()},verifiedReceivers:['web'],confirmationKey:pem(payKey)}
const start=1_700_000_000_000
const claims={iss:'web',sub:'u',owner_version:1,iat:start/1000,exp:start/1000+60,aud:'openskill'}
function ticket(data:object,key=appKey) {
  const encode=(v:object)=>Buffer.from(JSON.stringify(v)).toString('base64url')
  const value=encode({alg:'EdDSA',typ:'openskill+jwt'})+'.'+encode({...claims,...data})
  return {authorization:'Bearer '+value+'.'+sign(null,Buffer.from(value),key.privateKey).toString('base64url')}
}

function memberTicket(action:string,input:object,session='member') {
  return ticket({kind:'member_task',session,action,digest:digest(input)})
}

test('本人查回原报价与订单只接受独立查询票据，不下单，不泄露分账和他人记录',async t=>{
  const {pool,sqlite}=database()
  let now=start
  const app=buildApp(pool,keys,()=>now)
  t.after(async()=>{await app.close();sqlite.close()})
  const principal='p'
  const scope=digest([principal,'math','book'])
  const plan={skill_id:'math',database_id:'book',revision:'r1',publisher:'author',amount:300,currency:'CNY',
    units:null,duration_ms:86400000,author_amount:100}
  sqlite.exec("INSERT INTO principal_link VALUES ('web','u',1,'p',1),('web','other',1,'other',1)")
  sqlite.prepare("INSERT INTO database_trial(scope_id,principal_id,skill_id,database_id) VALUES (?,'p','math','book')").run(scope)
  sqlite.prepare("INSERT INTO pricing VALUES ('math','book','author','r1',300,'CNY',NULL,86400000,100)").run()
  sqlite.prepare("INSERT INTO offer VALUES ('original',?,?,?)").run(scope,JSON.stringify(plan),start+10000)
  const data={iss:'openskill',kind:'offer_status',host:'web',principal_id:principal,digest:digest({intent:'original'})}
  const headers=ticket(data,payKey)
  const send=(h=headers,intent='original',payload={})=>app.inject({method:'POST',url:'/v1/database-offers/'+intent+'/status',headers:h,payload})
  const first=await send()
  assert.equal(first.statusCode,200,first.body)
  assert.deepEqual(first.json(),{intent:'original',scope:{skill_id:'math',database_id:'book'},revision:'r1',
    publisher:'author',amount:300,currency:'CNY',units:null,duration_ms:86400000,expires_at:start+10000,
    quote_status:'current',order:null})
  assert.equal((await send(headers,'another')).statusCode,403)
  assert.equal((await send(headers,'original',{confirmed:true})).statusCode,400)
  assert.equal((await send(ticket({...data,sub:'other',principal_id:'other'},payKey))).statusCode,404)
  for(const principal_id of ['other',undefined,'']){
    const mismatch=await send(ticket({...data,principal_id},payKey))
    assert.equal(mismatch.statusCode,403)
    assert.doesNotMatch(mismatch.body,/publisher|amount|code_url/)
  }
  assert.equal((await send(ticket({...data,owner_version:0},payKey))).statusCode,401)
  assert.equal((await send(ticket({...data,kind:'confirmation'},payKey))).statusCode,403)
  assert.equal((await send(ticket({...data,iss:'web'}))).statusCode,403)
  assert.equal((await send({authorization:'Guest '+'A'.repeat(43)})).statusCode,403)
  assert.equal((await app.inject({method:'POST',url:'/v1/database-offers/original/confirm',headers,payload:{}})).statusCode,403)
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM database_order').get()?.n,0)
  now=start+10000
  assert.equal((await send()).json().quote_status,'expired')
  now=start+12000
  sqlite.prepare("INSERT INTO database_order VALUES ('order','original',?,'cancelled')").run(scope)
  assert.deepEqual((await send()).json().order,{order_id:'order',state:'cancelled',entitlement:null})
  sqlite.exec("UPDATE principal_link SET active=0 WHERE subject='u'")
  assert.equal((await send()).statusCode,401)
})

test('应用登录只恢复本人技能管理身份，不创建或改写个人授权，也不能借票进私库',async t=>{
  const {pool,sqlite}=database()
  let now=start
  const app=buildApp(pool,keys,()=>now)
  t.after(async()=>{await app.close();sqlite.close()})
  const payload={kind:'app_session',session:digest('登录代次')}
  const headers=ticket(payload)
  const request=(h=headers,body={})=>app.inject({method:'POST',url:'/v1/app/session',headers:h,payload:body})
  const first=await request()
  assert.equal(first.statusCode,200,first.body)
  const profile=first.json()
  assert.deepEqual(profile,{id:digest(['openskill:app:v1','web','u']),session:payload.session,
    linked:false,permissions:['catalog:read','package:read'],expires_at:start+60000})
  assert.deepEqual((await request()).json(),profile)
  const automatic=await request(ticket({...payload,association:'application-v1'}))
  assert.deepEqual(automatic.json(),{...profile,association:'application-v1'})
  assert.equal((await request(ticket({...payload,association:'another'}))).statusCode,403)
  assert.notEqual((await request(ticket({...payload,sub:'other'}))).json().id,profile.id)
  assert.equal((await request(headers,{role:'author'})).statusCode,400)
  for(const bad of [ticket({kind:'grants'}),ticket({...payload,role:'guest'}),ticket({...payload,session:''}),
      ticket({...payload,iss:'openskill',host:'web'},payKey),{authorization:'Guest '+'A'.repeat(43)}])
    assert.equal((await request(bad)).statusCode,403)
  const list=await app.inject({method:'POST',url:'/mcp',headers,payload:{jsonrpc:'2.0',id:1,method:'tools/list'}})
  assert.equal(list.json().result.tools.length,3)
  assert.equal((await request(ticket({...payload,exp:claims.iat+61}))).statusCode,403)
  const task={channel:'public',app:'web',purpose:'learn',skill_id:'math',version:'1',
    package_digest:digest('test'),operation:'submit',capability:'outline',input_ref:'ref'}
  const query={channel:'public',purpose:'learn',task_id:'task'}
  const application={...query,access:'application-v1'}
  const listGrants=(body:object)=>app.inject({method:'POST',url:'/v1/grants/list',payload:body,
    headers:ticket({kind:'grants',digest:digest(application)})})
  assert.deepEqual((await listGrants(application)).json(),{items:[],next_cursor:null})
  assert.equal((await listGrants(query)).statusCode,403)
  const described={...query,access:'application-v2'}
  assert.equal((await listGrants(described)).statusCode,403)
  assert.deepEqual((await app.inject({method:'POST',url:'/v1/grants/list',payload:described,
    headers:ticket({kind:'grants',digest:digest(described)})})).json(),{items:[],next_cursor:null})
  for(const [url,body] of [['/v1/grants/list',query],['/v1/tasks',task]] as const){
    const refused=await app.inject({method:'POST',url,headers,payload:body})
    assert.equal(refused.statusCode,403)
    assert.match(refused.json().message,/授权/)
  }
  for(const path of ['me/skills','me/datasets','database-offers/x/confirm']){
    const res=await app.inject({method:'POST',url:'/v1/'+path,headers,payload:{}})
    assert.ok([400,401,403].includes(res.statusCode))
  }
  for(const table of ['principal_link','database_trial','offer','database_order','private_skill'])
    assert.equal(sqlite.prepare('SELECT 1 FROM '+table).get(),undefined)
  sqlite.exec("INSERT INTO principal_link VALUES('web','u',1,'confirmed',1)")
  const linked=(await request()).json()
  assert.equal(linked.linked,true)
  assert.equal(linked.id,profile.id)
  const old=await request(ticket({...payload,owner_version:0}))
  assert.equal(old.statusCode,200)
  assert.equal(old.json().linked,false)
  sqlite.exec('UPDATE principal_link SET active=0')
  assert.equal((await request()).json().linked,false)
  assert.equal(sqlite.prepare('SELECT active FROM principal_link').get()?.active,0)
  assert.deepEqual((await request(ticket({...payload,association:'application-v1'}))).json(),profile)
  assert.equal((await listGrants(application)).statusCode,401)
  now+=60000
  assert.equal((await request()).statusCode,401)
})

test('MCP 只为通过验票的应用列出受限工具，握手及公开下载独立',async t=>{
  const app=buildApp({connect:async()=>{throw Error('枚举不得取数')}},keys,()=>start)
  t.after(async()=>{await app.close()})
  const send=(method:string,headers:Record<string,string>)=>app.inject({method:'POST',url:'/mcp',headers,
    payload:{jsonrpc:'2.0',id:1,method,params:{}}})
  const list=async(headers:Record<string,string>)=>
    (await send('tools/list',headers)).json().result.tools.map((x:{name:string})=>x.name)
  const basic=['catalog.search','version.resolve','package.fetch']
  const bad={authorization:'Bearer invalid'}
  assert.equal((await send('initialize',bad)).json().result.protocolVersion,'2025-06-18')
  assert.deepEqual((await send('ping',bad)).json().result,{})
  assert.equal((await app.inject({method:'POST',url:'/mcp',headers:bad,
    payload:{jsonrpc:'2.0',method:'notifications/initialized'}})).statusCode,202)
  const unverified:Record<string,string>[]=[{},bad,{authorization:'Guest '+'A'.repeat(42)},ticket({kind:'guest'}),
    ticket({kind:'member_task',role:'guest'}),ticket({kind:'resource',exp:claims.iat}),ticket({kind:'member_task'},payKey)]
  assert.deepEqual(await list({authorization:'Guest '+'A'.repeat(43)}),[...basic,'trial.inspect','trial.read'])
  for(const h of unverified)assert.deepEqual(await list(h),basic)
  for(const h of [memberTicket('status',{task_id:'one'}),ticket({kind:'resource',binding_id:'b',scope:'s',uid:null})])
    assert.deepEqual(await list(h),[...basic,'resource.authorize','resource.read','task.submit','task.status','task.cancel'])
})

test('健康与就绪分离，错误不泄露凭据、SQL 或路径，关闭时归还连接池',async t=>{
  let closed=false
  const pool={connect:async()=>{throw Error('private-test-password')},end:async()=>{closed=true}}
  const app=buildApp(pool,keys)
  t.after(async()=>{await app.close()})
  assert.equal((await app.inject('/health')).statusCode,200)
  for (const url of ['/ready','/v1/catalog?app=web&channel=public&purpose=learn']) {
    const reply=await app.inject(url)
    assert.equal(reply.statusCode,503)
    assert.doesNotMatch(reply.body,/private-test-password|SELECT|server.ts/)
  }
  assert.equal((await app.inject('/v1/catalog')).statusCode,400)
  assert.equal((await app.inject('/private-test-password')).body.includes('private-test-password'),false)
  await app.close()
  assert.ok(closed)
})

test('回滚失败剔除损坏连接，同时保留最初异常',async()=>{
  let bad=false
  const pool={connect:async()=>({
    async query(sql:string){if (sql==='ROLLBACK') throw Error('rollback');return {rows:[]}},
    release(failed?:boolean){bad=!!failed}
  })}
  await assert.rejects(transaction(pool,async()=>{throw Error('original')}),/original/)
  assert.ok(bad)
})

test('服务拒绝缺失密码、远程明文数据库和把应用密钥兼作支付确认',()=>{
  const config={database:'openskill',user:'runtime',host:'127.0.0.1',port:5432,tls:false,max:3}
  assert.throws(()=>openPool(config,''),/密码/)
  assert.throws(()=>openPool({...config,host:'remote'},'example'),/TLS/)
  const {pool,sqlite}=database()
  try {assert.throws(()=>buildApp(pool,{...keys,confirmationKey:pem()}),/确认/)}
  finally {sqlite.close()}
})

test('真实路由公开目录和下载，签名限定绑定、章节、题号、用途、有效期及原登录用户输入',async t=>{
  const {pool,sqlite}=database()
  let now=start
  const app=buildApp(pool,keys,()=>now)
  t.after(async()=>{await app.close();sqlite.close()})
  const api=service(pool,()=>now)
  const scope={app:'web',channel:'public',purpose:'learn'}
  const archive=sample('math')
  const source={database_id:'bank',data_version:'1',author:'teacher',records:[
    {uid:'a',scope:'chapter',content:'比较 1/4 和 1/3 的大小。'},
    {uid:'b',scope:'chapter',content:'比较 2/3 和 1/2 的大小。'}]}
  const source_digest=digest(source)
  await api.hostDataset({reviewed:true,permitted:true,source_digest,
    quality:source.records.map(r=>({record_digest:digest(r),complete:true,safe_for_practice:true}))},source)
  const sel={...scope,skill_id:'math',version:'1',package_digest:digest(archive)}
  const manifest={skill_id:'math',version:'1',name:'分数',category:'business',publisher:'teacher',
    package_digest:sel.package_digest,sources:[],capabilities:['outline'],dependencies:[],
    datasets:[{database_id:'bank',data_version:'1',author:'teacher',source_digest,actions:['read']}]}
  await api.publish({...scope,manifest_digest:digest(manifest),rank:1,reviewed:true,permitted:true},manifest,archive)
  const issuer='https://id.example.org/realm',audience='https://os.example.org'
  const buyer=identity(issuer,'buyer')
  sqlite.exec("INSERT INTO principal_link VALUES ('web','u',1,'"+buyer+"',1);"+
    "INSERT INTO dataset_grant VALUES ('grant','"+buyer+"','web','math','1','bank','1',1,'learn','task','read',1900000000000,NULL,0,'u',1,'public')")
  await api.allowScope('grant',1,source_digest,'chapter')
  const query='?'+new URLSearchParams(scope)
  assert.equal((await app.inject('/ready')).statusCode,200)
  assert.equal((await app.inject('/v1/catalog'+query)).json().items[0].skill_id,'math')
  const url='/v1/skills/math/1/package'+query+'&package_digest='+sel.package_digest
  assert.equal((await app.inject(url)).body,archive)
  const post=(url:string,payload:Record<string,unknown>,headers?:Record<string,string>)=>
    app.inject({url,method:'POST',payload,headers})
  const intent={operation:'accept',owner_version:1,task_id:'task',selections:[
    {...sel,grant_id:'grant',grant_version:1,database_id:'bank',action:'read'}]}
  const input={...intent,digest:digest(intent)}
  const bind=ticket({kind:'binding',digest:input.digest})
  assert.equal((await post('/v1/bindings',input)).statusCode,401)
  assert.equal((await post('/v1/bindings',input,ticket({kind:'binding',digest:'other'}))).statusCode,403)
  const reply=await post('/v1/bindings',input,bind)
  assert.equal(reply.statusCode,200,reply.body)
  const [{binding_id}]=reply.json().bindings
  const grant={kind:'resource',binding_id,scope:'chapter',uid:'a'}
  const good=ticket(grant)
  const untrusted=buildApp(pool,{issuers:keys.issuers},()=>start)
  const rejected=await untrusted.inject({method:'POST',url:'/v1/resources/read',
    headers:ticket({...grant,kind:'resource_verified'}),payload:{binding_id,action:'read',scope:'chapter',uid:'a'}})
  assert.equal(rejected.statusCode,403)
  await untrusted.close()
  const read={binding_id,action:'read',scope:'chapter',uid:'a',operation:'read'}
  const call=(headers:Record<string,string>,patch={})=>post('/v1/resources/read',{...read,...patch},headers)
  for(const headers of [bind,ticket({...grant,iss:'unknown'}),ticket({...grant,aud:'other'}),
      ticket({...grant,exp:claims.iat+301}),ticket({...grant,iat:claims.iat+1}),
      ticket(grant,payKey),
      ticket({...grant,binding_id:'other'}),{authorization:good.authorization+'!'}]) {
    assert.ok([401,403].includes((await call(headers)).statusCode))
  }
  for (const change of [{owner_version:2},{sub:'other'}]) {
    const denied=await call(ticket({...grant,...change}))
    assert.equal(denied.statusCode,200)
    assert.deepEqual(denied.json(),{status:'denied'})
  }
  for(const patch of [{uid:'b'},{uid:undefined},{scope:'other'}])
    assert.equal((await call(good,patch)).statusCode,403)
  assert.equal((await post('/v1/database-offers/x/confirm',{...read,revision:'1'},good)).statusCode,403)
  const forged=ticket({kind:'confirmation',iss:'openskill',host:'web',digest:'other'})
  assert.equal((await post('/v1/database-offers/x/confirm',{...read,revision:'1'},forged)).statusCode,401)
  const mcp=(name:string,args:object,headers:Record<string,string>)=>post('/mcp',{
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},headers)
  const bad=await mcp('resource.read',{...read,uid:'b',headers:good},{})
  assert.equal(bad.json().result.isError,true)
  assert.equal(sqlite.prepare('SELECT * FROM database_trial').get(),undefined)
  const signed=ticket({...grant,kind:'resource_verified'})
  const verified={...read,operation:'verified'}
  const unconfirmed=await mcp('resource.read',verified,signed)
  assert.equal(unconfirmed.json().result.structuredContent.status,'denied')
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM delivery').get()?.n,0)
  const page=(await call(signed,verified)).json()
  assert.equal(page.status,'receipt_required')
  const unrelated={...read,operation:'unrelated',limit:1}
  const blocked=await mcp('resource.read',unrelated,signed)
  assert.deepEqual(blocked.json().result.structuredContent,{status:'denied'})
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM database_query WHERE operation='unrelated'").get()?.n,0)
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM offer").get()?.n,0)
  assert.equal(sqlite.prepare('SELECT started_at FROM database_trial').get()?.started_at,null)
  const {delivery_id,items,next_cursor,database_id}=page
  const ack={...verified,delivery_id,receipt_digest:digest({delivery_id,items,next_cursor,database_id})}
  assert.equal((await post('/v1/resources/receipt',ack,good)).statusCode,403)
  assert.equal((await post('/v1/resources/receipt',ack,signed)).json().status,'confirmed')
  assert.equal((await mcp('resource.read',verified,signed)).json().result.structuredContent.delivery_id,delivery_id)
  assert.equal((await call(good,{...unrelated,limit:10})).json().status,'available')
  const first=(await call(good)).json()
  assert.equal(first.items[0].uid,'a')
  assert.equal(first.expires_at,start+604800000)
  assert.equal((await mcp('resource.read',read,good)).json().result.structuredContent.delivery_id,first.delivery_id)
  const task={...sel,capability:'outline',input_ref:'ref',operation:'submit'}
  const guest=ticket({kind:'guest',session:'visitor',digest:digest(task)})
  assert.equal((await mcp('task.submit',task,guest)).json().result.isError,true)
  const denied=await post('/v1/tasks',task,guest)
  assert.equal(denied.statusCode,403)
  assert.match(denied.json().message,/注册或登录/)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM guest_task').get()?.n,0)
  const member=memberTicket('submit',task)
  assert.equal((await mcp('task.submit',{...task,input_ref:'other'},member)).json().result.isError,true)
  const response=(await mcp('task.submit',task,member)).json().result
  assert.doesNotMatch(JSON.stringify(response),/token|expires_at/)
  const accepted=response.structuredContent
  assert.ok(accepted.task_id)
  assert.deepEqual(JSON.parse(response.content[0].text),{task_id:accepted.task_id})
  const other=memberTicket('cancel',accepted,'other')
  const status=memberTicket('status',accepted)
  assert.equal((await mcp('task.cancel',accepted,other)).json().result.isError,true)
  assert.equal((await mcp('task.status',accepted,status)).json().result.structuredContent.state,'pending')
  assert.equal((await post('/v1/tasks/'+accepted.task_id+'/status',{},status)).statusCode,400)
  assert.equal((await post('/v1/tasks/'+accepted.task_id+'/renew',{},memberTicket('renew',accepted,'other'))).statusCode,401)
  sqlite.exec("INSERT INTO pricing VALUES('math','bank','teacher','r1',1000,'CNY',1,NULL,700)")
  now+=60000
  assert.equal((await call(good)).statusCode,401)
  now=first.expires_at
  const fresh={iat:now/1000,exp:now/1000+60,principal_id:buyer}
  const current=ticket({...grant,...fresh})
  const decision=(await call(current)).json()
  assert.equal(decision.status,'purchase_required')
  assert.equal(decision.expires_at,first.expires_at)
  const {offer}=decision
  assert.equal(offer.expires_at,now+600000)
  for(const [name,args] of [['resource.authorize',{binding_id,action:'read',scope:'chapter',uid:'a'}],['resource.read',read]] as const){
    const result=(await mcp(name,args,current)).json().result
    assert.deepEqual(result.structuredContent,decision)
    assert.deepEqual(JSON.parse(result.content[0].text),decision)
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_order').get()?.n,0)
  const target={binding_id,action:'read',scope:'chapter',uid:'a',revision:offer.revision}
  const path='/v1/database-offers/'+offer.intent+'/confirm'
  const confirmation=ticket({...fresh,iss:'openskill',host:'web',kind:'confirmation',
    digest:digest({...target,intent:offer.intent})},payKey)
  assert.equal((await post(path,{...target,uid:'b'},confirmation)).statusCode,403)
  const native={...target,payment_method:'wechat_native'}
  const explicit=ticket({...fresh,iss:'openskill',host:'web',kind:'confirmation',
    digest:digest({...native,intent:offer.intent})},payKey)
  assert.equal((await post(path,native,confirmation)).statusCode,403)
  assert.equal((await post(path,native,explicit)).statusCode,403)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_order').get()?.n,0)
  const channel=buildApp(pool,keys,()=>now,undefined,undefined,{merchantId:'1900000001',appId:'wx1234'})
  t.after(()=>channel.close())
  const direct=service(pool,()=>now,undefined,{merchantId:'1900000001',appId:'wx1234'})
  const missing=()=>direct.confirmOffer({host:'web',subject:'u',owner_version:1},
    {...target,intent:offer.intent,payment_method:'wechat_native'},now+5000,undefined as unknown as string)
  await assert.rejects(missing,/原报价关联/)
  for(const table of ['database_order','native_charge'])
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM '+table).get()?.n,0)
  const send=()=>channel.inject({url:path,method:'POST',headers:explicit,payload:native})
  for(const principal_id of ['other',undefined,'']){
    const wrong=ticket({...fresh,principal_id,iss:'openskill',host:'web',kind:'confirmation',
      digest:digest({...native,intent:offer.intent})},payKey)
    assert.equal((await channel.inject({url:path,method:'POST',headers:wrong,payload:native})).statusCode,403)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_order').get()?.n,0)
  }
  const {buildCheckout}=await import('../src/checkout.ts')
  let sub='buyer',requests=0,active=true,changed=false,fail=false
  const request:typeof fetch=async(url,options)=>{
    assert.equal(options?.redirect,'error')
    if(url===issuer+'/protocol/openid-connect/token')return Response.json({access_token:'local',token_type:'Bearer'})
    if(url===issuer+'/protocol/openid-connect/token/introspect')return Response.json({active,iss:issuer,sub,
      aud:audience,client_id:'cashier',scope:'checkout:confirm',token_type:'Bearer',acr:'2',
      auth_time:now/1000,iat:now/1000,exp:now/1000+600})
    assert.ok(String(url).startsWith(audience+'/v1/'))
    if(String(url).endsWith('/confirm')){
      requests++
      if(fail)throw Error('不能回显内部消息')
    }
    const response=await channel.inject({method:'POST',url:new URL(String(url)).pathname,
      payload:String(options!.body),headers:options!.headers as Record<string,string>})
    const body=response.json()
    if(changed && body.amount)body.amount++
    return Response.json(body,{status:response.statusCode})
  }
  const config={accounts:{issuer,audience,clientId:'api',agentClients:['skillplus'],reviewClient:'control',mfa:'2'},
    trust:keys,checkout:{enabled:true,clientId:'cashier',port:8782}}
  const pem=payKey.privateKey.export({format:'pem',type:'pkcs8'}).toString()
  assert.throws(()=>buildCheckout({...config,checkout:{...config.checkout,enabled:false}},'secret',pem,()=>now,request))
  const web=buildCheckout(config,'secret',pem,()=>now,request)
  t.after(()=>web.close())
  const link=(headers=current,payload:object={...target,intent:offer.intent})=>web.inject({
    method:'POST',url:'/checkout/links',headers,payload})
  for(const reject of [await link(explicit),await link({authorization:'Guest '+'A'.repeat(43)}),
    await link(current,{...target,intent:offer.intent,amount:1}),await link(current,{...target,intent:offer.intent,uid:'b'})]){
    assert.ok([400,401,403].includes(reject.statusCode))
    assert.doesNotMatch(reject.body,/checkout_url/)
  }
  const open=async()=>{
    const entry=await link()
    assert.equal(entry.statusCode,200,entry.body)
    const address=entry.json().checkout_url
    assert.match(address,/^https:\/\/os\.example\.org\/checkout\/open\/[a-zA-Z0-9_-]{43}$/)
    assert.doesNotMatch(entry.body,/principal|owner|chapter|token|code_url/)
    const begin=await web.inject(new URL(address).pathname)
    assert.equal(begin.statusCode,303)
    assert.equal(begin.headers['referrer-policy'],'no-referrer')
    assert.equal((await web.inject(new URL(address).pathname)).statusCode,401)
    const state=new URL(String(begin.headers.location)).searchParams.get('state')!
    const url='/checkout/callback?'+new URLSearchParams({iss:issuer,code:'sample',state})
    const cookie=String(begin.headers['set-cookie']).split(';')[0]
    assert.equal((await web.inject(url)).statusCode,401)
    const callback=await web.inject({url,headers:{cookie}})
    assert.equal(callback.statusCode,303,callback.body)
    assert.equal(callback.headers.location,'/checkout/order')
    assert.match(String(callback.headers['set-cookie']),/HttpOnly/)
    assert.match(String(callback.headers['set-cookie']),/Secure/)
    assert.equal((await web.inject({url,headers:{cookie}})).statusCode,401)
    const next=String(callback.headers['set-cookie']).split(';')[0]
    assert.notEqual(next,cookie)
    return next
  }
  const view=(cookie:string)=>web.inject({url:'/checkout/order',headers:{cookie}})
  const pay=(cookie:string,nonce:string,origin=audience)=>web.inject({url:'/checkout/confirm',method:'POST',
    headers:{cookie,origin,'content-type':'application/x-www-form-urlencoded'},payload:'nonce='+nonce})
  const nonce=(html:string)=>/name="nonce" value="([a-zA-Z0-9_-]{43})"/.exec(html)![1]
  sub='stranger'
  const wrong=await view(await open())
  assert.equal(wrong.statusCode,403)
  assert.doesNotMatch(wrong.body,/teacher|bank|nonce"/)
  sub='buyer'
  const cookie=await open()
  const overview=await view(cookie)
  assert.equal(overview.statusCode,200,overview.body)
  for(const value of ['¥10.00','teacher','math','bank','1 次','确认并获取微信付款码'])assert.ok(overview.body.includes(value))
  assert.equal(overview.headers['cache-control'],'no-store')
  assert.match(String(overview.headers['content-security-policy']),/frame-ancestors 'none'/)
  assert.doesNotMatch(overview.body,/Bearer|weixin:|author_amount|local|openid-connect/)
  assert.equal((await pay(cookie,nonce(overview.body),'https://other.example.org')).statusCode,403)
  assert.equal((await pay(cookie,'bad')).statusCode,403)
  assert.equal((await web.inject({url:'/checkout/confirm',method:'POST',headers:{cookie,origin:audience,
    'content-type':'text/plain'},payload:'nonce='+nonce(overview.body)})).statusCode,403)
  changed=true
  assert.equal((await pay(cookie,nonce(overview.body))).statusCode,409)
  assert.equal((await pay(cookie,nonce(overview.body))).statusCode,403)
  assert.equal(requests,0)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_order').get()?.n,0)
  changed=false
  fail=true
  const failed=await pay(cookie,nonce((await view(cookie)).body))
  assert.equal(failed.statusCode,503)
  assert.doesNotMatch(failed.body,/内部消息/)
  assert.match(failed.body,/重新查询/)
  fail=false
  const retry=nonce((await view(cookie)).body)
  const both=await Promise.all([pay(cookie,retry),pay(cookie,retry)])
  assert.deepEqual(both.map(r=>r.statusCode).sort(),[303,403])
  assert.equal(requests,2)
  assert.match((await view(cookie)).body,/付款码正在生成/)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM native_charge').get()?.n,1)
  const result=await send()
  assert.equal(result.statusCode,200,result.body)
  const original=result.json()
  assert.ok(original.order_id)
  await assert.rejects(missing,/原报价关联/)
  assert.deepEqual((await send()).json(),original)
  assert.deepEqual((await post(path,target,confirmation)).json(),original)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM native_charge').get()?.n,1)
  const viewer=ticket({...fresh,iss:'openskill',host:'web',kind:'offer_status',
    digest:digest({intent:offer.intent})},payKey)
  const lookup=(headers=viewer)=>channel.inject({url:'/v1/database-offers/'+offer.intent+'/status',
    method:'POST',headers,payload:{}})
  assert.equal((await lookup()).json().order.native.state,'queued')
  const code='weixin://wxpay/bizpayurl?pr=xyz'
  sqlite.prepare("UPDATE native_charge SET state='checking',code_url=?").run(code)
  assert.equal((await lookup()).json().order.native.code_url,code)
  sqlite.prepare("UPDATE native_charge SET code_url=?").run('https://example.org/not-a-payment-code')
  assert.doesNotMatch((await view(cookie)).body,/data:image|not-a-payment-code/)
  sqlite.prepare("UPDATE native_charge SET code_url=?").run(code)
  const qr=(await view(cookie)).body
  assert.match(qr,/data:image\/gif;base64,/)
  assert.doesNotMatch(qr,/weixin:|name="nonce"/)
  active=false
  assert.equal((await view(cookie)).statusCode,401)
  active=true
  assert.equal((await lookup(explicit)).statusCode,403)
  sqlite.prepare('UPDATE native_charge SET expires_at=?').run(now)
  assert.equal((await lookup()).json().order.native.code_url,undefined)
  assert.doesNotMatch((await view(cookie)).body,/data:image|name="nonce"/)
  sqlite.exec("UPDATE database_order SET state='cancelled'")
  assert.equal((await lookup()).json().order.native,undefined)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_order').get()?.n,1)
  assert.equal((await app.inject(url)).body,archive)
})

async function taskApp(t:import('node:test').TestContext) {
  const {pool,sqlite}=database()
  const app=buildApp(pool,keys,()=>start)
  t.after(async()=>{await app.close();sqlite.close()})
  const scope={app:'web',channel:'public',purpose:'learn'}
  const archive=sample('math')
  const manifest={skill_id:'math',version:'1',name:'分数',category:'business',publisher:'teacher',
    package_digest:digest(archive),sources:[],capabilities:['outline'],dependencies:[],datasets:[]}
  await service(pool).publish({...scope,manifest_digest:digest(manifest),rank:1,reviewed:true,permitted:true},manifest,archive)
  await administration(pool,()=>start).link({host:'web',subject:'u',owner_version:1},'person',
    {confirmed:true,evidence_digest:digest('本人确认')})
  const input={...scope,skill_id:'math',version:'1',package_digest:digest(archive),
    capability:'outline',operation:'submit',input_ref:'ref'}
  const post=(url:string,payload:object,headers:Record<string,string>)=>app.inject({url,method:'POST',payload,headers})
  const submit=(body:object)=>post('/v1/tasks',body,memberTicket('submit',body))
  return {sqlite,input,manifest,post,submit}
}

for(const transport of ['REST','MCP'])test(transport+' 任务签名仅限原动作和目标，旧票据不能继续使用',async t=>{
  const {sqlite,input,post,submit}=await taskApp(t)
  const a=(await submit(input)).json()
  const b=(await submit({...input,operation:'second'})).json()
  assert.ok(a.task_id && b.task_id && a.task_id!==b.task_id)
  const target={task_id:a.task_id}
  const call=async(action:string,headers:Record<string,string>)=>{
    const args=action==='submit'?input:target
    if(transport==='MCP'){
      const result=(await post('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',
        params:{name:'task.'+action,arguments:args}},headers)).json().result
      return result.isError?result.content[0].text:result.structuredContent
    }
    const response=action==='submit'?await post('/v1/tasks',input,headers):
      await post('/v1/tasks/'+a.task_id+'/'+action,action==='renew'?{}:{token:a.token},headers)
    if(response.statusCode===403)return response.json().message
    assert.equal(response.statusCode,200)
    return response.json()
  }
  for(const action of transport==='REST'?['submit','status','cancel','renew']:['submit','status','cancel']){
    const args=action==='submit'?input:target
    for(const invalid of [
      ticket({kind:'member_task',session:'member',digest:digest(args)}),
      ticket({kind:'member_task',session:'member',action}),
      memberTicket(action==='status'?'cancel':'status',args),
      memberTicket(action,action==='submit'?{...input,input_ref:'other'}:{task_id:b.task_id}),
      memberTicket('submit',action==='submit'?{...input,operation:'other'}:input),
    ])assert.equal(await call(action,invalid),'请核对本次授权的账号和访问范围')
  }
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM guest_credential').get()?.n,2)
  assert.equal((await call('status',memberTicket('status',target))).state,'pending')
  if(transport==='REST')assert.equal((await call('renew',memberTicket('renew',target))).task_id,a.task_id)
  assert.equal((await call('cancel',memberTicket('cancel',target))).state,'cancelled')
  assert.equal(sqlite.prepare('SELECT state FROM guest_task WHERE task_id=?').get(b.task_id)?.state,'pending')
})

test('提交可固定受审清单摘要，拒绝已签名的错版，不写入任务或凭据',async t=>{
  const {input,manifest,submit,sqlite,post}=await taskApp(t)
  const pinned={...input,manifest_digest:digest(manifest)}
  const mismatch={...pinned,manifest_digest:digest('另一份清单')}
  assert.equal((await submit(mismatch)).statusCode,409)
  assert.equal((await post('/v1/tasks',pinned,memberTicket('submit',input))).statusCode,403)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM guest_task').get()?.n,0)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM guest_credential').get()?.n,0)
  const first=(await submit(pinned)).json()
  assert.ok(first.task_id)
  assert.equal((await submit(pinned)).json().task_id,first.task_id)
  assert.equal((await submit(input)).statusCode,409)
  assert.equal(sqlite.prepare('SELECT manifest_digest FROM guest_execution').get()?.manifest_digest,pinned.manifest_digest)
})

test('MCP 明示清单摘要为可选项，按 REST 原提交重放只返回同一任务号',async t=>{
  const {input,manifest,submit,sqlite,post}=await taskApp(t)
  const pinned={...input,manifest_digest:digest(manifest)}
  const headers=memberTicket('submit',pinned)
  const tools=(await post('/mcp',{jsonrpc:'2.0',id:1,method:'tools/list'},headers)).json().result.tools
  const schema=tools.find((tool:{name:string})=>tool.name==='task.submit').inputSchema
  assert.equal(schema.additionalProperties,false)
  assert.deepEqual(schema.properties.manifest_digest,{type:'string'})
  assert.deepEqual([...schema.required].sort(),Object.keys(input).sort())
  const first=(await submit(pinned)).json()
  assert.ok(first.task_id)
  const replay=(await post('/mcp',{jsonrpc:'2.0',id:2,method:'tools/call',
    params:{name:'task.submit',arguments:pinned}},headers)).json().result
  assert.deepEqual(replay.structuredContent,{task_id:first.task_id})
  assert.deepEqual(JSON.parse(replay.content[0].text),{task_id:first.task_id})
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM guest_task').get()?.n,1)
})

test('受理等待事务期间票据过期，不能写入登录任务',async t=>{
  const {pool,sqlite}=database()
  let now=start
  const app=buildApp({async connect(){now+=60000;return pool.connect()}},keys,()=>now)
  t.after(async()=>{await app.close();sqlite.close()})
  const payload={channel:'public',app:'web',purpose:'learn',skill_id:'math',version:'1',
    package_digest:digest('test'),operation:'submit',capability:'outline',input_ref:'ref'}
  const r=await app.inject({url:'/v1/tasks',method:'POST',payload,
    headers:memberTicket('submit',payload,'user')})
  assert.equal(r.statusCode,403)
  assert.match(r.json().message,/票据/)
  assert.equal(sqlite.prepare('SELECT * FROM guest_task').get(),undefined)
})

test('公开版本支持 128 位，REST 和 MCP 返回同一原件，错误地址不回显路径',async t=>{
  const {pool,sqlite}=database()
  const app=buildApp(pool,{issuers:{}})
  t.after(async()=>{await app.close();sqlite.close()})
  const scope={app:'web',channel:'public',purpose:'learn'}
  const archive=sample('math')
  const version='1'.repeat(128)
  const manifest={skill_id:'math',version,name:'分数',category:'business',publisher:'teacher',
    package_digest:digest(archive),sources:[],capabilities:[],dependencies:[],datasets:[]}
  await service(pool).publish({...scope,manifest_digest:digest(manifest),rank:1,reviewed:true,permitted:true},manifest,archive)
  const query=new URLSearchParams({...scope,package_digest:digest(archive)})
  const download=await app.inject('/v1/skills/math/'+version+'/package?'+query)
  assert.equal(download.statusCode,200)
  assert.equal(download.body,archive)
  const reply=await app.inject({method:'POST',url:'/mcp',payload:{jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'package.fetch',arguments:{...scope,skill_id:'math',version,package_digest:digest(archive)}}}})
  assert.equal(reply.json().result.structuredContent.archive,archive)
  for(const suffix of ['broken-%xy','broken-'+version]) {
    const res=await app.inject('/v1/skills/'+suffix)
    assert.ok([400,414].includes(res.statusCode))
    assert.doesNotMatch(res.body,/broken-/)
  }
})

test('上传扫描、数据库交付或订单缺少必要列时就绪检查失败，探测不写业务行',async t=>{
  for(const [table,column] of [['private_skill','lease'],['private_dataset','engine'],
    ['private_skill','manifest_digest'],['private_dataset','source_digest'],
    ['delivery','obtained_at'],['database_trial','started_at'],
    ['offer','plan'],['database_order','state'],['pricing','author_amount']]){
    const {pool,sqlite}=database()
    const app=buildApp(pool,keys)
    t.after(async()=>{await app.close();sqlite.close()})
    const before=sqlite.prepare('SELECT total_changes() AS n').get()
    assert.equal((await app.inject('/ready')).statusCode,200)
    sqlite.exec(`ALTER TABLE ${table} RENAME COLUMN ${column} TO old_column`)
    assert.equal((await app.inject('/ready')).statusCode,503,table+'.'+column)
    assert.deepEqual(sqlite.prepare('SELECT total_changes() AS n').get(),before)
  }
})

test('缺少数据记录表时就绪检查失败',async t=>{
  const {pool,sqlite}=database()
  const app=buildApp(pool,keys)
  t.after(async()=>{await app.close();sqlite.close()})
  sqlite.exec('ALTER TABLE dataset_record DROP COLUMN question_json')
  assert.equal((await app.inject('/ready')).statusCode,503)
  sqlite.exec('DROP TABLE dataset_record')
  assert.equal((await app.inject('/ready')).statusCode,503)
})

for(const configured of [true,false])test('已签名账号未关联或解绑后仅提示本人重新授权，登录入口'+
  (configured?'取自本站配置':'未开通时联系管理员'),async t=>{
  const {pool,sqlite}=database()
  const config={issuer:'https://login.example/realms/openskill',audience:'https://store.example',
    agentClients:['skillplus'],reviewClient:'control',mfa:'2',clientId:'api'}
  const app=buildApp(pool,keys,()=>start,undefined,configured?{config,resolve:async()=>assert.fail('不应请求外部身份服务')}:undefined)
  t.after(async()=>{await app.close();sqlite.close()})
  const admin=administration(pool,()=>start)
  const owner={host:claims.iss,subject:claims.sub,owner_version:claims.owner_version}
  const proof={confirmed:true,evidence_digest:digest('本人确认')}
  const payload={task_id:'task',channel:'public',purpose:'learn'}
  const signed={kind:'grants',digest:digest(payload)}
  const host='attacker.invalid'
  const send=(headers=ticket(signed))=>app.inject({method:'POST',url:'/v1/grants/list',headers:{host,...headers},payload})
  const check=async()=>{
    const response=await send()
    assert.equal(response.statusCode,401)
    const {message}=response.json()
    assert.deepEqual(response.json(),{code:'OPENSKILL_ACCOUNT_REQUIRED',message,
      ...(configured?{login_url:config.audience+'/login'}:{})})
    assert.match(message,/OpenSkill.*返回原应用.*授权/)
    assert.doesNotMatch(message,/游客|attacker|设备码/)
    if(configured){
      assert.ok(message.includes(config.audience+'/login'))
      assert.match(message,/注册.*登录.*请勿.*密码或令牌/)
    }else{
      assert.match(message,/联系管理员/)
      assert.doesNotMatch(message,/https?:|\/login/)
    }
    const mcp=await app.inject({method:'POST',url:'/mcp',headers:{host,...memberTicket('status',{task_id:'task'},'session')},
      payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'task.status',arguments:{task_id:'task'}}}})
    assert.deepEqual(mcp.json().result,{isError:true,content:[{type:'text',text:message}]})
    const query={binding_id:'prior',scope:'chapter',action:'read'}
    const headers=ticket({kind:'resource',binding_id:query.binding_id,scope:query.scope,uid:null})
    const preflight=await app.inject({method:'POST',url:'/v1/resources/authorize',headers,payload:query})
    assert.equal(preflight.statusCode,401)
    assert.deepEqual(preflight.json(),response.json())
    const resource=await app.inject({method:'POST',url:'/mcp',headers,
      payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'resource.authorize',arguments:query}}})
    assert.deepEqual(resource.json().result,mcp.json().result)
  }
  await check()
  for(const [headers,status] of [[ticket(signed,payKey),401],[ticket({...signed,kind:'guest'}),403],
    [ticket({...signed,digest:'other'}),403]] as const){
    const response=await send(headers)
    assert.equal(response.statusCode,status)
    assert.equal(response.json().code,undefined)
  }
  await admin.link(owner,'person',proof)
  assert.deepEqual((await send()).json(),{items:[],next_cursor:null})
  await admin.unlink(owner,'person',proof)
  await check()
})

test('授权列表只接受绑定查询参数的专用票据，不能换任务、冒名或用访客令牌',async t=>{
  const {pool,sqlite}=database()
  let now=start
  const app=buildApp(pool,keys,()=>now)
  t.after(async()=>{await app.close();sqlite.close()})
  sqlite.exec("INSERT INTO principal_link VALUES ('web','u',1,'person',1)")
  const payload={task_id:'t',channel:'public',purpose:'learn'}
  const signed={kind:'grants',digest:digest(payload)}
  const send=(headers={},body=payload)=>app.inject({method:'POST',url:'/v1/grants/list',payload:body,headers})
  assert.equal((await send()).statusCode,401)
  for (const kind of ['guest','binding','resource']) assert.equal((await send(ticket({...signed,kind}))).statusCode,403)
  assert.equal((await send(ticket(signed),{...payload,task_id:'other'})).statusCode,403)
  assert.equal((await send(ticket(signed),{...payload,...{subject:'other'}})).statusCode,400)
  assert.deepEqual((await send(ticket(signed))).json(),{items:[],next_cursor:null})
  now+=60000
  assert.equal((await send(ticket(signed))).statusCode,401)
})

import {channel as dataChannel} from '../src/integration.ts'
import providers from '../src/data-providers.json' with {type:'json'}
test('同一数据请求在受信 REST、任务和 MCP 一致，签名禁止替换，模型不能写',async t=>{
  const {pool,sqlite}=database()
  const app=buildApp(pool,keys,()=>start)
  t.after(async()=>{await app.close();sqlite.close()})
  const contract=providers.contract
  const command={action:'query',question:'2025 年的题量？',dataset:{task_id:'t',binding_id:'b',scope:'s'}}
  const payload={...contract,app:'web',channel:dataChannel,operation:'a'.repeat(36),package_digest:digest(contract),
    input_ref:digest(command),command}
  const headers=memberTicket('submit',payload)
  const call=(url:string,body:object,h=headers)=>app.inject({method:'POST',url,headers:h,payload:body})
  const rest=await call('/v1/data/manage',payload)
  assert.equal(rest.statusCode,200,rest.body)
  assert.equal(rest.json().state,'clarify')
  assert.deepEqual((await call('/v1/tasks',payload)).json(),rest.json())
  assert.equal((await call('/v1/data/manage',{...payload,operation:'b'.repeat(36)})).statusCode,403)
  const rpc={jsonrpc:'2.0',id:1,method:'tools/list'}
  assert.ok((await call('/mcp',rpc)).json().result.tools.some((x:any)=>x.name==='data.query'))
  const tool=(args:object)=>call('/mcp',{...rpc,method:'tools/call',params:{name:'data.query',arguments:args}},memberTicket('submit',args))
  assert.deepEqual((await tool(payload)).json().result.structuredContent,rest.json())
  const write={action:'revoke',doc:'b'.repeat(64)}
  assert.equal((await tool({...payload,command:write,input_ref:digest(write)})).json().result.isError,true)
})

test('同一签名下批读逐项校验，无授权项不得影响其他结果，不可夹写',async t=>{
 const {pool,sqlite}=database()
 const app=buildApp(pool,keys,()=>start)
 t.after(async()=>{await app.close();sqlite.close()})
 const contract=providers.contract
 async function send(items:object[]){
   const command={action:'batch',items}
   const payload={...contract,app:'web',channel:dataChannel,operation:'a'.repeat(36),package_digest:digest(contract),input_ref:digest(command),command}
   return app.inject({method:'POST',url:'/v1/data/manage',headers:memberTicket('submit',payload),payload})
 }
 const item={action:'query',question:'2025年题量？',dataset:{task_id:'t',scope:'s',binding_id:'b'}}
 const valid=await send([item,{...item,question:'单选题题量？'}])
 assert.equal(valid.statusCode,200,valid.body)
 assert.equal(valid.json().items[0].state,'clarify')
 assert.equal(valid.json().items[1].error,401)
 sqlite.exec("INSERT INTO principal_link VALUES ('web','u',1,'p',1)")
 assert.equal((await send([{...item,question:'单选题题量？'}])).json().items[0].error,403)
 assert.equal((await send([item,{action:'revoke'}])).statusCode,400)
 assert.equal((await send(Array(33).fill(item))).statusCode,400)
})

import {report as scanReport} from '../src/registry/scanner.ts'
import {pack as packSession} from '../.agents/skills/skillplus/scripts/share.ts'

test('宿主只可用专票向已关联的本人私库投递课程，重放不创建版本，不接受换包或撤权',async t=>{
  const {pool,sqlite}=database()
  const app=buildApp(pool,{...keys,sessionWriters:['web']},()=>start)
  const standard=buildApp(pool,keys,()=>start)
  t.after(async()=>{await app.close();await standard.close();sqlite.close()})
  const {draft}=packSession({source:'session',publisher:'self',skill_id:'session-'+'a'.repeat(32),
    version:'1.0.0',name:'计数训练',description:'掌握计数方法',steps:['从一个简单示例开始'],
    materials:'必须提供练习材料',database_notes:'无',output:'计数结果',example:'数出圆的个数',recovery:'重新核对'})
  const payload={draft}
  const headers=ticket({kind:'session_private',digest:digest(payload)})
  const request={method:'POST' as const,url:'/v1/app/private-sessions',headers,payload}
  assert.equal((await app.inject(request)).statusCode,401)
  sqlite.exec("INSERT INTO principal_link VALUES('web','u',1,'person',1)")
  assert.equal((await standard.inject(request)).statusCode,403)
  for(const version of ['1.0','x.1.0','1.0.03','1.0.9007199254740993']){
    const invalid={draft:{...draft,manifest:{...draft.manifest,version}}}
    const auth=ticket({kind:'session_private',digest:digest(invalid)})
    assert.equal((await app.inject({...request,headers:auth,payload:invalid})).statusCode,400)
  }
  assert.equal((await app.inject({...request,payload:{draft:{...draft,archive:'different'}}})).statusCode,403)
  const saved=await app.inject(request)
  assert.equal(saved.statusCode,200,saved.body)
  assert.equal(saved.json().scan,'pending')
  assert.equal(saved.json().visibility,'private')
  assert.equal(saved.json().package_digest,draft.manifest.package_digest)
  assert.equal((await app.inject(request)).json().id,saved.json().id)
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM private_skill WHERE owner_id='person'").get()?.n,1)
  sqlite.exec("UPDATE private_skill SET scan='clean',engine='example',scanned_at=10")
  assert.equal((await app.inject(request)).statusCode,409)
  sqlite.prepare('UPDATE private_skill SET scan_digest=?').run(scanReport(sqlite.prepare('SELECT * FROM private_skill').get()!))
  assert.equal((await app.inject(request)).json().scan,'clean')
  sqlite.exec("UPDATE principal_link SET active=0")
  assert.equal((await app.inject(request)).statusCode,401)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM publication_review').get()?.n,0)
})

test('资源目录只展示关联账号自己的最新私库，拒绝冒名、解绑、超页和替换查询',async t=>{
  const {pool,sqlite}=database()
  const app=buildApp(pool,keys,()=>start)
  t.after(async()=>{await app.close();sqlite.close()})
  sqlite.exec("INSERT INTO principal_link VALUES ('web','u',1,'person',1)")
  const command={action:'library',kind:'bank',offset:0,limit:10,query:'数学'}
  const run=(args:object,sign=args)=>{
    const body=(c:object)=>({...providers.contract,app:'web',channel:dataChannel,operation:'b'.repeat(36),
       package_digest:digest(providers.contract),input_ref:digest(c),command:c})
    return app.inject({method:'POST',url:'/v1/data/manage',headers:memberTicket('submit',body(sign)),payload:body(args)})
  }
  for(const id of ['person','other']){
    sqlite.prepare("INSERT INTO private_dataset(id,owner_id,database_id,data_version,source_digest,archive,scan,next_scan) VALUES(?,?,?,?,?,?,?,0)")
      .run(id,id,'数学-'+id,'v1','f'.repeat(64),'不应交付原文','pending')
    sqlite.prepare('INSERT INTO dataset_head VALUES(?,?,?)').run(id,'数学-'+id,id)
  }
  const fingerprint=await run({action:'artifact_identity'})
  assert.deepEqual(fingerprint.json(),{version:1,engine:'artifact_identity',actor:digest(['web','u',1,'person'])})
  assert.equal((await run({action:'artifact_identity',subject:'other'})).statusCode,400)
  const response=await run(command)
  assert.equal(response.statusCode,200,response.body)
  assert.deepEqual(response.json().items,[{kind:'bank',name:'数学-person',data_version:'v1',state:'processing',origin:'private'}])
  assert.equal((await run({...command,query:'英语'})).json().total,0)
  for(let i=0;i<22;i++){
    const id='bank'+i
    sqlite.prepare("INSERT INTO private_dataset(id,owner_id,database_id,data_version,source_digest,archive,scan,next_scan) VALUES(?,?,?,?,?,?,?,0)")
      .run(id,'person',id,'v1','a'.repeat(64),'{}','pending')
    sqlite.prepare('INSERT INTO dataset_head VALUES(?,?,?)').run('person',id,id)
  }
  const pages=await Promise.all([0,10,20].map(async offset=>(await run({...command,query:'bank',offset})).json()))
  assert.deepEqual(pages.map(p=>p.items.length),[10,10,2])
  assert.equal(new Set(pages.flatMap(p=>p.items.map((i:any)=>i.name))).size,22)
  assert.equal((await run({...command,kind:'scene',query:''})).json().total,0)
  assert.equal((await run({...command,query:'英语'},command)).statusCode,403)
  for(const extra of [{subject:'other'},{limit:21},{offset:-1},{kind:'raw'}])
    assert.equal((await run({...command,...extra})).statusCode,400)
  sqlite.exec('UPDATE principal_link SET active=0')
  assert.equal((await run(command)).statusCode,401)
})

test('本人编辑资源锁定版本、扫描、重试和账号代际',async t=>{
 const {pool,sqlite}=database()
 const app=buildApp(pool,{...keys,workspaceWriters:['web']},()=>start)
 t.after(async()=>{await app.close();sqlite.close()})
 const id='xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxx5'.replaceAll('x','f')
 const send=(payload:any,kind='workspace_private')=>app.inject({method:'POST',url:'/v1/app/workspace',
    headers:ticket({kind,digest:digest(payload)}),payload})
 const resource={name:'计数',items:[{stem:'两个红圆和一个蓝圆共几个？',answer:'3',explanation:''}]}
 const save={kind:'bank',action:'save',id,revision:id,base:null,resource}
 const read={kind:'bank',action:'read',id,base:id}
 assert.equal((await send(save)).statusCode,401)
 sqlite.exec("INSERT INTO principal_link VALUES ('web','u',1,'person',1)")
 assert.equal((await send(save,'session_private')).statusCode,403)
 const created=await send(save)
 assert.equal(created.statusCode,200,created.body)
 assert.equal((await send(save)).json().scan,'pending')
 assert.equal((await send(read)).statusCode,409)
 const scan=()=>{
  sqlite.exec("UPDATE private_dataset SET scan='clean',engine='example',scanned_at=10")
  for(const r of sqlite.prepare('SELECT * FROM private_dataset').all())sqlite.prepare('UPDATE private_dataset SET scan_digest=? WHERE id=?').run(scanReport(r),r.id)
 }
 scan()
 assert.deepEqual((await send(read)).json().resource,resource)
 const archive={...read,action:'archive',revision:id.slice(0,-1)+'6'}
 assert.equal((await send(archive)).statusCode,200)
 assert.equal((await send(archive)).json().scan,'pending')
 assert.equal((await send({...archive,action:'restore'})).statusCode,409)
 assert.equal((await send(save)).statusCode,409)
 scan()
 assert.equal((await send({kind:'bank',action:'list',offset:0})).json().items[0].archived,true)
 assert.equal((await send({...archive,base:archive.revision,revision:id.slice(0,-1)+'7',action:'restore'})).statusCode,200)
 assert.equal((await send({...save,kind:'scene'})).statusCode,400)
 assert.equal((await send({...save,kind:'scene',resource:{name:'示例',items:[{label:'圆',x:12,y:4,ms:800}]}})).statusCode,200)
 sqlite.exec("UPDATE principal_link SET active=0")
 assert.equal((await send(read)).statusCode,401)
})

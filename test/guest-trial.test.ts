import {test,type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync} from 'node:crypto'
import {database} from './database.ts'
import {sample} from './standalone.ts'
import {service} from './approved.ts'
import {buildApp} from '../src/server.ts'
import {digest} from '../src/db.ts'
import {administration} from '../src/rights/administration.ts'
import {guest} from '../src/accounts/authorization.ts'
import appSettings from '../application.json' with {type:'json'}

const start=1700000000000,week=168*3600000
const scope={app:'web',channel:'public',purpose:'learn'}
const evidence={confirmed:true,evidence_digest:digest('审核准许指定章节对游客开放')}
const keys={issuers:{web:generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'}).toString()}}
const config={issuer:'https://login.example/realms/os',audience:'https://os.example',clientId:'api',
  agentClients:['skillplus'],reviewClient:'review',mfa:'2'}

async function setup(t:TestContext,open=true,login=true){
  const {sqlite,pool}=database()
  let now=start
  const clock=()=>now
  const api=service(pool,clock),admin=administration(pool,clock)
  const app=buildApp(pool,keys,clock,undefined,login ? {config,async resolve(){throw Error('不得内省')}}:undefined)
  t.after(async()=>{await app.close();sqlite.close()})
  const data={database_id:'bank',data_version:'1',author:'teacher',records:[
    {uid:'a',scope:'chapter',content:'比较 1/2 和 1/4 的大小。'},
    {uid:'b',scope:'chapter',content:'计算三分之一与三分之二的和。'},
    {uid:'c',scope:'private',content:'比较 1/3 和 1/4 的大小。'}]}
  const source_digest=digest(data),archive=sample('math')
  await api.hostDataset({reviewed:true,permitted:true,source_digest,
    quality:data.records.map(r=>({record_digest:digest(r),complete:true,safe_for_practice:true}))},data)
  const manifest={skill_id:'math',version:'1',name:'分数',category:'business',publisher:'teacher',
    package_digest:digest(archive),sources:[],capabilities:[],dependencies:[],
    datasets:[{database_id:'bank',data_version:'1',author:'teacher',source_digest,actions:['read']}]}
  const target={...scope,skill_id:'math',version:'1',package_digest:digest(archive),database_id:'bank'}
  const inspect={...target,manifest_digest:digest(manifest)}
  for(const channel of ['public','other'])
    await api.publish({...scope,channel,rank:1,reviewed:true,permitted:true,manifest_digest:inspect.manifest_digest},manifest,archive)
  const price={...target,amount:3900,revision:'p1',previous:null,author_amount:2000,currency:'CNY',units:2,duration_ms:null}
  await admin.price('teacher',price,evidence)
  const policy={...inspect,operation:'grant',scopes:['chapter'],expires_at:start+10*week}
  const grant=open ? await admin.openTrial(policy,evidence):undefined
  const read={...inspect,operation:'page',scope:'chapter',limit:1}
  const key='Guest '+guest()
  const post=(url:string,payload:object,authorization=key)=>app.inject({method:'POST',url,
    headers:{authorization,host:'bogus.example'},payload})
  const get=(args:object=read,auth?:string)=>post('/v1/trials/read',args,auth)
  const check=(args:object=inspect)=>post('/v1/trials/inspect',args)
  const mcp=async(name:string,args:object)=>(await post('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name,arguments:args}})).json().result
  return {api,admin,sqlite,grant,inspect,read,key,price,post,get,check,mcp,policy,time:(at:number)=>{now=at}}
}

test('签名应用用户可直接使用已审核免费章节，私有、限时、定价和撤销均独立校验',async t=>{
  const {api,sqlite,grant,inspect,admin,price}=await setup(t)
  const owner={host:'web',subject:'user',owner_version:1}
  const query={channel:'public',purpose:'learn',task_id:'task',access:'application-v1' as const}
  const list=()=>api.grants(owner,query)
  assert.deepEqual((await list()).items,[])
  sqlite.exec('DELETE FROM pricing')
  const page=await list()
  assert.equal('bank_name' in page.items[0],false)
  const described=await api.grants(owner,{...query,access:'application-v2'})
  assert.deepEqual(described.items,[{...page.items[0],bank_name:'分数 · 题库 1',question_count:2}])
  const names=appSettings.integration.datasetNames as Record<string,Record<string,string>>
  const original=names.bank
  t.after(()=>{if(original) names.bank=original; else delete names.bank})
  names.bank={'2':'另一个版本'}
  const describe=()=>api.grants(owner,{...query,access:'application-v2'})
  assert.deepEqual(await describe(),described)
  names.bank['1']='分数比较和加法'
  assert.deepEqual((await describe()).items,[{...page.items[0],bank_name:'分数比较和加法',question_count:2}])
  assert.deepEqual(await list(),page)
  names.bank['1']='无效\n名称'
  assert.deepEqual(await describe(),described)
  assert.deepEqual(page.items.map(r=>[r.grant_id,r.scopes,r.public_free]),[[grant!.grant_id,['chapter'],true]])
  const {manifest_digest,...target}=inspect
  const selection={...target,...grant!,action:'read'}
  await assert.rejects(admin.link(owner,'app:v1:other',evidence))
  const intent={task_id:'task',owner_version:1,operation:'apply',selections:[selection]}
  const frozen=sqlite.prepare('SELECT * FROM frozen_grant').get()!
  sqlite.exec('DELETE FROM frozen_grant')
  await assert.rejects(api.accept(owner,{...intent,digest:digest(intent)}))
  sqlite.prepare('INSERT INTO frozen_grant VALUES (?,?,?,?)').run(frozen.grant_id,frozen.grant_version,frozen.source_digest,frozen.scopes)
  const {bindings:[binding]}=await api.accept(owner,{...intent,digest:digest(intent)})
  const check=(scope:string)=>api.authorize(owner,{binding_id:binding.binding_id,action:'read',scope})
  assert.equal((await check('chapter')).status,'available')
  assert.equal((await check('private')).status,'denied')
  await assert.rejects(api.get({...owner,subject:'another'},binding.binding_id))
  await assert.rejects(api.get({...owner,owner_version:2},binding.binding_id))
  const result=await api.read(owner,{binding_id:binding.binding_id,action:'read',scope:'chapter',operation:'first',limit:1},JSON.parse)
  assert.equal(result.status,'available')
  assert.equal(result.items[0].uid,'a')
  await admin.price('teacher',{...price,revision:'p2'},evidence)
  assert.deepEqual((await list()).items,[])
  await assert.rejects(api.get(owner,binding.binding_id))
  sqlite.exec("DELETE FROM pricing; INSERT INTO repository_gate VALUES('math','bank','after_7_days')")
  assert.deepEqual((await list()).items,[])
  await assert.rejects(api.get(owner,binding.binding_id))
  sqlite.exec("DELETE FROM repository_gate; UPDATE repository_profile SET visibility='private' WHERE skill_id='math'")
  assert.deepEqual((await list()).items,[])
  await assert.rejects(api.get(owner,binding.binding_id))
  sqlite.exec("UPDATE repository_profile SET visibility='public' WHERE skill_id='math'")
  await api.revokeGrant(grant!.grant_id,1)
  assert.deepEqual((await list()).items,[])
  await assert.rejects(api.get(owner,binding.binding_id))
})

test('游客只能读取人工批准公开的版本和章节，不能继承私人邀请、伪造主体或写入',async t=>{
  const {admin,sqlite,policy,post,check,get,read,api}=await setup(t,false)
  const owner={host:'web',subject:'user',owner_version:1}
  await admin.link(owner,'person',evidence)
  await admin.grant(owner,{...policy,task_id:'task'},evidence)
  sqlite.exec('UPDATE dataset_grant SET invite_open=1')
  assert.equal((await get()).statusCode,403)
  await assert.rejects(admin.openTrial(policy,{...evidence,confirmed:false}))
  await assert.rejects(admin.openTrial({...policy,manifest_digest:digest('wrong')},evidence))
  const grant=await admin.openTrial(policy,evidence)
  assert.deepEqual(await admin.openTrial(policy,evidence),grant)
  assert.deepEqual((await check()).json(),{status:'available',database_id:'bank',scopes:['chapter'],free:false,expires_at:null})
  assert.equal(sqlite.prepare('SELECT * FROM database_trial').get(),undefined)
  for(const patch of [{operation:'我的会话正文'},{scope:'private'},{action:'write'},{owner},{role:'author'},{channel:'other'},
    {binding_id:'b'},{grant_id:grant.grant_id},{manifest_digest:digest(1)},{receipt_digest:'any'}])
    assert.ok([400,403,409].includes((await get({...read,...patch})).statusCode))
  for(const token of ['Bearer bad','Guest short',''])assert.equal((await get(read,token)).statusCode,401)
  for(const path of ['database-offers/x/confirm','me/skills','me/datasets','admin/reviews/x/decision','tasks','resources/receipt'])
    assert.equal((await post('/v1/'+path,{})).statusCode,403)
  await api.revokeGrant(grant.grant_id,1)
  assert.equal((await get()).statusCode,403)
  assert.equal(sqlite.prepare('SELECT * FROM database_trial').get(),undefined)
})

test('首次有效取得后连续七天，到点拒绝检查、翻页、重放和 MCP，免费和其他游客独立',async t=>{
  const {get,read,check,mcp,time,sqlite,admin,policy,price,api}=await setup(t)
  assert.equal((await get({...read,uid:'none',operation:'empty'})).json().status,'empty')
  assert.equal(sqlite.prepare('SELECT started_at FROM database_trial').get()?.started_at,null)
  const at=start+600000
  time(at)
  const first=(await get()).json()
  assert.equal(first.items[0].uid,'a')
  assert.equal(first.expires_at,at+week)
  assert.ok(first.next_cursor)
  assert.equal(sqlite.prepare('SELECT operation FROM database_query WHERE operation=?').get('page'),undefined)
  const page={...read,cursor:first.next_cursor}
  time(at+week-1)
  assert.equal((await mcp('trial.read',page)).structuredContent.items[0].uid,'b')
  await admin.openTrial({...policy,channel:'other',operation:'other'},evidence)
  time(at+week)
  for(const response of [await check(),await get(page),await get(),await get({...read,channel:'other'})]){
    assert.equal(response.statusCode,403,response.body)
    assert.equal(response.json().code,'guest_trial_expired')
    assert.equal(response.json().login_url,config.audience+'/login')
    assert.match(response.json().message,/7 天.*注册.*登录.*本人确认/)
    assert.doesNotMatch(response.body,/bogus|offer|intent|confirm_url|items|设备码/)
  }
  const failed=await mcp('trial.read',page)
  assert.equal(failed.isError,true)
  assert.ok(failed.content[0].text.includes(config.audience+'/login'))
  assert.equal((await get(read,'Guest '+guest())).json().status,'available')
  assert.equal(await api.fetch(read),sample('math'))
  await admin.price('teacher',{...price,revision:'p2',previous:'p1',amount:0,author_amount:0},evidence)
  assert.equal((await check()).json().free,true)
  const free=(await get(page)).json()
  assert.equal(free.items[0].uid,'b')
  assert.equal(free.expires_at,null)
  await admin.price('teacher',{...price,revision:'p3',previous:'p2'},evidence)
  assert.equal((await get()).statusCode,403)
  for(const table of ['offer','database_order','database_entitlement','principal_link'])
    assert.equal(sqlite.prepare('SELECT * FROM '+table).get(),undefined)
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM database_trial').get()?.n,2)
})

test('游客交付失败不计时，取得时跨越截止回滚，未启用登录也说明具体原因',async t=>{
  const {api,sqlite,read,get,key,time}=await setup(t,true,false)
  const id=digest(['openskill:guest:v1',key.slice(6)])
  await assert.rejects(api.guestRead(id,read,()=>{throw Error('连接中断')}),/连接中断/)
  assert.equal(sqlite.prepare('SELECT * FROM database_trial').get(),undefined)
  assert.equal((await get()).json().status,'available')
  time(start+week-1)
  await assert.rejects(api.guestRead(id,{...read,operation:'late'},payload=>{
    time(start+week)
    return JSON.parse(payload)
  }),{code:'guest_trial_expired'})
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM delivery').get()?.n,1)
  const fail=await get()
  assert.match(fail.json().message,/7 天.*管理员/)
  assert.ok(!('login_url' in fail.json()))
  await api.isolateDataset('bank','1')
  assert.equal((await get()).statusCode,403)
  assert.ok(!('code' in (await get()).json()))
})

test('商业试用先到期时，新增数据期限不延长游客预检或实际读取',async t=>{
  const {sqlite,check,get,time,read}=await setup(t)
  assert.equal((await get()).json().expires_at,start+week)
  sqlite.exec("INSERT INTO repository_gate VALUES ('math','bank','after_7_days')")
  time(start+100)
  assert.equal((await check()).json().expires_at,start+week)
  assert.equal((await get({...read,operation:'second'})).json().expires_at,start+week)
  time(start+week)
  assert.equal((await check()).statusCode,403)
  assert.equal((await get()).statusCode,403)
})

test('未定价的公开数据默认不限期，按库开启独立授权，访问期不影响目录或其他数据',async t=>{
  const {sqlite,check,get,read,time,api,inspect}=await setup(t)
  sqlite.exec("DELETE FROM pricing")
  assert.equal((await check()).json().free,true)
  assert.equal((await get()).json().expires_at,null)
  time(start+2*week)
  assert.equal((await get({...read,operation:'again'})).statusCode,200)
  sqlite.exec("INSERT INTO repository_gate VALUES ('math','bank','after_7_days')")
  assert.equal((await check()).json().free,false)
  assert.equal((await check()).json().expires_at,null)
  const page=await get({...read,operation:'first'})
  assert.equal(page.json().expires_at,start+3*week)
  time(start+3*week)
  assert.equal((await check()).statusCode,403)
  assert.equal((await get({...read,operation:'expired'})).statusCode,403)
  assert.equal((await api.search(inspect)).length,1)
  sqlite.exec("UPDATE repository_gate SET mode='open'")
  assert.equal((await get({...read,operation:'free'})).statusCode,200)
  sqlite.exec("UPDATE repository_profile SET visibility='private'")
  assert.deepEqual(await api.search(inspect),[])
  assert.equal((await get({...read,operation:'private'})).statusCode,404)
})

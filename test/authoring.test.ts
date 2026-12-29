import {test} from 'node:test'
import assert from 'node:assert/strict'
import {database} from './database.ts'
import {sample} from './standalone.ts'
import {buildApp} from '../src/server.ts'
import {service} from '../src/service.ts'
import {digest} from '../src/db.ts'
import {identity,guest,provider,type Accounts} from '../src/accounts/authorization.ts'
import {scanOne} from '../src/registry/scanner.ts'

const issuer='https://login.example/realms/openskill'
const audience='https://store.example'
const config={issuer,audience,agentClients:['skillplus'],reviewClient:'control',mfa:'2',clientId:'api'}
const base=1800000000
const scope={channel:'public',app:'web',purpose:'learn'}
const archive=sample('math')
const owner=identity(issuer,'alice')
const manifest={skill_id:'math',name:'数学',version:'1',category:'business',publisher:owner,
  package_digest:digest(archive),sources:[],capabilities:[],dependencies:[],datasets:[]}
function claim(sub:string,admin=false) {
  return {active:true,token_type:'Bearer',iss:issuer,aud:[audience],sub,client_id:admin?'control':'skillplus',iat:base,exp:base+600,
    auth_time:base,acr:'2',scope:admin?'review:decide':'library:read library:write publication:submit'}
}
function setup() {
  const {pool,sqlite}=database()
  const users:Record<string,object>={alice:claim('alice'),bob:claim('bob'),admin:claim('reviewer',true),
    self:claim('alice',true),noMfa:{...claim('reviewer',true),acr:'1'},spoof:claim('bob',true),
    writeOnly:{...claim('alice'),scope:'library:write'},fake:{...claim('alice'),scope:'review:decide'}}
  let now=base*1000
  const clock=()=>now
  const access:Accounts={config,resolve:async token=>users[token]}
  const app=buildApp(pool,{issuers:{}},clock,undefined,access)
  const allow=(sub:string)=>sqlite.prepare('INSERT INTO review_admin(principal_id,active) VALUES(?,1)').run(identity(issuer,sub))
  allow('reviewer')
  allow('alice')
  async function req(token:string,path:string,payload?:object) {
    const r=await app.inject({method:payload?'POST':'GET',url:'/v1/'+path,
      headers:token?{authorization:token.startsWith('Guest ')?token:'Bearer '+token}:{},...(payload?{payload}:{})})
    return {status:r.statusCode,data:r.json()}
  }
  const save=(data:object={})=>req('alice','me/skills',{manifest,archive,...data})
  const submit=(id:string)=>req('alice','me/skills/'+id+'/submit',{...scope,manifest_digest:digest(manifest)})
  const catalog=()=>service(pool).search(scope)
  const scan=()=>scanOne(pool,async()=>({status:'clean',engine:'ClamAV/1.5.0/31234'}),clock)
  return {app,req,pool,sqlite,save,submit,scan,catalog,clock,tick:(v:number)=>now+=v,users}
}
test('游客账号按随机凭据分离，只有角色相同，无签名跳级或串用',async t=>{
  const {app,req,pool}=setup()
  t.after(()=>app.close())
  const a=guest(),b=guest()
  assert.notEqual(a,b)
  const one=await req('Guest '+a,'account')
  assert.equal(one.status,200)
  assert.match(one.data.id,/^[0-9a-f]{64}$/)
  assert.equal(one.data.role,'guest')
  assert.deepEqual(one,await req('Guest '+a,'account'))
  assert.notEqual(one.data.id,(await req('Guest '+b,'account')).data.id)
  assert.ok(!JSON.stringify(one).includes(a))
  assert.equal((await req('Guest '+a,'me/skills',{manifest,archive})).status,403)
  assert.equal((await req('Guest '+a,'admin/reviews')).status,403)
  for(const path of ['me/skills','me/skills/any/submit','admin/reviews/any/decision','grants/list','tasks','resources/read']){
    for(const token of ['Guest '+a,'']){
      const result=await req(token,path,{})
      assert.equal(result.status,token?403:401)
      assert.match(result.data.message,/注册或登录 OpenSkill/)
    }
  }
  const mcp=async(method:string,params?:object)=>(await app.inject({method:'POST',url:'/mcp',
    headers:{authorization:'Guest '+a},payload:{jsonrpc:'2.0',id:1,method,params}})).json().result
  assert.deepEqual((await mcp('tools/list')).tools.map((item:{name:string})=>item.name),
    ['catalog.search','version.resolve','package.fetch','trial.inspect','trial.read'])
  const anonymous=await app.inject({method:'POST',url:'/mcp',payload:{jsonrpc:'2.0',id:1,method:'tools/call',
    params:{name:'task.submit',arguments:{}}}})
  assert.ok(anonymous.json().result.content[0].text.includes(audience+'/login'))
  assert.match((await mcp('tools/call',{name:'task.submit',arguments:{}})).content[0].text,/注册或登录/)
  assert.equal((await req('spoof','account')).status,403)
  assert.equal((await req('Guest '+one.data.id,'account')).status,401)
  assert.equal((await req('','account')).status,401)
  assert.ok(!('publish' in service(pool)))
})
test('OAuth 校验来源、受众、客户端、时限和最小权限，禁重定向与降级',async t=>{
  const {app,req,users,tick}=setup()
  t.after(()=>app.close())
  for(const delta of [{active:false},{token_type:'Refresh'},{typ:'Refresh'},{token_type:undefined},
    {token_type:'DPoP'},{cnf:{jkt:'bound'}},{aud:'other'},{iss:'other'},{exp:base},{iat:base+1},
    {exp:base+2000},{client_id:'evil'},{sub:''},{scope:[]},{nbf:base+1}]){
    users.invalid={...claim('alice'),...delta}
    assert.equal((await req('invalid','me/skills')).status,401,JSON.stringify(delta))
  }
  assert.equal((await req('bogus','account')).status,401)
  assert.equal((await req('writeOnly','me/skills')).status,403)
  assert.equal((await req('fake','admin/reviews')).status,403)
  assert.equal((await req('noMfa','admin/reviews')).status,403)
  assert.equal((await req('spoof','admin/reviews')).status,403)
  tick(301000)
  assert.equal((await req('admin','admin/reviews')).status,403)
  assert.equal((await req('alice','account')).data.id,owner)
  assert.throws(()=>provider({...config,issuer:'http://not-trusted'},'test'))
  let calls=0
  const p=provider(config,'test',async(url,init)=>{
    assert.equal(String(url),issuer+'/protocol/openid-connect/token/introspect')
    assert.equal(init?.redirect,'error')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.method,'POST')
    assert.equal(new URLSearchParams(String(init?.body)).get('token'),'test-token')
    calls++
    return Response.json(claim('alice'))
  })
  await p.resolve('test-token')
  assert.equal(calls,1)
})
test('未审和退回作品仅作者可查可反复取回，升级另存，身份和审核状态不可伪造',async t=>{
  const {app,req,save,submit,scan,catalog}=setup()
  t.after(()=>app.close())
  assert.equal((await save({reviewed:true})).status,400)
  assert.equal((await save({manifest:{...manifest,publisher:'假冒'}})).status,403)
  const first=await save()
  assert.equal(first.status,200)
  const {id}=first.data
  assert.equal((await save()).data.id,id)
  assert.equal((await save({manifest:{...manifest,name:'同版调包'}})).status,409)
  assert.equal((await req('alice','me/skills')).data.items.length,1)
  assert.equal((await req('bob','me/skills')).data.items.length,0)
  assert.equal((await req('bob','me/skills/'+id)).status,404)
  assert.equal((await req('bob','me/skills/'+id+'/submit',{...scope,manifest_digest:digest(manifest)})).status,404)
  const get=()=>req('alice','me/skills/'+id)
  for(let i=0;i<3;i++)assert.equal((await get()).data.archive,archive)
  assert.deepEqual(await catalog(),[])
  await scan()
  assert.equal((await req('admin','admin/reviews')).data.items.length,0)
  const review=(await submit(id)).data
  const decision={decision:'reject',reason:'请补充来源',review_digest:review.review_digest}
  assert.equal((await req('admin','admin/reviews/'+review.id+'/decision',
    {...decision,reason:'Bearer synthetic-untrusted-example'})).status,400)
  assert.equal((await req('admin','admin/reviews/'+review.id+'/decision',decision)).status,200)
  assert.deepEqual(await catalog(),[])
  assert.equal((await get()).data.archive,archive)
  assert.equal((await get()).data.reviews[0].state,'rejected')
  assert.equal((await save({manifest:{...manifest,version:'2'}})).status,200)
})
test('扫描中断可恢复，检出后阻断传播，作者仍能取回原文',async t=>{
  const {app,save,submit,req,clock,pool,tick,catalog}=setup()
  t.after(()=>app.close())
  const {id}=(await save()).data
  assert.equal((await submit(id)).status,409)
  await scanOne(pool,async()=>{throw Error('断线')},clock)
  assert.equal((await submit(id)).status,409)
  tick(61000)
  await scanOne(pool,async()=>({status:'infected',engine:'ClamAV'}),clock)
  const mine=(await req('alice','me/skills/'+id)).data
  assert.equal(mine.scan,'infected')
  assert.equal(mine.archive,archive)
  assert.equal((await submit(id)).status,409)
  assert.deepEqual(await catalog(),[])
})
test('自动扫描通过仍须不同管理员按冻结摘要放行一次，代理、换包、过期和重放均被拒绝',async t=>{
  const {app,save,req,submit,scan,catalog,sqlite}=setup()
  t.after(()=>app.close())
  const {id}=(await save()).data
  await scan()
  const first=await submit(id)
  assert.equal(first.status,200)
  const review=first.data
  assert.equal((await submit(id)).data.id,review.id)
  assert.deepEqual(await catalog(),[])
  const url='admin/reviews/'+review.id
  assert.equal((await req('admin',url)).data.archive,archive)
  const body={decision:'approve',review_digest:review.review_digest,reason:'已核对内容和传播授权'}
  const decide=(who='admin',payload:object=body)=>req(who,url+'/decision',payload)
  assert.equal((await decide('self')).status,403)
  assert.equal((await decide('alice')).status,403)
  assert.equal((await decide('admin',{...body,review_digest:digest('fake')})).status,409)
  sqlite.prepare("UPDATE private_skill SET archive='替换' WHERE id=?").run(id)
  assert.notEqual((await decide()).status,200)
  sqlite.prepare('UPDATE private_skill SET archive=? WHERE id=?').run(archive,id)
  assert.equal((await decide()).status,200)
  assert.equal((await decide()).status,409)
  assert.equal((await catalog()).length,1)
  assert.equal((await serviceFor(app)).statusCode,200)
  assert.equal(sqlite.prepare('SELECT reviewer FROM publication_review').get()?.reviewer,identity(issuer,'reviewer'))
})
test('紧急隔离停止私库和另一渠道的待审原文交付，保留审核事实与其他版本',async t=>{
  const {app,save,req,submit,scan,pool,sqlite}=setup()
  t.after(()=>app.close())
  const {id}=(await save()).data
  const other=(await save({manifest:{...manifest,version:'2'}})).data.id
  await scan()
  await scan()
  const a=(await submit(id)).data
  const endpoint='me/skills/'+id
  const b=(await req('alice',endpoint+'/submit',{...scope,app:'website',manifest_digest:digest(manifest)})).data
  const pending='admin/reviews/'+b.id
  const approve={decision:'approve',review_digest:a.review_digest,reason:'核验通过'}
  assert.equal((await req('admin','admin/reviews/'+a.id+'/decision',approve)).status,200)
  assert.equal((await req('admin',pending)).data.archive,archive)
  await service(pool).isolateSkill({skill_id:'math',version:'1',manifest_digest:digest(manifest),
    operator:'staff',reason:'需复核原件'})
  const mine=(await req('alice',endpoint)).data
  assert.equal(mine.archive,undefined)
  assert.equal(mine.manifest,undefined)
  assert.equal(mine.isolated,true)
  assert.equal(mine.reviews.length,2)
  const [queued]=(await req('admin','admin/reviews')).data.items
  const path='admin/reviews/'+queued.id
  const detail=await req('admin',path)
  assert.equal(detail.status,200)
  assert.deepEqual(detail.data,{isolated:true,review:{id:b.id,review_digest:b.review_digest}})
  const {review_digest}=detail.data.review
  assert.equal((await submit(id)).status,409)
  assert.equal((await req('admin',path+'/decision',{...approve,review_digest})).status,404)
  assert.equal((await req('admin',path+'/decision',{...approve,review_digest,decision:'reject'})).status,200)
  assert.equal((await req('alice','me/skills/'+other)).data.archive,archive)
  assert.equal(sqlite.prepare('SELECT archive FROM private_skill WHERE id=?').get(id)?.archive,archive)
})
test('历史核验只确认原渠道的已审摘要，换版不重发旧包，隔离立即生效',async t=>{
  const {app,req,save,scan,pool,catalog}=setup()
  t.after(()=>app.close())
  const proof={...scope,manifest_digest:digest(manifest),package_digest:manifest.package_digest}
  const check=(delta={})=>app.inject({method:'GET',url:'/v1/skills/math/1/replay',query:{...proof,...delta}})
  async function publish(version:string){
    const next={...manifest,version}
    const {id}=(await save({manifest:next})).data
    await scan()
    const review=(await req('alice','me/skills/'+id+'/submit',{...scope,manifest_digest:digest(next)})).data
    if(version==='1')assert.equal((await check()).statusCode,404)
    assert.equal((await req('admin','admin/reviews/'+review.id+'/decision',
      {decision:'approve',reason:'核验通过',review_digest:review.review_digest})).status,200)
  }
  await publish('1')
  assert.equal((await check()).statusCode,200)
  await publish('2')
  assert.equal((await catalog())[0].version,'2')
  const api=service(pool)
  await assert.rejects(api.fetch({...scope,skill_id:'math',version:'1',package_digest:manifest.package_digest}))
  const replay=await check()
  assert.equal(replay.headers['cache-control'],'no-store')
  assert.deepEqual(replay.json(),{replay:true})
  for(const delta of [{app:'miniprogram'},{channel:'other'},{purpose:'other'},
    {manifest_digest:digest('other')},{package_digest:digest('other')}]){
    assert.equal((await check(delta)).statusCode,404)
  }
  await api.isolateSkill({skill_id:'math',version:'1',manifest_digest:proof.manifest_digest,
    operator:'staff',reason:'核对来源'})
  assert.equal((await check()).statusCode,404)
  assert.equal((await catalog())[0].version,'2')
})
test('已登记平台可提交工具，发布者显示名不赋予别人提审权，撤销登记立即阻止批准',async t=>{
  const {app,save,req,scan,sqlite}=setup()
  t.after(()=>app.close())
  const publisher='登记平台'
  const draft={...manifest,category:'tool',publisher}
  assert.equal((await save({manifest:draft})).status,403)
  sqlite.prepare('INSERT INTO verified_publisher(publisher,principal_id,platform,active) VALUES(?,?,1,1)').run(publisher,owner)
  const saved=await save({manifest:draft})
  assert.equal(saved.status,200)
  assert.equal((await req('bob','me/skills',{manifest:draft,archive})).status,403)
  await scan()
  const result=await req('alice','me/skills/'+saved.data.id+'/submit',{...scope,manifest_digest:digest(draft)})
  assert.equal(result.status,200)
  const url='admin/reviews/'+result.data.id+'/decision'
  const body={decision:'approve',reason:'确认传播授权',review_digest:result.data.review_digest}
  assert.equal((await req('self',url,body)).status,403)
  sqlite.exec('UPDATE verified_publisher SET active=0')
  assert.equal((await req('admin',url,body)).status,403)
  assert.equal((await req('alice','me/skills/'+saved.data.id)).data.archive,archive)
  sqlite.exec('UPDATE verified_publisher SET active=1')
  assert.equal((await req('admin',url,body)).status,200)
  const path='me/repositories/'+saved.data.id
  const current=(await req('alice',path)).data
  const hidden=(await req('alice',path,{visibility:'private',revision:current.revision})).data
  sqlite.exec('UPDATE verified_publisher SET active=0')
  assert.equal((await req('alice',path,{visibility:'public',revision:hidden.revision})).status,403)
  assert.equal((await req('alice',path)).data.visibility,'private')
})
test('私库拒绝服务凭据、转义空格及带引号的键值，不保存内容',async t=>{
  const {app,save,sqlite,users,req}=setup()
  t.after(()=>app.close())
  users.alice={...claim('alice'),scope:'library:write dataset:write'}
  for(const secret of ['Bearer '+'a'.repeat(20),'Guest\t'+'b'.repeat(43),'{"password":"example"}']){
    const body=archive+secret
    assert.equal((await save({archive:body,manifest:{...manifest,package_digest:digest(body)}})).status,400)
    assert.equal((await save({manifest:{...manifest,sources:[secret]}})).status,400)
    assert.equal((await req('alice','me/datasets',{database_id:'db',data_version:'v',author:owner,
      records:[{scope:'章节',uid:'id',content:secret}]})).status,400)
  }
  for(const table of ['private_skill','private_dataset'])
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM '+table).get()?.n,0)
})
test('拒绝游客时给出可信网址和登录步骤，不能通过 Host 污染链接',async t=>{
  const {app,req}=setup()
  t.after(()=>app.close())
  const user='Guest '+guest()
  const blocked=await app.inject({method:'POST',url:'/v1/me/skills',
    headers:{host:'attacker.invalid',authorization:user},payload:{}})
  assert.equal(blocked.json().login_url,audience+'/login')
  assert.match(blocked.json().message,/注册.*登录.*Agent/)
  assert.match(blocked.json().message,/受信应用.*无需.*注册.*已有账号.*原账号.*关联/)
  for(const [path,token] of [['me/datasets','Guest '+guest()],['me/datasets','bogus'],['me/skills','bogus']]){
    const result=await req(token,path,token==='bogus'?undefined:{})
    assert.equal(result.data.login_url,audience+'/login')
    assert.ok(result.data.message.includes(audience+'/login'))
    assert.match(result.data.message,/新用户.*注册.*已有账号.*登录.*返回 Agent.*授权.*重试/)
    assert.equal(result.data.message.includes('授权数据库'),path.includes('datasets'))
    assert.match(result.data.message,/请勿.*密码或令牌/)
  }
  assert.ok(!blocked.body.includes('attacker.invalid'))
  const login=await app.inject('/login')
  assert.equal(login.statusCode,302)
  assert.equal(login.headers.location,issuer+'/account/')
  assert.equal((await req('','account/login')).data.issuer,issuer)
  assert.equal((await req('alice','admin/reviews')).data.login_url,undefined)
})
test('游客按原入口继续授权，应用资源、绑定和任务不会误导用户走私库登录',async t=>{
  const {app,req}=setup()
  t.after(()=>app.close())
  for(const token of ['', 'Guest '+guest()]){
    for(const path of ['resources/read','resources/authorize','tasks','tasks/example/status','grants/list','bindings']){
      const {data,status}=await req(token,path,{})
      assert.equal(status,token?403:401)
      assert.equal(data.login_url,audience+'/login')
      assert.match(data.message,/注册.*登录.*返回原应用.*授权.*重试/)
      assert.doesNotMatch(data.message,/返回 Agent|设备码/)
    }
    const review=await req(token,'admin/reviews')
    assert.match(review.data.message,/管理员.*多因素验证/)
    assert.doesNotMatch(review.data.message,/设备码/)
    const offer=await req(token,'database-offers/example/confirm',{})
    assert.match(offer.data.message,/原应用.*报价.*本人确认/)
    for(const name of ['resource.read','task.submit']){
      const res=await app.inject({method:'POST',url:'/mcp',headers:token?{authorization:token}:{},
        payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:{}}}})
      const result=res.json().result
      assert.equal(result.isError,true)
      assert.ok(result.content[0].text.includes(audience+'/login'))
      assert.match(result.content[0].text,/返回原应用.*授权.*重试/)
      assert.doesNotMatch(result.content[0].text,/设备码/)
    }
  }
})
test('仅开通下载的实例不把游客引向未启用的登录地址',async t=>{
  const {pool,sqlite}=database()
  const app=buildApp(pool,{issuers:{}})
  t.after(async()=>{await app.close();sqlite.close()})
  const res=await app.inject({method:'POST',url:'/v1/me/skills',headers:{host:'invalid.example',authorization:'Guest '+guest()},payload:{}})
  assert.equal(res.statusCode,403)
  assert.match(res.json().message,/注册或登录.*联系管理员/)
  assert.equal(res.json().login_url,undefined)
  assert.doesNotMatch(res.json().message,/invalid.example|\/login|设备码/)
  assert.equal((await app.inject('/login')).statusCode,503)
  assert.equal((await app.inject('/v1/account/login')).statusCode,503)
  assert.equal((await serviceFor(app)).statusCode,200)
})
function serviceFor(app:ReturnType<typeof buildApp>) {
  return app.inject({method:'GET',url:'/v1/catalog?channel=public&purpose=learn&app=web'})
}

test('私有仓库只能本人和团队访问，公开切换须先审核，撤权后已有引用失效',async t=>{
  const {app,save,req,submit,scan,catalog,sqlite}=setup()
  t.after(()=>app.close())
  const {id}=(await save()).data
  const path='me/repositories/'+id
  const preview='me/skills/'+id+'/share-preview'
  const intent={visibility:'public',manifest_digest:digest(manifest),...scope}
  assert.equal((await req('alice',preview,intent)).status,409)
  assert.equal((await req('bob',preview,intent)).status,404)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM repository_profile').get()?.n,0)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM publication_review').get()?.n,0)
  const team='me/shared-skills/'+id
  const bob=identity(issuer,'bob')
  const update=(revision:number,change:object)=>req('alice',path,{revision,...change})
  assert.equal((await req('alice',path)).data.visibility,'private')
  assert.equal((await req('bob',path)).status,404)
  assert.equal((await update(0,{visibility:'public'})).status,409)
  assert.equal((await update(0,{members:[bob]})).status,200)
  assert.equal((await req('bob',team)).status,404)
  await scan()
  assert.equal((await req('alice',preview,intent)).data.effect,'submit')
  assert.deepEqual(await catalog(),[])
  assert.equal((await req('bob',team)).data.archive,archive)
  assert.equal((await req('bob','me/shared-skills')).data.items[0].id,id)
  assert.equal((await req('bob',path,{revision:1,visibility:'public'})).status,404)
  assert.equal((await update(1,{members:[]})).status,200)
  assert.equal((await update(1,{members:[bob]})).status,409)
  assert.equal((await req('bob',team)).status,404)
  const a=(await submit(id)).data
  assert.equal((await req('admin','admin/reviews/'+a.id+'/decision',{decision:'approve',review_digest:a.review_digest,reason:'合成审核'})).status,200)
  assert.equal((await catalog()).length,1)
  const published=(await req('alice',path)).data
  assert.equal(published.visibility,'public')
  const share='me/skills/'+id+'/share'
  const payload={visibility:'private',manifest_digest:digest(manifest)}
  assert.equal((await req('alice',share,payload)).status,409)
  assert.equal((await req('bob',share,payload)).status,404)
  const hidden=await update(published.revision,{visibility:'private'})
  assert.equal((await req('alice',share,{...payload,visibility:'public',...scope})).status,409)
  assert.equal((await req('alice',share,payload)).data.visibility,'private')
  assert.equal(hidden.status,200)
  assert.deepEqual(await catalog(),[])
  assert.equal((await req('bob',team)).status,404)
  sqlite.exec("UPDATE skill_version SET isolated=1")
  assert.equal((await update(hidden.data.revision,{visibility:'public'})).status,409)
  sqlite.exec("UPDATE skill_version SET isolated=0")
  const pending=(await submit(id)).data
  assert.equal((await update(hidden.data.revision,{visibility:'public'})).status,409)
  assert.equal((await req('alice','me/reviews/'+pending.id+'/withdraw',{})).status,200)
  assert.equal((await update(hidden.data.revision,{visibility:'public'})).status,200)
  assert.equal((await catalog()).length,1)
})

test('公开仓库对每个数据库单独启用或撤销到期授权，成员不能代改',async t=>{
  const {app,users,save,scan,req,catalog,pool,sqlite}=setup()
  t.after(()=>app.close())
  users.alice={...claim('alice'),scope:'library:read library:write publication:submit dataset:write dataset:read'}
  const datasets=['alpha','beta'].map(database_id=>({database_id,data_version:'1',author:owner,source_digest:digest(database_id),actions:['read']}))
  for(const d of datasets){
    const source={author:owner,database_id:d.database_id,data_version:d.data_version,
      records:[{uid:'a',scope:'chapter',content:'比较二分之一和三分之一的大小。'}]}
    d.source_digest=digest(source)
    await service(pool).hostDataset({source_digest:d.source_digest,reviewed:true,permitted:true,
      quality:source.records.map(record=>({record_digest:digest(record),complete:true,safe_for_practice:true}))},source)
  }
  const item={...manifest,datasets}
  const {id}=(await save({manifest:item})).data
  await scan()
  const a=(await req('alice','me/skills/'+id+'/submit',{...scope,manifest_digest:digest(item)})).data
  assert.equal((await req('admin','admin/reviews/'+a.id+'/decision',{decision:'approve',review_digest:a.review_digest,reason:'测试发布'})).status,200)
  const path='me/repositories/'+id
  const current=(await req('alice',path)).data
  assert.deepEqual(current.data,datasets.map(d=>({database_id:d.database_id,mode:'open',readers:[]})))
  const data={database_id:'alpha',mode:'after_7_days',readers:[identity(issuer,'bob')]}
  const change={revision:current.revision,data}
  assert.equal((await req('bob',path,change)).status,404)
  assert.equal((await req('alice',path,{...change,data:{...data,database_id:'unknown'}})).status,400)
  const result=await req('alice',path,change)
  assert.equal(result.status,200)
  assert.deepEqual(result.data.data,[data,current.data[1]])
  assert.equal((await req('alice',path,change)).status,409)
  assert.equal((await catalog()).length,1)
  assert.ok(!JSON.stringify(await catalog()).includes(identity(issuer,'bob')))
  const clear=await req('alice',path,{revision:result.data.revision,data:current.data[0]})
  assert.deepEqual(clear.data.data,current.data)
  const hidden=(await req('alice',path,{visibility:'private',revision:clear.data.revision})).data
  sqlite.exec("UPDATE hosted_dataset SET isolated=1 WHERE database_id='beta'")
  const show=()=>req('alice',path,{visibility:'public',revision:hidden.revision})
  assert.equal((await show()).status,409)
  assert.deepEqual(await catalog(),[])
  sqlite.exec("UPDATE hosted_dataset SET isolated=0 WHERE database_id='beta'")
  const other=await save({manifest:{...item,version:'2'}})
  assert.equal(other.status,200)
  for(const state of ['pending','checking','error']){
    sqlite.prepare("UPDATE private_skill SET scan=? WHERE id=?").run(state,other.data.id)
    assert.equal((await show()).status,409)
  }
})

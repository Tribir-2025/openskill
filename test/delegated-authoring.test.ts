import {test} from 'node:test'
import assert from 'node:assert/strict'
import {scanOne} from '../src/registry/scanner.ts'
import {database} from './database.ts'
import {session} from '../.agents/skills/skillplus/scripts/account.ts'
import {sample} from './standalone.ts'
import {buildApp} from '../src/server.ts'
import {digest} from '../src/db.ts'
import {identity,type Accounts} from '../src/accounts/authorization.ts'

const issuer='https://login.example/realms/openskill'
const audience='https://store.example'
const config={issuer,audience,agentClients:['skillplus'],reviewClient:'control',mfa:'2',clientId:'api'}
const now=1800000000
const target=identity(issuer,'synthetic-owner')
const other=identity(issuer,'synthetic-other')
const actor=identity(issuer,'synthetic-admin')
const archive=sample('math')
const manifest={skill_id:'math',name:'数学',version:'1',category:'business',publisher:target,
  package_digest:digest(archive),sources:[],capabilities:[],dependencies:[],datasets:[]}
const claim=(sub:string,role='admin',scope='authoring:delegate library:read library:write dataset:read dataset:write')=>({
  active:true,token_type:'Bearer',iss:issuer,aud:[audience],sub,client_id:'skillplus',iat:now,exp:now+600,
  auth_time:now,acr:'2',role,scope})
function setup(options?:Parameters<typeof buildApp>[8]){
  const {pool,sqlite}=database()
  const users:Record<string,object>={admin:claim('synthetic-admin'),author:claim('synthetic-owner','author','library:read library:write publication:submit dataset:read dataset:write dataset:submit'),
    reviewer:{...claim('synthetic-admin'),client_id:'control',scope:'review:decide'},
    independent:{...claim('synthetic-reviewer'),client_id:'control',scope:'review:decide'},
    ordinary:claim('synthetic-other','author'),unlisted:claim('synthetic-unlisted'),
    noDelegate:claim('synthetic-admin','admin','library:read library:write dataset:read dataset:write'),
    noWrite:claim('synthetic-admin','admin','authoring:delegate library:read'),
    noRead:claim('synthetic-admin','admin','authoring:delegate library:write'),
    stale:{...claim('synthetic-admin'),auth_time:now-301},weak:{...claim('synthetic-admin'),acr:'1'}}
  const access:Accounts={config,resolve:async token=>users[token]}
  const app=buildApp(pool,{issuers:{}},()=>now*1000,undefined,access,undefined,undefined,undefined,options)
  sqlite.prepare('INSERT INTO authoring_admin(principal_id,active) VALUES (?,1)').run(actor)
  const req=async(token:string,path:string,payload?:object)=>{
    const result=await app.inject({method:payload===undefined?'GET':'POST',url:'/v1/'+path,
      headers:{authorization:'Bearer '+token},...(payload===undefined?{}:{payload})})
    return {status:result.statusCode,data:result.json()}
  }
  const scan=()=>scanOne(pool,async()=>({status:'clean',engine:'ClamAV/1.5.0/31234'}),()=>now*1000)
  return {app,sqlite,req,scan}
}

test('授权管理员代指定作者保存技能及新版本，作者读取并记录操作者',async t=>{
  const {app,sqlite,req}=setup();t.after(()=>app.close())
  const path='admin/owners/'+target+'/skills'
  const first=await req('admin',path,{manifest,archive})
  assert.equal(first.status,200)
  assert.ok(first.data.id)
  const own=await req('author','me/skills/'+first.data.id)
  assert.equal(own.status,200)
  assert.equal(own.data.manifest.publisher,target)
  assert.equal((await req('admin',path+'/'+first.data.id)).status,200)
  assert.equal((await req('admin',path)).data.items.length,1)
  const next=await req('admin',path,{manifest:{...manifest,version:'2'},archive})
  assert.equal(next.status,200)
  assert.notEqual(next.data.id,first.data.id)
  assert.equal((await req('author','me/skills/'+next.data.id)).data.manifest.publisher,target)
  const audit=sqlite.prepare('SELECT * FROM delegated_action').all()
  assert.ok(audit.length>=2)
  assert.ok(audit.every((r:Record<string,unknown>)=>Object.values(r).includes(actor)&&Object.values(r).includes(target)))
  assert.equal((await req('admin',path+'/'+first.data.id+'/submit',{})).status,404)
})

test('代理授权、角色、双因素、权限、目标和撤销均不可绕过',async t=>{
  const {app,sqlite,req}=setup();t.after(()=>app.close())
  const path='admin/owners/'+target+'/skills'
  for(const token of ['ordinary','unlisted','noDelegate','noWrite','stale','weak']){
    const response=await req(token,path,{manifest,archive})
    assert.equal(response.status,403,token)
  }
  assert.equal((await req('admin','admin/owners/'+actor+'/skills',{manifest:{...manifest,publisher:actor},archive})).status,403)
  assert.ok([400,403,404].includes((await req('admin','admin/owners/invalid/skills',{manifest,archive})).status))
  assert.equal((await req('admin',path,{manifest:{...manifest,publisher:other},archive})).status,403)
  assert.equal((await req('noRead',path)).status,403)
  const created=await req('admin',path,{manifest,archive});assert.equal(created.status,200)
  sqlite.prepare('UPDATE authoring_admin SET active=0 WHERE principal_id=?').run(actor)
  assert.equal((await req('admin',path)).status,403)
  assert.equal((await req('admin',path,{manifest:{...manifest,version:'2'},archive})).status,403)
  assert.equal((await req('author','me/skills/'+created.data.id)).status,200)
})

test('管理员代作者创建与读取题库且不能代提审',async t=>{
  const {app,sqlite,req}=setup();t.after(()=>app.close())
  const path='admin/owners/'+target+'/datasets'
  const dataset={database_id:'synthetic-bank',data_version:'1',author:target,
    records:[{uid:'q1',scope:'chapter',content:'比较两个分数的大小。'}]}
  const first=await req('admin',path,dataset)
  assert.equal(first.status,200)
  assert.ok(first.data.id)
  const read=await req('author','me/datasets/'+first.data.id)
  assert.equal(read.status,200)
  assert.equal(read.data.dataset.author,target)
  assert.equal((await req('admin',path+'/'+first.data.id)).status,200)
  assert.equal((await req('admin',path)).data.items.length,1)
  assert.equal((await req('ordinary',path,dataset)).status,403)
  assert.equal((await req('admin',path+'/'+first.data.id+'/submit',{source_digest:digest(dataset)})).status,404)
  sqlite.prepare('UPDATE authoring_admin SET active=0 WHERE principal_id=?').run(actor)
  assert.equal((await req('admin',path)).status,403)
})

const bankPath='admin/owners/'+target+'/datasets'
const baseBank={database_id:'fractions',data_version:'1',author:target,
  records:[{uid:'one',scope:'unit',content:'比较两个分数的大小。'}]}
function hosted(sqlite:ReturnType<typeof database>['sqlite'],bank:typeof baseBank){
  sqlite.prepare('INSERT INTO hosted_dataset(database_id,data_version,author,source_digest,record_count) VALUES (?,?,?,?,?)')
    .run(bank.database_id,bank.data_version,bank.author,digest(bank),bank.records.length)
}
function batch(base:typeof baseBank,version:string){
  const records=[{uid:'extra-'+version,scope:'unit',content:'将分数化为最简分数。'}]
  const meta={database_id:base.database_id,data_version:version,base_digest:digest(base),delta_digest:digest(records),parts:1}
  return {meta,part:{...meta,action:'part',index:0,records}}
}

test('代办新建不能占用他人库号或用托管版本补建缺失的私库，个人草稿保持独立',async t=>{
  const {app,sqlite,req}=setup();t.after(()=>app.close())
  sqlite.prepare('INSERT INTO dataset_publisher(database_id,author) VALUES (?,?)').run('reserved',other)
  hosted(sqlite,{...baseBank,database_id:'historical',author:other})
  hosted(sqlite,baseBank)
  for(const database_id of ['reserved','historical',baseBank.database_id]){
    const result=await req('admin',bankPath,{...baseBank,database_id})
    assert.equal(result.status,409,database_id)
    assert.ok(!JSON.stringify(result.data).includes(other))
  }
  assert.deepEqual((await req('author','me/datasets')).data.items,[])
  assert.equal((await req('author','me/datasets',{...baseBank,database_id:'reserved'})).status,200)
})

test('同作者同版本的私库原件摘要与托管版不符时不能代办追加',async t=>{
  const {app,sqlite,req}=setup();t.after(()=>app.close())
  const saved=await req('author','me/datasets',baseBank)
  hosted(sqlite,{...baseBank,records:[{...baseBank.records[0],content:'计算两个分数的差。'}]})
  const path=bankPath+'/'+saved.data.id
  const {meta,part}=batch(baseBank,'2')
  for(const action of [{...meta,action:'status'},part])
    assert.equal((await req('admin',path+'/append',action)).status,409)
  const read=await req('admin',path)
  assert.equal(read.data.pending_append,null)
  assert.deepEqual(read.data.dataset,baseBank)
  assert.equal((await req('author','me/datasets/'+saved.data.id+'/append',{...meta,action:'status'})).status,200)
})

test('旧版本相符也不能掩盖另一版的摘要冲突，更新私库头后仍须核对历史',async t=>{
  const {app,sqlite,req}=setup();t.after(()=>app.close())
  await req('author','me/datasets',baseBank)
  hosted(sqlite,baseBank)
  const second={...baseBank,data_version:'2'}
  const saved=await req('author','me/datasets',second)
  const path=bankPath+'/'+saved.data.id+'/append'
  const next=batch(second,'3')
  assert.equal((await req('admin',path,next.part)).status,200)
  hosted(sqlite,{...second,records:[{...baseBank.records[0],content:'计算两个分数的和。'}]})
  assert.equal((await req('admin',path,{...next.meta,action:'commit'})).status,409)
  assert.equal((await req('admin',path,{...next.meta,action:'cancel'})).status,200)
  const third={...baseBank,data_version:'3'}
  const head=await req('author','me/datasets',third)
  assert.equal(head.status,200)
  assert.equal((await req('admin',bankPath+'/'+head.data.id+'/append',batch(third,'4').part)).status,409)
  assert.deepEqual((await req('admin',bankPath+'/'+saved.data.id)).data.dataset,second)
})

test('代办追加不能占用仅存于托管库的版本号，未占用的新版本仍可追加',async t=>{
  const {app,sqlite,req}=setup();t.after(()=>app.close())
  const saved=await req('admin',bankPath,baseBank)
  const path=bankPath+'/'+saved.data.id+'/append'
  hosted(sqlite,baseBank)
  const next=batch(baseBank,'2')
  assert.equal((await req('admin',path,next.part)).status,200)
  hosted(sqlite,{...baseBank,data_version:'2'})
  assert.equal((await req('admin',path,{...next.meta,action:'commit'})).status,409)
  assert.equal((await req('admin',path,{...next.meta,action:'cancel'})).status,200)
  assert.equal((await req('admin',path,{...next.meta,action:'status'})).status,409)
  const unused=batch(baseBank,'3')
  assert.equal((await req('admin',path,unused.part)).status,200)
  const done=await req('admin',path,{...unused.meta,action:'commit'})
  assert.equal(done.status,200)
  assert.equal(done.data.saved.data_version,'3')
})

test('匹配托管基线后可连续代办，分片期间发现混合归属须拒绝提交并保留取消和成功回执',async t=>{
  const {app,sqlite,req}=setup();t.after(()=>app.close())
  const saved=await req('admin',bankPath,baseBank)
  const path=bankPath+'/'+saved.data.id+'/append'
  sqlite.prepare('INSERT INTO dataset_publisher(database_id,author) VALUES (?,?)').run(baseBank.database_id,target)
  hosted(sqlite,baseBank)
  const first=batch(baseBank,'2')
  assert.equal((await req('admin',path,first.part)).status,200)
  const commit={...first.meta,action:'commit'}
  const done=await req('admin',path,commit)
  assert.equal(done.status,200)
  const head=bankPath+'/'+done.data.saved.id
  const updated={...baseBank,data_version:'2',records:[...baseBank.records,...first.part.records]}
  const next=batch(updated,'3')
  assert.equal((await req('admin',head+'/append',next.part)).status,200)
  hosted(sqlite,{...baseBank,data_version:'legacy',author:other})
  assert.equal((await req('admin',head+'/append',{...next.meta,action:'commit'})).status,409)
  assert.equal((await req('admin',head+'/append',{...next.meta,action:'cancel'})).status,200)
  assert.equal((await req('admin',bankPath,baseBank)).data.id,saved.data.id)
  assert.deepEqual((await req('admin',path,commit)).data,done.data)
  assert.deepEqual((await req('admin',head)).data.dataset,updated)
  assert.equal((await req('author','me/datasets')).data.items.length,2)
})

test('代办版本保留原作者提审权，经办人切换到审核端也不能自审',async t=>{
  const {app,sqlite,req,scan}=setup();t.after(()=>app.close())
  for(const id of [actor,identity(issuer,'synthetic-reviewer')])
    sqlite.prepare('INSERT INTO review_admin(principal_id,active) VALUES (?,1)').run(id)
  const path='admin/owners/'+target+'/skills'
  const first=await req('admin',path,{manifest,archive})
  assert.equal(first.status,200)
  assert.equal((await req('admin',path,{manifest:{...manifest,name:'变更'},archive})).status,409)
  assert.equal((await req('admin','admin/owners/'+other+'/skills/'+first.data.id)).status,404)
  await scan()
  const submitted=await req('author','me/skills/'+first.data.id+'/submit',{
    manifest_digest:digest(manifest),channel:'public',purpose:'learn',app:'web'})
  assert.equal(submitted.status,200)
  const review='admin/reviews/'+submitted.data.id
  assert.equal((await req('reviewer','admin/reviews')).data.items.length,0)
  assert.equal((await req('reviewer',review)).status,403)
  const input={decision:'reject',reason:'补充说明',review_digest:submitted.data.review_digest}
  assert.equal((await req('reviewer',review+'/decision',input)).status,403)
  assert.equal((await req('independent',review+'/decision',input)).status,200)
})

test('审计写入出错时整笔回滚，技能不会成为无经办记录的孤立版本',async t=>{
  const {app,sqlite,req}=setup();t.after(()=>app.close())
  sqlite.exec("CREATE TRIGGER stop_audit BEFORE INSERT ON delegated_action BEGIN SELECT RAISE(ABORT,'test'); END;")
  const saved=await req('admin','admin/owners/'+target+'/skills',{manifest,archive})
  assert.equal(saved.status,503)
  assert.equal((await req('author','me/skills')).data.items.length,0)
})

test('SkillPlus 管理员贯通作者版本、题库分片追加、幂等回读和独立审核',async t=>{
  const {app,sqlite,req,scan}=setup();t.after(()=>app.close())
  const send:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    const response=await app.inject({method:init?.method==='POST'?'POST':'GET',url:url.pathname+url.search,
      headers:init?.headers as Record<string,string>,payload:init?.body as string|undefined})
    return new Response(response.body,{status:response.statusCode,headers:{'content-type':'application/json'}})
  }
  const cli=session(audience,send,{origin:audience,access_token:'admin'},target)
  assert.equal((await cli.account()).id,actor)
  assert.equal((await cli.account()).role,'admin')
  const one=await cli.save({manifest,archive})
  assert.equal((await cli.reuse(one.id)).manifest.publisher,target)
  const two=await cli.save({manifest:{...manifest,version:'2'},archive})
  assert.notEqual(one.id,two.id)
  assert.equal((await cli.mine()).items.length,2)
  const base={database_id:'lesson',data_version:'1',author:target,records:[{uid:'first',scope:'unit',content:'比较分数'}]}
  const bank=await cli.saveData(base)
  const addition={...base,data_version:'2',records:[{uid:'second',scope:'unit',content:'约分'}]}
  await assert.rejects(cli.saveData({...base,author:actor}))
  assert.equal((await req('admin','admin/owners/'+target+'/datasets',addition)).status,409)
  const saved=await cli.appendData(bank.id,bank.source_digest,addition)
  assert.equal((await cli.appendData(bank.id,bank.source_digest,addition)).id,saved.id)
  assert.equal((await cli.datasets()).items.length,2)
  const stored=await cli.data(saved.id)
  assert.equal(stored.dataset.author,target)
  assert.deepEqual(stored.dataset.records,[...base.records,...addition.records])
  assert.deepEqual((await req('author','me/datasets/'+bank.id)).data.dataset,base)
  assert.equal((await req('admin','me/datasets')).data.items.length,0)
  assert.equal((await req('admin','admin/owners/'+target+'/datasets/'+saved.id+'/append',
    {action:'select',base_digest:saved.source_digest})).status,403)
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM delegated_action WHERE operator_id=? AND owner_id=? AND private_id=? AND action='dataset.commit'").get(actor,target,saved.id)?.n,1)
  for(const id of [actor,identity(issuer,'synthetic-reviewer')])
    sqlite.prepare('INSERT INTO review_admin(principal_id,active) VALUES (?,1)').run(id)
  for(let n=0;n<4;n++)await scan()
  const submitted=await req('author','me/datasets/'+saved.id+'/submit',{source_digest:saved.source_digest})
  assert.equal(submitted.status,200)
  const review='admin/dataset-reviews/'+submitted.data.id
  const input={decision:'reject',reason:'补充说明',review_digest:submitted.data.review_digest}
  assert.equal((await req('reviewer','admin/dataset-reviews')).data.items.length,0)
  assert.equal((await req('reviewer',review)).status,403)
  assert.equal((await req('reviewer',review+'/decision',input)).status,403)
  assert.equal((await req('independent',review+'/decision',input)).status,200)
})

test('启用租户隔离后代办只限同租户，待扫只返回状态，重复上传不重扣',async t=>{
  const {app,req,scan,sqlite}=setup({tenants:{[target]:'group',[actor]:'group',[other]:'outside'}})
  t.after(()=>app.close())
  for(const name of ['skills','datasets']){
    assert.equal((await req('admin','admin/owners/'+other+'/'+name)).status,403)
  }
  const path='admin/owners/'+target+'/'
  const saved=await req('admin',path+'skills',{manifest,archive})
  assert.equal(saved.status,200)
  assert.equal((await req('admin',path+'skills',{manifest,archive})).data.id,saved.data.id)
  assert.equal((await req('admin',path+'skills/'+saved.data.id)).data.archive,undefined)
  assert.equal((await req('author','me/skills/'+saved.data.id)).data.archive,undefined)
  await scan()
  assert.ok((await req('author','me/skills/'+saved.data.id)).data.archive)
  const base={database_id:'unit',data_version:'1',author:target,records:[{uid:'a',scope:'unit',content:'练习'}]}
  const data=await req('admin',path+'datasets',base)
  assert.equal(data.status,200)
  const url=path+'datasets/'+data.data.id
  assert.equal((await req('admin',url)).data.dataset,undefined)
  const records=[{uid:'b',scope:'unit',content:'拓展'}]
  const part={action:'part',index:0,records,parts:1,base_digest:digest(base),database_id:'unit',data_version:'2',delta_digest:digest(records)}
  assert.equal((await req('admin',url+'/append',part)).status,409)
  await scan()
  for(let i=0;i<2;i++)assert.equal((await req('admin',url+'/append',part)).status,200)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM context_meter WHERE actor=?').get(target)?.n,3)
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM context_meter').get()?.n,3)
})

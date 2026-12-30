import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,generateKeyPairSync} from 'node:crypto'
import {gzipSync} from 'node:zlib'
import {database} from './database.ts'
import {sample} from './standalone.ts'
import {digest,transaction,type Connection} from '../src/db.ts'
import {buildApp} from '../src/server.ts'
import {applicationId} from '../src/accounts/identity.ts'
import {identity} from '../src/accounts/authorization.ts'
import {enroll} from '../src/accounts/enroll.ts'
import {approvedArchive} from '../src/accounts/archive.ts'
import {linkInTransaction} from '../src/rights/administration.ts'
import {hostDataset,type Dataset,type Review} from '../src/datasets/hosting.ts'

const issuer='https://id.example/realm',audience='https://catalog.example'
const appName='classroom', now=1800000000
const admin={subject:'registered-operator',id:identity(issuer,'registered-operator')}
const owner={host:appName,subject:'stable-origin-subject',owner_version:2}
const appOwner='app:v1:'+applicationId(owner)
const sourceOwner=digest('math-channel:'+owner.subject)
const hosts={issuers:{[appName]:generateKeyPairSync('ed25519').publicKey.export({format:'pem',type:'spki'}).toString()}}
const scope='authoring:delegate dataset:read dataset:write'
const config={issuer,audience,agentClients:['skillplus'],reviewClient:'audit',mfa:'2',clientId:'api'}
const claim=(sub:string,permissions=scope)=>({active:true,token_type:'Bearer',iss:issuer,aud:[audience],sub,
  client_id:'skillplus',iat:now,exp:now+600,auth_time:now,acr:'2',scope:permissions})
const sessions:Record<string,object>={operator:claim(admin.subject),other:claim('second-operator'),
  ordinary:claim('ordinary','dataset:read dataset:write'),reader:claim(admin.subject,'authoring:delegate dataset:read'),
  weak:{...claim(admin.subject),acr:'1'},expired:{...claim(admin.subject),auth_time:now-301}}

async function fixture(first='比较两个分数的大小。',context?:Parameters<typeof buildApp>[8]){
  const {pool,sqlite}=database()
  const app=buildApp(pool,hosts,()=>now*1000,undefined,{config,resolve:async k=>sessions[k]},
    undefined,undefined,undefined,context)
  for(const id of [admin.id,identity(issuer,'second-operator')])
    sqlite.prepare('INSERT INTO authoring_admin(principal_id,active) VALUES (?,1)').run(id)
  const dataset={database_id:'fractions',data_version:'printed',author:sourceOwner,records:[
    {uid:'q1',scope:'compare',content:first},
    {uid:'q2',scope:'reduce',content:'将分数化为最简分数。'}]}
  const source=digest(dataset)
  await transaction(pool,db=>hostDataset(db,{reviewed:true,permitted:true,source_digest:source,
    quality:dataset.records.map(r=>({record_digest:digest(r),complete:true,safe_for_practice:true}))},dataset))
  const archive=sample('math')
  const manifest={skill_id:'math',name:'数学',version:'1',publisher:'分数练习社',category:'business',
    package_digest:digest(archive),sources:[],capabilities:[],dependencies:[],datasets:[
      {database_id:dataset.database_id,data_version:dataset.data_version,author:sourceOwner,actions:['read'],source_digest:source}]}
  sqlite.prepare('INSERT INTO skill_publisher VALUES (?,?)').run('math',manifest.publisher)
  sqlite.prepare('INSERT INTO skill_version(skill_id,version,manifest,manifest_digest,archive) VALUES (?,?,?,?,?)')
    .run('math','1',JSON.stringify(manifest),digest(manifest),archive)
  sqlite.prepare('INSERT INTO publication VALUES (?,?,?,?,?,?,?)').run('math-channel',appName,'learn','math','1',digest(manifest),1)
  const approval={mode:'archive-v1' as const,issuer,admin,owner,evidence_digest:digest('verified source approval'),
    historical_owner:sourceOwner,record_count:2,publisher:manifest.publisher,
    selection:{channel:'math-channel',app:appName,purpose:'learn',skill_id:'math',version:'1',package_digest:digest(archive)},
    manifest_digest:digest(manifest),database_id:'fractions',data_version:'printed'}
  async function register(change:Partial<typeof approval>={}){
    const request={...approval,...change}
    const preview=await enroll(pool,issuer,{...request,confirmed:false},hosts)
    assert.ok('review_digest' in preview)
    const reply=await enroll(pool,issuer,{...request,confirmed:true,reviewed:preview.review_digest},hosts)
    assert.ok('grant_id' in reply)
    return reply.grant_id
  }
  async function request(token:string,path:string,body?:object){
    const r=await app.inject({method:body?'POST':'GET',url:'/v1/admin/'+path,headers:{authorization:'Bearer '+token},
      ...(body?{payload:body}:{})})
    return {status:r.statusCode,value:r.json()}
  }
  const count=(table:string)=>sqlite.prepare('SELECT count(*) AS total FROM '+table).get()?.total
  return {app,sqlite,pool,source,request,register,approval,dataset,count}
}

test('已批准的原应用作者可在没有个人登录的情况下由实名管理员核对并恢复精确原件',async t=>{
  const f=await fixture();t.after(()=>f.app.close())
  const grant=await f.register()
  assert.match(grant,/^[a-f0-9]{64}$/)
  assert.equal(await f.register(),grant)
  const root='archives/'+grant
  const preview=await f.request('operator',root+'/recover',{})
  assert.equal(preview.status,200)
  assert.equal(preview.value.source_digest,f.source)
  assert.equal(preview.value.record_count,2)
  assert.equal(preview.value.author,sourceOwner)
  assert.equal(Object.keys(preview.value).length,6)
  assert.equal(preview.value.review_digest,digest(['recover-archive-v1',grant,f.source]))
  assert.equal(preview.value.saved,undefined)
  assert.equal(preview.value.records,undefined)
  assert.equal(f.count('private_dataset'),0)
  const confirm={reviewed:preview.value.review_digest}
  assert.equal((await f.request('operator',root+'/recover',{reviewed:'0'.repeat(64)})).status,409)
  const result=await f.request('operator',root+'/recover',confirm)
  assert.equal(result.status,200)
  assert.equal(Object.keys(result.value).length,7)
  assert.equal(result.value.saved.scan,'pending')
  assert.equal((await f.request('operator',root+'/recover',confirm)).value.saved.id,result.value.saved.id)
  const read=await f.request('operator',root+'/datasets/'+result.value.saved.id)
  assert.deepEqual(read.value.dataset,f.dataset)
  assert.equal(read.value.head_id,result.value.saved.id)
  assert.equal(f.count('private_dataset'),1)
  assert.equal(f.sqlite.prepare('SELECT owner_id FROM private_dataset').get()?.owner_id,appOwner)
  assert.equal(f.count('principal_link'),0)
  assert.equal(f.count('dataset_review'),0)
  assert.equal(f.count('hosted_dataset'),1)
  assert.equal(f.sqlite.prepare("SELECT operator_id FROM delegated_action WHERE action='dataset.save'").get()?.operator_id,admin.id)
})

test('登记只接受同站独立审批、可信应用和已登记管理员，不能随意认领或撤销后覆盖',async t=>{
  const f=await fixture();t.after(()=>f.app.close())
  for(const change of [
    {historical_owner:admin.id},{admin:{subject:'unregistered',id:identity(issuer,'unregistered')}},
    {manifest_digest:digest('stale')},{owner:{...owner,host:'unknown'}},{owner:{...owner,owner_version:-1}},
    {data_version:'retired'},{database_id:'other'},{record_count:3},{publisher:'其他作者'},
    {evidence_digest:'bad'},{historical_owner:digest('different owner')},
    {selection:{...f.approval.selection,package_digest:digest('other package')}}
  ])await assert.rejects(f.register(change))
  assert.equal(f.count('dataset_archive_grant'),0)
  const grant=await f.register()
  await assert.rejects(f.register({owner:{...owner,subject:'someone-else'}}))
  await assert.rejects(f.register({owner:{...owner,owner_version:3}}))
  f.sqlite.prepare('UPDATE dataset_archive_grant SET active=0').run()
  await assert.rejects(f.register())
  assert.equal((await f.request('operator','archives/'+grant+'/recover',{})).status,403)
  assert.equal(f.count('private_dataset'),0)
})

test('登记编号不能越权，拒绝过期、普通身份、跨管理员、代提审和冒充个人作者',async t=>{
  const f=await fixture();t.after(()=>f.app.close())
  const root='archives/'+await f.register()
  for(const token of ['ordinary','other','weak','expired']){
    assert.equal((await f.request(token,root+'/recover',{})).status,403)
    assert.equal((await f.request(token,root+'/datasets')).status,403)
  }
  const inspect=await f.request('reader',root+'/recover',{})
  assert.equal(inspect.status,200)
  assert.equal((await f.request('reader',root+'/recover',{reviewed:inspect.value.review_digest})).status,403)
  assert.equal((await f.request('operator',root+'/datasets',f.dataset)).status,404)
  assert.equal((await f.request('operator','owners/'+sourceOwner+'/datasets')).status,403)
  assert.equal((await f.request('operator',root+'/datasets/any/submit',{})).status,404)
  assert.equal((await f.request('operator',root+'/recover',{records:f.dataset.records})).status,400)
  assert.equal(f.count('private_dataset'),0)
  f.sqlite.prepare('UPDATE authoring_admin SET active=0').run()
  assert.equal((await f.request('operator',root+'/recover',{})).status,403)
})

test('缺件、跨章节错序、审核摘要变化和版本隔离均拒绝恢复',async t=>{
  for(const sql of [
    "DELETE FROM dataset_record WHERE position=0",
    "UPDATE dataset_record SET position=0 WHERE position=1",
    "UPDATE dataset_record SET content='被改写的原件' WHERE position=0",
    "UPDATE dataset_record SET quality_digest='invalid' WHERE position=0",
    'UPDATE hosted_dataset SET isolated=1',
    "UPDATE dataset_publisher SET author='someone-else'",
    "UPDATE publication SET approved_digest='stale'",
    "INSERT INTO repository_profile(owner_id,skill_id,visibility,published) VALUES ('other','math','public',1)",
    "INSERT INTO verified_publisher(publisher,principal_id,platform,active) VALUES ('分数练习社','other',0,1)",
    "INSERT INTO principal_link VALUES ('classroom','stable-origin-subject',2,'other',1)"
  ]){
    const f=await fixture();t.after(()=>f.app.close())
    const root='archives/'+await f.register()
    const preview=await f.request('operator',root+'/recover',{})
    assert.equal(preview.status,200)
    f.sqlite.exec(sql)
    const failure=await f.request('operator',root+'/recover',{reviewed:preview.value.review_digest})
    assert.ok([403,404,409].includes(failure.status),sql+' '+failure.status)
    assert.equal(f.count('private_dataset'),0)
    assert.equal(f.count('dataset_head'),0)
  }
})

test('承接后追加仅限登记库，提交重放保留最新头与原件，历史作者不能代选基线',async t=>{
  const f=await fixture();t.after(()=>f.app.close())
  const root='archives/'+await f.register()
  const preview=await f.request('operator',root+'/recover',{})
  const confirm={reviewed:preview.value.review_digest}
  const base=(await f.request('operator',root+'/recover',confirm)).value.saved
  const records=[{uid:'q3',scope:'compare',content:'给出两个相等的分数。'}]
  const meta={database_id:'fractions',data_version:'expanded',base_digest:f.source,delta_digest:digest(records),parts:1}
  const path=root+'/datasets/'+base.id
  const send=(body:object)=>f.request('operator',path+'/append',body)
  assert.equal((await send({action:'select',base_digest:f.source})).status,403)
  assert.equal((await send({action:'discard',operation:digest('someone')})).status,403)
  const part={...meta,index:0,action:'part',records}
  for(const data_version of [' expanded','expanded ','bad\nversion'])
    assert.equal((await send({...part,data_version})).status,400)
  assert.equal((await send({...part,database_id:'foreign'})).status,409)
  assert.equal((await send(part)).status,200)
  assert.equal((await send(part)).status,200)
  const next=await send({...meta,action:'commit'})
  assert.equal(next.status,200)
  assert.notEqual(next.value.saved.id,base.id)
  assert.equal((await send({...meta,action:'commit'})).value.saved.id,next.value.saved.id)
  const read=await f.request('operator',root+'/datasets/'+next.value.saved.id)
  assert.equal(read.value.source_digest,digest({...f.dataset,records:[...f.dataset.records,...records],data_version:'expanded'}))
  assert.deepEqual(read.value.dataset.records,[...f.dataset.records,...records])
  assert.equal(read.value.dataset.author,sourceOwner)
  assert.deepEqual((await f.request('operator',path)).value.dataset,f.dataset)
  assert.equal((await f.request('operator',root+'/recover',confirm)).status,409)
  assert.equal((await f.request('operator',path)).value.head_id,next.value.saved.id)
  assert.equal((await f.request('operator',root+'/datasets')).value.items.length,2)
  assert.equal(f.count('private_dataset'),2)
  assert.equal(f.count('hosted_dataset'),1)
  assert.equal(f.count('dataset_append_part'),0)
  f.sqlite.exec('UPDATE dataset_archive_grant SET active=0')
  assert.equal((await f.request('operator',path)).status,403)
  assert.equal((await f.request('operator','owners/'+sourceOwner+'/datasets')).status,403)
})

test('私库允许保存有依据的待核题源，拒绝缺失权重、伪造类型和不匹配的年份',async t=>{
  const f=await fixture();t.after(()=>f.app.close())
  const privatePath='owners/'+identity(issuer,'personal-author')+'/datasets'
  const provenance={version:1,kind:'unknown',exam_year:null,priority:4,
    difficulty_basis:'需要比较两组不同分母的分数。',evidence_digest:digest('printed-worksheet')}
  const args=(p:object,format='choice-v1')=>({
    database_id:'private-exercises',data_version:'draft',author:identity(issuer,'personal-author'),
    records:[{uid:'private-1',scope:'fractions',content:'下列哪个分数大于二分之一？',
      question:{format,type:'single_choice',topic_path:['数学','分数'],difficulty:'easy',
        options:[{id:'A',text:'三分之二'},{id:'B',text:'三分之一'}],correct_ids:['A'],
        origin_sha256:digest('source'),locator:'第一题',authority_digest:digest('printed'),provenance:p}}]
  })
  for(const value of [{...provenance,priority:0},{...provenance,kind:'past_exam'},{...provenance,exam_year:2021}]){
    assert.equal((await f.request('operator',privatePath,args(value))).status,400)
  }
  assert.equal((await f.request('operator',privatePath,args(provenance,'unknown-v1'))).status,400)
  const saved=await f.request('operator',privatePath,args(provenance))
  assert.equal(saved.status,200)
  assert.deepEqual((await f.request('operator',privatePath+'/'+saved.value.id)).value.dataset.records[0].question.provenance,provenance)
})


test('首次登记必需能用原渠道和应用主体逐字复算旧作者，登记后同一摘要不能另绑其他代次',async t=>{
  const f=await fixture();t.after(()=>f.app.close())
  await assert.rejects(f.register({owner:{...owner,subject:'another-subject'}}))
  assert.equal(f.count('dataset_archive_grant'),0)
  const grant=await f.register()
  f.sqlite.prepare("UPDATE dataset_archive_grant SET database_id='other-database' WHERE grant_id=?").run(grant)
  await assert.rejects(f.register({owner:{...owner,owner_version:owner.owner_version+1}}))
})

test('原作者摘要如已对应个人关联、技能或私库，不接管也不影响原来的代办',async t=>{
  for(const sql of [
    "INSERT INTO principal_link VALUES ('mobile','second',1,?,1)",
    "INSERT INTO private_skill(id,owner_id,skill_id,version,manifest,manifest_digest,archive,client,scan,next_scan) VALUES ('id',?,'another','1','{}','other','data','client','pending',1)",
    "INSERT INTO private_dataset(id,owner_id,database_id,data_version,source_digest,archive,scan,next_scan) VALUES ('id',?,'another','1','other','data','pending',1)"
  ]){
    const f=await fixture();t.after(()=>f.app.close())
    f.sqlite.prepare(sql).run(sourceOwner)
    await assert.rejects(f.register())
    assert.equal(f.count('dataset_archive_grant'),0)
    assert.equal((await f.request('operator','owners/'+sourceOwner+'/datasets')).status,200)
  }
})

test('误把批准编号当个人作者不能读取或另存，预览和列表分别留存批准编号',async t=>{
  const f=await fixture();t.after(()=>f.app.close())
  const grant=await f.register()
  const wrong='owners/'+grant+'/datasets'
  assert.equal((await f.request('operator',wrong)).status,403)
  assert.equal((await f.request('operator',wrong,{...f.dataset,database_id:'other',author:grant})).status,403)
  const root='archives/'+grant
  assert.equal((await f.request('operator',root+'/recover',{})).status,200)
  assert.equal((await f.request('operator',root+'/datasets')).status,200)
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM delegated_action WHERE archive_grant=?').get(grant)?.n,2)
  assert.equal(f.count('private_dataset'),0)
})

import {execFileSync} from 'node:child_process'
import {closeSync,mkdtempSync,openSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import pg from 'pg'
import type {Pool} from '../src/db.ts'
import {session} from '../.agents/skills/skillplus/scripts/account.ts'
import {clamav,scanOne,report} from '../src/registry/scanner.ts'

test('原库单版摘要在同租户恢复后可列出，只有扫描证明有效才交付原件',async t=>{
  const f=await fixture(undefined,{tenants:{[admin.id]:'school',[appOwner]:'school'}})
  t.after(async()=>{await f.app.close();f.sqlite.close()})
  const grant=await f.register()
  const send:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,audience)
    const r=await f.app.inject({method:init?.method==='POST'?'POST':'GET',url:url.pathname+url.search,
      headers:Object.fromEntries(new Headers(init?.headers)),...(init?.body?{payload:String(init.body)}:{})})
    return new Response(r.body,{status:r.statusCode})
  }
  const client=session(audience,send,{origin:audience,access_token:'operator'},undefined,grant)
  const preview=await client.restoreData()
  const {saved}=await client.restoreData(preview.review_digest)
  assert.equal(saved.scan,'pending')
  assert.equal(saved.source_digest,f.source)
  assert.deepEqual(await client.datasets(),{items:[saved],next:null})
  const path='archives/'+grant+'/datasets/'+saved.id
  assert.deepEqual(await f.request('operator',path),{status:200,value:saved})
  await assert.rejects(client.data(saved.id),/原件暂不可取/)
  assert.equal(await scanOne(f.pool,async()=>({status:'clean',engine:'test'}),()=>now*1000),true)
  const full=await client.data(saved.id)
  assert.equal(full.scan,'clean')
  assert.deepEqual(full.dataset,f.dataset)
  assert.equal(digest(full.dataset),saved.source_digest)
  f.sqlite.prepare('UPDATE private_dataset SET scan_digest=NULL WHERE id=?').run(saved.id)
  assert.deepEqual(await f.request('operator',path),{status:200,value:{...saved,scan:'clean'}})
  await assert.rejects(client.data(saved.id),/原件暂不可取/)
  assert.equal(f.count('private_dataset'),1)
  assert.equal(f.count('context_meter'),1)
})

// 仅在显式的本机一次性测试库运行，独立模式、受限接口角色和合成原件。
if(process.env.PGDATABASE==='openskill_test')for(const method of ['hash','batch','frozen'])
test((method==='frozen'?'冻结课程':method==='batch'?'逐题原凭据':'原作者摘要')+'在独立数据库中使用标准客户端恢复、追加、扫描和回读两版',async t=>{
  const signed=method!=='hash'
  const {PGHOST:host,PGPORT:port,PGUSER:user}=process.env
  assert.ok(host?.startsWith('/')&&port&&user)
  const schema='os_arch_'+randomBytes(9).toString('hex'),role=schema+'_http'
  const sql=(file:string)=>readFileSync(new URL('../src/'+file,import.meta.url),'utf8')
  const setup=(input:string)=>execFileSync('psql',['-X','-qAt','-v','ON_ERROR_STOP=1',
    '-v','os_schema='+schema,'-v','os_runtime='+role],{input,stdio:'pipe',encoding:'utf8'}).trim()
  setup(`BEGIN;CREATE SCHEMA ${schema};CREATE ROLE ${role} NOLOGIN;SET LOCAL search_path TO ${schema};
    CREATE TABLE delegated_action (
      id TEXT PRIMARY KEY, operator_id TEXT NOT NULL, owner_id TEXT NOT NULL, client TEXT NOT NULL,
      action TEXT NOT NULL, private_id TEXT, acted_at BIGINT NOT NULL, CHECK(operator_id<>owner_id));
    INSERT INTO delegated_action VALUES ('original','operator','creator','agent','dataset.list',NULL,1);
    ${sql('schema.sql')}
    COMMIT;`)
  const pool=new pg.Pool({host:host!,port:Number(port),user:user!,database:'openskill_test',password:'',max:5,ssl:false,
    application_name:'archive-test',connectionTimeoutMillis:3000,idleTimeoutMillis:1000,statement_timeout:8000,
    lock_timeout:3000,idle_in_transaction_session_timeout:10000})
  function scoped(runtime:boolean):Pool{
    return {connect:async()=>{
      const db=await pool.connect()
      try{
        await db.query(runtime?'SET ROLE '+role:'RESET ROLE')
        await db.query('SET search_path TO '+schema)
        return db
      }catch(err){db.release(true);throw err}
    }}
  }
  const authority=scoped(false),runtime=scoped(true)
  const app=buildApp(runtime,hosts,()=>now*1000,undefined,{config,resolve:async k=>sessions[k]})
  t.after(async()=>{await app.close();await pool.end();setup(`DROP SCHEMA ${schema} CASCADE;DROP ROLE ${role};`)})
  // 升级前的七列审计记录保留，重复授权也不得改写历史或扩大运行权限。
  for(let i=0;i<2;i++)setup(sql('runtime-grants.sql'))
  assert.equal(setup(`SELECT COUNT(*) FROM ${schema}.delegated_action WHERE id='original'
    AND owner_id='creator' AND action='dataset.list' AND archive_grant IS NULL`),'1')
  await assert.rejects(transaction(runtime,db=>db.query('UPDATE dataset_archive_grant SET active=1')),e=>(e as {code:string}).code==='42501')
  assert.equal((await app.inject('/ready')).statusCode,200)
  const explanation='将分母统一为六，比较分子。'
  const question={format:'choice-v1' as const,type:'single_choice' as const,difficulty:'easy' as const,
    topic_path:['数学','分数比较'],options:[{id:'A',text:'二分之一'},{id:'B',text:'三分之二'}],
    correct_ids:['B'],origin_sha256:digest('printed-source'),locator:'第 1 页',authority_digest:digest('printed-answer'),
    explanation,answer_explanation:{status:'ready' as const,version:1 as const,original_answer:'B. 三分之二',
      original_explanation:explanation,markdown:'通分后两个分子分别为三和四，相同分母下分子大的分数更大。'}}
  const record={uid:'first',scope:'math',content:'哪一个分数较大？',question}
  const old=method==='frozen'?frozenFixture(record.uid):undefined
  const data={database_id:'fractions',data_version:'v1',author:signed?'分数练习社':sourceOwner,records:[record]}
  const archive=sample('math')
  const manifest={skill_id:'math',name:'数学',version:'1',publisher:'分数练习社',category:'business',
    package_digest:digest(archive),sources:[],capabilities:[],dependencies:[],datasets:[
      {database_id:data.database_id,data_version:data.data_version,author:data.author,actions:['read'],source_digest:digest(data)}]}
  await transaction(authority,async db=>{
    await db.query('INSERT INTO authoring_admin(principal_id,active) VALUES ($1,1)',[admin.id])
    const question_review=signed?ticketReview(ticket(record.uid)):{reviewer:'second-editor',review_digest:digest('checked'),rights_digest:digest('permitted'),answer_verified:true}
    if(old)question_review.rights_digest=old.key
    const quality={reviewed:true,permitted:true,source_digest:digest(data),
      quality:[{record_digest:digest(record),complete:true,safe_for_practice:true,question_review}]}
    await hostDataset(db,quality,data)
    if(signed)await importedCopy(db,data,quality)
    await db.query('INSERT INTO skill_publisher(skill_id,publisher) VALUES ($1,$2)',['math',manifest.publisher])
    await db.query('INSERT INTO skill_version(skill_id,version,manifest,manifest_digest,archive) VALUES ($1,$2,$3,$4,$5)',
      ['math','1',JSON.stringify(manifest),digest(manifest),archive])
    await db.query('INSERT INTO publication VALUES ($1,$2,$3,$4,$5,$6,1)',['math-channel',appName,'learn','math','1',digest(manifest)])
  })
  const mode=old?{mode:'archive-frozen-v1' as const,frozen:old.frozen,source_digest:digest(data),receipts:[]}:
    signed?{mode:'archive-receipts-v1' as const,source_digest:digest(data),receipts:[ticket(record.uid)]}:{mode:'archive-v1' as const}
  const approval={...mode,issuer,admin,owner,evidence_digest:digest('historical-proof'),
    historical_owner:sourceOwner,record_count:1,publisher:manifest.publisher,
    selection:{channel:'math-channel',app:appName,purpose:'learn',skill_id:'math',version:'1',package_digest:digest(archive)},
    manifest_digest:digest(manifest),database_id:data.database_id,data_version:data.data_version}
  const preview=await enroll(authority,issuer,{...approval,confirmed:false},hosts,old?.snapshot())
  assert.ok('review_digest' in preview)
  const grant=await enroll(authority,issuer,{...approval,confirmed:true,reviewed:preview.review_digest},hosts,old?.snapshot())
  assert.ok('grant_id' in grant)
  // 已通过归档核验但尚未提交时，另一连接不能首次关联同一来源主体。
  await transaction(runtime,async current=>{
    await approvedArchive(current,issuer,admin.id,grant.grant_id,hosts)
    await assert.rejects(transaction(authority,async other=>{
      await other.query("SET LOCAL lock_timeout = '300ms'")
      await linkInTransaction(other,owner,'personal',{confirmed:true,evidence_digest:digest('consent')},true)
    }),e=>(e as {code:string}).code==='55P03')
  })
  const send:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,audience)
    const r=await app.inject({method:init?.method==='POST'?'POST':'GET',url:url.pathname+url.search,
      headers:Object.fromEntries(new Headers(init?.headers)),...(init?.body?{payload:String(init.body)}:{})})
    assert.equal(r.statusCode,200,url.pathname+' '+r.body.slice(0,160))
    return new Response(r.body,{status:r.statusCode,headers:{'content-type':'application/json'}})
  }
  const client=session(audience,send,{origin:audience,access_token:'operator'},undefined,grant.grant_id)
  const check=await client.restoreData()
  assert.equal(check.source_digest,digest(data))
  const restored=await client.restoreData(check.review_digest)
  assert.deepEqual((await client.data(restored.saved.id)).dataset,data)
  const newRecord={...record,uid:'second',content:'下面哪个分数更接近一？',question:{...question,provenance:{
    version:1,kind:'unknown',exam_year:null,priority:4,difficulty_basis:'先换算成相同单位。',evidence_digest:digest('review-record')}}}
  const delta={...data,data_version:'v2',records:[newRecord]}
  const upload=()=>client.appendData(restored.saved.id,check.source_digest,delta)
  const next=await upload()
  assert.equal((await upload()).id,next.id)
  const scanner=process.env.OS_TEST_CLAMD?clamav(process.env.OS_TEST_CLAMD):async()=>({status:'clean' as const,engine:'test'})
  for(let i=0;i<2;i++)assert.equal(await scanOne(runtime,scanner,()=>now*1000),true)
  const listed=await client.datasets()
  assert.equal(listed.items.length,2)
  assert.ok(listed.items.every((r:{scan:string})=>r.scan==='clean'))
  const current=await client.data(next.id)
  assert.deepEqual(current.dataset,{...delta,records:[record,newRecord]})
  assert.deepEqual((await client.data(restored.saved.id)).dataset,data)
  assert.equal(current.head_id,next.id)
  assert.equal(current.pending_append,null)
  assert.equal(setup(`SELECT COUNT(*) FROM ${schema}.hosted_dataset`),'1')
  assert.equal(setup(`SELECT COUNT(*) FROM ${schema}.dataset_review`),signed?'1':'0')
})

test('超过标识长度的原题内容仍可按完整原件摘要恢复',async t=>{
  const f=await fixture('请阅读下面的文字。'.repeat(70)+'这段材料中提到了哪些信息？');t.after(()=>f.app.close())
  const root='archives/'+await f.register()
  const preview=await f.request('operator',root+'/recover',{})
  assert.equal(preview.status,200)
  const restored=await f.request('operator',root+'/recover',{reviewed:preview.value.review_digest})
  assert.equal(restored.status,200)
  assert.deepEqual((await f.request('operator',root+'/datasets/'+restored.value.saved.id)).value.dataset,f.dataset)
})

// 旧导入器曾按署名保存原件。合成两批已审题，权属取自原来的逐题审核记录。
function ticket(uid:string,extra:Record<string,string>|null=null){
  return {batch:digest('edition'),manifest:digest(['volume',uid]),receipt:digest(['checked',uid]),
    scope:{complete:true},extra,uids_digest:digest([uid])}
}
function ticketReview(value:ReturnType<typeof ticket>,proof=sourceOwner){
  return {reviewer:'original-editor',review_digest:digest(['review',value.receipt]),answer_verified:true,
    rights_digest:digest([value.batch,proof,value.manifest,value.receipt,value.scope,value.extra])}
}
async function importedCopy(db:Connection,data:Dataset,review:Review){
  const row={id:'legacy-copy',owner_id:data.author,source_digest:digest(data),archive:JSON.stringify(data),
    scan:'clean',engine:'test',scanned_at:now}
  const scanned=report(row)
  const approval=digest(['dataset-review-v1','original-review',row.id,row.owner_id,row.source_digest,scanned])
  await db.query(`INSERT INTO private_dataset(id,owner_id,database_id,data_version,source_digest,archive,
    scan,next_scan,engine,scanned_at,scan_digest) VALUES($1,$2,$3,$4,$5,$6,'clean',0,$7,$8,$9)`,
    [row.id,row.owner_id,data.database_id,data.data_version,row.source_digest,row.archive,row.engine,now,scanned])
  await db.query('INSERT INTO dataset_head VALUES ($1,$2,$3)',[row.owner_id,data.database_id,row.id])
  await db.query(`INSERT INTO dataset_review(id,private_id,review_digest,submitted_by,submitted_at,state,reviewer,
    decided_at,quality_digest) VALUES ('original-review',$1,$2,'archive-import',1,'approved','independent',2,$3)`,
    [row.id,approval,digest(review)])
}
async function imported(mixed=false,reviewer='original-editor',firstRights?:string,oneBatch=false,
  context?:Parameters<typeof buildApp>[8]){
  const {pool,sqlite}=database()
  const app=buildApp(pool,hosts,()=>now*1000,undefined,{config,resolve:async k=>sessions[k]},
    undefined,undefined,undefined,context)
  const publisher='分数练习社'
  const data:Dataset={database_id:'prior',data_version:'edition-a',author:publisher,records:['a','b'].map((uid,n)=>({
    uid,scope:'fractions',content:n?'下列哪个分数最小？':'下列哪个分数较大？',
    question:{format:'choice-v1',type:'single_choice',difficulty:'easy',topic_path:['数学','分数'],
      options:[{id:'A',text:'二分之一'},{id:'B',text:'三分之二'}],correct_ids:[n?'A':'B'],
      origin_sha256:digest(['source',uid]),locator:'第 '+(n+1)+' 题',authority_digest:digest(['answer',uid])}
  }))}
  const first=ticket('a'),second=ticket('b',{group:'reprint',confirmation:digest('proof')})
  const receipts=[first,second]
  const review={source_digest:digest(data),reviewed:true,permitted:true,quality:data.records.map((r,i)=>({
    record_digest:digest(r),complete:true,safe_for_practice:true,
    question_review:{...ticketReview(receipts[i],mixed&&i===1?digest('unrelated'):sourceOwner),reviewer,...((i===0||oneBatch)&&firstRights?{rights_digest:firstRights}:{})}}))}
  await transaction(pool,async db=>{
    await hostDataset(db,review,data)
    await importedCopy(db,data,review)
  })
  const archive=sample('math')
  const manifest={skill_id:'math',name:'数学',version:'1',publisher,category:'business',
    package_digest:digest(archive),sources:[],capabilities:[],dependencies:[],datasets:[
      {database_id:data.database_id,data_version:data.data_version,author:publisher,actions:['read'],source_digest:digest(data)}]}
  sqlite.prepare('INSERT INTO authoring_admin(principal_id,active) VALUES (?,1)').run(admin.id)
  sqlite.prepare('INSERT INTO skill_publisher VALUES (?,?)').run('math',publisher)
  sqlite.prepare('INSERT INTO skill_version(skill_id,version,manifest,manifest_digest,archive) VALUES (?,?,?,?,?)')
    .run('math','1',JSON.stringify(manifest),digest(manifest),archive)
  sqlite.prepare('INSERT INTO publication VALUES (?,?,?,?,?,?,?)').run('math-channel',appName,'learn','math','1',digest(manifest),1)
  const approval={mode:'archive-receipts-v1' as const,issuer,admin,owner,evidence_digest:digest('recorded-approval'),
    historical_owner:sourceOwner,record_count:2,publisher,receipts,source_digest:digest(data),
    selection:{channel:'math-channel',app:appName,purpose:'learn',skill_id:'math',version:'1',package_digest:digest(archive)},
    manifest_digest:digest(manifest),database_id:data.database_id,data_version:data.data_version}
  async function register(change:object={}){
    const req={...approval,...change}
    const preview=await enroll(pool,issuer,{...req,confirmed:false},hosts)
    const confirmed=await enroll(pool,issuer,{...req,confirmed:true,reviewed:preview.review_digest},hosts)
    assert.ok('grant_id' in confirmed)
    return confirmed.grant_id
  }
  async function request(grant:string,route:string,body?:object){
    const r=await app.inject({method:body?'POST':'GET',url:'/v1/admin/archives/'+grant+route,
      headers:{authorization:'Bearer operator',...(route==='/recover'?{'openskill-archive-receipt':'archive-author-v1'}:{})},
      ...(body?{payload:body}:{})})
    return {status:r.statusCode,value:r.json()}
  }
  return {app,sqlite,pool,data,approval,register,request}
}

async function recovery(t:import('node:test').TestContext){
  const f=await imported(false,undefined,undefined,false,{tenants:{[admin.id]:'school',[appOwner]:'school'}})
  t.after(async()=>{await f.app.close();f.sqlite.close()})
  const grant=await f.register()
  const replies:{status:number,value:Record<string,unknown>}[]=[]
  function client(format?:string){
    const send:typeof fetch=async(input,init)=>{
      const url=new URL(String(input))
      assert.equal(url.origin,audience)
      const headers=new Headers(init?.headers)
      const recover=url.pathname==='/v1/admin/archives/'+grant+'/recover'
      if(!recover)assert.equal(headers.has('openskill-archive-receipt'),false)
      else if(format==='')headers.delete('openskill-archive-receipt')
      else if(format)headers.set('openskill-archive-receipt',format)
      const r=await f.app.inject({method:init?.method==='POST'?'POST':'GET',url:url.pathname+url.search,
        headers:Object.fromEntries(headers),...(init?.body?{payload:String(init.body)}:{})})
      if(recover)replies.push({status:r.statusCode,value:r.json()})
      return new Response(r.body,{status:r.statusCode})
    }
    return session(audience,send,{origin:audience,access_token:'operator'},undefined,grant)
  }
  function state(id?:string){
    const ids=id?[id]:[]
    const {sqlite}=f
    assert.deepEqual(sqlite.prepare('SELECT id FROM private_dataset WHERE owner_id=?').all(appOwner).map(r=>r.id),ids)
    assert.deepEqual(sqlite.prepare('SELECT private_id FROM dataset_head WHERE owner_id=?').all(appOwner).map(r=>r.private_id),ids)
    assert.deepEqual(sqlite.prepare("SELECT private_id FROM delegated_action WHERE archive_grant=? AND action='dataset.save'")
      .all(grant).map(r=>r.private_id),ids)
    assert.deepEqual(sqlite.prepare('SELECT actor,category,state,units,reserved,bytes FROM context_meter').all().map(r=>({...r})),
      id?[{actor:appOwner,category:'write',state:'done',units:0,reserved:0,bytes:Buffer.byteLength(JSON.stringify(f.data))}]:[])
  }
  return {...f,client,state,replies}
}

const upgrade={status:409,value:{message:'请升级 SkillPlus 后重新预览原署名历史库，未执行恢复'}}
test('原署名回执协商拒绝未声明和未知格式的预览',async t=>{
  const f=await recovery(t)
  for(const format of ['','unknown']){
    await assert.rejects(f.client(format).restoreData(),/请升级 SkillPlus/)
    assert.deepEqual(f.replies.splice(0),[upgrade])
    f.state()
  }
})

test('原署名回执协商不能沿用预览端能力，撤权先于格式检查',async t=>{
  const f=await recovery(t)
  const view=await f.client().restoreData()
  assert.equal(f.replies.shift()?.status,200)
  await assert.rejects(f.client('').restoreData(view.review_digest),/请升级 SkillPlus/)
  assert.deepEqual(f.replies.splice(0),[upgrade])
  f.state()
  f.sqlite.exec('UPDATE dataset_archive_grant SET active=0')
  for(const format of [undefined,'']){
    await assert.rejects(f.client(format).restoreData(view.review_digest),/历史库批准范围/)
    assert.deepEqual(f.replies.splice(0).map(r=>r.status),[403])
    f.state()
  }
})

test('原署名回执协商成功后签收与唯一版本、头、审计和写额度一致',async t=>{
  const f=await recovery(t)
  const client=f.client()
  const view=await client.restoreData()
  f.state()
  const result=await client.restoreData(view.review_digest)
  assert.equal(result.archive_proof,view.archive_proof)
  assert.equal(result.saved.source_digest,digest(f.data))
  assert.deepEqual(f.replies.map(r=>r.status),[200,200])
  f.state(result.saved.id)
})

test('严格原署名库按扫描证明交付，重复恢复和分片各计一次，撤权即停止',async t=>{
  const f=await imported(false,undefined,undefined,false,{tenants:{[admin.id]:'school',[appOwner]:'school'},
    limits:{maxWriteBytes:8192}})
  t.after(async()=>{await f.app.close();f.sqlite.close()})
  const grant=await f.register()
  const send:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,audience)
    const r=await f.app.inject({method:init?.method==='POST'?'POST':'GET',url:url.pathname+url.search,
      headers:Object.fromEntries(new Headers(init?.headers)),...(init?.body?{payload:String(init.body)}:{})})
    return new Response(r.body,{status:r.statusCode})
  }
  const client=session(audience,send,{origin:audience,access_token:'operator'},undefined,grant)
  const meter=()=>f.sqlite.prepare("SELECT COUNT(*) AS n FROM context_meter WHERE actor=? AND category='write' AND state='done'").get(appOwner)?.n
  const view=await client.restoreData()
  assert.equal(view.archive_proof,digest(['archive-author-v1',grant,f.data.database_id,f.data.data_version,
    f.data.author,digest(f.data),f.data.records.length]))
  const {saved}=await client.restoreData(view.review_digest)
  assert.deepEqual((await client.restoreData(view.review_digest)).saved,saved)
  assert.equal(meter(),1)
  const path='/datasets/'+saved.id
  assert.equal(saved.scan,'pending')
  assert.deepEqual(await f.request(grant,path),{status:200,value:saved})
  await assert.rejects(client.data(saved.id),/原件暂不可取/)
  const records=[{uid:'c',scope:'fractions',content:'写出一个真分数。'}]
  const extra=Array.from({length:160},(_,i)=>({uid:'extra-'+i,scope:'fractions',content:'比较两个分数。'}))
  const part={action:'part',index:0,parts:2,records,database_id:f.data.database_id,data_version:'edition-b',
    base_digest:saved.source_digest,delta_digest:digest([...records,...extra])}
  const upload=()=>f.request(grant,path+'/append',part)
  assert.equal((await upload()).status,409)
  assert.equal(await scanOne(f.pool,async()=>({status:'clean',engine:'test'}),()=>now*1000),true)
  const full=await client.data(saved.id)
  assert.deepEqual(full.dataset,f.data)
  assert.equal(full.archive_proof,view.archive_proof)
  for(let i=0;i<2;i++)assert.equal((await upload()).status,200)
  assert.deepEqual(await f.request(grant,path+'/append',{...part,index:1,records:extra}),
    {status:403,value:{message:'write_limit'}})
  assert.deepEqual(f.sqlite.prepare('SELECT part_no FROM dataset_append_part WHERE base_id=?').all(saved.id)
    .map(row=>row.part_no),[0])
  assert.equal(meter(),2)
  f.sqlite.prepare('UPDATE private_dataset SET scan_digest=NULL WHERE id=?').run(saved.id)
  assert.deepEqual(await f.request(grant,path),{status:200,value:{...saved,scan:'clean'}})
  await assert.rejects(client.data(saved.id),/原件暂不可取/)
  f.sqlite.exec('UPDATE dataset_archive_grant SET active=0')
  assert.equal((await f.request(grant,path)).status,403)
  assert.equal((await upload()).status,403)
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM context_meter').get()?.n,2)
})

test('严格原署名库拒绝跨租户预览并在超额时回滚恢复',async t=>{
  for(const same of [false,true]){
    const f=await imported(false,undefined,undefined,false,{tenants:{[admin.id]:'school',[appOwner]:same?'school':'other'},
      limits:{maxWriteBytes:0}})
    t.after(async()=>{await f.app.close();f.sqlite.close()})
    const grant=await f.register()
    const preview=await f.request(grant,'/recover',{})
    if(same){
      assert.equal(preview.status,200)
      assert.deepEqual(await f.request(grant,'/recover',{reviewed:preview.value.review_digest}),
        {status:403,value:{message:'write_limit'}})
    }else assert.deepEqual(preview,{status:403,value:{message:'access_denied'}})
    for(const table of ['private_dataset','dataset_head'])
      assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM '+table+' WHERE owner_id=?').get(appOwner)?.n,0)
    assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM context_meter').get()?.n,0)
  }
})

test('原署名库逐题复算两批权属，旧审批、托管原件与发布身份不变',async t=>{
  const f=await imported();t.after(()=>f.app.close())
  const frozen=()=>['private_dataset','dataset_review','hosted_dataset','dataset_record','skill_version'].map(
    tab=>digest(f.sqlite.prepare('SELECT * FROM '+tab+(tab==='private_dataset'?" WHERE id='legacy-copy'":'')).all()))
  const before=frozen()
  const grant=await f.register()
  assert.equal(await f.register({receipts:[...f.approval.receipts].reverse()}),grant)
  assert.equal((await f.request(grant,'/datasets')).value.items.length,0)
  const view=await f.request(grant,'/recover',{})
  assert.equal(view.status,200)
  const {database_id,data_version,author}=f.data
  const proof=digest(['archive-author-v1',grant,database_id,data_version,author,digest(f.data),2])
  assert.equal(view.value.archive_proof,proof)
  assert.equal(view.value.review_digest,digest(['recover-receipts-v1',grant,proof]))
  assert.equal((await f.request(grant,'/recover',{reviewed:digest(['recover-archive-v1',grant,digest(f.data)])})).status,409)
  const saved=await f.request(grant,'/recover',{reviewed:view.value.review_digest})
  assert.equal(saved.status,200)
  const id=saved.value.saved.id
  const original=await f.request(grant,'/datasets/'+id)
  assert.deepEqual(original.value.dataset,f.data)
  assert.equal(original.value.archive_proof,proof)
  assert.equal((await f.request(grant,'/datasets/legacy-copy')).status,404)
  assert.equal(f.sqlite.prepare('SELECT owner_id FROM private_dataset WHERE id=?').get(id)?.owner_id,appOwner)
  assert.deepEqual(frozen(),before)
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM principal_link').get()?.n,0)
})

test('署名、手填历史摘要或混合权属都不能代替逐题凭据',async t=>{
  const f=await imported();t.after(()=>f.app.close())
  const [a,b]=f.approval.receipts
  const stranger={...owner,subject:'other'}
  for(const change of [
    {mode:'archive-v1'},{owner:stranger,historical_owner:digest('math-channel:'+stranger.subject)},
    {source_digest:digest('another')},{receipts:[]},{receipts:[a]},{receipts:[a,a,b]},{receipts:[a,b,ticket('c')]},
    {receipts:[a,{...b,scope:{complete:false}}]},{receipts:[a,{...b,extra:null}]},
    {receipts:[a,{...b,uids_digest:a.uids_digest}]},{receipts:[a,{...b,receipt:digest('other')}]},
    {receipts:[a,{...b,rights_digest:ticketReview(b).rights_digest}]},{publisher:'other'}
  ])await assert.rejects(f.register(change))
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM dataset_archive_grant').get()?.n,0)
  const g=await imported(true);t.after(()=>g.app.close())
  await assert.rejects(g.register())
})

test('审批与原私版变更、中途撤权及同号无关私版都阻断署名库访问',async t=>{
  for(const sql of [
    "UPDATE dataset_review SET state='rejected'",
    "UPDATE dataset_review SET quality_digest='stale'",
    "UPDATE dataset_review SET review_digest='stale'",
    "UPDATE private_dataset SET scan='infected'",
    "UPDATE private_dataset SET archive='{}'",
    "DELETE FROM dataset_head",
    "UPDATE dataset_record SET quality_digest='changed' WHERE position=1",
    "UPDATE dataset_archive_grant SET active=0",
    "INSERT INTO verified_publisher(publisher,principal_id,platform,active) VALUES ('分数练习社','other',0,1)",
    "INSERT INTO principal_link VALUES ('classroom','stable-origin-subject',2,'other',1)",
    "INSERT INTO private_dataset SELECT 'foreign','other',database_id,data_version,source_digest,archive,scan,next_scan,lease,engine,scanned_at,scan_digest FROM private_dataset",
    "INSERT INTO private_dataset SELECT 'unrelated','"+appOwner+"',database_id,'other','other',archive,scan,next_scan,lease,engine,scanned_at,scan_digest FROM private_dataset"
  ]){
    const f=await imported();t.after(()=>f.app.close())
    const grant=await f.register()
    const preview=await f.request(grant,'/recover',{})
    assert.equal(preview.status,200)
    f.sqlite.exec(sql)
    for(const reply of [await f.request(grant,'/datasets'),await f.request(grant,'/recover',{reviewed:preview.value.review_digest})])
      assert.ok([403,404,409].includes(reply.status),sql+' '+reply.status)
    assert.equal(f.sqlite.prepare("SELECT COUNT(*) AS n FROM delegated_action WHERE action='dataset.save'").get()?.n,0)
  }
})

test('原审批和逐题审核均须独立于原件经办人、当前经办人和目标主体',async t=>{
  for(const reviewer of [sourceOwner,appOwner,admin.id]){
    const f=await imported(false,reviewer);t.after(()=>f.app.close())
    await assert.rejects(f.register())
  }
  for(const actor of ['independent','original-editor']){
    const f=await imported();t.after(()=>f.app.close())
    const grant=await f.register()
    f.sqlite.prepare(`INSERT INTO delegated_action(id,operator_id,owner_id,client,action,private_id,acted_at)
      VALUES ('original-action',?,?,'archive-import',?,'legacy-copy',1)`)
      .run(actor,f.data.author,actor==='independent'?'dataset.save':'dataset.commit')
    assert.equal((await f.request(grant,'/datasets')).status,409)
    await assert.rejects(f.register())
  }
})

test('署名库预览拒绝已撤销或证据不同的原审批，不持久化原始批次',async t=>{
  const f=await imported();t.after(()=>f.app.close())
  const grant=await f.register()
  const value=JSON.parse(String(f.sqlite.prepare('SELECT approval FROM dataset_archive_grant').get()?.approval))
  assert.deepEqual(Object.keys(value.receipts).sort(),['original','rights'])
  const preview=(change:object)=>enroll(f.pool,issuer,{...f.approval,...change,confirmed:false},hosts)
  await assert.rejects(preview({evidence_digest:digest('unrelated evidence')}))
  f.sqlite.prepare('UPDATE dataset_archive_grant SET active=0 WHERE grant_id=?').run(grant)
  await assert.rejects(preview({}))
})

// 两代权属凭据可以共存。原始签收摘要由本机可信来源另外交付。
function frozenFixture(uid:string){
  const manifest=digest('frozen-manifest')
  const ref={id:'volume',version:'edition',hash:manifest}
  const review=digest('frozen-course-review')
  const entry={author:sourceOwner,review,banks:[ref]}
  const course={listing:'lesson',author_digest:sourceOwner,review_digest:review,body:'分数练习',body_digest:digest('分数练习')}
  const source={bank_id:ref.id,question_uid:uid,manifest_hash:manifest,bank_version_id:ref.version}
  const grants=['first','second'].map(id=>({id,bank:ref.id,bank_version:ref.version,manifest,consumer:digest(['draft',id]),consumer_type:'skill_draft',
    status:'active',actions:{publish:true,recall:true},limits:{internal_only:true},scope:{}}))
  const content={checksum:digest('frozen-receipt'),catalog:[{id:'lesson',entry,state:'review'}],grants,
    review:{courses:[course],banks:[{id:ref.id,version:ref.version,questions:[source]}],issues:[] as {bank:string,version:string,uid:string}[]}}
  const snapshot=()=>{
    const bytes=gzipSync(JSON.stringify(content))
    return {bytes,sha256:createHash('sha256').update(bytes).digest('hex'),host:appName,channel:'math-channel'}
  }
  const frozen=[{listing:course.listing,bank:ref.id,version:ref.version,manifest,uids_digest:digest([uid])}]
  return {frozen,snapshot,content,key:digest([content.checksum,review,grants])}
}

test('冻结课程凭据与后续批次共存，恢复后的主体、版本与客户端回执不变',async t=>{
  const archive=frozenFixture('a')
  const f=await imported(false,'original-editor',archive.key);t.after(()=>f.app.close())
  const request={...f.approval,mode:'archive-frozen-v1' as const,frozen:archive.frozen,receipts:f.approval.receipts.slice(1)}
  const trusted=archive.snapshot()
  const preview=await enroll(f.pool,issuer,{...request,confirmed:false},hosts,trusted)
  const ack=await enroll(f.pool,issuer,{...request,confirmed:true,reviewed:preview.review_digest},hosts,trusted)
  assert.ok('grant_id'in ack)
  const grant=ack.grant_id
  const initial=await f.request(grant,'/recover',{})
  assert.equal(initial.status,200)
  const v=initial.value
  assert.equal(v.archive_proof,digest(['archive-author-v1',grant,f.data.database_id,f.data.data_version,f.data.author,digest(f.data),2]))
  const saved=await f.request(grant,'/recover',{reviewed:v.review_digest})
  assert.equal(saved.status,200)
  assert.deepEqual((await f.request(grant,'/datasets/'+saved.value.saved.id)).value.dataset,f.data)
  const stored=String(f.sqlite.prepare('SELECT approval FROM dataset_archive_grant').get()?.approval)
  assert.ok(!stored.includes('skill_draft')&&!stored.includes(archive.key)&&!stored.includes(trusted.sha256))
  assert.equal(JSON.parse(stored).owner_id,appOwner)
  f.sqlite.exec("UPDATE dataset_archive_grant SET active=0")
  assert.equal((await f.request(grant,'/datasets')).status,403)
})

test('缺少独立签收、换作者、换课、替换版本、范围或许可排序均不能认领原署名库',async t=>{
  const a=frozenFixture('a')
  const f=await imported(false,'original-editor',a.key);t.after(()=>f.app.close())
  const request={...f.approval,mode:'archive-frozen-v1' as const,frozen:a.frozen,receipts:f.approval.receipts.slice(1),confirmed:false}
  const pin=a.snapshot()
  const preview=(change:object={},proof:typeof pin|undefined=pin)=>enroll(f.pool,issuer,{...request,...change},hosts,proof)
  await assert.rejects(enroll(f.pool,issuer,{...request,original:pin} as typeof request,hosts))
  await assert.rejects(preview({},{...pin,sha256:digest('unrelated')}))
  await assert.rejects(preview({},{...pin,host:'unrelated'}))
  await assert.rejects(preview({},{...pin,channel:'unrelated'}))
  const stranger={...owner,subject:'unrelated'}
  await assert.rejects(preview({owner:stranger,historical_owner:digest('math-channel:'+stranger.subject)}))
  await assert.rejects(preview({mode:'archive-receipts-v1'}))
  for(const change of [{listing:'other'},{bank:'other'},{version:'other'},{manifest:digest('other')},
    {uids_digest:digest(['b'])},{rights_digest:a.key}]){
    await assert.rejects(preview({frozen:[{...a.frozen[0],...change}]}))
  }
  await assert.rejects(preview({frozen:[]}))
  await assert.rejects(preview({frozen:[...a.frozen,...a.frozen]}))
  await assert.rejects(preview({receipts:[]}))
  const valid=await preview()
  for(const alter of [
    (s:typeof a.content)=>{s.catalog[0].entry.author=digest('other')},
    (s:typeof a.content)=>{s.review.courses[0].author_digest=digest('other')},
    (s:typeof a.content)=>{s.review.courses[0].body='其他课程'},
    (s:typeof a.content)=>{s.review.banks[0].questions[0].question_uid='b'},
    (s:typeof a.content)=>{s.review.banks[0].questions[0].bank_id='other'},
    (s:typeof a.content)=>{s.review.issues.push({bank:'volume',version:'edition',uid:'a'})},
    (s:typeof a.content)=>{s.grants.reverse()},
    (s:typeof a.content)=>{s.grants[0].scope={other:true}},
    (s:typeof a.content)=>{s.grants[0].actions.publish=false},
    (s:typeof a.content)=>{s.grants[0].limits.internal_only=false},
    (s:typeof a.content)=>{s.grants[0].status='revoked'}
  ]){
    const other=frozenFixture('a');alter(other.content)
    await assert.rejects(preview({},other.snapshot()))
  }
  const reissued=frozenFixture('a')
  reissued.content.review.issues.push({bank:'another-volume',version:'edition',uid:'a'})
  const updated=await preview({},reissued.snapshot())
  assert.notEqual(updated.review_digest,valid.review_digest)
  await assert.rejects(enroll(f.pool,issuer,{...request,confirmed:true,reviewed:valid.review_digest},hosts,reissued.snapshot()))
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM dataset_archive_grant').get()?.n,0)
})

test('纯冻结批次的同一审核凭据不能指向第二名作者或缺少另一侧的登记',async t=>{
  const a=frozenFixture('a')
  const {review,catalog}=a.content
  review.banks[0].questions.push({...review.banks[0].questions[0],question_uid:'b'})
  a.frozen[0].uids_digest=digest(['a','b'])
  const f=await imported(false,'original-editor',a.key,true);t.after(()=>f.app.close())
  const request={...f.approval,mode:'archive-frozen-v1' as const,frozen:a.frozen,receipts:[],confirmed:false}
  const preview=()=>enroll(f.pool,issuer,request,hosts,a.snapshot())
  await preview()
  const author=digest('second-author'),listing='second-lesson'
  const other={...review.courses[0],listing,author_digest:author}
  review.courses.push(other)
  await assert.rejects(preview())
  catalog.push({...catalog[0],id:listing,entry:{...catalog[0].entry,author}})
  await assert.rejects(preview())
  review.courses.pop()
  await assert.rejects(preview())
  assert.equal(f.sqlite.prepare('SELECT count(*) AS n FROM dataset_archive_grant').get()?.n,0)
})

test('本机独立只读文件分别提供压缩原件和签收摘要，调换文件会被拒绝',t=>{
  const {bytes,...pin}=frozenFixture('a').snapshot()
  const folder=mkdtempSync(join(tmpdir(),'frozen-test-'))
  t.after(()=>rmSync(folder,{recursive:true,force:true}))
  const run=(a:Buffer|string,b:Buffer|string)=>{
    const descriptors:number[]=[]
    try{
      for(const [name,value]of [['archive',a],['trusted',b]]as const){
        const path=join(folder,name)
        writeFileSync(path,value,{mode:0o600})
        descriptors.push(openSync(path,'r'))
      }
      const script="import {localSource} from './src/accounts/frozen.ts';"+
        "import {createHash} from 'node:crypto';const {bytes,...pin}=localSource();"+
        "if(createHash('sha256').update(bytes).digest('hex')!==pin.sha256)process.exit(1);"+
        "console.log(JSON.stringify(pin))"
      return execFileSync(process.execPath,['--input-type=module','-e',script],
        {cwd:new URL('../',import.meta.url),stdio:['ignore','pipe','pipe',...descriptors],encoding:'utf8'})
    }finally{for(const fd of descriptors)closeSync(fd)}
  }
  assert.deepEqual(JSON.parse(run(bytes,JSON.stringify(pin))),pin)
  assert.throws(()=>run(JSON.stringify(pin),bytes))
})

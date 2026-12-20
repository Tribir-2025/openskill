import assert from 'node:assert/strict'
import {test,type TestContext} from 'node:test'
import {database} from './database.ts'
import {sample} from './standalone.ts'
import {digest} from '../src/db.ts'
import {service} from './approved.ts'
import {administration} from '../src/rights/administration.ts'

const owner={host:'web',subject:'user',owner_version:1}
const scope={app:'web',channel:'public',purpose:'learn'}
const archive=sample('math')
const target={...scope,skill_id:'math',version:'1',package_digest:digest(archive),database_id:'bank'}
const grant={...target,task_id:'task',operation:'new',scopes:['chapter'],expires_at:1900000000000}
const plan={...target,revision:'r1',previous:null,amount:1250,author_amount:890,currency:'CNY',units:3,duration_ms:null}
const approval={confirmed:true,evidence_digest:digest('已审核的授权证明')}

async function setup(t:TestContext){
  const {sqlite,pool}=database()
  t.after(()=>sqlite.close())
  const clock=()=>1700000000000
  const api=service(pool,clock)
  const admin=administration(pool,clock)
  const record={uid:'a',scope:'chapter',content:'比较 1/2 和 1/4 的大小。'}
  const other={uid:'b',scope:'private',content:'比较 1/3 和 1/4 的大小。'}
  const data={database_id:'bank',data_version:'1',author:'teacher',records:[record,other]}
  const source_digest=digest(data)
  await api.hostDataset({reviewed:true,permitted:true,source_digest,
    quality:data.records.map(r=>({record_digest:digest(r),complete:true,safe_for_practice:true}))},data)
  const manifest={skill_id:'math',version:'1',name:'分数',category:'business',publisher:'teacher',
    package_digest:target.package_digest,sources:[],capabilities:[],dependencies:[],
    datasets:[{database_id:'bank',data_version:'1',author:'teacher',source_digest,actions:['read']}]}
  for(const channel of ['public','other'])
    await api.publish({...scope,channel,rank:1,reviewed:true,permitted:true,manifest_digest:digest(manifest)},manifest,archive)
  return {admin,api,sqlite,source_digest,manifest}
}

test('确认的账号关联不可换人，撤回后原代次和迟到确认均不能复活',async t=>{
  const {admin,sqlite}=await setup(t)
  await assert.rejects(admin.link(owner,'person',{...approval,confirmed:false}))
  await assert.rejects(admin.link(owner,'person',{...approval,evidence_digest:''}))
  await admin.link(owner,'person',approval)
  await admin.link(owner,'person',approval)
  await assert.rejects(admin.link({...owner,owner_version:2},'another',approval))
  await admin.unlink(owner,'person',approval)
  await assert.rejects(admin.link(owner,'person',approval))
  await assert.rejects(admin.grant(owner,grant,approval))
  await admin.link({...owner,owner_version:2},'person',approval)
  await assert.rejects(admin.unlink(owner,'person',approval))
  assert.equal(sqlite.prepare('SELECT active FROM principal_link').get()?.active,1)
})

test('授权整组核对章节和渠道，失败回滚，重试、原号范围冲突和撤销',async t=>{
  const {admin,sqlite,api,source_digest}=await setup(t)
  await admin.link(owner,'person',approval)
  await assert.rejects(admin.grant(owner,{...grant,scopes:['chapter','missing']},approval))
  await assert.rejects(admin.grant(owner,{...grant,app:'another'},approval))
  await assert.rejects(admin.grant(owner,{...grant,expires_at:1},approval))
  assert.equal(sqlite.prepare('SELECT * FROM dataset_grant').get(),undefined)
  const issued=await admin.grant(owner,grant,approval)
  assert.deepEqual(await admin.grant(owner,grant,approval),issued)
  await assert.rejects(admin.grant(owner,{...grant,scopes:['private']},approval))
  await assert.rejects(api.allowScope(issued.grant_id,issued.grant_version,source_digest,'private'))
  const bind=(channel:string)=>{
    const intent={task_id:'task',operation:channel,owner_version:1,selections:[{...target,...issued,action:'read',channel}]}
    return api.accept(owner,{...intent,digest:digest(intent)})
  }
  await assert.rejects(bind('other'))
  const {bindings:[binding]}=await bind('public')
  assert.equal(binding.data_version,'1')
  await api.revokeGrant(issued.grant_id,issued.grant_version)
  await assert.rejects(admin.grant(owner,grant,approval))
  await assert.rejects(api.get(owner,binding.binding_id))
  assert.equal(sqlite.prepare('SELECT * FROM database_trial').get(),undefined)
})

test('仅原发布者按当前修订设数据库费用，免费或有偿设置都不影响公开包',async t=>{
  const {admin,sqlite,api}=await setup(t)
  const set=(patch={})=>admin.price('teacher',{...plan,...patch},approval)
  await assert.rejects(admin.price('other',plan,approval))
  for (const patch of [{database_id:'other'},{units:0},{amount:-1},{amount:2.5},{author_amount:1300},
    {duration_ms:100},{currency:'cny'},{previous:'missing'}]) await assert.rejects(set(patch))
  assert.equal(sqlite.prepare('SELECT * FROM pricing').get(),undefined)
  await set()
  await set()
  await assert.rejects(set({amount:1999}))
  await set({previous:'r1',revision:'r2',units:null,duration_ms:86400000})
  await assert.rejects(set({previous:'r1',revision:'r3'}))
  await set({previous:'r2',revision:'r3',amount:0,author_amount:0})
  await set()
  assert.equal(sqlite.prepare('SELECT amount FROM pricing').get()?.amount,0)
  assert.equal(await api.fetch(target),archive)
})

test('等待连接时修改调用对象，账号、价格、章节和撤销都只用已核准的快照',async t=>{
  const {admin,api,sqlite}=await setup(t)
  const identity={...owner}
  const link=admin.link(identity,'person',approval)
  identity.subject='other'
  await link
  assert.equal(sqlite.prepare('SELECT subject FROM principal_link').get()?.subject,'user')
  const price={...plan}
  const evidence={...approval}
  const setting=admin.price('teacher',price,evidence)
  price.amount=2000
  evidence.confirmed=false
  await setting
  assert.equal(sqlite.prepare('SELECT amount FROM pricing').get()?.amount,1250)
  const input=structuredClone(grant)
  const pending=admin.grant(owner,input,approval)
  input.scopes[0]='private'
  const receipt=await pending
  assert.deepEqual(await admin.grant(owner,grant,approval),receipt)
  assert.equal(sqlite.prepare('SELECT scope FROM dataset_scope').get()?.scope,'chapter')
  const original={...owner}
  const revoking=admin.unlink(original,'person',approval)
  original.owner_version=10
  await revoking
  assert.equal(sqlite.prepare('SELECT active FROM principal_link').get()?.active,0)
  assert.equal(await api.fetch(target),archive)
})

test('另一渠道不能以新版本替换原发布者并接管该技能的数据库定价',async t=>{
  const {api,admin,manifest}=await setup(t)
  const replacement={...manifest,version:'2',publisher:'other'}
  const approval2={...scope,channel:'other',rank:3,reviewed:true,permitted:true,manifest_digest:digest(replacement)}
  await assert.rejects(api.publish(approval2,replacement,archive),/发布者/)
  await assert.rejects(admin.price('other',{...plan,version:'2',channel:'other'},approval))
  await admin.price('teacher',plan,approval)
  assert.equal((await api.search({...scope,channel:'other'}))[0].version,'1')
})

test('按当前账号、代次、目标和渠道只列可读的已批章节，不绑定、不启动试用',async t=>{
  const {admin,sqlite,api,manifest}=await setup(t)
  const query={channel:'public',purpose:'learn',task_id:'task'}
  const list=(patch={},who=owner)=>api.grants(who,{...query,...patch})
  await assert.rejects(list())
  await admin.link(owner,'person',approval)
  await admin.link({...owner,subject:'other'},'person',approval)
  const issued=await admin.grant(owner,grant,approval)
  const entry={skill_id:'math',version:'1',package_digest:target.package_digest,manifest_digest:digest(manifest),
    database_id:'bank',data_version:'1',...issued,scopes:['chapter']}
  assert.deepEqual(await list(),{items:[entry],next_cursor:null})
  for (const patch of [{channel:'other'},{task_id:'other'},{purpose:'another'}])
    assert.deepEqual((await list(patch)).items,[])
  assert.deepEqual((await list({},{...owner,subject:'other'})).items,[])
  await assert.rejects(list({},{...owner,owner_version:2}))
  await assert.rejects(list({cursor:'bad'}))
  assert.equal(sqlite.prepare('SELECT * FROM database_trial').get(),undefined)
  assert.equal(sqlite.prepare('SELECT * FROM binding').get(),undefined)
  await api.revokeGrant(issued.grant_id,issued.grant_version)
  assert.deepEqual((await list()).items,[])
  await admin.grant(owner,{...grant,operation:'again'},approval)
  await api.isolateDataset('bank','1')
  assert.deepEqual((await list()).items,[])
})

test('授权按章节分页且游标不能跨目标、账号复用',async t=>{
  const {admin,api}=await setup(t)
  await admin.link(owner,'person',approval)
  for(let i=0;i<11;i++) await admin.grant(owner,{...grant,operation:String(i),scopes:['chapter','private']},approval)
  const query={channel:'public',purpose:'learn',task_id:'task'}
  const first=await api.grants(owner,query)
  assert.equal(first.items.length,20)
  const cursor=first.next_cursor
  assert.ok(cursor)
  await assert.rejects(api.grants(owner,{...query,task_id:'other',cursor}))
  const second=await api.grants(owner,{...query,cursor})
  assert.equal(second.next_cursor,null)
  assert.equal(new Set([...first.items,...second.items].map(item=>item.grant_id+item.scopes[0])).size,22)
})

test('同页只忽略已损坏的包和授权记录，正常授权仍可选',async t=>{
  const {admin,sqlite,api,manifest}=await setup(t)
  await admin.link(owner,'person',approval)
  const first=await admin.grant(owner,grant,approval)
  const another=sample('other')
  const m={...manifest,skill_id:'other',package_digest:digest(another)}
  await api.publish({...scope,rank:2,reviewed:true,permitted:true,manifest_digest:digest(m)},m,another)
  const last=await admin.grant(owner,{...grant,operation:'two',skill_id:'other',package_digest:m.package_digest},approval)
  async function ids() {
    const page=await api.grants(owner,{task_id:'task',channel:'public',purpose:'learn'})
    return page.items.map(i=>i.grant_id)
  }
  assert.equal((await ids()).length,2)
  sqlite.prepare("UPDATE skill_version SET archive='broken' WHERE skill_id='math'").run()
  assert.deepEqual(await ids(),[last.grant_id])
  sqlite.prepare("UPDATE skill_version SET manifest='bad' WHERE skill_id='math'").run()
  assert.deepEqual(await ids(),[last.grant_id])
  sqlite.prepare("UPDATE skill_version SET manifest=?,archive=? WHERE skill_id='math'").run(JSON.stringify(manifest),archive)
  sqlite.prepare("UPDATE frozen_grant SET scopes='bad' WHERE grant_id=?").run(first.grant_id)
  assert.deepEqual(await ids(),[last.grant_id])
})

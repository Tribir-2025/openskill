import {channel,proofIssuer} from '../src/integration.ts'
import {sample} from './standalone.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { database } from './database.ts'
import { digest } from '../src/db.ts'
import { service } from './approved.ts'

const scope = {channel:'public', app:'web', purpose:'learn'}
const archive = sample('math','optional')
const manifest = {
  skill_id:'math', version:'1', name:'分数练习', category:'business', publisher:'teacher',
  material_requirement:'optional', sources:['自带材料'], dependencies:[],
  capabilities:['outline'], package_digest:digest(archive),
  datasets:[{database_id:'bank', data_version:'v1', author:'owner', source_digest:digest('source'), actions:['read']}]
}
const approval = { ...scope, manifest_digest:digest(manifest), reviewed:true, permitted:true, rank:5 }
const version = {...scope, skill_id:'math', version:'1', package_digest:manifest.package_digest}
const owner = {host:'web', subject:'u', owner_version:2}
const selection = {...version, grant_id:'g', grant_version:4, action:'read', database_id:'bank'}
const intent = {operation:'op', owner_version:2, task_id:'learn1', selections:[selection]}
const request = {...intent, digest:digest(intent)}
const input = {...version, operation:'task', capability:'outline', input_ref:'input-1'}

async function setup() {
  const {pool,sqlite} = database()
  let now = 100000
  const api = service(pool, () => now)
  sqlite.exec(`INSERT INTO principal_link VALUES ('web','u',2,'person',1);
    INSERT INTO dataset_grant VALUES ('g','person','web','math','1','bank','v1',4,'learn','learn1','read',900000,NULL,0,'u',2,'public')`)
  await api.publish(approval, manifest, archive)
  return { api, sqlite, advance: (ms:number) => { now += ms } }
}

test('v5_t07 游客下载与无库执行不依赖身份和计费，重复首发只产生一个通知事实', async () => {
  const {api,sqlite} = await setup()
  assert.equal((await api.search(scope))[0]?.name, manifest.name)
  assert.equal(await api.fetch(version), archive)
  assert.equal(await api.publish(approval,manifest,archive), false)
  assert.equal(sqlite.prepare('SELECT count(*) n FROM first_publication').get()?.n, 1)
  assert.equal((await api.search({...scope,app:'other'})).length,0)
  await assert.rejects(api.fetch({...version,package_digest:digest('fake')}))
  const task = await api.submit('session1',input)
  const lease=(await api.claimTask(input))!
  assert.equal(lease.task_id,task.task_id)
  await api.finishTask(lease,{task_id:task.task_id,request_digest:lease.request_digest,
    result_ref:'outline-result',artifact_digest:digest('完整提纲'),source_digest:digest('材料')})
  assert.equal((await api.status('session1',task)).result_ref,'outline-result')
})

test('v5_t07 摘要漂移、越权传播、系统技能、未审包均拒绝，已审同版不可替换', async () => {
  const {api} = await setup()
  await assert.rejects(api.publish(approval,manifest,'改包'))
  await assert.rejects(api.publish({...approval,permitted:false},manifest,archive))
  await assert.rejects(api.publish({...approval,reviewed:false},manifest,archive))
  for (const change of [{category:'system'}, {name:'同版替换'}]) {
    const changed = {...manifest,...change}
    await assert.rejects(api.publish({...approval,manifest_digest:digest(changed)},changed,archive))
  }
  assert.equal(await api.fetch(version),archive)
})

test('v5_t07 已授权者停邀请后仍能绑定，撤销阻止后续使用，受理保留原回执', async () => {
  const {api,sqlite} = await setup()
  const receipt = await api.accept(owner,request)
  assert.equal(receipt.bindings[0]?.data_version,'v1')
  assert.equal(receipt.bindings[0]?.grant_version,4)
  assert.deepEqual(await api.accept(owner,request),receipt)
  const changed = {...intent,task_id:'learn2'}
  await assert.rejects(api.accept(owner,{...changed,digest:digest(changed)}), /冲突/)
  sqlite.exec('UPDATE dataset_grant SET revoked_at=100000')
  assert.deepEqual(await api.accept(owner,request),receipt)
  await assert.rejects(api.get(owner,receipt.bindings[0].binding_id))
  await assert.rejects(api.accept({...owner,owner_version:1},request))
})

test('v5_t07 同代换版不自动扩大许可，旧身份不能复用回执', async () => {
  const {api,sqlite} = await setup()
  await api.accept(owner,request)
  const updated = {...manifest,version:'2'}
  await api.publish({...approval,manifest_digest:digest(updated)},updated,archive)
  const next = {...intent,operation:'op2',selections:[{...selection,version:'2'}]}
  await assert.rejects(api.accept(owner,{...next,digest:digest(next)}))
  sqlite.exec('UPDATE principal_link SET owner_version=3')
  await assert.rejects(api.accept(owner,request))
})

test('v5_t07 仅第一题、外部自报、非冻结版本均无评价资格', async () => {
  const {api} = await setup()
  const {bindings:[binding]} = await api.accept(owner,request)
  const proof = {binding_id:binding.binding_id, completed:true, authoritative_answer:true,
    version:'1', package_digest:manifest.package_digest, task_id:'learn1', event_id:'e1'}
  assert.equal(await api.eligible('external',proof),false)
  assert.equal(await api.eligible(proofIssuer,{...proof,completed:false}),false)
  assert.equal(await api.eligible(proofIssuer,{...proof,version:'2'}),false)
  assert.equal(await api.eligible(proofIssuer,proof),true)
})

test('v5_t07 任务号、跨访客、凭证过期均不可取用或取消，原会话可续领，迟到结果丢弃', async () => {
  const {api, advance} = await setup()
  const task = await api.submit('visitor',input)
  assert.ok(task.task_id && task.token)
  await assert.rejects(api.status('other',task))
  await assert.rejects(api.cancel('other',task))
  await assert.rejects(api.status('visitor',{...task,token:''}))
  await assert.rejects(api.submit('visitor',{...input,input_ref:'different'}))
  advance(300001)
  await assert.rejects(api.status('visitor',task))
  const renewed = await api.submit('visitor',input)
  assert.equal(renewed.task_id,task.task_id)
  const late=(await api.claimTask(input))!
  await api.cancel('visitor',renewed)
  await assert.rejects(api.finishTask(late,{task_id:task.task_id,request_digest:late.request_digest,
    result_ref:'late-result',artifact_digest:digest('迟到结果'),source_digest:digest('材料')}))
  assert.equal((await api.status('visitor',renewed)).state,'cancelled')
  assert.equal((await api.status('visitor',renewed)).result_ref,null)
})

test('v5_t07 v1 注册入口与消费者 JSON 一致，公开调用不进入鉴权', async () => {
  const {api} = await setup()
  const {routes} = await import('../src/routes.ts')
  const {default:sample} = await import('./v1.json',{with:{type:'json'}})
  type Register = Parameters<typeof routes>[0]['get']
  const handlers = new Map<string, Parameters<Register>[1]>()
  const register:Register = (name,run) => handlers.set(name,run)
  let identities = 0
  routes({get:register,post:register},api,{
    owner:async () => { identities++; return owner },
    member:async (_,target) => {
      assert.equal(target.action,'submit')
      assert.equal(target.input.input_ref,input.input_ref)
      return {owner,session:'session',expires_at:api.taskNow()+60000}
    }
  })
  const invoke = (path:string,body:unknown={},params:Record<string,string>={},query=scope) =>
    handlers.get(path)!({params,body,query})
  assert.deepEqual(await invoke('/v1/catalog'),sample.catalog.response)
  assert.deepEqual(await invoke('/v1/skills/:skill_id',{}, {skill_id:'math'}),sample.catalog.response.items[0])
  assert.equal(await invoke('/v1/skills/:skill_id/:version/package',{}, {},sample.download.query),sample.download.body)
  assert.ok(await invoke('/v1/tasks',sample.task.request))
  assert.equal(identities,0)
  const result = await invoke('/v1/bindings',sample.binding.request) as typeof sample.binding.response
  assert.equal(identities,1)
  assert.ok(result.bindings[0].binding_id)
  result.bindings[0].binding_id = sample.binding.response.bindings[0].binding_id
  assert.deepEqual(result,sample.binding.response)
})

test('v5_t07 紧急隔离优先于已受理和已生成结果', async () => {
  const {api,sqlite} = await setup()
  const {bindings:[binding]} = await api.accept(owner,request)
  const task = await api.submit('visitor',input)
  const lease=(await api.claimTask(input))!
  await api.finishTask(lease,{task_id:task.task_id,request_digest:lease.request_digest,
    result_ref:'ready-reference',artifact_digest:digest('完整提纲'),source_digest:digest('材料')})
  const action={skill_id:manifest.skill_id,version:manifest.version,manifest_digest:digest(manifest),
    operator:'staff',reason:'核实来源'}
  await assert.rejects(api.isolateSkill({...action,manifest_digest:digest('other')}))
  await assert.rejects(api.isolateSkill({...action,reason:' '}))
  await assert.rejects(api.isolateSkill({...action,reason:'Bearer synthetic-untrusted-example'}))
  assert.equal((await api.search(scope)).length,1)
  const pending=api.isolateSkill(action)
  action.reason='修改'
  const result=await pending
  assert.deepEqual(result,{...action,reason:'核实来源',isolated_at:100000})
  await assert.rejects(api.isolateSkill(action))
  assert.deepEqual(await api.isolateSkill({...action,reason:'核实来源'}),result)
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM skill_isolation').get()?.n,1)
  await assert.rejects(api.publish(approval,manifest,archive))
  assert.deepEqual(await api.search(scope),[])
  await assert.rejects(api.fetch(version))
  await assert.rejects(api.status('visitor',task))
  await assert.rejects(api.get(owner,binding.binding_id))
})

test('v5_t07 重新关联后原授权不能被新代次重领，同号不能跨代重用', async () => {
  const {api,sqlite} = await setup()
  await api.accept(owner,request)
  sqlite.exec('UPDATE principal_link SET owner_version=3')
  const newOwner = {...owner,owner_version:3}
  const same = {...intent,owner_version:3}
  const fresh = {...same,operation:'fresh'}
  await assert.rejects(api.accept(newOwner,{...same,digest:digest(same)}),/冲突/)
  await assert.rejects(api.accept(newOwner,{...fresh,digest:digest(fresh)}))
})

test('v5_t07 并发重复任务的两个凭证均有效，换版后可按原会话续领', async () => {
  const {api,advance} = await setup()
  const [first,second] = await Promise.all([api.submit('visitor',input),api.submit('visitor',input)])
  assert.equal(first.task_id,second.task_id)
  assert.equal((await api.status('visitor',first)).state,'pending')
  assert.equal((await api.status('visitor',second)).state,'pending')
  const updated = {...manifest,version:'2'}
  await api.publish({...approval,manifest_digest:digest(updated)},updated,archive)
  advance(300001)
  await assert.rejects(api.renew('another',first.task_id))
  const retry=await api.submit('visitor',input)
  assert.equal(retry.task_id,first.task_id)
  const renewed = await api.renew('visitor',first.task_id)
  assert.equal((await api.status('visitor',renewed)).state,'pending')
})

import {library} from '../src/resource-library.ts'
test('资源目录仅聚合冻结范围内的结构题，撤权后立即消失',async t=>{
  const {pool,sqlite}=database()
  t.after(()=>sqlite.close())
  const api=service(pool,()=>100000)
  await api.publish({...approval,channel},manifest,archive)
  const source=digest('source')
  sqlite.exec(`INSERT INTO principal_link VALUES ('web','u',2,'person',1);
    INSERT INTO dataset_grant VALUES ('g','person','web','math','1','bank','v1',4,'learn','learn1','read',900000,NULL,0,'u',2,'${channel}');
    INSERT INTO hosted_dataset VALUES('bank','v1','owner','${source}',2,0);
    INSERT INTO frozen_grant VALUES('g',4,'${source}','["one"]');`)
  for(const key of ['one','two']){
    sqlite.prepare('INSERT INTO dataset_scope VALUES(?,?,?,?)').run('g',4,source,key)
    sqlite.prepare('INSERT INTO dataset_record VALUES(?,?,?,?,?,?,?,?)').run(source,key,key,1,'原文','r','q',
      JSON.stringify({question:{format:'choice-v1'}}))
  }
  const get=()=>library(pool,()=>100000,200000,owner,{action:'library',kind:'bank',query:'分数',offset:0,limit:1})
  const forPackage=(package_digest:string,version='1')=>library(pool,()=>100000,200000,owner,{
    action:'library',kind:'bank',query:'',offset:0,limit:1,target:{skill_id:'math',version,package_digest}})
  assert.equal((await forPackage(manifest.package_digest)).total,1)
  assert.equal((await forPackage(digest('旧包'))).total,0)
  assert.equal((await forPackage(manifest.package_digest,'2')).total,0)
  const result=await get()
  assert.equal(result.items[0]?.count,1)
  assert.deepEqual(result.items[0].formats,['choice-v1'])
  assert.equal(JSON.stringify(result).includes('原文'),false)
  const scopeId=digest(['person','math','bank'])
  sqlite.exec(`UPDATE repository_profile SET visibility='public' WHERE skill_id='math';
    INSERT INTO repository_gate VALUES('math','bank','after_7_days');
    INSERT INTO database_trial(scope_id,principal_id,skill_id,database_id) VALUES('${scopeId}','person','math','bank');
    INSERT INTO repository_window VALUES('${scopeId}',-604700000,100000)`)
  assert.equal((await get()).total,0)
  sqlite.exec("INSERT INTO repository_reader VALUES ('math','bank','person',1)")
  assert.equal((await get()).total,1)
  sqlite.exec("UPDATE repository_reader SET active=0")
  assert.equal((await get()).total,0)
  sqlite.exec("UPDATE repository_reader SET active=1")
  sqlite.exec('UPDATE dataset_grant SET revoked_at=101')
  assert.equal((await get()).total,0)
})

import {channel} from '../src/integration.ts'
import assert from 'node:assert/strict'
import {generateKeyPairSync} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {inventory} from './inventory.ts'
import {digest} from '../src/db.ts'
import {service} from './approved.ts'
import {database} from './database.ts'
import https from 'node:https'
import {EventEmitter} from 'node:events'
import {Readable} from 'node:stream'
import type {TestContext} from 'node:test'
import {mindmapPort,runMindmapTask} from '../src/tasks/mindmap.ts'
import {workerSettings} from '../src/task-worker.ts'

const target={skill_id:'official.mindmap-generator',capability:'mindmap-generator'}
const scope={channel,app:'web',purpose:'learn'}

async function prepare() {
  const {pool,sqlite}=database()
  let now=1700000000000
  const api=service(pool,()=>now)
  const archive=readFileSync(new URL('../catalog/mindmap-generator/SKILL.md',import.meta.url),'utf8')
  const {name,version:revision,category,publisher}=inventory.find(entry=>entry.catalog_id===target.skill_id)!
  const manifest={skill_id:target.skill_id,name,version:revision,category,publisher,
    sources:['授权材料'],dependencies:[],datasets:[],capabilities:[target.capability],package_digest:digest(archive)}
  const version={version:manifest.version,package_digest:manifest.package_digest}
  const member=(host:string)=>({owner:{host,subject:'u',owner_version:1},session:'session'})
  sqlite.exec("INSERT INTO principal_link VALUES('web','u',1,'one',1),('second','u',1,'two',1)")
  async function submit(operation:string,where=scope,host=where.app) {
    await api.publish({...where,rank:1,reviewed:true,permitted:true,manifest_digest:digest(manifest)},manifest,archive)
    now++
    return api.submit(member(host),{...where,...version,...target,operation,input_ref:'ref-'+operation})
  }
  return {api,sqlite,submit,member,tick:()=>{now+=1000}}
}

test('脑图领取前精确匹配认证宿主、应用、渠道和用途，指定任务号也不能越界',async()=>{
  const {api,sqlite,submit}=await prepare()
  const others=[
    await submit('other',{...scope,app:'second'}),
    await submit('wrong-app',scope,'second'),
    await submit('other-channel',{...scope,channel:'other'}),
    await submit('other-purpose',{...scope,purpose:'other'})
  ]
  const local=await submit('local')
  const filter={...target,host:'web'}
  for(const ticket of others) assert.equal(await api.claimTask({...filter,task_id:ticket.task_id}),null)
  assert.equal((await api.claimTask(filter))?.task_id,local.task_id)
  assert.equal(await api.claimTask(filter),null)
  assert.equal(sqlite.prepare("SELECT count(*) n FROM guest_task WHERE state='pending'").get()?.n,others.length)
  const old=await submit('old')
  sqlite.prepare('UPDATE guest_task SET delivery_host=NULL WHERE task_id=?').run(old.task_id)
  assert.equal(await api.claimTask(filter),null)
  assert.equal((await api.claimTask({...target,host:'second'}))?.task_id,others[0].task_id)
})

const key='temporary-test-only-'.repeat(2)
const origin='https://learn.test:8443'

test('默认关闭，启用时必须指定独立执行角色、固定 HTTPS 地址、宿主与专用密钥',()=>{
  const postgres={host:'127.0.0.1',port:5432,database:'openskill',user:'api',tls:true,max:4}
  const taskWorker={enabled:true,host:'web',origin,caFile:'',user:'worker'}
  assert.equal(workerSettings({postgres,taskWorker:{...taskWorker,enabled:false}}),null)
  for(const change of [{host:''},{user:''},{user:'api'}])
    assert.throws(()=>workerSettings({postgres,taskWorker:{...taskWorker,...change}}))
  const pem=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'}).toString()
  for (const issuers of [{},{another:pem},{web:'invalid'}] as Record<string,string>[])
    assert.throws(()=>workerSettings({postgres,taskWorker,trust:{issuers}}))
  const settings=workerSettings({postgres,taskWorker,trust:{issuers:{web:pem}}})!
  assert.equal(settings.database.user,'worker')
  assert.equal(settings.database.max,1)
  for(const url of ['','http://learn.test',origin+'/path',origin+'?other',origin+'#redirect','https://u@learn.test'])
    assert.throws(()=>mindmapPort({origin:url},key))
  for(const invalid of ['','x'.repeat(31),'x'.repeat(32)+'\n',' '.repeat(32)])
    assert.throws(()=>mindmapPort({origin},invalid))
})

type Reply={status?:number,body:string,type?:string}
// 只替代网络传输。让真实执行流程完成签发请求、流式限长、核验和数据库交付。
function receiver(t:TestContext) {
  const calls:{url:URL,options:https.RequestOptions,body:Record<string,unknown>}[]=[]
  const replies:Reply[]=[]
  t.mock.method(https,'request',(url:URL,options:https.RequestOptions,receive:(value:Readable)=>void)=>{
    const request=Object.assign(new EventEmitter(),{end(body:string) {
      calls.push({url,options,body:JSON.parse(body)})
      const reply=replies.shift()!
      const response=Readable.from([Buffer.from(reply.body)])
      receive(Object.assign(response,{statusCode:reply.status??200,complete:true,
        headers:{'content-type':reply.type??'application/json; charset=utf-8',location:'https://other.test'}}))
    }})
    return request
  })
  return {calls,replies}
}

test('脑图只传必要引用，按原编号检查、发起和核验，提交经核对的回执',async t=>{
  const {api,submit,member,tick,sqlite}=await prepare()
  const ticket=await submit('once')
  const task_id=ticket.task_id
  const {request_digest,version}=sqlite.prepare('SELECT request_digest,version FROM guest_task').get()!
  const job={...target,task_id,request_digest,version,deadline:1700001800001}
  const {calls,replies}=receiver(t)
  const port=mindmapPort({origin,ca:'test-CA'},key)
  const proof={task_id,request_digest,result_ref:'map-1',artifact_digest:digest('已核对'),source_digest:digest('授权材料')}
  replies.push(...[{state:'absent'},{state:'running'},{state:'ready',result_ref:'map-1'},proof].map(v=>({body:JSON.stringify(v)})))
  assert.equal((await runMindmapTask(api,'web',port))?.state,'running')
  assert.equal(await runMindmapTask(api,'web',port,task_id),null)
  tick()
  assert.equal((await runMindmapTask(api,'web',port,task_id))?.state,'ready')
  assert.equal((await api.status(member('web'),ticket)).result_ref,'map-1')
  assert.deepEqual(calls.map(c=>c.url.href),['inspect','start','inspect','verify'].map(action=>
    origin+'/api/v1/internal/openskill/mindmap/'+action))
  assert.deepEqual(calls.map(c=>c.body),[job,{...job,input_ref:'ref-once'},job,{...job,result_ref:'map-1'}])
  for(const {options} of calls){
    assert.equal(options.method,'POST')
    assert.equal(options.ca,'test-CA')
    assert.equal(options.rejectUnauthorized,true)
    assert.ok(options.signal)
    const headers=options.headers as Record<string,string>
    assert.equal(headers.authorization,'Bearer '+key)
    assert.equal(headers['content-type'],'application/json')
  }
})

test('拒绝、重定向、超长、非法证明均不终结作业，只有明确核验无效才失败',async t=>{
  const {api,submit,member,tick}=await prepare()
  const ticket=await submit('refused')
  const {calls,replies}=receiver(t)
  const port=mindmapPort({origin},key)
  const ready={body:'{"state":"ready","result_ref":"map-1"}'}
  const absent={body:'{"state":"absent"}'}
  const failed='{"state":"failed"}'
  const cases:Reply[][]=[
    ...[301,307,401,403,404,503].map(status=>[{status,body:failed}]),
    [{body:' '.repeat(4096)+failed}],[{body:failed,type:'text/plain'}],[{body:'not JSON'}],
    [{body:'{"state":"ready","result_ref":"https://other.test"}'}],
    [{body:'{"state":"running","state":"failed"}'}],[{body:'{"state":"failed","extra":1}'}],
    [absent,absent],[ready,{status:401,body:'null'}],[ready,{body:'{"result_ref":"other"}'}],
    [ready,{body:JSON.stringify({task_id:ticket.task_id,request_digest:digest('wrong'),result_ref:'map-1',
      artifact_digest:digest('x'),source_digest:digest('y')})}]
  ]
  for (const sequence of cases) {
    const count=calls.length
    replies.push(...sequence)
    await assert.rejects(runMindmapTask(api,'web',port))
    assert.equal(calls.length,count+sequence.length)
    assert.equal((await api.status(member('web'),ticket)).state,'running')
    assert.equal(await runMindmapTask(api,'web',port),null)
    tick()
  }
  replies.push(ready,{body:'null'})
  assert.equal((await runMindmapTask(api,'web',port))?.state,'failed')
  assert.equal((await api.status(member('web'),ticket)).state,'failed')
})

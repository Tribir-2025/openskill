import test from 'node:test'
import assert from 'node:assert/strict'
import {createGate,gate} from '../src/data-policy.ts'
import {choose,statistics,intent} from '../src/data-router.ts'
import p from '../src/data-providers.json' with {type:'json'}
import {queryMemo} from '../src/datasets/search.ts'
import {RequestError} from '../src/db.ts'

const doc={doc:'a'.repeat(64),epoch:1}
const dataset={binding_id:'b',scope:'set',task_id:'task'}
test('同一请求按需求路由，双重含义和写操作不能转成读',()=>{
 const context={action:'query' as const,dataset,document:doc}
 assert.equal(choose({...context,question:'单选题有多少道？'}),'statistics')
 assert.equal(choose({...context,question:'手册里怎么登记？'}),'wiki')
 for(const question of ['手册里有多少道题？','怎么处理？','导出原始数据','删除文档']) {
   assert.throws(()=>choose({...context,question}),RequestError)
 }
 assert.throws(()=>choose({...context,document:{...doc,epoch:0},question:'文档里说了什么？'}),RequestError)
 assert.throws(()=>choose({action:'query',document:doc,question:'有多少道单选题？'}),RequestError)
})
test('按原句保留限制，拒绝时间、未知维度和否定条件',()=>{
 assert.deepEqual(statistics('请统计包含“示例”的中等单选题有多少道？'),
   {terms:['示例'],types:['single_choice'],difficulties:['medium']})
 for(const q of ['2024 年有多少题','不含“甲”的题量','统计其他地区题型','导出答案','统计数量并更新']){
   assert.throws(()=>statistics(q),RequestError)
 }
})
const blocked=(e:any)=>e.statusCode===429
test('限流在同池共享，跨服务隔离，账号与读写独立，令牌恢复',async()=>{
 const pool={}
 assert.equal(gate(pool),gate(pool))
 assert.notEqual(gate(pool),gate({}))
 let now=0
 const g=createGate({...p.capacity,read:{burst:1,perSecond:1}},()=>now)
 const work=async()=>true
 assert.ok(await g.run('actor','read',work))
 await assert.rejects(g.run('actor','read',work),blocked)
 assert.ok(await g.run('actor','write',work))
 assert.ok(await g.run('other','read',work))
 now+=1000
 assert.ok(await g.run('actor','read',work))
})
test('排队超时和溢出不执行，撤权可通行，失败释放并发位',async()=>{
 const g=createGate({...p.capacity,active:1,waiting:1,queueMs:15})
 let unblock!:()=>void
 const pending=g.run('a','read',()=>new Promise<void>(r=>{unblock=r}))
 const next=g.run('b','read',async()=>assert.fail('不应执行'))
 await assert.rejects(g.run('c','read',async()=>1),blocked)
 assert.ok(await g.run('d','control',async()=>true))
 await assert.rejects(next,blocked)
 unblock()
 await pending
 await assert.rejects(g.run('d','read',async()=>{throw new Error('故障')}))
 assert.equal(g.metrics().active,0)
 assert.equal(g.metrics().waiting,0)
})
test('千个并发请求按主体隔离限速，合并重复计算且返回相同结果',async()=>{
 const g=createGate()
 let count=0
 const jobs=Array.from({length:1000},(_,i)=>g.run('actor'+(i%20),'read',async()=>{
  await new Promise<void>(r=>setImmediate(r))
  return queryMemo(['aggregate','shared-digest'],async()=>++count)
 }))
 const results=await Promise.all(jobs)
 assert.equal(count,1)
 assert.equal(results.filter(n=>n===1).length,1000)
 assert.deepEqual(g.metrics(),{active:0,controls:0,completed:1000,peak:32,queued:968,rejected:0,waiting:0})
})

test('自然语言提取目标数量，矛盾与缺失条件须澄清',()=>{
  const command={action:'query' as const,dataset,question:'包含示例的单选题有多少道，目标300道还差多少？'}
  assert.deepEqual(intent(command),{engine:'statistics',filter:{terms:['示例'],types:['single_choice']},requested:300})
  assert.throws(()=>intent({...command,requested:25}),RequestError)
  assert.throws(()=>intent({...command,question:'单选题还差多少？'}),RequestError)
  assert.throws(()=>intent({...command,question:'2025 年的单选题有多少道？'}),RequestError)
})

import {compileRequest} from '../src/data-router.ts'
test('同库多范围按冻结引用比较、跨源要拆分，禁误省略维度或写入',()=>{
 const question='按手册，如何重新启动观测仪？；统计包含“教育”的单选题有多少道？'
 const pair={dataset,document:doc,action:'query' as const,question}
 assert.deepEqual(compileRequest(pair),{engine:'combined',question:'按手册，如何重新启动观测仪？',filter:{terms:['教育'],types:['single_choice']},requested:undefined})
 const compare={action:'query' as const,datasets:[dataset,{...dataset,binding_id:'next'}],question:'比较单选题有多少道？'}
 assert.equal(compileRequest(compare).engine,'comparison')
 assert.equal(compileRequest({...compare,datasets:[dataset,{...dataset,scope:'another'}]}).engine,'comparison')
 for(const q of [{...compare,datasets:[dataset,dataset]},{...compare,question:'比较2025年题量'}, {...pair,question:question+'且上传原文'}, {...pair,question:'手册里有多少题？'}, {...compare,dataset}]){
  assert.throws(()=>compileRequest(q),RequestError)
 }
})

import {manage} from '../src/data-router.ts'
import {digest} from '../src/db.ts'
import {channel} from '../src/integration.ts'
test('同一绑定的一批统计共享同一授权快照，无权限只请求一次，不能用批处理逃避逐项计量',async()=>{
 let connections=0
 const pool={async connect(){connections++;return {release(){},async query(){return {rows:[]}}}}}
 const owner={host:'web',subject:'unit',owner_version:1}
 const call=()=>{
   const items=Array.from({length:32},(_,i)=>({action:'query',dataset,question:i%2?'单选题有多少道？':'多选题有多少道？'}))
   const command={action:'batch',items}
   return manage(pool,()=>1,100,owner,{...p.contract,operation:'a'.repeat(36),app:'web',channel,package_digest:digest(p.contract),input_ref:digest(command),command})
 }
 const result=await call()
 assert.equal(result.items.filter((v:any)=>v.error===401).length,32)
 assert.equal(connections,1)
 for(let i=0;i<3;i++)await call()
 await assert.rejects(call(),blocked)
})

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { queryMemo, analyze, findChoices } from '../src/datasets/search.ts'
import {deliver} from '../src/datasets/access.ts'

test('同一查询合并计算，跨范围和版本隔离，失败后可重试',async()=>{
 let n=0
 const load=async()=>({count:++n})
 const first=await Promise.all(Array.from({length:1000},()=>queryMemo(['summary','v1','s1'],load)))
 assert.equal(n,1)
 assert.ok(first.every(x=>x.count===1))
 assert.equal((await queryMemo(['summary','v1','s2'],load)).count,2)
 assert.equal((await queryMemo(['summary','v2','s2'],load)).count,3)
 await assert.rejects(queryMemo(['fail'],async()=>{throw Error('failed')}))
 assert.equal((await queryMemo(['fail'],load)).count,4)
 const large=async()=>({text:'x'.repeat(68000),n:++n})
 await queryMemo(['large'],large)
 await queryMemo(['large'],large)
 assert.equal(n,6)
})
test('汇总只包含分组计数，重用 SQL 参数，禁止按答案查询',async()=>{
 const db={async query(sql:string,values:unknown[]){
  assert.ok(sql.includes('GROUPING SETS'))
  assert.ok(!sql.includes('教学') && values.includes('%教学%') && values.includes('skip'))
  return {rows:[{axis:7,name:null,n:6,usable:5},{axis:3,name:'single_choice',n:6},
    {axis:5,name:'easy',n:6},{axis:6,name:'教学',n:6}]}
 }}
 const v=await analyze(db as any,'src','s',{terms:['教学'],exclude:['skip']})
 assert.deepEqual(v,{total:6,four_options:5,types:{single_choice:6},difficulties:{easy:6},topics:[{name:'教学',count:6}]})
 await assert.rejects(analyze(db as any,'src','s',{answer:'B'} as any))
})
test('规划不接受游客、无权付费请求、游标或原题 ID，不创建交付记录',async()=>{
 const db={async query(){throw Error('不应读取数据')}}
 const state={binding:{action:'read',author:'owner',database_id:'db',source_digest:'version'},paid:false}
 const input={action:'read',format:'choice-plan-v2',operation:'batch',scope:'s'}
 const call=(extra:object,mode:any='prepare',paid=false)=>deliver(db as any,{...state,paid} as any,{...input,...extra} as any,(async()=>{}) as any,Date.now,mode)
 for(const value of [await call({},'ordinary'),await call({},'prepare',true),await call({uid:'x'}),await call({uids:['x']}),await call({cursor:'x'})]){
  assert.equal(value.status,'denied')
 }
})
test('按题位读取保持原有编号，排除条件在截取前生效',async()=>{
 await findChoices({async query(sql:string,args:unknown[]){
  assert.ok(sql.includes('OFFSET') && !sql.includes('row_number()'))
  assert.deepEqual(args,['src','s',25,26,'x'])
  return {rows:[]}
 }} as any,'src','s',25,25,{order:'source',exclude:['x']})
})

test('模型仅能生成受限的筛选条件，不接收 SQL、题号、地址、无效维度或答案',async()=>{
 const {parseFilter}=await import('../src/datasets/intent.ts')
 const good={terms:['教育'],match:'all',types:['single_choice'],difficulties:['medium']}
 assert.deepEqual(parseFilter(JSON.stringify(good)),good)
 for(const x of [null,{},[],{...good,sql:'select 1'},{...good,uid:'x'},{...good,exclude:[]},{...good,url:'https://example.org'},
   {...good,correct_ids:[]},{...good,types:['unknown']},{...good,terms:['']},{...good,match:'untrusted'}]) {
   assert.throws(()=>parseFilter(JSON.stringify(x)))
 }
})

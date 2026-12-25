import {test} from 'node:test'
import assert from 'node:assert/strict'
import {conditions} from '../src/datasets/search.ts'
test('检索条件验证、字面转义与排序',()=>{
 const c=conditions({terms:['教育学','100%_!'],topics:['教育心理学'],types:['single_choice'],exclude:['q1']})
 assert.ok(c.values.includes('%100!%!_!!%'))
 assert.ok(!c.filter.includes('教育学') && !c.filter.includes('教育心理学') && !c.filter.includes('q1'))
 assert.ok(c.rank.endsWith('DESC,position'))
 assert.equal(conditions({order:'source'}).rank,'position')
 for(const v of [{terms:['']},{types:['unknown']},{difficulties:['harder']},{match:'none'},{sql:'test'},{terms:Array(9).fill('a')}]){
   assert.throws(()=>conditions(v as any))
 }
})

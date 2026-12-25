import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { channel } from '../src/integration.ts'
import { digest,RequestError } from '../src/db.ts'
import { capability,validateTask } from '../src/documents.ts'
const doc='a'.repeat(64)
function task(command:any) {
  return {app:'web',channel,purpose:'learn',capability,skill_id:'synthetic-documents',version:'1.0.0',
    package_digest:digest(['documents.ts','wiki-backend.ts'].map(n=>
      digest(readFileSync(new URL('../src/'+n,import.meta.url),'utf8')))),
    operation:randomUUID(),input_ref:digest(command),command}
}
test('文档能力固定渠道、调用方、版本、任务和包摘要',()=>{
  const t=task({action:'inspect',doc})
  assert.deepEqual(validateTask(t,'web'),t.command)
  for(const key of ['app','channel','purpose','capability','version','operation','skill_id','package_digest','input_ref'])
    assert.throws(()=>validateTask({...t,[key]:'changed'},'web'),RequestError)
  assert.throws(()=>validateTask(t,'other'),RequestError)
})
test('文档查询必须绑定内容、来源和授权代次，禁止注入自选知识库和调用方身份',()=>{
  const q={action:'ask',doc,epoch:1,question:'什么时候可以归档？'}
  const t=task(q)
  assert.deepEqual(validateTask(t,'web'),q)
  assert.throws(()=>validateTask({...t,command:{...q,epoch:2}},'web'),RequestError)
  for(const attrs of [{epoch:0},{epoch:1.2},{epoch:'1'},{question:''},{question:'a'.repeat(121)},
    {doc:'bad'},{reader:'other'},{subject:'other'},{knowledge_base_id:'other'},{url:'other'},{action:'export'}])
    assert.throws(()=>validateTask(task({...q,...attrs}),'web'),RequestError)
})
test('受限任务只允许小型文本、读者管理与有出处的单文档问答',()=>{
  for(const command of [{action:'publish',title:'验证',content:'合成材料'},
    {action:'grant',doc,reader:'viewer',epoch:1},{action:'revoke',doc,reader:'viewer',epoch:2}])
    assert.deepEqual(validateTask(task(command),'web'),command)
  for(const command of [{action:'publish',title:'验证',content:'字'.repeat(401)},
    {action:'grant',doc,reader:'viewer'},{action:'revoke',doc,epoch:2}])
    assert.throws(()=>validateTask(task(command),'web'),RequestError)
})

import {checkDocument} from '../src/documents.ts'
test('历史恢复绑定原文、目标摘要和代次，摘要和操作号不随意复用',()=>{
 const action={action:'rollback',doc:'b'.repeat(64),base_sha:'c'.repeat(64),target_sha:'d'.repeat(64),epoch:3}
 assert.deepEqual(checkDocument(action),action)
 for(const bad of [{...action,epoch:0},{...action,target_sha:action.base_sha},{...action,base_sha:'x'},{...action,title:'x'}])
    assert.throws(()=>checkDocument(bad))
})

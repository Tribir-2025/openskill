import test from 'node:test'
import assert from 'node:assert/strict'
import {containsSecret} from '../src/registry/checks.ts'
import {datasetContainsSecret} from '../src/accounts/data-library.ts'

test('仅在题库解析中识别完整中文算法定义，不影响普通凭据检查',()=>{
  const term='术语 AES 密码：AES 是一种对称加密算法。'
  const data=(q:object)=>({records:[{question:q}]})
  const q={explanation:term,answer_explanation:{original_explanation:term}}
  assert.equal(containsSecret(data(q)),true)
  assert.equal(datasetContainsSecret(data(q)),false)
  assert.equal(datasetContainsSecret(data({...q,answer:term})),true)
  assert.equal(datasetContainsSecret(data({...q,answer_explanation:{markdown:term}})),true)
  assert.equal(datasetContainsSecret({...data(q),author:term}),true)
  assert.equal(datasetContainsSecret({records:[{content:term}]}),true)
  for(const text of ['密码：示例','AES 密码：示例','密码：AES 是一种对称加密算法。','AES 密码：SM4 是一种对称加密算法。',
    'AES 密码=AES 是一种对称加密算法。',term+' 密码:示例',term+' secret=示例','密码=示例 '+term,
    term+' 密码:AES 是一种对称加密算法。','AES 密码：AES 是一种对称加密算法示例']){
    assert.equal(datasetContainsSecret(data({...q,explanation:text})),true)
    assert.equal(datasetContainsSecret(data({...q,answer_explanation:{original_explanation:text}})),true)
  }
})

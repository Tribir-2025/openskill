import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {inventory} from './inventory.ts'
import {validatePublic} from '../src/registry/validation.ts'
import {readable,questionShape} from '../src/datasets/hosting.ts'

test('数据修订需单独登记，沿用原作者和教学包摘要',()=>{
  const entries=inventory.filter(c=>c.data_versions?.length)
  assert.ok(entries.length)
  for(const c of entries){
    const archive=readFileSync(new URL('../catalog/'+c.catalog_id.split('.').at(-1)+'/SKILL.md',import.meta.url),'utf8')
    const original={...c,skill_id:c.catalog_id,dependencies:[],capabilities:[],sources:['大纲'],datasets:[]}
    validatePublic(archive,original)
    const entry={...original,version:c.data_versions![0],datasets:[{
      database_id:'test',data_version:'1',source_digest:'a'.repeat(64),actions:['read'],author:c.publisher}]}
    validatePublic(archive,entry)
    assert.throws(()=>validatePublic(archive,{...entry,datasets:[]}))
    assert.throws(()=>validatePublic(archive,{...entry,version:entry.version+'.9'}))
    assert.throws(()=>validatePublic(archive,{...entry,publisher:'another'}))
    assert.throws(()=>validatePublic(archive+'changed',entry))
  }
})
test('表格换行和指标名称可交付，本地路径和案例中直接给出的答案不能交付',()=>{
  assert.ok(readable('GPU /显存、内存/线程'))
  assert.ok(readable('图片["/message<br/>输入"]'))
  assert.ok(!readable('文件在 /home/test/message'))
  const stem='从备选答案a～d中选择。备选答案：a 蓝 b 绿 c 红 d 黄'
  const q={format:'written-v1' as const,type:'case_analysis' as const,difficulty:'medium' as const,
    topic_path:['色彩','绘画'],material:'为风景画配色',answer:'甲',explanation:'选择清冷的颜色',
    scoring_rubric:'按色调说明给分',answer_explanation:{status:'ready' as const,version:1 as const,
      original_answer:'甲',original_explanation:'选择清冷的颜色',markdown:'注意题中的季节提示。'},
    origin_sha256:'a'.repeat(64),authority_digest:'b'.repeat(64),locator:'example'}
  questionShape(q,stem)
  assert.throws(()=>questionShape(q,stem+'。正确答案为A'))
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {pack} from '../.agents/skills/skillplus/scripts/share.ts'
import {digest,transaction} from '../src/db.ts'
import {hostDataset,projectRecord,questionShape,type Dataset} from '../src/datasets/hosting.ts'
import {database} from './database.ts'

const visible={format:'choice-v1' as const,type:'single_choice' as const,difficulty:'easy' as const,
  topic_path:['长度','长短比较'],options:[{id:'A',text:'两米'},{id:'B',text:'三米'}]}
const explanation='同一单位下比较数值。'
const original={...visible,correct_ids:['B'],origin_sha256:'a'.repeat(64),locator:'第 1 页第 1 题',
  authority_digest:'b'.repeat(64),explanation,answer_explanation:{status:'ready' as const,version:1 as const,
    original_answer:'B. 三米',original_explanation:explanation,markdown:'先确认计量单位相同，再比较二和三，三较大。'}}
const row={uid:'length-1',scope:'长度',content:'下面哪一项更长？'}
const unknown={version:1 as const,kind:'unknown' as const,exam_year:null,priority:1,
  difficulty_basis:'只需比较同单位的两个数。',evidence_digest:'c'.repeat(64)}
const practice={...unknown,kind:'practice' as const,priority:5}
const past={...unknown,kind:'past_exam' as const,exam_year:2001}
function offline(question:unknown,content=row.content) {
  return pack({source:'manual',skill_id:'length-check',version:'1.0.0',name:'长度比较',description:'比较长度',
    publisher:'合成作者',materials:'必须提供两段长度',steps:['核对单位'],database_notes:'选用长度样例',
    output:'给出比较步骤',example:'比较两段长度',recovery:'重新核对单位',
    data:{database_id:'length',data_version:'1',records:[{...row,content,question}]}})
}

test('离线打包保留三类私有依据，摘要覆盖证据，草稿和题面不带私有字段',()=>{
  const legacy=offline(original)
  assert.deepEqual(legacy.dataset!.records[0].question,original)
  for(const provenance of [unknown,practice,past]) {
    const question={...original,provenance}
    const {dataset,draft}=offline(question)
    assert.deepEqual(dataset!.records[0],{...row,question})
    assert.equal(draft.manifest.datasets[0].source_digest,digest(dataset))
    assert.notEqual(draft.manifest.datasets[0].source_digest,legacy.draft.manifest.datasets[0].source_digest)
    assert.doesNotMatch(JSON.stringify(draft),/provenance|difficulty_basis|evidence_digest|只需比较/)
    assert.deepEqual(questionShape(question,row.content),visible)
  }
})

test('离线与托管都拒绝来源字段缺失、多余、自相矛盾、路径或泄题',()=>{
  const control={...original,provenance:unknown}
  assert.deepEqual(offline(control).dataset!.records[0].question,control)
  assert.deepEqual(questionShape(control,row.content),visible)
  const {exam_year,...missing}=unknown
  for(const provenance of [null,[],missing,...[
    {kind:'exam'},{version:2},{priority:0},{priority:6},{priority:1.5},{priority:'2'},
    {exam_year:2001},{kind:'practice',exam_year:2001},{kind:'past_exam'},{...past,exam_year:1899},
    {...past,exam_year:9999},{...past,exam_year:2001.5},{...past,exam_year:'2001'},
    {evidence_digest:'C'.repeat(64)},{evidence_digest:'c'.repeat(63)},{approved:true},
    ...['','  ','甲'.repeat(257),'夹入\n换行','卷册/样本.md','../sample','答案是 B','正确选项：Ｂ',
      '本题应选B','The correct answer is B'].map(difficulty_basis=>({difficulty_basis}))
  ].map(change=>({...unknown,...change}))]){
    const q={...original,provenance}
    assert.throws(()=>offline(q))
    assert.throws(()=>questionShape(q as typeof original,row.content))
  }
})

test('来源依据可写普通分数，不能直接指出正确选项',()=>{
  const basis=(difficulty_basis:string)=>({...original,provenance:{...practice,difficulty_basis}})
  const q=basis('比较分母时需要换算 1/2 与 3/4。')
  assert.deepEqual(offline(q).dataset!.records[0].question,q)
  assert.deepEqual(questionShape(q,row.content),visible)
  for(const text of ['选 B','Ｂ是正确答案','故应选B项','正确答案选Ｂ','Correct option is B']){
    assert.throws(()=>offline(basis(text)))
    assert.throws(()=>questionShape(basis(text),row.content))
  }
})

test('附来源依据也不能省略权威凭证、替换原答、照抄解析或在题面泄题',()=>{
  const valid={...original,provenance:practice}
  assert.deepEqual(offline(valid).dataset!.records[0].question,valid)
  assert.deepEqual(questionShape(valid,row.content),visible)
  for(const change of [{authority_digest:''},{correct_ids:['A']},{answer_explanation:{
    ...original.answer_explanation,markdown:explanation}}]){
    const q={...valid,...change}
    assert.throws(()=>offline(q))
    assert.throws(()=>questionShape(q,row.content))
  }
  assert.throws(()=>offline(valid,'正确答案是B'))
  assert.throws(()=>questionShape(valid,'正确答案是B'))
})

test('未知来源即使有审核凭证也不能托管，已标明来源仍须独立审核且交付不泄露依据',async t=>{
  const {pool,sqlite}=database()
  t.after(()=>sqlite.close())
  for(const provenance of [unknown,practice,past]){
    const record={...row,question:{...original,provenance}}
    const input:Dataset={database_id:'length',data_version:provenance.kind,author:'合成作者',records:[record]}
    const source_digest=digest(input)
    const proof={reviewer:'合成复核人',review_digest:'d'.repeat(64),rights_digest:'e'.repeat(64),answer_verified:true}
    const host=(question_review:typeof proof)=>transaction(pool,db=>hostDataset(db,{
      source_digest,reviewed:true,permitted:true,quality:[{record_digest:digest(record),complete:true,
        safe_for_practice:true,question_review}]},input))
    if(provenance.kind==='unknown'){
      await assert.rejects(host(proof),/来源/)
      assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM hosted_dataset').get()?.n,0)
      continue
    }
    await assert.rejects(host({...proof,reviewer:input.author}))
    await assert.rejects(host({...proof,answer_verified:false}))
    await assert.rejects(host({...proof,rights_digest:''}))
    await host(proof)
    const stored=sqlite.prepare('SELECT * FROM dataset_record WHERE source_digest=?').get(source_digest)!
    assert.deepEqual(JSON.parse(String(stored.question_json)).question,record.question)
    const result=projectRecord(stored,source_digest,row.scope,input.author)
    assert.ok('question' in result)
    assert.deepEqual(result.question,visible)
    assert.doesNotMatch(JSON.stringify(result),/provenance|difficulty_basis|evidence_digest|只需比较|correct_ids|original_answer/)
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import {questionShape} from '../src/datasets/hosting.ts'

const stem='选择两个空位的适当数字，（ ）与（ ）。'
function original(){
  const options=['一','二','三','四'].map((text,i)=>({id:'ABCD'[i],text}))
  return {
    format:'multi-blank-v1' as const,type:'multi_blank_choice' as const,difficulty:'easy' as const,
    topic_path:['数字','顺序'],blanks:[1,2].map(index=>({index,options:structuredClone(options)})),
    correct_ids:['B','B'],explanation:'两个位置均取第二项。',
    answer_explanation:{status:'ready' as const,version:1 as const,original_answer:'B；B',
      original_explanation:'两个位置均取第二项。',markdown:'先分别核对每个位置，再组合结果。'},
    origin_sha256:'a'.repeat(64),authority_digest:'b'.repeat(64),locator:'sample'
  }
}
test('多空逐空投影，允许不同位置同答，不交付判分依据',()=>{
  const q=original()
  const {format,type,difficulty,topic_path,blanks}=q
  assert.deepEqual(questionShape(q,stem),{format,type,difficulty,topic_path,blanks})
})
test('拒绝缺空、错序、错误原答、选项重复和答前泄漏',()=>{
  for(const bad of [(q)=>q.blanks.pop(),q=>q.blanks.reverse(),q=>q.correct_ids.pop(),
    q=>q.correct_ids[1]='C',q=>q.blanks[1].options[1].text='一',
    q=>q.blanks[0].options[0].text='答案是B',q=>q.blanks[1].options.pop(),
    q=>Object.assign(q.blanks[0],{answer:'B'}),q=>q.answer_explanation.markdown=q.explanation,
    q=>q.answer_explanation.original_explanation='替换的解析'
  ] as ((q:ReturnType<typeof original>)=>unknown)[]){
    const q=original()
    bad(q)
    assert.throws(()=>questionShape(q,stem))
  }
})

test('课堂叙述中的作答与当前选项、标准答案分开校验',()=>{
  const q={format:'choice-v1' as const,type:'single_choice' as const,difficulty:'easy' as const,
    topic_path:['表达','方法'],options:[{id:'A',text:'举例'},{id:'B',text:'排比'}],correct_ids:['A'],
    locator:'sample',origin_sha256:'a'.repeat(64),authority_digest:'b'.repeat(64)}
  assert.equal(questionShape(q,'学生可能给出的答案是：杯子、书本。这种方式是（ ）').type,'single_choice')
  for(const bad of ['正确答案是A。这种方式是（ ）','学生可能给出的答案是举例。这种方式是（ ）',
    '学生可能给出的答案是A。这种方式是（ ）','最后得出答案是第一项。这种方式是（ ）',
    '最后得出答案是三千。这种方式是（ ）答案为B'])assert.throws(()=>questionShape(q,bad))
})

import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {digest} from '../src/db.ts'
import {projectRecord,questionShape} from '../src/datasets/hosting.ts'
import {validatePublic} from '../src/registry/validation.ts'
import {run} from '../.agents/skills/skillplus/scripts/skillplus.ts'
import {pack} from '../.agents/skills/skillplus/scripts/share.ts'
import {database} from './database.ts'
import {service} from '../src/service.ts'
const author='a'.repeat(64)
const brief={source:'session',skill_id:'fraction-tutor',version:'1.0.0',name:'比较分数',description:'需要比较两个分数时使用',
  publisher:author,materials:'必须提供两个分数',steps:['把分母化为公倍数','比较通分后的分子'],
  database_notes:'可从已授权同类例题中选择，缺少授权时直接比较用户给的分数。',output:'给出通分步骤和比较结果',
  example:'比较二分之一和三分之一，通分为六分之三和六分之二。',recovery:'请核对分母是否为零。',
  data:{database_id:'exercise',data_version:'1',records:[{scope:'分数',content:'比较二分之一和三分之一。'}]}}
test('从已有库回执离线打包，草稿引用合并摘要，仅写增量文件，异库或篡改基线拒绝',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dataset-append-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const dataset=withRows(single).dataset!
  const base={id:'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replaceAll('x','c'),dataset,source_digest:digest(dataset)}
  const rows=Array.from({length:150},(_,i)=>({...single,uid:'new-'+i,content:'比较分数'+i+'甲'.repeat(1400)}))
  const source={...brief,data:{...brief.data,data_version:'2',records:rows}}
  const input=join(dir,'source.json'),file=join(dir,'base.json')
  await writeFile(input,JSON.stringify(source))
  const execute=()=>run(['pack',input,'--base-file',file,'--root',dir])
  for(const other of [{...dataset,database_id:'other'},{...dataset,author:'someone'},{...dataset,data_version:'2'}]){
    await writeFile(file,JSON.stringify({...base,dataset:other,source_digest:digest(other)}))
    await assert.rejects(execute())
  }
  await writeFile(file,JSON.stringify({...base,source_digest:digest('变更')}))
  await assert.rejects(execute())
  await writeFile(file,JSON.stringify(base))
  const output=await execute() as any
  assert.equal(output.base.id,base.id)
  assert.equal(output.base.source_digest,base.source_digest)
  const delta=JSON.parse(await readFile(output.dataset.path,'utf8'))
  assert.deepEqual(delta.append_to,output.base)
  const draft=JSON.parse(await readFile(output.draft.path,'utf8'))
  assert.equal(delta.records.length,rows.length)
  assert.equal(draft.manifest.datasets[0].source_digest,digest({...dataset,data_version:'2',records:[...dataset.records,...delta.records]}))
  assert.equal(draft.manifest.datasets[0].database_id,dataset.database_id)
  assert.equal(draft.manifest.datasets[0].data_version,'2')
})

test('整理稿含服务凭据时不生成任何文件',()=>{
  for(const entry of ['Bearer '+'a'.repeat(24),'Guest '+'b'.repeat(43),'{"password":"example"}']){
    assert.throws(()=>pack({...brief,steps:[entry]}))
    assert.throws(()=>pack({...brief,data:{...brief.data,records:[{scope:'分数',content:entry}]}}))
  }
})
test('打包不带原始会话，记录可由服务器按同一摘要和质量门导入',async()=>{
  const result=pack(brief)
  const {manifest,archive}=result.draft
  assert.equal(manifest.package_digest,digest(archive))
  validatePublic(archive,manifest)
  assert.ok(!JSON.stringify(result.draft).includes(brief.data.records[0].content))
  const data=result.dataset!
  assert.equal(manifest.datasets[0].source_digest,digest(data))
  assert.equal(data.records[0].uid,pack(brief).dataset?.records[0].uid)
  const {pool,sqlite}=database()
  try {
    await service(pool).hostDataset({reviewed:true,permitted:true,source_digest:digest(data),
      quality:data.records.map(r=>({record_digest:digest(r),complete:true,safe_for_practice:true}))},data)
    assert.equal(sqlite.prepare('SELECT count(*) n FROM dataset_record').get()?.n,1)
    const other={...data,data_version:'next',author:'another'}
    await assert.rejects(service(pool).hostDataset({reviewed:true,permitted:true,source_digest:digest(other),
      quality:other.records.map(r=>({record_digest:digest(r),complete:true,safe_for_practice:true}))},other),/其他作者/)
  }finally{sqlite.close()}
  for(const bad of [{source:'other'},{raw_session:'个人信息'},{description:'token=example'},
    {steps:['[本地](file:secret)']},{data:{...brief.data,records:[...brief.data.records,...brief.data.records]}},
    {data:{...brief.data,records:[{scope:'分数',content:'答案：B'}]}}])assert.throws(()=>pack({...brief,...bad}))
})
test('会话打包前自动借用，仅匿名查询公开元数据和包，不发送本地材料',async()=>{
  const archive=readFileSync(new URL('../catalog/assist/guide-skill/SKILL.md',import.meta.url),'utf8')
  const item={skill_id:'assist.guide-skill',category:'tool',publisher:'OpenSkill',version:'0.1.0',name:'创建技能',
    package_digest:digest(archive),manifest_digest:digest('test'),sources:[],dependencies:[],capabilities:['assist:skill'],
    material_requirement:'required',datasets:[]}
  const trace:string[]=[]
  const reply:typeof fetch=async(input,init)=>{
    assert.equal(init?.headers,undefined)
    assert.equal(init?.body,undefined)
    const url=new URL(String(input))
    assert.ok(!decodeURIComponent(url.href).includes('私密'))
    trace.push(url.pathname)
    if(url.pathname==='/v1/catalog')return Response.json({items:[item],next_cursor:null})
    return url.pathname.endsWith('/package')?new Response(archive):Response.json(item)
  }
  const result=await run(['assist','把私密会话整理成技能','--origin','https://store.example'],reply)
  assert.deepEqual(trace,['/v1/catalog','/v1/skills/assist.guide-skill','/v1/skills/assist.guide-skill/0.1.0/package'])
  assert.deepEqual(result.methods,[{method:'skill',instructions:archive}])
})

// 沿用 dataset-access 的合成题面。独立审核凭证只在测试托管时提供，不由作者打包生成。
const choice={
  format:'choice-v1',type:'single_choice',difficulty:'easy',
  topic_path:['数学','分数比较'],options:[{id:'A',text:'1/2 更大'},{id:'B',text:'1/3 更大'}],
  correct_ids:['A'],origin_sha256:digest('原始文档'),locator:'第 3 页第 2 题',authority_digest:digest('标准答案')
}
const single={uid:'fraction-2',scope:'分数',content:'比较二分之一和三分之一的大小。',question:choice}
const multiple={scope:'分数',content:'哪些数大于 1/3？',question:{...choice,locator:'第 3 页第 3 题',
  type:'multiple_choice',options:[{id:'A',text:'1/2'},{id:'B',text:'3/4'},{id:'C',text:'1/5'}],correct_ids:['A','B']}}
const withRows=(...records:unknown[])=>pack({...brief,data:{...brief.data,records}})

test('打包单选与多选时保留原解析和独立详解，服务端投影及草稿不含答案',()=>{
  for(const [r,answer] of [[single,'A. 1/2 更大'],[multiple,'AB']] as const){
    const explanation='比较分数时先通分。'
    const detail={status:'ready',version:1,original_answer:answer,original_explanation:explanation,
      markdown:'**过程**\n\n将二分之一和三分之一通分到六分之三和六分之二，再比较分子。'}
    const question={...r.question,explanation,answer_explanation:detail}
    const {dataset,draft}=withRows({...r,question})
    const saved=dataset!.records[0].question!
    assert.deepEqual(saved,question)
    assert.equal(draft.manifest.datasets[0].source_digest,digest(dataset))
    const visible=questionShape(saved as Parameters<typeof questionShape>[0],r.content)
    assert.doesNotMatch(JSON.stringify([draft,visible]),/original_answer|correct_ids|explanation|比较分数时先通分|通分到六分之三/)
    for(const change of [{status:'pending'},{version:2},{original_answer:'C'},{original_explanation:'原解有误'},
      {markdown:explanation},{markdown:answer},{markdown:'待补充'},{markdown:'请看 /home/user/file.pdf'},
      {markdown:'详细过程\nhttps://example.test'},{markdown:r.content},{verified:true}])
      assert.throws(()=>withRows({...r,question:{...question,answer_explanation:{...detail,...change}}}))
    assert.throws(()=>withRows({...r,question:{...r.question,answer_explanation:detail}}))
  }
})

test('混合普通记录与单多选题仅写私库，托管仍需逐题独审，交付不含答案或证据',async()=>{
  const result=withRows(brief.data.records[0],single,multiple)
  const {draft,dataset}=result
  assert.ok(dataset)
  assert.deepEqual(dataset.records[0],pack(brief).dataset!.records[0])
  assert.deepEqual(dataset.records[1],single)
  const last=dataset.records[2]
  assert.deepEqual(last,{...multiple,uid:last.uid})
  assert.equal(draft.manifest.datasets[0].source_digest,digest(dataset))
  assert.doesNotMatch(JSON.stringify(draft),/正确答案|更大|哪些数|分数比较|correct_ids|authority_digest|origin_sha256|locator|question_review/)
  const {pool,sqlite}=database()
  try{
    const api=service(pool)
    const source_digest=digest(dataset)
    const quality=dataset.records.map(r=>({record_digest:digest(r),complete:true,safe_for_practice:true}))
    const review={reviewed:true,permitted:true,source_digest,quality}
    await assert.rejects(api.hostDataset(review,dataset),/核对/)
    await api.hostDataset({...review,quality:quality.map((row,i)=>i===0?row:{...row,question_review:{
      reviewer:'reviewer',review_digest:digest(['复核',i]),rights_digest:digest('许可'),answer_verified:true}})},dataset)
    const rows=sqlite.prepare('SELECT * FROM dataset_record ORDER BY position').all()
    assert.equal(rows.length,3)
    for(const [i,input] of [single,multiple].entries()){
      const record=rows[i+1]!
      assert.deepEqual(JSON.parse(String(record.question_json)).question,input.question)
      const projected=projectRecord(record,source_digest,input.scope,author)
      assert.deepEqual(('question' in projected && projected.question.options),input.question.options)
      assert.doesNotMatch(JSON.stringify(projected),/correct_ids|authority_digest|origin_sha256|locator|question_review/)
    }
  }finally{sqlite.close()}
})

test('未指定题号时绑定库和原件位置，修改作答依据仅改变数据摘要',()=>{
  const source=withRows(multiple).dataset!
  const copy=structuredClone(multiple)
  const changed=withRows({...copy,question:{...copy.question,authority_digest:digest('修订依据')}}).dataset!
  assert.equal(source.records[0].uid,changed.records[0].uid)
  assert.notEqual(digest(source),digest(changed))
  for(const patch of [{origin_sha256:digest('另一原件')},{locator:'第 5 页第 1 题'}]){
    const next=withRows({...multiple,question:{...multiple.question,...patch}}).dataset!
    assert.notEqual(next.records[0].uid,source.records[0].uid)
  }
  assert.throws(()=>withRows(multiple,multiple))
  assert.throws(()=>withRows(single,{...multiple,uid:single.uid}))
})

test('结构化题不能缺失来源、猜答案、携带审核结论或在题前泄露答案',()=>{
  const first=choice.options[0]
  for(const change of [{format:'choice-v2'},{type:'essay'},{difficulty:'unknown'},{topic_path:['数学']},
    {topic_path:['数学','正确答案 A']},{locator:'待补充'},{locator:'file:///tmp/source'},{locator:''},
    {origin_sha256:null},{authority_digest:undefined},{authority_digest:'A'.repeat(64)},
    {options:[first]},{options:[first,{id:'C',text:'另一项'}]},{options:[first,{id:'B',text:'１/２\u0085更大'}]},
    {options:[first,{id:'B',text:'另一项（正确）'}]},{options:[first,{id:'B',text:'x@school.example'}]},
    {options:[first,{id:'B',text:'另一项',is_correct:true}]},{type:'multiple_choice'},{correct_ids:['A','B']},
    {type:'multiple_choice',correct_ids:['A','A']},{correct_ids:['C']},{correct_ids:[]},
    {question_review:{answer_verified:true}},{explanation:'解析内容'}]){
    assert.throws(()=>withRows({...single,question:{...choice,...change}}))
  }
  for(const patch of [{uid:'答案A'},{scope:'解析：A'},{content:'待完善'},{content:'解题思路：选 A'},
    {question:null},{question:undefined},{quality:true}])assert.throws(()=>withRows({...single,...patch}))
})

test('离线 pack 保留公式和选项顺序，私有答案只写 dataset.json，校验失败不生成包',async t=>{
  const root=await mkdtemp(join(tmpdir(),'skillplus-choice-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const input=join(root,'source.json')
  const save=(row:unknown)=>writeFile(input,JSON.stringify({...brief,data:{...brief.data,records:[row]}}))
  const exportLocal=()=>run(['pack',input,'--root',root],async()=>assert.fail('打包不应联网'))
  await save({...single,question:{...choice,locator:'/home/teacher/private.pdf'}})
  await assert.rejects(exportLocal())
  assert.deepEqual(await readdir(root),['source.json'])
  const row={...single,question:{...choice,options:[{id:'A',text:'\\frac{1}{2} 更大'},{id:'B',text:'\\frac{1}{3} 更大'}]}}
  await save(row)
  const result=await exportLocal()
  const directory=join(root,'fraction-tutor-1.0.0')
  const dataset=await readFile(join(directory,'dataset.json'),'utf8')
  assert.deepEqual(JSON.parse(dataset).records,[row])
  assert.equal(result.dataset.sha256,digest(dataset))
  const draft=await readFile(join(directory,'draft.json'),'utf8')
  const skill=await readFile(join(directory,'SKILL.md'),'utf8')
  assert.equal(JSON.parse(draft).manifest.datasets[0].source_digest,digest(JSON.parse(dataset)))
  assert.doesNotMatch(draft+skill+JSON.stringify(result),/correct_ids|origin_sha256|authority_digest|locator|更大|分数比较/)
})

test('混合批次的普通记录沿用原编号规则，同时拦截编号和正文泄题',()=>{
  const plain={scope:'分数',content:'比较大小'}
  const result=withRows(single,plain)
  assert.equal(result.dataset!.records[1].uid,digest(['exercise','分数','比较大小']))
  for(const patch of [{uid:'答案A'},{uid:'（正确）'},{content:'解题思路：选 A'},{content:'内容不完整'},
    {content:'比较大小[truncated]'},{content:'正确选项 B'}]){
    assert.throws(()=>withRows(single,{...plain,...patch}))
    assert.throws(()=>withRows({...plain,...patch}))
  }
})

test('拒绝正文中间的本机路径，保留分数、公式和域名中的路径分隔符',()=>{
  const option=(text:string)=>({...single,question:{...choice,options:[choice.options[0],{id:'B',text}]}})
  for(const text of ['附件 /home/alice/private.pdf','原件位于/home/alice/private.pdf','见C:/Users/alice/a.pdf','题源 C:/Users/alice/a.pdf','参考（/Users/alice/a.pdf）',
    '原件：~/private.pdf','文档 \\\\server\\alice\\private.pdf','材料 /tmp/原件.pdf']){
    assert.throws(()=>withRows(option(text)))
    assert.throws(()=>withRows({...single,question:{...choice,topic_path:['数学',text]}}))
    assert.throws(()=>withRows({scope:'分数',content:text}))
    assert.throws(()=>pack({...brief,steps:[text]}))
  }
  for(const text of ['1/2','1 / 2','x/y/z','\\frac{1}{2}','原文 \\frac{1}{3}','catalog.example/home/course.pdf']){
    assert.deepEqual(withRows(option(text)).dataset!.records[0],option(text))
  }
  assert.throws(()=>withRows(option('外部链接 https://catalog.example/home/course.pdf')),/外部链接/)
})

test('离线打包可明确选用 SkillHub 示例，核对原始字节且仅纳入所选示例',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'examples-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const {example,...input}=brief
  const file=join(dir,'draft.json'),cases=join(dir,'examples.json')
  const entry={id:'basic',title:'分数',prompt:example}
  const source={schemaVersion:1,defaultLocale:'zh-CN',examples:{'zh-cn':[entry],en:[{...entry,prompt:'not selected'}]}}
  const encode=(v:unknown)=>JSON.stringify(v)
  const cli=(v:unknown)=>['pack',file,'--root',dir,'--examples-file',cases,'--example-id','basic','--examples-digest',digest(encode(v))]
  await writeFile(file,encode(input))
  for(const other of [
    {...source,examples:{'zh-cn':[entry,entry]}},
    {...source,examples:{'zh-CN':[entry],'zh-cn':[entry]}},
    {...source,examples:{'zh-cn':[{...entry,prompt:'password=test'}]}},
    {...source,examples:{'zh-cn':[entry]},unexpected:true},
    {...source,examples:{'zh-cn':[entry]},schemaVersion:2}
  ]){
    await writeFile(cases,encode(other))
    await assert.rejects(run(cli(other)))
  }
  await writeFile(cases,encode(source))
  await assert.rejects(run(cli({})))
  await assert.rejects(run([...cli(source),'--example-locale','fr']))
  await writeFile(file,encode(brief))
  await assert.rejects(run(cli(source)))
  await writeFile(file,encode(input))
  const result=await run(cli(source)) as any
  assert.equal(result.example.locale,'zh-cn')
  assert.equal(result.example.id,'basic')
  assert.equal(result.example.sha256,digest(encode(source)))
  const draft=JSON.parse(await readFile(result.draft.path,'utf8'))
  assert.equal(draft.archive,pack(brief).draft.archive)
  assert.ok(!JSON.stringify(result).includes('not selected'))
})

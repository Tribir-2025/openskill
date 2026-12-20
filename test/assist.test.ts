import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {digest} from '../src/db.ts'
import {validatePublic} from '../src/registry/validation.ts'
import {inventory} from './inventory.ts'
import {AssistError,selectMethods,withAssist,type Method,type BorrowedMethods} from '../.agents/skills/skillplus/scripts/assist.ts'

const all:Method[]=['skill','question-bank','mindmap','interview','written-exam']
const context={taskId:'本地任务甲',sessionId:'会话甲',methods:all}
const mapOnly={...context,methods:['mindmap'] as Method[]}
// 只模拟公开目录已命中的回包。四份待审说明不写入正式目录，也不构造审核凭据。
function candidate(method:Method) {
  const map=method==='mindmap'
  const slug=map?'mindmap-generator':'guide-'+method
  const text=readFileSync(new URL('../catalog/'+(map?'':'assist/')+slug+'/SKILL.md',import.meta.url),'utf8')
  const skill_id=(map?'official.':'assist.')+slug
  const current=inventory.find(c=>c.catalog_id===skill_id)
  if(!map)assert.equal(current,undefined)
  const manifest={skill_id,version:current?.version??'0.1.0',publisher:'OpenSkill',category:'tool',
    name:current?.name??slug,material_requirement:'required',sources:['用户授权材料'],
    dependencies:[] as string[],datasets:[],capabilities:[map?'mindmap-generator':'assist:'+method],
    package_digest:digest(text)}
  validatePublic(text,manifest)
  return {text,item:{...manifest,manifest_digest:digest(manifest)}}
}
const mindmap=candidate('mindmap')
function publicOnly(row=mindmap) {
  return {
    async search(){return {items:[row.item],next_cursor:null}},
    async download(id:string){assert.equal(id,row.item.skill_id);return row}
  }
}

test('按本地会话打包目的选取方法，不要求五种能力全部存在',()=>{
  assert.deepEqual(selectMethods('将刚才的对话打包为技能'),['skill'])
  assert.deepEqual(selectMethods('从笔试和面试材料整理题库、思维导图，保存成 Skill'),all)
  assert.deepEqual(selectMethods('将面试练习整理为技能，附面试追问示例'),['skill','interview'])
  assert.throws(()=>selectMethods('  '),AssistError)
})

test('五项仅按已登记公开候选取回，空页继续，去重并冻结任务，结束即失效',async()=>{
  const packages=all.map(candidate)
  const calls:unknown[]=[]
  const input={...context,methods:[...all,'skill' as const]}
  let retained!:BorrowedMethods
  const result=await withAssist(input,{
    async search(...args) {
      calls.push(args)
      input.taskId='另一个任务'
      input.methods.length=0
      return args[2]?{items:packages.map(p=>p.item),next_cursor:null}:{items:[],next_cursor:'next'}
    },
    async download(id) {
      calls.push(id)
      return packages.find(p=>p.item.skill_id===id)!
    }
  },async methods=>{
    retained=methods
    for(const [i,m] of all.entries())assert.equal(methods.read(context.taskId,context.sessionId,m),packages[i].text)
    assert.throws(()=>methods.read(input.taskId,context.sessionId,'skill'),AssistError)
    assert.throws(()=>methods.read(context.taskId,'会话乙','skill'),AssistError)
    return '仅在本地生成'
  })
  assert.equal(result,'仅在本地生成')
  assert.deepEqual(calls,[['','50',undefined],['','50','next'],...packages.map(p=>p.item.skill_id)])
  assert.throws(()=>retained.read(context.taskId,context.sessionId,'skill'),AssistError)
})

test('系统、未登记和冒名候选不可代替缺失能力，整批缺口不下载也不使用',async()=>{
  const item=candidate('skill').item
  const items=[mindmap.item,...[
    {skill_id:'utility.example'},{skill_id:'someone.guide-skill'},
    {publisher:'另一个作者'},{category:'business'},{category:'system'},{version:'0.1.1'},
    {capabilities:['assist:mindmap']},{package_digest:'0'.repeat(64)},{dependencies:['another']}
  ].map(change=>({...item,...change}))]
  await assert.rejects(withAssist(context,{
    async search(){return {items,next_cursor:null}},
    async download(){assert.fail('缺少方法时不应下载')}
  },()=>assert.fail('缺口时不应启动任务')),e=>{
    assert.ok(e instanceof AssistError)
    assert.deepEqual(e.missing,['skill','question-bank','interview','written-exam'])
    assert.match(e.message,/创建技能/)
    assert.doesNotMatch(e.message,/脑图/)
    return true
  })
})

test('详情和正文必须与目录快照一致，循环游标不能造成无限请求',async()=>{
  for(const change of [{manifest_digest:digest('变动')},{capabilities:[]},{version:'2'},{publisher:'另一个作者'},{}]){
    const row=candidate('mindmap')
    await assert.rejects(withAssist(mapOnly,{...publicOnly(row),async download(){
      Object.assign(row.item,change)
      return {...row,text:row.text+(Object.keys(change).length?'':'已被改动')}
    }},()=>assert.fail('变更后不能使用')),AssistError)
  }
  let requests=0
  await assert.rejects(withAssist(mapOnly,{...publicOnly(),async search(){
    assert.ok(++requests<4)
    return {items:[],next_cursor:'loop'}
  }},()=>assert.fail()),AssistError)
  assert.equal(requests,2)
})

test('无效任务、会话、方法及已取消的请求都不联网',async()=>{
  const api={...publicOnly(),async search(){assert.fail('不能发送请求')}}
  for(const change of [{taskId:''},{sessionId:' '},{methods:[]},{methods:['unknown' as Method]},{signal:AbortSignal.abort()}]){
    await assert.rejects(withAssist({...mapOnly,...change},api,()=>assert.fail()),AssistError)
  }
})

test('回调失败和取消立即失效，同一任务的不同会话独立',async()=>{
  let first!:BorrowedMethods
  await assert.rejects(withAssist(mapOnly,publicOnly(),methods=>{
    first=methods
    assert.throws(()=>methods.read(context.taskId,context.sessionId,'interview'),AssistError)
    throw new Error('本地草稿失败')
  }),/本地草稿失败/)
  assert.throws(()=>first.read(context.taskId,context.sessionId,'mindmap'),AssistError)
  const control=new AbortController()
  const entered=Promise.withResolvers<BorrowedMethods>()
  const using=withAssist({...mapOnly,signal:control.signal},publicOnly(),methods=>{
    entered.resolve(methods)
    return new Promise(()=>{})
  })
  const retained=await entered.promise
  await withAssist({...mapOnly,sessionId:'其他会话'},publicOnly(),async other=>{
    control.abort()
    assert.throws(()=>retained.read(context.taskId,context.sessionId,'mindmap'),AssistError)
    await assert.rejects(using,AssistError)
    assert.equal(other.read(context.taskId,'其他会话','mindmap'),mindmap.text)
  })
})

test('下载期间取消，迟到的结果不能触发本地任务',async()=>{
  const control=new AbortController()
  const started=Promise.withResolvers<void>()
  const late=Promise.withResolvers<typeof mindmap>()
  let runs=0
  const using=withAssist({...mapOnly,signal:control.signal},{
    ...publicOnly(),async download(){started.resolve();return late.promise}
  },()=>runs++)
  await started.promise
  control.abort()
  await assert.rejects(using,AssistError)
  late.resolve(mindmap)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(runs,0)
})

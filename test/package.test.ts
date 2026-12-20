import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import blocked from '../catalog/reserved.json' with {type:'json'}
import {inventory} from './inventory.ts'
import {database} from './database.ts'
import {service} from './approved.ts'
import {digest} from '../src/db.ts'
import {sample} from './standalone.ts'

const read = (id:string)=>readFileSync(new URL('../catalog/'+id.split('.').at(-1)+'/SKILL.md', import.meta.url),'utf8')

function publish(text:string, id:string, api=service(database().pool), changes={}) {
  const source=inventory.find(row=>row.catalog_id===id)
  const manifest = {skill_id:id,version:source?.version??'1',name:source?.name??id,category:source?.category??'business',
    publisher:source?.publisher??'teacher',material_requirement:source?.material_requirement??'required',
    package_digest:digest(text),sources:['授权材料'],capabilities:[],dependencies:[],datasets:[],...changes}
  return api.publish({channel:'public',app:'web',purpose:'learn',rank:1,reviewed:true,permitted:true,
    manifest_digest:digest(manifest)},manifest,text)
}

test('v5_t12 审批与摘要不能替代包内容检查',async()=>{
  const valid=sample('math')
  await assert.rejects(publish('没有入口的文字','math'))
  for (const suffix of ['[资料](../private.pdf)','数据库密码 password=sample','http://127.0.0.1/internal',
    '调用 SkillBridge','先购买技能','超'.repeat(8192),'teacher_id=demo','owner_user_id','../private','localhost']){
    await assert.rejects(publish(valid+'\n'+suffix,'math'),suffix)
  }
  await assert.rejects(publish(valid.replace('## 输出',''),'math'))
  await assert.rejects(publish(valid.replace('name: math','name: ../private'),'math'))
})

test('v5_t12 逐包检查正式版本、分类和范围，不以短名封禁其他作者的独立作品',async()=>{
  const {validatePackage} = await import('../src/registry/validation.ts')
  const api=service(database().pool)
  for (const source of inventory) {
    const id=source.catalog_id
    const text=read(id)
    const detail=validatePackage(text)
    assert.equal(detail.name,id.split('.').at(-1))
    assert.equal(digest(text),source.package_digest)
    assert.equal(detail.material,source.material_requirement)
    {
      await assert.rejects(publish(text,id,api,{version:'2'}))
      await assert.rejects(publish(text,id,api,{publisher:'另一个作者'}))
      await assert.rejects(publish(text,id,api,{category:source.category==='business'?'tool':'business'}))
      await assert.rejects(publish(text+'改动',id,api))
      assert.ok(await publish(text,id,api))
    }
  }
  assert.equal((await api.search({channel:'public',app:'web',purpose:'learn'})).length,6)
  assert.ok(await publish(sample('science-example'),'other.science-example',api))
})

test('v5_t12 旧版指针不能绕过新范围，其他公开技能仍能发现',async()=>{
  const {pool,sqlite}=database()
  const api=service(pool)
  await publish(sample('math'),'math',api)
  const item={catalog_id:'official.unlisted',version:'1',package_digest:digest(sample('unlisted'))}
  const legacy={...item,category:'business',skill_id:item.catalog_id,datasets:[]}
  sqlite.prepare('INSERT INTO skill_version VALUES (?,?,?,?,?,0)').run(
    legacy.skill_id,legacy.version,JSON.stringify(legacy),digest(legacy),sample('unlisted'))
  sqlite.prepare('INSERT INTO publication VALUES (?,?,?,?,?,?,0)').run(
    'public','web','learn',legacy.skill_id,legacy.version,digest(legacy))
  const scope={channel:'public',app:'web',purpose:'learn'}
  assert.deepEqual((await api.search(scope)).map(r=>r.skill_id),['math'])
  await assert.rejects(api.fetch({...scope,skill_id:legacy.skill_id,version:legacy.version,package_digest:legacy.package_digest}))
})
test('v5_t12 已受理任务校验原版凭证；切换目录不能撤销已完成结果，紧急隔离优先',async()=>{
  const {pool,sqlite}=database()
  const api=service(pool)
  const entry=inventory.find(row=>row.catalog_id==='official.mindmap-generator')!
  const text=read(entry.catalog_id)
  await publish(text,entry.catalog_id,api,{capabilities:['outline']})
  const input={channel:'public',app:'web',purpose:'learn',operation:'run',capability:'outline',
    skill_id:entry.catalog_id,version:entry.version,package_digest:entry.package_digest,input_ref:'notes'}
  const ticket=await api.submit('visitor',input)
  const lease=(await api.claimTask({skill_id:entry.catalog_id,capability:'outline'}))!
  assert.equal((await api.finishTask(lease,{task_id:ticket.task_id,request_digest:lease.request_digest,
    result_ref:'tree',artifact_digest:digest('已验树形结构'),source_digest:digest('课件')})).state,'ready')
  const accepted={...input,operation:'accepted'}
  const pending=await api.submit('visitor',accepted)
  const original=entry.version
  try {
    entry.version='upgraded'
    assert.equal((await api.search({channel:'public',app:'web',purpose:'learn'})).length,0)
    assert.equal((await api.status('visitor',ticket)).result_ref,'tree')
    await publish(text,entry.catalog_id,api,{capabilities:['outline']})
    assert.equal((await api.search(input))[0].version,'upgraded')
    await assert.rejects(api.submit('visitor',{...input,operation:'new-from-old'}))
    const retry=await api.submit('visitor',accepted)
    assert.equal(retry.task_id,pending.task_id)
    await assert.rejects(api.submit('visitor',{...accepted,version:entry.version}))
    const oldLease=(await api.claimTask({skill_id:entry.catalog_id,capability:'outline'}))!
    assert.equal(oldLease.version,original)
    assert.equal(oldLease.task_id,pending.task_id)
    const next={...input,version:entry.version,operation:'new-version'}
    const current=await api.submit('visitor',next)
    const nextLease=(await api.claimTask(next))!
    assert.equal(nextLease.version,'upgraded')
    assert.equal(nextLease.task_id,current.task_id)
    await api.isolateSkill({skill_id:entry.catalog_id,version:original,
      manifest_digest:String(sqlite.prepare('SELECT manifest_digest FROM skill_version WHERE version=?').get(original)?.manifest_digest),
      operator:'staff',reason:'原版复核'})
    await assert.rejects(api.renewTask(oldLease))
    assert.equal((await api.status('visitor',current)).state,'running')
    await assert.rejects(api.status('visitor',ticket))
  } finally {
    entry.version=original
  }
})

test('保护已撤下的标识和内容，改名也不能公开',async()=>{
  const {validatePackage}=await import('../src/registry/validation.ts')
  const api=service(database().pool)
  const text=sample('example')
  for(const value of [digest('example'),digest(text),validatePackage(text).body_digest]){
    blocked.push(value)
    try {
      await assert.rejects(publish(text,'example',api),/未获准公开/)
    } finally {blocked.pop()}
  }
})

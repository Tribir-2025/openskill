import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,readFile,writeFile,rm,mkdir,symlink,rename,readdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {generateKeyPairSync} from 'node:crypto'
import {database} from './database.ts'
import {sample} from './standalone.ts'
import {digest} from '../src/db.ts'
import {service} from './approved.ts'
import {buildApp} from '../src/server.ts'
import {run} from '../.agents/skills/skillplus/scripts/skillplus.ts'

const scope={channel:'public',app:'web',purpose:'learn'}
const origin='https://catalog.example'
const pem=()=>generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'}).toString()
async function setup(t:import('node:test').TestContext){
  const root=await mkdtemp(join(tmpdir(),'skillplus-test-'))
  const {pool,sqlite}=database()
  const api=service(pool)
  const app=buildApp({...pool,end:async()=>{}},{issuers:{web:pem()},verifiedReceivers:['web'],confirmationKey:pem()})
  t.after(async()=>{await app.close();sqlite.close(); await rm(root,{recursive:true,force:true})})
  const publish=async (id='math',version='1.0.0+build',large=false)=>{
    const archive=sample(id.split('.').at(-1)!).replace('找公分母','找公分母 '+version)
    const m={skill_id:id,version,name:'分数练习',category:'business' as const,publisher:'老师',
      package_digest:digest(archive),sources:[] as string[],capabilities:[],dependencies:[],datasets:[]}
    if(large){
      while(Buffer.byteLength(JSON.stringify(m))<32250)m.sources.push('s'.repeat(480))
      const left=32760-Buffer.byteLength(JSON.stringify(m))-3
      if(left>0)m.sources.push('s'.repeat(left))
    }
    await api.publish({...scope,rank:1,reviewed:true,permitted:true,manifest_digest:digest(m)},m,archive)
    return archive
  }
  const requests:string[]=[]
  const send:typeof fetch=async(input,init)=>{
    const url=new URL(String(input))
    assert.equal(url.origin,origin)
    assert.equal(init?.redirect,'error')
    assert.equal(init?.credentials,'omit')
    assert.equal(init?.headers,undefined)
    requests.push(url.pathname)
    const reply=await app.inject({method:'GET',url:url.pathname+url.search})
    return new Response(reply.body,{status:reply.statusCode})
  }
  const call=(...argv:string[])=>run([...argv,'--origin',origin,'--root',root],send) as Promise<any>
  const local=(...argv:string[])=>run([...argv,'--root',root],async()=>assert.fail('离线操作不得联网')) as Promise<any>
  return {root,requests,publish,call,local,send}
}

test('SkillPlus 直连公开路由，免费预览，离线列举和移除，升级锁定审核版本',async t=>{
  const {root,publish,requests,call,local}=await setup(t)
  const content=await publish()
  await publish('art')
  const page=await call('search','分数','--limit','1')
  assert.equal(page.items.length,1)
  assert.equal((await call('search','分数','--cursor',page.next_cursor)).items[0].skill_id,'math')
  const item=await call('show','math')
  assert.equal(item.package_digest,digest(content))
  const preview=await call('download','math')
  assert.equal(preview.text,content)
  assert.deepEqual(await local('list'),[])
  await assert.rejects(call('install','math'),/核对/)
  const install=()=>call('install','math','--reviewed',preview.review_id)
  assert.equal((await install()).state,'installed')
  assert.equal((await install()).state,'unchanged')
  assert.equal(await readFile(join(root,'math','SKILL.md'),'utf8'),content)
  assert.equal((await local('list'))[0].state,'managed')
  const next=await publish('math','2.0.0')
  await assert.rejects(call('update','math','--reviewed',preview.review_id),/核对/)
  assert.equal((await call('check','math')).state,'update_available')
  const reviewed=(await call('download','math')).review_id
  assert.equal((await call('update','math','--reviewed',reviewed)).state,'updated')
  assert.equal(await readFile(join(root,'math','SKILL.md'),'utf8'),next)
  assert.equal((await local('remove','math')).state,'removed')
  assert.deepEqual(await local('list'),[])
  assert.ok(requests.every(p=>p==='/v1/catalog' || p.startsWith('/v1/skills/')))
})

test('SkillPlus 保护同名、手改、附带文件及链接，拒绝覆盖其他来源',async t=>{
  const {root,publish,call,local}=await setup(t)
  const content=await publish('teacher.math')
  await publish('other.math')
  await mkdir(join(root,'personal'))
  await writeFile(join(root,'personal','SKILL.md'),'自己的技能')
  assert.equal((await local('list'))[0].state,'unmanaged')
  await assert.rejects(local('remove','personal'))
  const id='teacher.math'
  const review=(await call('download',id)).review_id
  await call('install',id,'--reviewed',review)
  await assert.rejects(call('update','other.math','--reviewed',(await call('download','other.math')).review_id))
  const metadata=join(root,'math','.skillplus.json')
  const prior=await readFile(metadata,'utf8')
  for(const changes of [{skill_id:'other.math'},{notes:'个人备注'},{category:'system'}]){
    const damaged=JSON.stringify({...JSON.parse(prior),...changes})
    await writeFile(metadata,damaged)
    assert.equal((await local('list')).find((it:any)=>it.name==='math').state,'modified')
    await assert.rejects(local('remove',changes.skill_id??id))
    await assert.rejects(call('update',id,'--reviewed',review))
    assert.equal(await readFile(metadata,'utf8'),damaged)
  }
  await writeFile(metadata,prior)
  const path=join(root,'math','SKILL.md')
  await writeFile(path,'本地修改')
  await assert.rejects(local('remove',id))
  await assert.rejects(call('update',id,'--reviewed',review))
  assert.equal(await readFile(path,'utf8'),'本地修改')
  await writeFile(path,content)
  await writeFile(join(root,'math','notes'),'本地备注')
  await assert.rejects(local('remove',id))
  await publish('linked')
  await symlink(join(root,'personal'),join(root,'linked'),'junction')
  await assert.rejects(call('install','linked','--reviewed',(await call('download','linked')).review_id))
  assert.equal(await readFile(join(root,'personal','SKILL.md'),'utf8'),'自己的技能')
})

test('SkillPlus 下载期间根目录被替换时不得越界安装',async t=>{
  const {root,send,publish,call}=await setup(t)
  await publish()
  const review=(await call('download','math')).review_id
  const target=join(root,'skills'),outside=join(root,'other')
  await mkdir(target)
  await mkdir(outside)
  await assert.rejects(run(['install','math','--root',target,'--origin',origin,'--reviewed',review],
    async(url,init)=>{
      if(String(url).includes('/package?')){
        await rename(target,join(root,'original'))
        await symlink(outside,target,'junction')
      }
      return send(url,init)
    }),/目录/)
  assert.deepEqual(await readdir(outside),[])
})

test('SkillPlus 允许接近清单上限的合法版本附加公开摘要和材料缺省值',async t=>{
  const {call,publish}=await setup(t)
  await publish('math','1.0.0',true)
  const item=await call('show','math')
  assert.ok(Buffer.byteLength(JSON.stringify(item))>32768)
  assert.equal((await call('download','math')).item.skill_id,'math')
})

test('SkillPlus 拒绝错误目标、变更正文、超限数据与身份错配',async t=>{
  const {root,send,publish}=await setup(t)
  await publish()
  for(const url of ['http://bad','https://u:p@bad','https://bad/path','https://bad?secret=x']){
    await assert.rejects(run(['show','math','--origin',url],async()=>assert.fail()))
  }
  for(const id of ['../math','a/b','..','a.aux','skillplus']){
    await assert.rejects(run(['install',id,'--root',root,'--origin',origin,'--reviewed','a'.repeat(64)],async()=>assert.fail()))
  }
  for(const text of ['替换正文','x'.repeat(8193)]){
    await assert.rejects(run(['download','math','--origin',origin],async (url,init)=>
      String(url).includes('/package?')?new Response(text):send(url,init)))
  }
  await assert.rejects(run(['show','other','--origin',origin],async(_url,init)=>
    send(origin+'/v1/skills/math?'+new URLSearchParams(scope),init)))
})

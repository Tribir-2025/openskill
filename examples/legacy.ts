// Run in a full clone. The historical client is never obtained from the current working tree.
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {mkdtempSync,rmSync,mkdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {sandbox,seed} from './context.ts'
import {service} from '../test/approved.ts'
import {digest} from '../src/db.ts'
import * as current from '../.agents/skills/skillplus/scripts/skillplus.ts'
import {verify} from '../.agents/skills/skillplus/scripts/bundles.ts'

const base='8fc5f2eade2c5b6976158176729955543cfd2abe'
const show=(file:string)=>execFileSync('git',['show',base+':'+file],{cwd:import.meta.dirname})
const bytes=show('skillplus.zip')
const sha=createHash('sha256').update(bytes).digest('hex')
assert.equal(sha,'a39f856216f403f22b66bf199a4b09af9ee23f7534897fcbe27f6e2a51eaec28')
const sample=JSON.parse(show('test/v1.json').toString())
const root=mkdtempSync(join(import.meta.dirname,'.compat-'))
const env=await sandbox()
try{
  execFileSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',
    'import io,sys,zipfile;zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())).extractall(sys.argv[1])',root],{input:bytes})
  const old=await import(pathToFileURL(join(root,'skillplus/scripts/skillplus.ts')).href)
  const {pin}= (await seed(env)).second
  const scope=sample.catalog.query
  const {manifest_digest,...item}=sample.catalog.response.items[0]
  const manifest={...item,datasets:item.datasets.map((d:object)=>({...d,author:'owner',source_digest:digest('source'),actions:['read']}))}
  assert.equal(digest(manifest),manifest_digest)
  const api=service(env.pool)
  await api.publish({...scope,reviewed:true,permitted:true,rank:5,manifest_digest},manifest,sample.download.body)
  const origin='https://registry.example'
  const send:typeof fetch=async url=>{
    const u=new URL(String(url))
    const response=await env.app.inject({method:'GET',url:u.pathname+u.search})
    return new Response(response.body,{status:response.statusCode})
  }
  const outcomes=[]
  for(const [i,cli] of [old,current].entries()){
    const client=cli.client({...scope,origin},send)
    assert.deepEqual(await client.search('','20'),sample.catalog.response)
    const pkg=await client.download(item.skill_id)
    assert.equal(pkg.text,sample.download.body)
    assert.equal(digest(pkg.text),item.package_digest)
    assert.throws(()=>verify(pkg,pin),/unsupported_format/)
    await assert.rejects(client.download(pin.skill),/渠道或版本/)
    const tamper=cli.client({...scope,origin},async url=>String(url).includes('/package?')?
      new Response('corrupt'):send(url))
    await assert.rejects(tamper.download(item.skill_id),/摘要不符/)
    const path=join(root,'install'+i)
    mkdirSync(path)
    const install=await cli.run(['install',item.skill_id,'--origin',origin,'--root',path,'--reviewed',pkg.review_id],send)
    const check=await cli.run(['check',item.skill_id,'--origin',origin,'--root',path],send)
    const list=await cli.run(['list','--root',path],send)
    outcomes.push({install,check,list,review:pkg.review_id})
  }
  assert.deepEqual(outcomes[0],outcomes[1])
  await assert.rejects(old.run(['context','unsupported'],send))
  const task=await api.submit('visitor',{...scope,...sample.task.request})
  assert.ok(task.task_id)
  console.log(JSON.stringify({base,sha,archive:item.package_digest,manifest_digest,task:true,filtered:true,outcomes}))
}finally{
  await env.close()
  rmSync(root,{recursive:true,force:true})
}

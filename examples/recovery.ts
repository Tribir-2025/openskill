// Disposable, offline recovery rehearsal. Never open an existing application database here.
import {backup,DatabaseSync} from 'node:sqlite'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {appendFileSync,copyFileSync,mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {database} from '../test/database.ts'
import {hash,textTools,mcp} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {recover} from '../src/context/operations.ts'
import {sandbox,principal} from './context.ts'
import {prepare} from './model.ts'

const input={title:'Maps'},operation='interrupted'
const host={id:'synthetic',model:{executableSha256:hash('fixture'),modelSha256:hash('model'),contextSize:2048,
  maxTokens:64,threads:2,seed:1},async plan(){return {action:'match' as const}},
  async complete(req:any){return hash(req.material)}}
const tables=['private_skill','context_object','context_inspection','context_projection','context_policy',
  'context_meter','context_guard','context_plan','context_lease','context_event']
function watermark(db:DatabaseSync){
  return hash(tables.map(name=>[name,db.prepare('SELECT * FROM '+name+' ORDER BY 1').all()]))
}
const digest=(file:string)=>createHash('sha256').update(readFileSync(file)).digest('hex')

if(process.send){
  process.once('message',async({file,pin}:any)=>{
    const env=await sandbox(undefined,{...host,async plan(){process.exit(17)}},undefined,{},database(file))
    await env.api.execute(pin,input,textTools,{operation,timeoutMs:3000})
    process.exit(18)
  })
}else if(import.meta.main){
  const dir=mkdtempSync(join(tmpdir(),'rehearsal-'))
  const file=join(dir,'primary'),copy=join(dir,'standby'),journal=join(dir,'journal')
  const old=join(dir,'old'),fresh=join(dir,'fresh')
  const log=(entry:object)=>appendFileSync(journal,JSON.stringify(entry)+'\n',{flush:true,mode:0o600})
  let env=await sandbox(undefined,host,undefined,{},database(file))
  try{
    const [original,pin]=await prepare(env)
    const member=principal('reader')
    const grant=(rights:string[])=>env.call('bundle.manage',{pin,member,action:'grant',rights})
    await grant(['search'])
    await backup(env.sqlite,old)
    await env.close()
    const child=fork(import.meta.filename,[],{windowsHide:true,env:{},timeout:20000})
    const exited=once(child,'exit')
    child.send({file,pin:original})
    assert.equal((await exited)[0],17)
    const started=Date.now()
    env=await sandbox(undefined,host,undefined,{},database(file))
    const lease=env.sqlite.prepare("SELECT deadline FROM context_meter WHERE state='running'").get()!
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,Number(lease.deadline)-Date.now()+1)))
    assert.equal(await recover(env.pool),1)
    assert.equal(await recover(env.pool),0)
    await assert.rejects(env.api.execute(original,input,textTools,{operation,timeoutMs:3000}),/operation_used/)
    log({operation,units:8,state:'orphaned'})
    await grant([])
    log({revoked:pin.sha256})
    const completed=await env.api.execute(pin,input,textTools,{operation:'new'})
    assert.ok(completed.output)
    log({operation:'new',units:completed.charged,state:'done'})
    const mark=watermark(env.sqlite)
    await backup(env.sqlite,fresh)
    const manifest={sha:digest(fresh),journal:digest(journal),mark,host:hash(host.model)}
    await env.close()
    function verify(path:string){
      assert.equal(digest(path),manifest.sha)
      assert.equal(digest(journal),manifest.journal)
      assert.equal(hash(host.model),manifest.host)
      const db=new DatabaseSync(path,{readOnly:true})
      try{
        assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok')
        assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
        assert.equal(watermark(db),mark)
        const records=readFileSync(journal,'utf8').trim().split('\n').map(s=>JSON.parse(s))
        assert.equal(db.prepare('SELECT SUM(units) n FROM context_meter').get()!.n,
          records.reduce((s,r)=>s+(r.units??0),0))
        assert.equal(db.prepare("SELECT COUNT(*) n FROM context_meter WHERE state IN ('running','cancelling')").get()!.n,0)
        assert.equal(db.prepare('SELECT COUNT(*) n FROM context_lease l LEFT JOIN context_event e ON e.id=l.id WHERE e.id IS NULL').get()!.n,0)
      }finally{db.close()}
    }
    assert.throws(()=>verify(copy))
    assert.throws(()=>verify(old))
    copyFileSync(fresh,copy)
    const broken=new DatabaseSync(copy)
    broken.exec("UPDATE context_meter SET units=0 WHERE state='orphaned'")
    broken.close()
    assert.throws(()=>verify(copy))
    copyFileSync(fresh,copy)
    verify(copy)
    env=await sandbox(undefined,host,undefined,{},database(copy))
    const reader=mcp(env.endpoint,'reader')
    assert.deepEqual((await reader('bundle.search',{goal:pin.goal})).items,[])
    assert.equal((await env.call('bundle.report',{runId:completed.runId})).record.charged,8)
    for(const p of [pin,original])assert.ok((await env.api.execute(p,input,textTools)).output)
    assert.equal((await env.app.inject({url:'/ready'})).statusCode,200)
    console.log(JSON.stringify({tables:tables.length,manifest,charged:16,orphaned:1,blocked:3,
      acknowledgedLoss:0,elapsedMs:Date.now()-started}))
  }finally{
    if(env.sqlite.isOpen)await env.close()
    rmSync(dir,{recursive:true,force:true})
  }
}

import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import {inventory} from './inventory.ts'
import {database} from './database.ts'
import {service} from './approved.ts'
import {digest} from '../src/db.ts'
import {service as runtime} from '../src/service.ts'
import {administration} from '../src/rights/administration.ts'
import {runTask} from '../src/tasks/worker.ts'

async function setup(skill_id='official.mindmap-generator',timing?:{leaseMs:number,lifetimeMs:number}) {
  const {pool,sqlite}=database()
  const source=inventory.find(r=>r.catalog_id===skill_id)!
  const text=readFileSync(new URL('../catalog/'+skill_id.split('.')[1]+'/SKILL.md',import.meta.url),'utf8')
  let time=1700000000000
  const api=service(pool,()=>time,timing)
  const scope={channel:'public',app:'web',purpose:'learn'}
  const target={skill_id,capability:skill_id.split('.')[1]}
  const manifest={skill_id,name:source.name,category:source.category,publisher:source.publisher,
    version:source.version,package_digest:digest(text),sources:['授权材料'],capabilities:[target.capability],
    dependencies:[],datasets:[]}
  await api.publish({...scope,rank:1,reviewed:true,permitted:true,manifest_digest:digest(manifest)},manifest,text)
  const input={...scope,...target,version:manifest.version,package_digest:manifest.package_digest,
    operation:'once',input_ref:'approved-input'}
  const ticket=await api.submit('visitor',input)
  return {api,sqlite,pool,input,ticket,target,setTime:(value:number)=>{time=value}}
}

function result(lease:{task_id:string,request_digest:string}) {
  return {task_id:lease.task_id,request_digest:lease.request_digest,result_ref:'verified-result',
    artifact_digest:digest('校验后的完整结果'),source_digest:digest('来源定位')}
}

test('v5_t12 任务号本身不能写入，令牌与执行尝试不互通，只有一个消费者获得授权',async()=>{
  const {api,ticket,input,sqlite,target}=await setup()
  assert.equal('finish' in api,false)
  assert.equal(await api.claimTask({...target,capability:'unpublished'}),null)
  const claims=await Promise.all([api.claimTask(target),api.claimTask(target)])
  const [lease]=claims.filter(c=>c!==null)
  assert.equal(claims.filter(c=>c!==null).length,1)
  assert.equal(lease.task_id,ticket.task_id)
  assert.equal(lease.input_ref,input.input_ref)
  assert.equal(lease.recovering,false)
  assert.ok(!JSON.stringify(lease).includes(ticket.token))
  assert.ok(!JSON.stringify(sqlite.prepare('SELECT * FROM guest_execution').get()).includes(lease.attempt_id))
  await assert.rejects(api.status('visitor',{task_id:ticket.task_id,token:lease.attempt_id}))
  await assert.rejects(api.finishTask({...lease,attempt_id:ticket.token},result(lease)))
  const status=await api.status('visitor',ticket)
  assert.deepEqual(status,{state:'running',result_ref:null})
  await assert.rejects(api.finishTask(lease,{...result(lease),result_ref:'https://example.invalid/private'}))
  await assert.rejects(api.finishTask(lease,{...result(lease),source_digest:''}))
  await assert.rejects(api.finishTask(lease,{...result(lease),artifact_digest:digest('')}))
  await assert.rejects(api.finishTask(lease,{...result(lease),request_digest:digest('篡改')}))
  await assert.rejects(api.finishTask(lease,{...result(lease),task_id:'another-task'}))
  assert.equal((await api.taskReceipt(lease)).state,'running')
})

test('v5_t12 失联按原号查回执，重复完成不覆盖，撤销与版本隔离均阻断迟到写入',async()=>{
  const {api,ticket,input,sqlite,target}=await setup()
  const lease=(await api.claimTask(target))!
  const accepted=await api.finishTask(lease,result(lease))
  assert.equal(accepted.state,'ready')
  assert.deepEqual(await api.taskReceipt(lease),accepted)
  assert.deepEqual(await api.finishTask(lease,result(lease)),accepted)
  await assert.rejects(api.finishTask(lease,{...result(lease),artifact_digest:digest('内容改变')}))
  await assert.rejects(api.failTask(lease))
  assert.equal((await api.cancel('visitor',ticket)).state,'ready')
  const copy=await api.submit('visitor',input)
  assert.equal(copy.task_id,ticket.task_id)
  assert.equal((await api.status('visitor',copy)).result_ref,'verified-result')
  const second=await api.submit('visitor',{...input,operation:'two'})
  const current=(await api.claimTask(target))!
  await assert.rejects(api.cancel('someone',second))
  assert.equal((await api.cancel('visitor',second)).state,'cancelled')
  assert.equal((await api.taskReceipt(current)).state,'cancelled')
  await assert.rejects(api.finishTask(current,result(current)))
  await assert.rejects(api.renewTask(current))
  const third=await api.submit('visitor',{...input,operation:'three'})
  const isolated=(await api.claimTask(target))!
  const [item]=await api.search(input)
  await api.isolateSkill({skill_id:item.skill_id,version:item.version,manifest_digest:item.manifest_digest,
    operator:'staff',reason:'核实传播范围'})
  await assert.rejects(api.renewTask(isolated))
  await assert.rejects(api.finishTask(isolated,result(isolated)))
  await assert.rejects(api.status('visitor',ticket))
  assert.equal((await api.cancel('visitor',third)).state,'cancelled')
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_trial').get()?.n,0)
})

test('v5_t12 网课摘要续租、失联接管和总期限分离，旧尝试不可再提交或续期',async()=>{
  const {api,target,ticket,setTime}=await setup('official.course-notes')
  const first=(await api.claimTask(target))!
  setTime(first.expires_at-1)
  const renewed=await api.renewTask(first)
  assert.ok(renewed.expires_at>first.expires_at)
  setTime(first.expires_at)
  assert.equal(await api.claimTask(target),null)
  setTime(renewed.expires_at)
  await assert.rejects(api.finishTask(first,result(first)))
  const next=(await api.claimTask(target))!
  assert.equal(next.recovering,true)
  assert.notEqual(next.attempt_id,first.attempt_id)
  assert.equal(next.deadline,first.deadline)
  assert.equal(next.request_digest,first.request_digest)
  assert.equal(next.task_id,first.task_id)
  await assert.rejects(api.renewTask(first))
  await assert.rejects(api.finishTask(first,result(first)))
  await assert.rejects(api.failTask(first))
  assert.equal((await api.taskReceipt(first)).state,'obsolete')
  const receipt=await api.finishTask(next,result(next))
  assert.equal(receipt.state,'ready')
  assert.equal((await api.status('visitor',ticket)).result_ref,'verified-result')
})

test('v5_t12 到期后终止，明确失败保持失败，空任务与断流均不起算试用',async()=>{
  const {api,input,target,ticket,setTime,sqlite}=await setup()
  const lease=(await api.claimTask(target))!
  assert.equal((await api.failTask(lease)).state,'failed')
  assert.equal((await api.failTask(lease)).state,'failed')
  assert.equal((await api.status('visitor',ticket)).state,'failed')
  await assert.rejects(api.finishTask(lease,result(lease)))
  const other=await api.submit('visitor',{...input,operation:'other'})
  const pending=(await api.claimTask(target))!
  setTime(pending.deadline)
  assert.equal(await api.claimTask(target),null)
  assert.equal((await api.taskReceipt(pending)).state,'expired')
  await assert.rejects(api.finishTask(pending,result(pending)))
  const resumed=await api.renew('visitor',other.task_id)
  assert.equal((await api.status('visitor',resumed)).state,'expired')
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM database_trial').get()?.n,0)
})

test('v5_t12 断流接管按原号先核对，核对期间不重复提交，产物校验后才可领取',async()=>{
  const {api,target,ticket,setTime,sqlite}=await setup()
  const probes:string[]=[]
  let sent=0, verified=0
  const port={
    async inspect(job:{task_id:string}) {
      probes.push(job.task_id)
      assert.ok(!('input_ref' in job))
      assert.ok(!('attempt_id' in job))
      if (!sent) return {state:'absent' as const}
      if (probes.length===2) return {state:'running' as const}
      return {state:'ready' as const,result_ref:'verified-result'}
    },
    async start(job:{task_id:string,input_ref:string}) {
      assert.equal(job.task_id,ticket.task_id)
      assert.equal(job.input_ref,'approved-input')
      assert.ok(!('attempt_id' in job))
      sent++
      throw Error('响应断流')
    },
    async verify(job:{task_id:string,request_digest:string},ref:string) {
      verified++
      assert.equal(ref,'verified-result')
      return result(job)
    }
  }
  await assert.rejects(runTask(api,target,port),/响应断流/)
  assert.equal((await api.status('visitor',ticket)).state,'running')
  assert.equal(await runTask(api,target,port),null)
  const advance=()=>setTime(Number(sqlite.prepare('SELECT expires_at FROM guest_execution').get()!.expires_at))
  advance()
  assert.equal((await runTask(api,target,port))?.state,'running')
  assert.equal(verified,0)
  advance()
  assert.equal((await runTask(api,target,port))?.state,'ready')
  assert.deepEqual(probes,Array(3).fill(ticket.task_id))
  assert.equal(sent,1)
  assert.equal(verified,1)
  assert.equal((await api.status('visitor',ticket)).result_ref,'verified-result')
})

test('v5_t12 网课摘要核对期间已撤销不得开始，核验失败不可交付',async()=>{
  const {api,target,ticket,input}=await setup('official.course-notes')
  const port={
    async inspect() {
      await api.cancel('visitor',ticket)
      return {state:'absent' as const}
    },
    async start(){ assert.fail('撤销后不应执行') },
    async verify(){ assert.fail('撤销后不应核验') }
  }
  await assert.rejects(runTask(api,target,port),/已停止/)
  const other=await api.submit('visitor',{...input,operation:'other'})
  const rejected=await runTask(api,target,{
    ...port,
    async inspect(){return {state:'ready',result_ref:'not-readable'}},
    async verify(){return null}
  })
  assert.equal(rejected?.state,'failed')
  assert.deepEqual(await api.status('visitor',other),{state:'failed',result_ref:null})
})

for (const lifetimeMs of [60_000,1_800_000]) {
  test('v5_t12 明确处理中应让出尝试，最后区间仍可并发核对且只交付一次，总期限 '+lifetimeMs,async()=>{
    const {api,target,ticket,setTime,sqlite}=await setup('official.mindmap-generator',{leaseMs:60_000,lifetimeMs})
    const start=1_700_000_000_000
    const at=lifetimeMs===60_000 ? start : start+lifetimeMs-1_500
    setTime(at)
    let sent=0,verified=0
    const port={
      async inspect(){
        return sent ? {state:'ready' as const,result_ref:'verified-result'} : {state:'absent' as const}
      },
      async start(){ sent++; return {state:'running' as const} },
      async verify(job:{task_id:string,request_digest:string}){ verified++; return result(job) }
    }
    assert.equal((await runTask(api,target,port))?.state,'running')
    assert.equal(await runTask(api,target,port),null)
    setTime(at+1_000)
    const calls=await Promise.all([runTask(api,target,port),runTask(api,target,port)])
    assert.equal(calls.filter(c=>c?.state==='ready').length,1)
    assert.equal(calls.filter(c=>c===null).length,1)
    assert.equal(sent,1)
    assert.equal(verified,1)
    setTime(start+lifetimeMs)
    assert.equal((await api.status('visitor',await api.renew('visitor',ticket.task_id))).state,'ready')
    assert.equal(sqlite.prepare('SELECT deadline FROM guest_execution').get()?.deadline,start+lifetimeMs)
  })
}

test('v5_t12 未登记执行记录的任务不能续领或按原操作号重取凭证',async()=>{
  const {api,ticket,input,sqlite}=await setup()
  sqlite.prepare('DELETE FROM guest_execution WHERE task_id=?').run(ticket.task_id)
  await assert.rejects(api.renew('visitor',ticket.task_id))
  await assert.rejects(api.submit('visitor',input))
  assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM guest_credential').get()?.n,1)
})

test('v5_t12 同能力轮转，单个工作进程每秒复核时长任务不能阻塞后到的任务',async()=>{
  const {api,input,ticket,target,setTime}=await setup()
  const first=1_700_000_000_000
  const starts:string[]=[], checks:string[]=[]
  const port={
    async inspect(job:{task_id:string}) {
      checks.push(job.task_id)
      return starts.includes(job.task_id) ? {state:'running' as const} : {state:'absent' as const}
    },
    async start(job:{task_id:string}) {
      starts.push(job.task_id)
      return {state:'running' as const}
    },
    async verify(){assert.fail('处理中的任务不能核验')}
  }
  await runTask(api,target,port)
  setTime(first+500)
  const second=await api.submit('visitor',{...input,operation:'second'})
  for (let tick=1;tick<=3;tick++) {
    setTime(first+tick*1_000)
    await runTask(api,target,port)
  }
  assert.deepEqual(starts,[ticket.task_id,second.task_id])
  assert.deepEqual(checks,[ticket.task_id,second.task_id,ticket.task_id,second.task_id])
})

test('v5_t12 外部失联未响应时中断核对，让出工作进程给第二项，原号可重查',async()=>{
  const {api,target,input,ticket,setTime,sqlite}=await setup('official.mindmap-generator',{leaseMs:50,lifetimeMs:2_000})
  const at=1_700_000_000_000
  setTime(at+1)
  const other=await api.submit('visitor',{...input,operation:'next'})
  let aborted:AbortSignal|undefined
  const checks:string[]=[]
  const port={
    async inspect(job:{task_id:string},signal:AbortSignal) {
      checks.push(job.task_id)
      if (checks.length===1) {
        aborted=signal
        return new Promise<never>(()=>{})
      }
      return {state:'ready' as const,result_ref:'verified-result'}
    },
    async start(){assert.fail('外部失联不应重发')},
    async verify(job:{task_id:string,request_digest:string}) { return result(job) }
  }
  await expectTimeout(runTask(api,target,port))
  assert.equal(aborted?.aborted,true)
  assert.equal(sqlite.prepare('SELECT attempt_digest FROM guest_execution WHERE task_id=?').get(ticket.task_id)?.attempt_digest,null)
  assert.equal((await runTask(api,target,port))?.state,'ready')
  assert.equal((await api.status('visitor',other)).state,'ready')
  assert.equal((await api.status('visitor',ticket)).state,'running')
  setTime(at+100)
  assert.equal((await runTask(api,target,port))?.state,'ready')
  assert.deepEqual(checks,[ticket.task_id,other.task_id,ticket.task_id])
})

for (const stage of ['start','verify']) {
  test('v5_t12 外部失联按总期限压缩等待，迟到结果不可写入 '+stage,async()=>{
    const {api,target,ticket,setTime}=await setup('official.course-notes',{leaseMs:60_000,lifetimeMs:60_000})
    setTime(1_700_000_000_000+59_940)
    const late=Promise.withResolvers<void>()
    let aborted:AbortSignal|undefined
    let verifies=0
    await expectTimeout(runTask(api,target,{
      async inspect(){
        return stage==='start' ? {state:'absent'} : {state:'ready',result_ref:'verified-result'}
      },
      async start(_job,signal) {
        aborted=signal
        await late.promise
        return {state:'ready',result_ref:'verified-result'}
      },
      async verify(job,_ref,signal) {
        verifies++
        aborted=signal
        await late.promise
        return result(job)
      }
    }))
    assert.equal(aborted?.aborted,true)
    late.resolve()
    await new Promise<void>(resolve=>setImmediate(resolve))
    assert.equal(verifies,stage==='start'?0:1)
    assert.deepEqual(await api.status('visitor',ticket),{state:'running',result_ref:null})
  })
}

for(const change of ['unlink','rotate'] as const){
  test('账号撤权或换代终止本代所有会话的在途任务，不影响其他账号 '+change,async t=>{
    const {api,sqlite,pool,input,target,ticket}=await setup()
    t.after(()=>sqlite.close())
    const admin=administration(pool)
    const owner={host:'web',subject:'A',owner_version:1}
    const other={...owner,subject:'B'}
    const proof={confirmed:true,evidence_digest:digest('本人确认')}
    await admin.link(owner,'account-A',proof)
    await admin.link(other,'account-B',proof)
    const me={owner,session:'first'}
    const active=await api.submit(me,input)
    const pending=await api.submit({...me,session:'second'},input)
    const live=await api.submit({owner:other,session:'first'},input)
    const work=(task_id:string)=>api.claimTask({...target,task_id})
    const lease=(await work(active.task_id))!
    assert.ok(lease)
    const next={...owner,owner_version:2}
    if(change==='unlink')await admin.unlink(owner,'account-A',proof)
    else await admin.link(next,'account-A',proof)
    await assert.rejects(api.status(me,active))
    assert.equal(await work(pending.task_id),null)
    assert.equal((await api.taskReceipt(lease)).state,'cancelled')
    await assert.rejects(api.renewTask(lease))
    await assert.rejects(api.finishTask(lease,result(lease)))
    assert.ok(await work(live.task_id))
    assert.ok(await work(ticket.task_id))
    if(change==='unlink')await admin.link(next,'account-A',proof)
    const recovered={owner:next,session:'first'}
    await assert.rejects(api.renew(recovered,active.task_id))
    const fresh=await api.submit(recovered,input)
    assert.notEqual(fresh.task_id,active.task_id)
    await admin.link(next,'account-A',proof)
    assert.ok(await work(fresh.task_id))
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM database_trial').get()?.n,0)
  })
}

test('核验期间调用方复用尝试和结果对象，不能把已撤销的其他任务改为完成',async t=>{
  const {api,pool,sqlite,ticket,input,target}=await setup()
  t.after(()=>sqlite.close())
  const other=await api.submit('visitor',{...input,operation:'cancelled'})
  await api.cancel('visitor',other)
  const active=(await api.claimTask({...target,task_id:ticket.task_id}))!
  const key={task_id:active.task_id,attempt_id:active.attempt_id}
  const answer=result(active)
  let changed=false
  const concurrent=service({
    async connect(){
      const db=await pool.connect()
      return {
        release:db.release,
        async query(sql,params){
          const rows=await db.query(sql,params)
          if(!changed && sql.includes('x.attempt_digest=$2')){
            changed=true
            key.task_id=other.task_id
            answer.result_ref='changed'
          }
          return rows
        }
      }
    }
  },()=>1700000000000)
  await concurrent.finishTask(key,answer)
  assert.ok(changed)
  assert.equal((await api.status('visitor',other)).state,'cancelled')
  assert.equal((await api.status('visitor',ticket)).result_ref,'verified-result')
})

test('领取凭据后切换账号或复用参数不会读取或取消另一会话的任务',async t=>{
  const {pool,sqlite,input}=await setup()
  t.after(()=>sqlite.close())
  const user={host:'web',subject:'U',owner_version:1}
  await administration(pool).link(user,'user',{confirmed:true,evidence_digest:digest('已确认')})
  const api=runtime(pool,()=>1700000000000)
  const current={owner:user,session:'second'}
  const other=await api.submit(current,input)
  const first={owner:user,session:'first'}
  const mine=await api.submit(first,input)
  for(const call of [
    ()=>api.sessionTask(first,other.task_id,true),
    ()=>api.renew(first,other.task_id),
    ()=>api.status(first,other),
    ()=>api.cancel(first,other)
  ]){
    const reply=call()
    first.session='second'
    await assert.rejects(reply)
    first.session='first'
  }
  const wrong={task_id:other.task_id,token:other.token}
  const reply=api.cancel(first,wrong)
  Object.assign(wrong,mine)
  await assert.rejects(reply)
  assert.equal((await api.status(current,other)).state,'pending')
  assert.equal((await api.status(first,mine)).state,'pending')
})

async function expectTimeout(work:Promise<unknown>) {
  let guard:ReturnType<typeof setTimeout>|undefined
  const limit=new Promise<never>((_,reject)=>{
    guard=setTimeout(()=>reject(Error('未在租约内退出等待')),500)
  })
  try { await assert.rejects(Promise.race([work,limit]),/外部调用超时/) }
  finally { clearTimeout(guard) }
}

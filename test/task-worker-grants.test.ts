import {channel} from '../src/integration.ts'
import {direct,fixtureRole,loginArgs,newRole} from './postgres-roles.ts'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import pg from 'pg'
import {digest,type Pool} from '../src/db.ts'
import {service} from '../src/service.ts'
import {runTask,type ToolPort} from '../src/tasks/worker.ts'
import {verifyWorkerRole} from '../src/task-worker.ts'
import {buildApp} from '../src/server.ts'
import {service as fixture} from './approved.ts'
import {sample} from './standalone.ts'

// 只在隔离 PostgreSQL 中执行。每次创建全新模式和无登录角色，不复用其他测试的权限。
if(process.env.PGDATABASE==='openskill_test') test('独立执行角色可领取、续租、延期和交付，不能混用接口角色或改写原件',async t=>{
  const {PGHOST:host,PGPORT:port,PGUSER:user}=process.env
  assert.ok(host && (host.startsWith('/') || host==='127.0.0.1' || host==='::1') && port && user)
  const schema='os_task_'+randomBytes(10).toString('hex')
  const http=fixtureRole(schema+'_api','http'),worker=fixtureRole(schema+'_exec','worker'),old=fixtureRole(schema+'_old','old')
  const sql=(file:string)=>readFileSync(new URL('../src/'+file,import.meta.url),'utf8')
  const psql=(input:string,...args:string[])=>execFileSync('psql',
    ['-X','-qAt','-v','ON_ERROR_STOP=1','-v','VERBOSITY=verbose','-v','os_schema='+schema,...args],
    {input,stdio:'pipe',encoding:'utf8'}).trim()
  const admin=(input:string)=>psql(`SET search_path TO ${schema};\n`+input)
  const grantHttp=(role:string)=>psql(sql('runtime-grants.sql'),'-v','os_runtime='+role)
  const grantWorker=(role:string)=>psql(sql('task-worker-grants.sql'),'-v','os_worker='+role)
  psql(`BEGIN;
    CREATE SCHEMA ${schema};
    SET LOCAL search_path TO ${schema};
    ${newRole(http)}
    ${newRole(worker)}
    ${newRole(old)}
    ${sql('schema.sql')}
    COMMIT;`)
  t.after(()=>{psql(`DROP SCHEMA ${schema} CASCADE;`+(direct(http)?'':`DROP ROLE ${http},${worker},${old};`))})
  grantHttp(http)
  assert.throws(()=>grantWorker(http),/多余权限/)
  assert.equal(admin(`SELECT has_column_privilege('${http}','guest_task','result_ref','UPDATE');`),'f')
  admin(`GRANT SELECT(archive) ON private_skill TO ${old};`)
  assert.throws(()=>grantWorker(old),/多余权限/)
  assert.equal(admin(`SELECT has_any_column_privilege('${old}','guest_execution','UPDATE');`),'f')
  grantWorker(worker)
  grantWorker(worker)
  assert.throws(()=>grantHttp(worker),/多余权限/)
  admin(`GRANT UPDATE(deadline) ON guest_execution TO ${worker};`)
  assert.throws(()=>grantWorker(worker),/多余权限/)
  admin(`REVOKE UPDATE(deadline) ON guest_execution FROM ${worker};`)
  grantWorker(worker)

  const pools=new Map<string,pg.Pool>()
  function connection(login:string){
    if(!pools.has(login))pools.set(login,new pg.Pool({host,port:Number(port),user:login,database:'openskill_test',password:'',max:2,ssl:false,
    application_name:schema,connectionTimeoutMillis:3000,idleTimeoutMillis:3000,statement_timeout:8000,
    lock_timeout:4000,idle_in_transaction_session_timeout:10000}))
    return pools.get(login)!.connect()
  }
  const asRole=(role?:string):Pool=>({async connect(){
    const db=await connection(role && direct(role)?role:user!)
    try {
      await db.query(`RESET ROLE; SET search_path TO ${schema};`+(role?'SET ROLE '+role:''))
      return db
    } catch(error) {db.release(true);throw error}
  }})
  try {
    let now=1700000000000
    const clock=()=>now
    const api=service(asRole(http),clock),executor=service(asRole(worker),clock)
    await verifyWorkerRole(asRole(worker),worker)
    const app=buildApp(asRole(http),{issuers:{}},clock)
    t.after(async()=>{await app.close()})
    assert.equal((await app.inject('/ready')).statusCode,200)
    // 模拟旧库补列后未同步权限。只读检查仍能看见新列，但接口并不能受理或续领。
    // 正式接口对 guest_credential 有整表 INSERT。先等价改为逐列授权，单撤一列才会真正失去权限。
    admin(`REVOKE INSERT ON guest_credential FROM ${http};
           GRANT INSERT(task_id,token_digest,expires_at) ON guest_credential TO ${http};`)
    assert.equal((await app.inject('/ready')).statusCode,200)
    const missed:string[]=[]
    for(const privilege of ['INSERT(delivery_host) ON guest_task','UPDATE(operation) ON guest_task',
                             'INSERT(deadline) ON guest_execution','UPDATE(lock_hint) ON guest_execution',
                             'INSERT(token_digest) ON guest_credential','DELETE ON guest_credential',
                             'UPDATE(lock_hint) ON principal_link','UPDATE(lock_hint) ON skill_version']) {
      admin(`REVOKE ${privilege} FROM ${http};`)
      if (privilege==='INSERT(token_digest) ON guest_credential')
        assert.equal(admin(`SELECT has_column_privilege('${http}','guest_credential','token_digest','INSERT');`),'f')
      const ready=await app.inject('/ready')
      if (ready.statusCode!==503) missed.push('接口 '+privilege)
      assert.doesNotMatch(ready.body,/guest_task|guest_execution|guest_credential|SELECT|INSERT|UPDATE|DELETE/)
      admin(`GRANT ${privilege} TO ${http};`)
    }
    grantHttp(http)
    assert.equal((await app.inject('/ready')).statusCode,200)
    // 启动时就要发现漏授，避免启动成功后每轮都在领取、续租或结算处失败。
    for(const privilege of ['SELECT(input_ref) ON guest_task','UPDATE(state) ON guest_task',
                             'SELECT(accepted_at) ON guest_execution','UPDATE(attempt_digest) ON guest_execution',
                             'UPDATE(completed_at) ON guest_execution','SELECT(archive) ON skill_version',
                             'UPDATE(lock_hint) ON skill_version']) {
      admin(`REVOKE ${privilege} FROM ${worker};`)
      try {
        await verifyWorkerRole(asRole(worker),worker)
        missed.push('执行 '+privilege)
      } catch(error) {assert.match(String(error),/核对独立任务执行角色授权/)}
      admin(`GRANT ${privilege} TO ${worker};`)
    }
    grantWorker(worker)
    await verifyWorkerRole(asRole(worker),worker)
    assert.deepEqual(missed,[])
    for (const privilege of ['UPDATE(deadline) ON guest_execution','UPDATE(delivery_host) ON guest_task',
                             'SELECT(archive) ON private_skill']) {
      admin(`GRANT ${privilege} TO ${worker};`)
      await assert.rejects(verifyWorkerRole(asRole(worker),worker))
      admin(`REVOKE ${privilege} FROM ${worker};`)
    }
    await assert.rejects(verifyWorkerRole(asRole(worker),http))
    await assert.rejects(verifyWorkerRole(asRole(http),http))
    const scope={channel,app:'web',purpose:'learn'}
    const member={owner:{host:'web',subject:'u',owner_version:1},session:'private'}
    admin("INSERT INTO principal_link VALUES ('web','u',1,'principal',1);")
    const target={skill_id:'math',capability:'outline'}
    const archive=sample('math')
    const manifest={skill_id:'math',name:'分数',version:'1',category:'tool',publisher:'测试平台',
      sources:[],dependencies:[],datasets:[],capabilities:['outline'],package_digest:digest(archive)}
    const manifest_digest=digest(manifest)
    await fixture(asRole(),clock).publish({...scope,rank:1,reviewed:true,permitted:true,manifest_digest},manifest,archive)
    const input={...scope,...target,version:'1',package_digest:manifest.package_digest,manifest_digest,
      operation:'first',input_ref:'source-1'}
    const accepted=await api.submit(member,input)
    assert.equal(await executor.claimTask({...target,host:'other'}),null)
    assert.equal(admin("SELECT delivery_host FROM guest_task WHERE operation='first';"),'web')
    let starts=0
    const proof={task_id:accepted.task_id,request_digest:digest(input),result_ref:'map-1',
      artifact_digest:digest('产物'),source_digest:digest('材料')}
    const tool:ToolPort={
      async inspect(){return starts ? {state:'ready',result_ref:proof.result_ref} : {state:'absent'}},
      async start(job){assert.equal(job.input_ref,input.input_ref);starts++;return {state:'running'}},
      async verify(job){assert.equal(job.request_digest,proof.request_digest);return proof}
    }
    assert.equal((await runTask(executor,target,tool))?.state,'running')
    now+=1000
    assert.equal((await runTask(executor,target,tool))?.state,'ready')
    assert.equal(starts,1)
    assert.deepEqual(await api.status(member,accepted),{state:'ready',result_ref:proof.result_ref,
      artifact_digest:proof.artifact_digest,source_digest:proof.source_digest})
    const second=await api.submit(member,{...input,operation:'second'})
    const lease=await executor.claimTask(target)
    assert.equal(lease?.task_id,second.task_id)
    await api.cancel(member,second)
    assert.equal((await executor.taskReceipt(lease!)).state,'cancelled')
    await assert.rejects(executor.failTask(lease!),{statusCode:409})

    for(const statement of [
      'SELECT * FROM guest_credential','SELECT * FROM principal_link','SELECT * FROM private_skill',
      'SELECT * FROM review_admin','SELECT * FROM dataset_grant','SELECT * FROM payment',
      'INSERT INTO guest_task DEFAULT VALUES','DELETE FROM guest_execution',
      'UPDATE guest_task SET input_ref=input_ref','UPDATE guest_task SET request_digest=request_digest',
      'UPDATE guest_task SET delivery_host=delivery_host',
      'UPDATE guest_execution SET deadline=deadline','UPDATE guest_execution SET manifest_digest=manifest_digest',
      'UPDATE skill_version SET archive=archive','UPDATE skill_version SET isolated=1',
    ])assert.throws(()=>psql(`SET search_path TO ${schema}; BEGIN; SET LOCAL ROLE ${worker}; ${statement}; ROLLBACK;`,
      ...loginArgs(worker)),/42501/,statement)
  } finally {await Promise.all([...pools.values()].map(pool=>pool.end()))}
})

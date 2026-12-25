import {readFileSync} from 'node:fs'
import {setTimeout as wait} from 'node:timers/promises'
import {transaction,type Pool} from './db.ts'
import {service} from './service.ts'
import {authentication,type Trust} from './accounts/tickets.ts'
import {openPool} from './server.ts'
import {mindmapPort,runMindmapTask} from './tasks/mindmap.ts'

type Config={
  trust?:Trust
  postgres:Parameters<typeof openPool>[0]
  taskWorker:{enabled:boolean,host:string,origin:string,user:string,caFile:string}
}

export function workerSettings({postgres,taskWorker,trust}:Config) {
  if (!taskWorker || taskWorker.enabled===false) return null
  const {enabled,host,origin,user,caFile}=taskWorker
  if (enabled!==true || !host?.trim() || host.trim()!==host || host==='openskill' || !user?.trim() ||
      user.trim()!==user || user===postgres.user || typeof caFile!=='string')
    throw Error('请指定任务宿主和独立执行账号')
  if (!trust?.issuers || !Object.hasOwn(trust.issuers,host))
    throw Error('请先核对宿主的任务签发资格')
  authentication(trust)
  return {database:{...postgres,user,max:1},host,origin,caFile}
}

export async function verifyWorkerRole(pool:Pool,user:string) {
  await transaction(pool,async db=>{
    // 按 task-worker-grants.sql 同一列范围检查。缺少任一必需权限和持有多余权限都拒绝启动。
    const {rows:[role]}=await db.query(`WITH required_access(relation,readable,writable) AS (VALUES
      ('guest_task','task_id,session_digest,operation,request_digest,skill_id,version,capability,input_ref,state,result_ref,owner_digest,delivery_host',
        'state,result_ref'),
      ('guest_execution','task_id,manifest_digest,accepted_at,deadline,attempt_digest,expires_at,receipt_digest,artifact_digest,source_digest,completed_at',
        'attempt_digest,expires_at,receipt_digest,artifact_digest,source_digest,completed_at'),
      ('repository_profile','skill_id,published,visibility',NULL),
      ('skill_version','skill_id,version,manifest,manifest_digest,archive,isolated,lock_hint','lock_hint')
    )
    SELECT current_user=$1
      AND NOT EXISTS (
        SELECT FROM required_access r
        CROSS JOIN LATERAL (VALUES ('SELECT',r.readable),('UPDATE',r.writable)) AS rights(verb,cols)
        CROSS JOIN LATERAL unnest(string_to_array(cols,',')) AS col(name)
        WHERE has_column_privilege(r.relation,col.name,verb) IS NOT TRUE)
      AND NOT has_any_column_privilege('guest_task','INSERT')
      AND NOT has_schema_privilege(current_schema(),'CREATE')
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m
        WHERE m.member=current_user::regrole OR m.roleid=current_user::regrole)
      AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
        LEFT JOIN required_access r ON r.relation=c.relname
        WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind IN ('r','p','v','m','f')
          AND (has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
            OR has_column_privilege(c.oid,a.attnum,'INSERT,REFERENCES,SELECT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
            OR (has_column_privilege(c.oid,a.attnum,'SELECT')
                AND a.attname::text <> ALL(string_to_array(coalesce(r.readable,''),',')))
            OR (has_column_privilege(c.oid,a.attnum,'UPDATE')
                AND a.attname::text <> ALL(string_to_array(coalesce(r.writable,''),','))))
      ) AS allowed`,[user])
    if (role?.allowed!==true) throw Error('请核对独立任务执行角色授权')
  })
}

async function start() {
  const app=new URL('../application.json',import.meta.url)
  const settings=workerSettings(JSON.parse(readFileSync(app,'utf8')))
  if (!settings) {
    console.info('脑图执行进程未启用，请核对 application.json 的 taskWorker 配置')
    return
  }
  const {database,host,origin,caFile}=settings
  const ca=caFile ? readFileSync(caFile,'utf8') : undefined
  const port=mindmapPort({origin,ca},process.env.OPENSKILL_TASK_WORKER_KEY)
  const pool=openPool(database,process.env.OPENSKILL_TASK_WORKER_DB_PASSWORD)
  let stopping=false
  const stop=()=>{stopping=true}
  process.once('SIGTERM',stop)
  process.once('SIGINT',stop)
  try {
    await verifyWorkerRole(pool,database.user)
    const api=service(pool)
    // 串行领取，错峰重查。收到退出信号后仅收尾已领取的尝试。
    while (!stopping) {
      try {await runMindmapTask(api,host,port)}
      catch {console.error('脑图任务尚未核实，将稍后重查')}
      if (!stopping) await wait(1000)
    }
  } finally {
    process.off('SIGTERM',stop)
    process.off('SIGINT',stop)
    await pool.end()
  }
}

if (import.meta.main) start().catch(()=>{
  console.error('脑图执行进程启动失败，请核对专用账号、密钥与服务配置')
  process.exitCode=1
})

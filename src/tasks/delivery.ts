import { randomBytes, randomUUID } from 'node:crypto'
import { digest, requireThat, type Connection } from '../db.ts'
import { resolve, verify, type Selection } from '../registry/version.ts'

export type TaskInput = Selection & {operation:string, capability:string, input_ref:string, manifest_digest?:string}
export type Credential = {task_id:string, token:string}
export type TaskFilter = {skill_id:string, capability:string, task_id?:string, host?:string}
export type Attempt = {task_id:string, attempt_id:string}
export type TaskResult = {
  task_id:string, request_digest:string, result_ref:string, artifact_digest:string, source_digest:string
}
export type TaskTiming = {leaseMs:number, lifetimeMs:number}
type Row = Record<string,unknown>

// 状态与尝试分开保存。租约过期只允许换尝试，总截止永不从重试时间重新计算。
const joined = `SELECT t.*, x.manifest_digest, x.deadline, x.expires_at, x.attempt_digest,
  x.receipt_digest, x.artifact_digest, x.source_digest, x.completed_at
  FROM guest_task t JOIN guest_execution x ON x.task_id=t.task_id`

export function reference(value:string) {
  return typeof value==='string' && /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,255}$/.test(value)
}

function state(row:Row,now:number) {
  if (['pending','running'].includes(String(row.state)) && now>=Number(row.deadline)) return 'expired'
  return String(row.state)
}

export async function submit(db:Connection, session:string, ownerDigest:string, deliveryHost:string|null,
  input:TaskInput, now:()=>number, timing:TaskTiming) {
  requireThat(session && input.operation && reference(input.input_ref),'请在原登录会话中选择获准的输入引用',400)
  const identity=digest(session), request=digest(input)
  // 已受理的同号重试沿原版本续领，不能因目录更新而创建第二个任务。
  const {rows:[prior]}=await db.query('SELECT task_id,request_digest FROM guest_task WHERE session_digest=$1 AND operation=$2',
    [identity,input.operation])
  if (prior) {
    requireThat(prior.request_digest===request,'操作号与原任务冲突',409)
    return renew(db,session,String(prior.task_id),now)
  }
  const {manifest} = await resolve(db,input)
  const manifestDigest=digest(manifest)
  requireThat(input.manifest_digest===undefined || input.manifest_digest===manifestDigest,'清单摘要已变化，请重新核对任务版本',409)
  requireThat(manifest.capabilities.includes(input.capability),'请选择已审核的公开工具')
  const {rows:[task]} = await db.query(`INSERT INTO guest_task
    (task_id,session_digest,operation,request_digest,skill_id,version,capability,input_ref,state,owner_digest,delivery_host)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9,$10)
    ON CONFLICT(session_digest,operation) DO UPDATE SET operation=excluded.operation WHERE guest_task.request_digest=excluded.request_digest RETURNING task_id`,
    [randomUUID(),identity,input.operation,request,input.skill_id,input.version,input.capability,input.input_ref,ownerDigest,deliveryHost])
  requireThat(task,'操作号与原任务冲突',409)
  const issued=now()
  await db.query(`INSERT INTO guest_execution(task_id,manifest_digest,accepted_at,deadline)
    VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[String(task.task_id),manifestDigest,issued,issued+timing.lifetimeMs])
  return renew(db,session,String(task.task_id),now)
}

export async function renew(db:Connection, session:string, task_id:string, now:()=>number) {
  requireThat(session,'请回到原登录会话',401)
  const {rows:[task]} = await db.query(`SELECT t.task_id FROM guest_task t JOIN guest_execution x ON x.task_id=t.task_id JOIN skill_version v
    ON v.skill_id=t.skill_id AND v.version=t.version WHERE t.task_id=$1 AND t.session_digest=$2
    AND v.isolated=0 AND NOT EXISTS (SELECT 1 FROM repository_profile rp WHERE rp.skill_id=v.skill_id AND rp.published=1 AND rp.visibility='private') AND v.manifest_digest=x.manifest_digest FOR SHARE`,[task_id,digest(session)])
  requireThat(task,'请在原登录会话中续领凭证',401)
  const token = randomBytes(32).toString('base64url')
  const issued = now()
  const expires_at = issued+300000
  await db.query('DELETE FROM guest_credential WHERE task_id=$1 AND expires_at<=$2',[task_id,issued])
  await db.query('INSERT INTO guest_credential VALUES($1,$2,$3)',[task_id,digest(token),expires_at])
  return {task_id,token,expires_at}
}

async function checkVersion(db:Connection,task:Row) {
  const {rows:[row]}=await db.query(`SELECT * FROM skill_version v WHERE skill_id=$1 AND version=$2 AND NOT EXISTS (SELECT 1 FROM repository_profile rp WHERE rp.skill_id=v.skill_id AND rp.published=1 AND rp.visibility='private') FOR SHARE`,
    [String(task.skill_id),String(task.version)])
  const manifest=verify(row)
  requireThat(digest(manifest)===task.manifest_digest && manifest.capabilities.includes(String(task.capability)),
    '请核对任务受理时的工具版本')
}

export async function access(db:Connection, session:string, credential:Credential, cancel:boolean, now:()=>number) {
  requireThat(session && credential.token,'请在原登录会话中续领凭证',401)
  return readTask(db,session,credential.task_id,cancel,now,credential.token)
}

// 仅由已验证的原会话直接调用，复用续领所需的归属和版本条件，不向模型发放或索取凭据。
export async function sessionTask(db:Connection,session:string,id:string,cancel:boolean,now:()=>number) {
  requireThat(session,'请回到原登录会话',401)
  return readTask(db,session,id,cancel,now)
}

async function readTask(db:Connection,session:string,id:string,cancel:boolean,now:()=>number,token?:string) {
  const {rows:[task]} = await db.query(`${joined} WHERE t.task_id=$1 AND t.session_digest=$2 FOR UPDATE`,
    [id,digest(session)])
  requireThat(task,'请在原登录会话中续领凭证',401)
  const current=state(task,now())
  if (current==='ready' || token===undefined) await checkVersion(db,task)
  if(token!==undefined){
    const {rows:[proof]}=await db.query('SELECT expires_at FROM guest_credential WHERE task_id=$1 AND token_digest=$2',
      [id,digest(token)])
    requireThat(proof && Number(proof.expires_at)>now(),'请在原登录会话中续领凭证',401)
  }
  if (cancel && ['pending','running'].includes(current)) {
    await db.query("UPDATE guest_task SET state='cancelled' WHERE task_id=$1",[id])
    return {state:'cancelled',result_ref:null}
  }
  return current==='ready' ? {state:current,result_ref:task.result_ref,
    artifact_digest:task.artifact_digest,source_digest:task.source_digest} : {state:current,result_ref:null}
}

// 仅受信工作进程可调用以下接口。执行凭证仅存摘要，不借用用户令牌或读取会话。
export async function claimTask(db:Connection,target:TaskFilter,now:()=>number,timing:TaskTiming) {
  const params=[target.skill_id,target.capability,now()]
  let filter=''
  if (target.task_id!==undefined) filter+=' AND t.task_id=$'+params.push(target.task_id)
  if (target.host!==undefined) filter+=' AND t.delivery_host=$'+params.push(target.host)
  const {rows:[task]}=await db.query(`${joined} WHERE t.skill_id=$1 AND t.capability=$2
    ${filter}
    AND t.owner_digest IS NOT NULL AND t.state IN ('pending','running') AND x.deadline>$3 AND (x.expires_at IS NULL OR x.expires_at<=$3)
    AND EXISTS (SELECT 1 FROM skill_version v WHERE v.skill_id=t.skill_id AND v.version=t.version
      AND v.manifest_digest=x.manifest_digest AND v.isolated=0 AND NOT EXISTS (SELECT 1 FROM repository_profile rp WHERE rp.skill_id=v.skill_id AND rp.published=1 AND rp.visibility='private'))
    ORDER BY COALESCE(x.expires_at,x.accepted_at),x.accepted_at,t.task_id LIMIT 1 FOR UPDATE`,params)
  if (!task) return null
  await checkVersion(db,task)
  const at=now()
  if (state(task,at)==='expired' || Number(task.expires_at)>at) return null
  const attempt_id=randomBytes(32).toString('base64url')
  const task_id=String(task.task_id),deadline=Number(task.deadline)
  const expires_at=Math.min(at+timing.leaseMs,deadline)
  await db.query("UPDATE guest_task SET state='running' WHERE task_id=$1",[task_id])
  await db.query('UPDATE guest_execution SET attempt_digest=$2,expires_at=$3 WHERE task_id=$1',
    [task_id,digest(attempt_id),expires_at])
  return {task_id,attempt_id,expires_at,deadline,recovering:task.state==='running',
    skill_id:String(task.skill_id),version:String(task.version),capability:String(task.capability),
    request_digest:String(task.request_digest),input_ref:String(task.input_ref)}
}

async function currentAttempt(db:Connection,key:Attempt) {
  const {rows:[task]}=await db.query(`${joined} WHERE t.task_id=$1 AND t.owner_digest IS NOT NULL AND x.attempt_digest=$2 FOR UPDATE`,
    [key.task_id,digest(key.attempt_id)])
  if (task && (task.state==='running' || task.state==='ready')) await checkVersion(db,task)
  return task
}

function receipt(task:Row|undefined,at:number) {
  if (!task) return {state:'obsolete'}
  const current=state(task,at)
  if (current==='running' && Number(task.expires_at)<=at) return {state:'obsolete'}
  return {state:current, task_id:task.task_id, receipt_digest:task.receipt_digest, completed_at:task.completed_at}
}

export async function taskReceipt(db:Connection,key:Attempt,now:()=>number) {
  return receipt(await currentAttempt(db,key),now())
}

export async function renewTask(db:Connection,key:Attempt,now:()=>number,timing:TaskTiming) {
  const task=await currentAttempt(db,key)
  const at=now()
  requireThat(task && receipt(task,at).state==='running','任务已停止，请核对当前尝试',409)
  const expires_at=Math.min(at+timing.leaseMs,Number(task.deadline))
  await db.query('UPDATE guest_execution SET expires_at=$2 WHERE task_id=$1',[String(task.task_id),expires_at])
  return {expires_at,deadline:Number(task.deadline)}
}

// 外部尚未完成时主动让出尝试。下次检查不晚于原租约，且必须在任务截止前。
export async function deferTask(db:Connection,key:Attempt,now:()=>number) {
  const task=await currentAttempt(db,key)
  const at=now()
  const current=receipt(task,at)
  if (!task || current.state!=='running') return current
  const next_check_at=Math.min(at+1_000,Number(task.expires_at),Number(task.deadline)-1)
  await db.query('UPDATE guest_execution SET attempt_digest=NULL,expires_at=$2 WHERE task_id=$1',
    [String(task.task_id),next_check_at])
  return {...current,next_check_at}
}

export function validDigest(value:string) {
  return typeof value==='string' && /^[a-f0-9]{64}$/.test(value) && value!==digest('')
}

// 受信产物服务先核任务归属、实际内容和来源，再提交摘要。数据库只持有引用与回执。
export async function settleTask(db:Connection,key:Attempt,result:TaskResult|null,now:()=>number) {
  const task=await currentAttempt(db,key)
  requireThat(task,'请核对原处理尝试',409)
  const at=now()
  if (result!==null) {
    requireThat(result.task_id===task.task_id && result.request_digest===task.request_digest &&
      reference(result.result_ref) && validDigest(result.artifact_digest) && validDigest(result.source_digest),
      '请核对产物、来源和任务归属',422)
  }
  const terminal=result===null?'failed':'ready'
  const task_id=String(task.task_id)
  const hash=digest({task_id,state:terminal,result})
  if (task.state===terminal && task.receipt_digest===hash) return receipt(task,at)
  requireThat(receipt(task,at).state==='running','当前尝试已停止或结果冲突，请先核对回执',409)
  await db.query('UPDATE guest_task SET state=$2,result_ref=$3 WHERE task_id=$1',[task_id,terminal,result?.result_ref??null])
  await db.query(`UPDATE guest_execution SET receipt_digest=$2,artifact_digest=$3,source_digest=$4,
    completed_at=$5 WHERE task_id=$1`,[task_id,hash,result?.artifact_digest??null,result?.source_digest??null,at])
  return receipt({...task,state:terminal,receipt_digest:hash,completed_at:at},at)
}

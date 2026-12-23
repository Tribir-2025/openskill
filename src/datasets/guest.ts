import {digest,RequestError,requireThat,transaction,type Pool} from '../db.ts'
import {guestBinding,targetFields,type TrialTarget} from '../rights/guest.ts'
import {repositoryWindow} from '../rights/repository.ts'
import {trialAccess} from './trial.ts'
import {deliver,type Receiver,type ReadRequest} from './access.ts'
import {label} from './hosting.ts'

export type GuestRead=TrialTarget & Omit<ReadRequest,'binding_id'|'action'>
export class GuestExpired extends RequestError {
  readonly code='guest_trial_expired'
  constructor(){super('本库的 7 天访问期已结束，请登录后核对授权。',403)}
}

function validate(input:TrialTarget,extra:string[]=[]) {
  const keys=[...targetFields,...extra]
  requireThat(Object.keys(input).every(k=>keys.includes(k)),'请仅提供公开版本和查询参数',400)
}

function earlier(a:number|null,b:number|null){
  return a===null?b:b===null?a:Math.min(a,b)
}

function checkTime(until:number|null,clock:()=>number) {
  const now=clock()
  if(until!==null && now>=until)throw new GuestExpired()
  return now
}

export function inspectTrial(pool:Pool,id:string,request:TrialTarget,clock:()=>number) {
  const input={...request}
  validate(input)
  return transaction(pool,async db=>{
    const {principal,binding,scopes,publisher}=await guestBinding(db,id,input,clock)
    const {skill_id,database_id}=binding
    // 预检不申请绑定，不创建试用记录。正式取数仍在行锁内重验。
    const {rows:[trial]}=await db.query('SELECT expires_at FROM database_trial WHERE scope_id=$1 FOR SHARE',
      [digest([principal,skill_id,database_id])])
    const {rows:[price]}=await db.query('SELECT amount,publisher FROM pricing WHERE skill_id=$1 AND database_id=$2 FOR SHARE',
      [skill_id,database_id])
    requireThat(!price || price.publisher===publisher,'请核对数据库定价来源')
    const rule=await repositoryWindow(db,principal,skill_id,database_id)
    const free=(!price || Number(price.amount)===0) && !rule
    const expires_at=earlier(rule?.expires??null,Number(price?.amount)>0 && trial?.expires_at!=null?Number(trial.expires_at):null)
    requireThat(checkTime(expires_at,clock)<binding.expires_at,'请重新选择开放的章节')
    return {status:'available',database_id,scopes,free,expires_at}
  })
}

export function guestRead(pool:Pool,id:string,request:GuestRead,receive:Receiver,clock:()=>number) {
  const input={...request}
  validate(input,['scope','operation','uid','cursor','limit','format'])
  const {scope,operation,uid,cursor,limit=10,format}=input
  requireThat(label(scope) && label(operation) && /^[a-zA-Z0-9_-]{1,64}$/.test(operation) && (uid===undefined || label(uid)) &&
    (cursor===undefined || label(cursor)) && (format===undefined || format==='choice-v1' || format==='short-answer-v1' || format==='written-v1' || format==='multi-blank-v1') &&
    Number.isInteger(limit) && limit>=1 && limit<=50,'请核对章节、操作号和分页参数',400)
  return transaction(pool,async db=>{
    const {principal,binding,scopes,publisher}=await guestBinding(db,id,input,clock,scope)
    requireThat(scopes.includes(scope),'请选择已向游客开放的章节')
    const state=await trialAccess(db,{principal,binding},clock,true,()=>{throw new GuestExpired()})
    requireThat(!state.plan || state.plan.publisher===publisher,'请核对数据库定价来源')
    const until=earlier(state.window?.expires??null,Number(state.plan?.amount)>0 ? state.expires_at:null)
    const now=()=>{
      const at=checkTime(until,clock)
      requireThat(at<binding.expires_at,'请重新选择开放的章节')
      return at
    }
    now()
    if(state.paid)throw new GuestExpired()
    await db.query('INSERT INTO binding VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [binding.binding_id,principal,digest(['guest-owner:v1',id]),JSON.stringify(binding)])
    const result=await deliver(db,state,{binding_id:binding.binding_id,action:'read',scope,
      operation:digest(['guest-operation:v1',operation]),uid,cursor,limit,format},
      receive,now,'ordinary')
    now()
    if(result.status==='available'){
      const limited=state.window || Number(state.plan?.amount)>0
      return {...result,expires_at:limited?earlier(until,result.expires_at??null):null}
    }
    return result
  })
}

import {manage,management} from './data-router.ts'
import {gate} from './data-policy.ts'
import {documents, capability as wikiCapability} from './documents.ts'
import {channel as deliveryChannel} from './integration.ts'
import {replay,type FrozenSelection} from './channel/publication.ts'
import {guestRead,inspectTrial,type GuestRead} from './datasets/guest.ts'
import type {TrialTarget} from './rights/guest.ts'
import { transaction,digest,requireThat,type Connection,type Pool } from './db.ts'
import {offerStatus,type NativeMerchant} from './commerce/offer.ts'
import {applicationId,identify,taskOwner,type Owner} from './accounts/identity.ts'
import { resolve, search, catalogPage, isolateSkill, type Isolation, type CatalogQuery, type Selection, type Scope } from './registry/version.ts'
import { grants, type GrantQuery } from './rights/discovery.ts'
import { accept, authorized, eligible, type Intent, type Proof } from './rights/binding.ts'
import { access, sessionTask, renew, submit, claimTask, renewTask, deferTask, taskReceipt, settleTask,
  type Credential, type TaskInput, type TaskFilter, type Attempt, type TaskResult, type TaskTiming } from './tasks/delivery.ts'

import { hostDataset, allowScope, revokeGrant, isolateDataset, type Dataset, type Review } from './datasets/hosting.ts'
import { confirmOffer, type PurchaseTarget, authorize, interviewPapers, read, resourceTransaction, type ScopeRequest, type ReadRequest, type Receiver, type Delivery } from './datasets/access.ts'

type Member={owner:Owner,session:string}
async function sessionKey(db:Connection,member:Member) {
  return digest([await identify(db,member.owner),taskOwner(member.owner),member.session])
}

export function service(pool:Pool, clock = Date.now, timing:TaskTiming={leaseMs:60_000,lifetimeMs:1_800_000},
    native?:NativeMerchant) {
  const merchant=native && {appId:native.appId,merchantId:native.merchantId}
  // 在第一次等待连接前固定尝试身份。调用方可在请求发出后安全复用自己的对象。
  function attempt<T>({task_id,attempt_id}:Attempt,work:(db:Connection,key:Attempt)=>Promise<T>) {
    return transaction(pool,db=>work(db,{task_id,attempt_id}))
  }
  function memberTask<T>(member:Member,deadline:number|undefined,
    work:(db:Connection,session:string,now:()=>number)=>Promise<T>) {
    const actor=structuredClone(member)
    return resourceTransaction(pool,clock,deadline,async(db,now)=>work(db,await sessionKey(db,actor),now))
  }
  function withCredential(member:Member,input:Credential,cancel:boolean,deadline?:number) {
    const proof={task_id:input.task_id,token:input.token}
    return memberTask(member,deadline,(db,session,now)=>access(db,session,proof,cancel,now))
  }
  const policy={leaseMs:timing.leaseMs,lifetimeMs:timing.lifetimeMs}
  if (!Number.isSafeInteger(policy.leaseMs) || !Number.isSafeInteger(policy.lifetimeMs) ||
      policy.leaseMs<1 || policy.lifetimeMs<policy.leaseMs) throw Error('请核对工具租约与总期限')
  return {
    // 应用身份自动关联，linked 只报告已核实的独立账号关系，绝不恢复已撤销的权限。
    login({owner:{host,subject,owner_version},session,expires_at,association}:Member & {
      expires_at:number,association?:'application-v1'
    }) {
      return resourceTransaction(pool,clock,expires_at,async db=>{
        const {rows:[link]}=await db.query(`SELECT owner_version,active FROM principal_link
          WHERE host=$1 AND subject=$2 FOR SHARE`,[host,subject])
        const linked=link?.active===1 && Number(link.owner_version)===owner_version
        return {id:applicationId({host,subject,owner_version}),session,linked,
          ...(association==='application-v1' && (!link || linked)?{association}:{}),
          permissions:['catalog:read','package:read'],expires_at}
      })
    },
    hostDataset(review:Review,data:Dataset) {
      // 等待连接前冻结审核与内容，避免写入未审核的后续修改。
      const frozen=structuredClone({review,data})
      return transaction(pool,db=>hostDataset(db,frozen.review,frozen.data))
    },
    allowScope:(id:string,version:number,source:string,scope:string) =>
      transaction(pool,db=>allowScope(db,id,version,source,scope,clock)),
    revokeGrant:(id:string,version:number) => transaction(pool,db=>revokeGrant(db,id,version,clock)),
    isolateSkill(action:Isolation) {
      const frozen={...action}
      return transaction(pool,db=>isolateSkill(db,frozen,clock))
    },
    isolateDataset:(id:string,version:string) => transaction(pool,db=>isolateDataset(db,id,version)),
    inspectTrial:(id:string,input:TrialTarget)=>inspectTrial(pool,id,input,clock),
    guestRead:(id:string,input:GuestRead,receive:Receiver)=>{
      const frozen=structuredClone(input)
      return gate(pool).run(['guest',id],'read',()=>guestRead(pool,id,frozen,receive,clock))
    },
    offerStatus(owner:Owner,intent:string,deadline:number,principal:string) {
      const actor={...owner}
      return resourceTransaction(pool,clock,deadline,async(db,now)=>{
        requireThat(await identify(db,actor)===principal,'请使用原报价关联的 OpenSkill 账号登录')
        return offerStatus(db,principal,intent,now,merchant)
      })
    },
    confirmOffer:(owner:Owner,target:PurchaseTarget,deadline:number|undefined,principal:string) =>
      confirmOffer(pool,owner,target,clock,deadline,merchant,principal),
    interviewPapers:(owner:Owner,input:ScopeRequest,deadline:number)=>interviewPapers(pool,owner,input,clock,deadline),
    authorize:(owner:Owner,input:ScopeRequest,deadline?:number) => authorize(pool,owner,input,clock,deadline),
    read:(owner:Owner,input:ReadRequest,receive:Receiver,deadline?:number,mode?:Delivery,receiptVersion:1|2=1) =>
      {
        const snapshot=structuredClone({owner,input,mode})
        const search=snapshot.input.search
        const lane=search&&typeof search==='object'&&'need' in search?'model':'read'
        const work=()=>read(pool,snapshot.owner,snapshot.input,receive,clock,deadline,snapshot.mode,receiptVersion)
        return typeof mode==='object'?work():gate(pool).run([owner.host,owner.subject],lane,work)
      },
    catalog: (query:CatalogQuery) => transaction(pool,db => catalogPage(db,query)),
    search: (scope:Scope,skill?:string) => transaction(pool,db => search(db,scope,skill)),
    replay(input:FrozenSelection) {
      const frozen={...input}
      return transaction(pool,db=>replay(db,frozen))
    },
    fetch: (input:Selection) => transaction(pool,async db => (await resolve(db,input)).archive),
    grants: (owner:Owner,input:GrantQuery,deadline?:number) => {
      const snapshot=structuredClone({owner,input})
      return resourceTransaction(pool,clock,deadline,(db,now)=>grants(db,snapshot.owner,snapshot.input,now))
    },
    accept: (owner:Owner,input:Intent,deadline?:number) => resourceTransaction(pool,clock,deadline,(db,now)=>accept(db,owner,input,now)),
    get: (owner:Owner,id:string,deadline?:number) =>
      resourceTransaction(pool,clock,deadline,async (db,now) => (await authorized(db,owner,id,now)).binding),
    eligible: (issuer:string,proof:Proof) => transaction(pool,db => eligible(db,issuer,proof)),
    submit: (member:Member,input:TaskInput,deadline?:number) => {
      const frozen=structuredClone({member,input})
      const identity=frozen.member.owner
      if(frozen.input.capability===management)return manage(pool,clock,deadline,identity,frozen.input)
      if(frozen.input.capability===wikiCapability){
        const cmd=(frozen.input as TaskInput & {command?:{action?:string}}).command?.action
        return gate(pool).run([identity.host,identity.subject],cmd==='revoke'?'control':cmd==='ask'?'model':cmd==='inspect'?'read':'write',
          ()=>documents(pool,clock,deadline,identity,frozen.input))
      }
      const {host}=frozen.member.owner
      const {app,channel,purpose}=frozen.input
      const deliveryHost=host===app && channel===deliveryChannel && purpose==='learn' ? host : null
      return resourceTransaction(pool,clock,deadline,async(db,now)=>submit(db,
        await sessionKey(db,frozen.member),taskOwner(frozen.member.owner),deliveryHost,frozen.input,now,policy))
    },
    renew: (member:Member,id:string,deadline?:number) =>
      memberTask(member,deadline,(db,session,now)=>renew(db,session,id,now)),
    sessionTask: (member:Member,id:string,cancel:boolean,deadline?:number) =>
      memberTask(member,deadline,(db,session,now)=>sessionTask(db,session,id,cancel,now)),
    status: (member:Member,input:Credential,deadline?:number) => withCredential(member,input,false,deadline),
    cancel: (member:Member,input:Credential,deadline?:number) => withCredential(member,input,true,deadline),
    taskNow:clock,
    claimTask(target:TaskFilter) {
      const selected={...target}
      return transaction(pool,db=>claimTask(db,selected,clock,policy))
    },
    renewTask: (key:Attempt) => attempt(key,(db,id)=>renewTask(db,id,clock,policy)),
    deferTask: (key:Attempt) => attempt(key,(db,id)=>deferTask(db,id,clock)),
    taskReceipt: (key:Attempt) => attempt(key,(db,id)=>taskReceipt(db,id,clock)),
    finishTask(key:Attempt,result:TaskResult) {
      const proof={...result}
      return attempt(key,(db,id)=>settleTask(db,id,proof,clock))
    },
    failTask: (key:Attempt) => attempt(key,(db,id)=>settleTask(db,id,null,clock))
  }
}

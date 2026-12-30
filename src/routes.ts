import type {FrozenSelection} from './channel/publication.ts'
import type { service } from './service.ts'
import { digest, requireThat } from './db.ts'
import type { Owner } from './accounts/identity.ts'
import type { Scope, Selection } from './registry/version.ts'
import type { GrantQuery } from './rights/discovery.ts'
import type { Intent } from './rights/binding.ts'
import type { TaskInput } from './tasks/delivery.ts'

import {guestId} from './accounts/authorization.ts'
import {targetFields,type TrialTarget} from './rights/guest.ts'
import type {GuestRead} from './datasets/guest.ts'
import { mountMcp } from './mcp/resources.ts'
import type { PurchaseTarget, ScopeRequest, ReadRequest } from './datasets/access.ts'

export type Request = {query:Record<string,string>,params:Record<string,string>,body:unknown,transport?:Request,
  headers?:Record<string,string|string[]|undefined>,raw?:{socket:{destroyed:boolean}}}
type Reply = {code(status:number):unknown,send():unknown}
export type Handler = (request:Request,reply?:Reply) => Promise<unknown>
export type Router = {get(path:string,handler:Handler):unknown, post(path:string,handler:Handler):unknown}
type ResourceTarget = Readonly<{binding_id:string,action:'read',scope?:string,uid?:string,projection?:string,selection?:string,search_digest?:string}>
type TaskTarget = Readonly<{action:'submit',input:TaskInput} | {action:'status'|'cancel'|'renew',task_id:string}>
export type Auth = {
  canManage?(request:Request):boolean
  deadline?(request:Request):number
  workspaceWriter?(request:Request):{owner:Owner,expires_at:number}
  sessionWriter?(request:Request):{owner:Owner,expires_at:number}
  login?(request:Request):{owner:Owner,session:string,expires_at:number,association?:'application-v1'}
  grants?(request:Request,input:GrantQuery):Promise<{owner:Owner,expires_at:number}>
  // 可信宿主核对签名、主体、原绑定、章节及限定题号，失败须拒绝。截止为 UTC 毫秒。
  resource?(request:Request,target:ResourceTarget):Promise<{owner:Owner,expires_at:number,verifiedDelivery?:boolean}>
  owner(request:Request):Promise<Owner>
  member(request:Request,target:TaskTarget):Promise<{owner:Owner,session:string,expires_at:number}>
  offerStatus?(request:Request,intent:string):{owner:Owner,principal_id:string,expires_at:number}
  confirmPurchase?(request:Request,target:Readonly<PurchaseTarget>,owner:Readonly<Owner>):Promise<string|false>
}

function required(value:unknown, fields:string[]) {
  requireThat(value && typeof value==='object' && fields.every(field => {
    const v = (value as Record<string,unknown>)[field]
    return typeof v === 'string' && v.trim() && v.length<=512
  }), '请核对请求中的必填字段',400)
}

const scope = ['app','channel','purpose']
const version = [...scope,'skill_id','version','package_digest']

// 会话、来源和输入归属由宿主中间件验证，不从请求体读取身份。
export function routes(app:Router, api:ReturnType<typeof service>, auth:Auth,loginGuide?:string,accountGuide?:string,expiredGuide?:string,context?:Handler) {
  const catalog:Handler = async ({query}) => {
    required(query,scope)
    return api.catalog(query as Scope)
  }
  const resolve:Handler = async ({query,params}) => {
    required(query,scope)
    required(params,['skill_id'])
    const [item] = await api.search(query as Scope,params.skill_id)
    requireThat(item,'请重新选择已公开的版本',404)
    return item
  }
  const download:Handler = async ({query,params}) => {
    const selection = {...query,...params}
    required(selection,version)
    return api.fetch(selection as Selection)
  }
  app.get('/v1/catalog',catalog)
  app.get('/v1/skills/:skill_id',resolve)
  app.get('/v1/skills/:skill_id/:version/package',download)
  app.get('/v1/skills/:skill_id/:version/replay',async({query,params})=>{
    const input={...query,...params}
    required(input,[...version,'manifest_digest'])
    return api.replay(input as FrozenSelection)
  })
  app.post('/v1/app/session',async request=>{
    requireThat(auth.login,'请核对应用登录签名配置')
    const proof=auth.login(request)
    requireThat(request.body && typeof request.body==='object' && !Array.isArray(request.body)
      && !Object.keys(request.body).length,'应用登录无需提交个人资料',400)
    return api.login(proof)
  })
  app.post('/v1/grants/list',async request => {
    const input=request.body as GrantQuery
    required(input,['task_id','channel','purpose'])
    requireThat((input.access===undefined || input.access==='application-v1' || input.access==='application-v2') &&
      Object.keys(input).every(k=>['task_id','channel','purpose','cursor','access'].includes(k)),
      '请核对查询范围',400)
    requireThat(auth.grants,'请核对应用签名配置')
    const {owner,expires_at}=await auth.grants(request,input)
    requireThat(Number.isSafeInteger(expires_at),'请重新取得本次访问票据')
    return api.grants(owner,input,expires_at)
  })
  app.post('/v1/bindings',async request => {
    const input = request.body as Intent
    required(input,['operation','digest','task_id'])
    requireThat(Array.isArray(input.selections) && input.selections.length>0 && input.selections.length<=64,
      '请选择本次使用的数据来源',400)
    for (const s of input.selections) {
      required(s,[...version,'grant_id','database_id','action'])
      requireThat(Number.isSafeInteger(s.grant_version),'请核对授权版本',400)
    }
    return api.accept(await auth.owner(request),input,auth.deadline?.(request))
  })
  async function resource(transport:Request,target:ResourceTarget) {
    if (auth.resource) {
      const {owner,expires_at,verifiedDelivery} = await auth.resource(transport,Object.freeze(target))
      requireThat(Number.isSafeInteger(expires_at) && expires_at>0,'请重新取得本次访问票据')
      return {owner,expires_at,verifiedDelivery:verifiedDelivery===true}
    }
    // 旧宿主仅使用独立会话。带认证头时禁止跳过票据验证。
    requireThat(!Object.keys(transport.headers??{}).some(k=>k.toLowerCase()==='authorization'),'请先验证本次访问票据')
    return {owner:await auth.owner(transport),expires_at:undefined,verifiedDelivery:false}
  }
  app.get('/v1/bindings/:binding_id',async request => {
    const {binding_id} = request.params
    const {owner,expires_at} = await resource(request,{binding_id,action:'read'})
    return api.get(owner,binding_id,expires_at)
  })
  function receiver(transport:Request) {
    return (payload:string)=>{
      requireThat(!transport.raw?.socket.destroyed,'连接已中断，请用原操作号重试',409)
      return JSON.parse(payload)
    }
  }
  const trial=(read:boolean):Handler=>async request=>{
    const transport=request.transport??request
    const id=guestId(transport.headers?.authorization)
    requireThat(id,'请通过原游客身份读取公开试用内容',401)
    required(request.body,read?[...targetFields,'scope','operation']:targetFields)
    return read ? api.guestRead(id,request.body as GuestRead,receiver(transport))
      : api.inspectTrial(id,request.body as TrialTarget)
  }
  const inspectTrial=trial(false),readTrial=trial(true)
  app.post('/v1/trials/inspect',inspectTrial)
  app.post('/v1/trials/read',readTrial)
  const access = (read:boolean,receipt=false,receiptVersion:1|2=1):Handler => async request => {
    const transport = request.transport??request
    const body={...request.body as ReadRequest & {delivery_id:string,receipt_digest:string}}
    const {delivery_id,receipt_digest,...original}=body
    const input = Object.freeze(receipt ? original : body)
    const {binding_id,scope,action,uid} = input
    if (action!=='read' || typeof scope!=='string' || !scope.trim()) return {status:'denied'}
    const {owner,expires_at,verifiedDelivery} = await resource(transport,{binding_id,scope,action,uid,
      ...(['choice-source-v1','choice-index-v1','choice-set-v1','choice-plan-v2'].includes(input.format??'')?
        {projection:input.format,...(input.search?{search_digest:digest(input.search)}:{}),...(input.uids?{selection:digest(input.uids)}:{})}:{})})
    if (['choice-source-v1','choice-index-v1','choice-set-v1','choice-plan-v2'].includes(input.format??'') && (!read || !verifiedDelivery || request.transport)) return {status:'denied'}
    if (receipt) {
      requireThat(verifiedDelivery,'请核对受信收件端')
      required(body,['delivery_id','receipt_digest'])
    }
    if (!read) return api.authorize(owner,input,expires_at)
    const mode=receipt ? {delivery_id,receipt_digest}
      : !verifiedDelivery ? 'ordinary' : request.transport ? 'replay' : 'prepare'
    return api.read(owner,input,receiver(transport),expires_at,mode,receiptVersion)
  }
  const authorize = access(false), read = access(true)
  app.post('/v1/database-offers/:intent/status',async request=>{
    const {intent}=request.params
    requireThat(auth.offerStatus,'请先核对本人查询凭证')
    const {owner,principal_id,expires_at}=auth.offerStatus(request,intent)
    requireThat(request.body && typeof request.body==='object' && !Array.isArray(request.body)
      && !Object.keys(request.body).length,'查询报价只需原报价编号',400)
    return api.offerStatus(owner,intent,expires_at,principal_id)
  })
  // 只由本人确认页面调用。模型参数、客户端布尔值均不能充当确认凭据。
  app.post('/v1/database-offers/:intent/confirm',async request=>{
    const owner = await auth.owner(request)
    const input = request.body as ScopeRequest & {revision:string}
    required(input,['binding_id','action','scope','revision'])
    const target = Object.freeze({...input,intent:request.params.intent})
    const principal=await auth.confirmPurchase?.(request,target,owner)
    requireThat(typeof principal==='string' && principal,'请本人在确认页面核对数据库报价')
    return api.confirmOffer(owner,target,auth.deadline?.(request),principal)
  })
  app.post('/v1/resources/interview-papers',async request=>{
    required(request.body,['binding_id','scope','action'])
    const input=Object.freeze({...request.body as ScopeRequest})
    const {binding_id,scope,action}=input
    if(action!=='read' || input.uid!==undefined)return {status:'denied'}
    const {owner,expires_at,verifiedDelivery}=await resource(request,{binding_id,scope,action})
    requireThat(verifiedDelivery && expires_at,'请由受信课程服务确认套卷范围')
    return api.interviewPapers(owner,input,expires_at)
  })
  app.post('/v1/resources/authorize',authorize)
  app.post('/v1/resources/read',read)
  // 只接收签名授权的服务回执，不注册为 MCP 工具。
  app.post('/v1/resources/receipt',access(true,true))
  app.post('/v2/resources/authorize',authorize)
  app.post('/v2/resources/read',access(true,false,2))
  app.post('/v2/resources/receipt',access(true,true,2))
  const submit:Handler = async request => {
    const input = structuredClone(request.body as TaskInput)
    required(input,[...version,'operation','capability','input_ref'])
    if(input.capability==='data.manage.v1')requireThat(!request.transport,'请由受信宿主提交数据请求')
    const member = await auth.member(request.transport??request,{action:'submit',input})
    return api.submit(member,input,member.expires_at)
  }
  const renew:Handler = async request => {
    required(request.params,['task_id'])
    const {task_id}=request.params
    const member=await auth.member(request,{action:'renew',task_id})
    return api.renew(member,task_id,member.expires_at)
  }
  const task = (action:'status'|'cancel'):Handler => async request => {
    required(request.params,['task_id'])
    const {task_id}=request.params
    if(request.transport){
      requireThat(Object.keys(request.params).length===1,'只需提供本次登录会话的任务编号',400)
      const member=await auth.member(request.transport,{action,task_id})
      return api.sessionTask(member,task_id,action==='cancel',member.expires_at)
    }
    required(request.body,['token'])
    const {token}=request.body as {token:string}
    const member=await auth.member(request,{action,task_id})
    return api[action](member,{task_id,token},member.expires_at)
  }
  const status = task('status'), cancel = task('cancel')
  const manage:Handler = async request => {
    const input=structuredClone(request.body as TaskInput & {command?:{action?:string}})
    required(input,[...version,'operation','capability','input_ref'])
    requireThat(input.capability==='data.manage.v1','请核对数据管理协议',400)
    requireThat(!request.transport || ['query','inspect','library'].includes(input.command?.action??''),'仅支持查询')
    const member=await auth.member(request.transport??request,{action:'submit',input})
    return api.submit(member,input,member.expires_at)
  }
  app.post('/v1/data/manage',manage)
  app.post('/v1/tasks',submit)
  app.post('/v1/tasks/:task_id/renew',renew)
  app.post('/v1/tasks/:task_id/status',status)
  app.post('/v1/tasks/:task_id/cancel',cancel)
  mountMcp(app,{manage,catalog,resolve,download,authorize,read,submit,status,cancel,inspectTrial,readTrial},loginGuide,accountGuide,auth.deadline,expiredGuide,auth.canManage,context)
}

import {randomBytes} from 'node:crypto'
import {digest,requireThat} from '../db.ts'

export type Settings={issuer:string,audience:string,clientId:string,agentClients:string[],reviewClient:string,mfa:string}
export type Accounts={config:Settings,resolve(token:string):Promise<unknown>}
export type Actor={id:string,client:string,role:'guest'|'author'|'reviewer'|'admin',permissions:string[],expires:number}
export const signIn='游客可以免费查找、下载和安装公开技能。请注册或登录 OpenSkill 后再试。'
const denied='登录已过期或授权无效，请注册或登录 OpenSkill 后再试。'
const limited='请核对本次授权范围'
const valid=(v:unknown):v is string=>typeof v==='string' && v.length>0 && v.length<=512 &&
  v.trim()===v && !/[\x00-\x1f\x7f]/.test(v)
const https=(v:string)=>{
  const url=new URL(v)
  return url.protocol==='https:' && !url.username && !url.password && !url.search && !url.hash && url.href.replace(/\/$/,'')===v
}
export function provider(config:Settings,secret?:string,send:typeof fetch=fetch):Accounts {
  const {issuer,clientId,audience,agentClients,reviewClient,mfa}=config
  requireThat(secret && https(issuer) && https(audience) && new URL(audience).origin===audience && valid(clientId) && valid(reviewClient) &&
    valid(mfa) && agentClients.length && agentClients.every(valid) && !agentClients.includes(reviewClient) &&
    ![reviewClient,...agentClients].includes(clientId),'请核对身份服务、审核端及客户端配置')
  const post=keycloakPost(issuer,clientId,secret,send)
  return {config,resolve:token=>post('token/introspect',{token,token_type_hint:'access_token'})}
}

// 只访问部署固定的身份服务，不按令牌或回跳参数给出的地址外呼。
export function keycloakPost(issuer:string,clientId:string,secret:string,send:typeof fetch){
  const encode=(s:string)=>new URLSearchParams({v:s}).toString().slice(2)
  const authorization='Basic '+Buffer.from(encode(clientId)+':'+encode(secret)).toString('base64')
  return async (path:'token'|'token/introspect',fields:Record<string,string>):Promise<unknown>=>{
    const response=await send(issuer+'/protocol/openid-connect/'+path,{
      method:'POST',headers:{authorization,accept:'application/json'},body:new URLSearchParams(fields),
      signal:AbortSignal.timeout(5000),redirect:'error',credentials:'omit',cache:'no-store'
    })
    requireThat(response.status===200 && response.body,'登录校验暂时失败，请稍后重试',503)
    const chunks:Buffer[]=[]
    let size=0
    for await (const part of response.body) {
      size+=part.length
      requireThat(size<=65536,denied,401)
      chunks.push(Buffer.from(part))
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  }
}

export async function verifiedAccess(accounts:Accounts,token:string,clock:()=>number) {
  const c=await accounts.resolve(token) as Record<string,unknown>|undefined
  const {issuer,audience}=accounts.config
  const now=clock()/1000
  requireThat(c?.active===true && c.token_type==='Bearer' && !('cnf' in c) && (c.typ===undefined || c.typ==='Bearer') &&
    c.iss===issuer && valid(c.sub) && valid(c.client_id) &&
    (c.aud===audience || Array.isArray(c.aud) && c.aud.includes(audience)) &&
    typeof c.scope==='string' && typeof c.exp==='number' && typeof c.iat==='number' &&
    Number.isSafeInteger(c.iat) && Number.isSafeInteger(c.exp) && c.iat<=now && c.exp>now && c.exp-c.iat<=900 &&
    (c.nbf===undefined || typeof c.nbf==='number' && Number.isSafeInteger(c.nbf) && c.nbf<=now),denied,401)
  return {client:c.client_id,subject:c.sub,expires:c.exp,issued:c.iat,scope:c.scope,acr:c.acr,auth_time:c.auth_time,now}
}

export const identity=(issuer:string,subject:string)=>digest(['openskill:principal:v1',issuer,subject])
export const guest=()=>randomBytes(32).toString('base64url')
const basic=['catalog:read','package:read']
export function guestId(header:string|string[]|undefined) {
  if(typeof header!=='string' || header.length!==49)return
  const key=/^Guest ([a-zA-Z0-9_-]{43})$/.exec(header)?.[1]
  if(key && Buffer.from(key,'base64url').toString('base64url')===key)return digest(['openskill:guest:v1',key])
}
export async function authenticate(header:string|string[]|undefined,accounts:Accounts|undefined,clock:()=>number):Promise<Actor> {
  requireThat(typeof header==='string' && header.length<=8192,denied,401)
  const id=guestId(header)
  if(id)return {id,role:'guest',permissions:[...basic,'guest_trial:read'],expires:0,client:'skillplus'}
  const token=/^Bearer ([a-zA-Z0-9._~+/-]+=*)$/.exec(header)?.[1]
  requireThat(token && accounts,denied,401)
  const {issuer,agentClients,reviewClient,mfa}=accounts.config
  const {client,subject,expires,issued,acr,auth_time,scope:grants,now}=await verifiedAccess(accounts,token,clock)
  requireThat(client===reviewClient || agentClients.includes(client),denied,401)
  const staff=client===reviewClient
  const scope=new Set(grants.split(' '))
  const admin=!staff && scope.has('authoring:delegate')
  if(staff || admin)requireThat(acr===mfa && typeof auth_time==='number' && Number.isSafeInteger(auth_time) &&
    auth_time<=issued && auth_time>now-300,'请管理员通过多因素验证后重试')
  const allowed=staff?['review:decide']:['library:read','library:write','publication:submit','dataset:read','dataset:write','dataset:submit']
  if(admin)allowed.push('authoring:delegate')
  return {id:identity(issuer,subject),role:staff?'reviewer':admin?'admin':'author',client,
    permissions:[...basic,...allowed.filter(p=>scope.has(p))],
    expires:1000*Math.min(expires,staff || admin?Number(auth_time)+300:expires)}
}

export function permit(actor:Actor,permission:string,clock:()=>number) {
  requireThat(actor.role!=='guest',signIn)
  requireThat(actor.permissions.includes(permission),limited)
  requireThat(actor.expires>clock(),denied,401)
}

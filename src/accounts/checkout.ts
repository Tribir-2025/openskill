import {createHash,createPrivateKey,createPublicKey,randomBytes,sign} from 'node:crypto'
import {digest,requireThat} from '../db.ts'
import type {PurchaseTarget} from '../datasets/access.ts'
import type {Owner} from './identity.ts'
import {authentication,type Trust} from './tickets.ts'
import {provider,identity,keycloakPost,verifiedAccess,type Settings} from './authorization.ts'

type Verified=Readonly<{id:string,expires:number}>
export type Buyer=Verified & Readonly<{verify:()=>Promise<Verified>}>
const sessions=new WeakSet<Buyer>()
const denied='请回到原应用重新打开报价，并使用与原应用关联的 OpenSkill 账号验证。'
const random=()=>randomBytes(32).toString('base64url')

// 在独立确认进程使用机密客户端。访问令牌只用于在线内省，不作为浏览器会话或支付票据。
export function checkoutLogin(config:Settings,client:string,secret:string,clock=Date.now,send:typeof fetch=fetch){
  const {issuer,audience,mfa}=config
  requireThat(client!==config.clientId && secret,'请配置独立的收银客户端和密钥')
  const accounts=provider({...config,clientId:client},secret,send)
  const post=keycloakPost(issuer,client,secret,send)
  const redirect_uri=audience+'/checkout/callback'
  const scope='checkout:confirm'
  async function check(token:string){
    const c=await verifiedAccess(accounts,token,clock)
    requireThat(c.client===client && c.scope.split(' ').includes(scope) && c.acr===mfa &&
      typeof c.auth_time==='number' && Number.isSafeInteger(c.auth_time) &&
      c.auth_time<=c.issued && c.auth_time>c.now-300,denied,401)
    return {id:identity(issuer,c.subject),expires:1000*Math.min(c.expires,c.auth_time+300)}
  }
  return {begin(){
    const state=random(),verifier=random(),until=clock()+300000
    const params=new URLSearchParams({client_id:client,response_type:'code',scope,state,redirect_uri,
      code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256',
      prompt:'login',max_age:'0',acr_values:mfa})
    let used=false
    return {url:issuer+'/protocol/openid-connect/auth?'+params,async complete(reply:Record<string,unknown>):Promise<Buyer>{
      const {code}=reply
      requireThat(!used && clock()<until && !('error' in reply) && reply.iss===issuer && reply.state===state &&
        typeof code==='string' && code.length>0 && code.length<=4096 && !/[\s\x00-\x1f]/.test(code),denied,401)
      used=true
      const data=await post('token',{grant_type:'authorization_code',code,redirect_uri,code_verifier:verifier}) as
        {token_type?:unknown,access_token?:unknown}|null
      const token=data?.access_token
      requireThat(data?.token_type==='Bearer' && typeof token==='string' && token.length<=8192 &&
        /^[a-zA-Z0-9._~+/-]+=*$/.test(token),denied,401)
      const {id,expires}=await check(token)
      requireThat(clock()<until,denied,401)
      const session=Object.freeze({id,expires,async verify(){
        requireThat(clock()<expires,denied,401)
        const current=await check(token)
        requireThat(current.id===id && current.expires>=expires && clock()<expires,denied,401)
        return {id,expires}
      }})
      sessions.add(session)
      return session
    }}
  }}
}

export function checkoutSigner(trust:Trust,pem:string,clock=Date.now){
  authentication(trust,clock)
  const key=createPrivateKey(pem)
  requireThat(trust.confirmationKey && key.asymmetricKeyType==='ed25519' &&
    createPublicKey(key).equals(createPublicKey(trust.confirmationKey)),'请核对收银端专用签名密钥')
  const encode=(obj:object)=>Buffer.from(JSON.stringify(obj)).toString('base64url')
  const meta=encode({alg:'EdDSA',typ:'openskill+jwt'})
  async function issue(buyer:Buyer,{host,subject:sub,owner_version}:Owner,kind:string,target:object){
    requireThat(sessions.has(buyer) && Object.hasOwn(trust.issuers,host),denied,401)
    const hash=digest(target)
    const {id:principal_id,expires}=await buyer.verify()
    const iat=Math.floor(clock()/1000)
    const exp=Math.min(iat+30,Math.floor(expires/1000))
    requireThat(exp>iat,denied,401)
    const input=meta+'.'+encode({iss:'openskill',aud:'openskill',kind,iat,exp,host,sub,owner_version,principal_id,digest:hash})
    return 'Bearer '+input+'.'+sign(null,Buffer.from(input),key).toString('base64url')
  }
  return {
    status:(buyer:Buyer,owner:Owner,intent:string)=>issue(buyer,owner,'offer_status',{intent}),
    confirm:(buyer:Buyer,owner:Owner,target:PurchaseTarget)=>issue(buyer,owner,'confirmation',target)
  }
}

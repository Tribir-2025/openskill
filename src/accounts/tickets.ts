import {createPublicKey,verify,type KeyObject} from 'node:crypto'
import {digest,requireThat} from '../db.ts'
import {signIn} from './authorization.ts'
import type {Auth,Request} from '../routes.ts'

export type Trust = {issuers:Record<string,string>,verifiedReceivers?:string[],workspaceWriters?:string[],sessionWriters?:string[],confirmationKey?:string}
type Claims = Record<string,unknown> & {iss:string,exp:number,iat:number}

const invalid='请重新取得本次访问票据'
const mismatch='请核对本次授权的账号和访问范围'
function label(v:unknown):v is string {
  return typeof v==='string' && v.length<=512 && v.trim().length>0 && !v.includes('\0')
}

function publicKey(pem:string) {
  requireThat(pem.startsWith('-----BEGIN PUBLIC KEY-----'),'请配置公开验签密钥')
  const key=createPublicKey(pem)
  requireThat(key.asymmetricKeyType==='ed25519','请配置 Ed25519 公钥')
  return key
}

function decode(value:string) {
  const buf=Buffer.from(value,'base64url')
  requireThat(buf.toString('base64url')===value,invalid,401)
  return buf
}

function parse(value:string) {
  try {
    const result=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(decode(value)))
    if (result && typeof result==='object' && !Array.isArray(result)) return result
  } catch { /* 签名错误和格式错误对外使用相同提示。 */ }
  requireThat(false,invalid,401)
}

export function authentication(trust:Trust,clock=Date.now):Auth {
  const issuers=new Map<string,KeyObject>()
  for(const [host,pem] of Object.entries(trust.issuers)) {
    requireThat(label(host) && host!=='openskill','请核对应用名称')
    issuers.set(host,publicKey(pem))
  }
  const receivers=trust.verifiedReceivers??[]
  requireThat(Array.isArray(receivers) && receivers.every(host=>issuers.has(host)),'请核对受信收件服务和验签公钥')
  const verified=new Set(receivers)
  const apps=trust.workspaceWriters??[]
  requireThat(Array.isArray(apps)&&apps.every(host=>issuers.has(host)),'请核对受信的资源管理应用')
  const workspaceWriters=new Set(apps)
  const writers=trust.sessionWriters??[]
  requireThat(Array.isArray(writers) && writers.every(host=>issuers.has(host)),'请核对受信的会话私存应用')
  const sessionWriters=new Set(writers)
  const confirmation=trust.confirmationKey ? publicKey(trust.confirmationKey):undefined
  if (confirmation) requireThat(![...issuers.values()].some(k=>k.equals(confirmation)),'购买确认须使用单独的公钥')

  function claims(request:Request):Claims {
    const header=request.headers?.authorization
    const match=typeof header==='string' && header.length<=8192 &&
      /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]{86})$/.exec(header)
    requireThat(match,invalid,401)
    const [,meta,payload,signature]=match
    const alg=parse(meta)
    requireThat(alg.alg==='EdDSA' && alg.typ==='openskill+jwt' && Object.keys(alg).length===2,invalid,401)
    const c:Claims=parse(payload)
    const key=c.iss==='openskill' ? confirmation : issuers.get(c.iss)
    requireThat(key && verify(null,Buffer.from(meta+'.'+payload),key,decode(signature)),invalid,401)
    const now=clock()
    requireThat(c.aud==='openskill' && Number.isSafeInteger(c.iat) && Number.isSafeInteger(c.exp) &&
      c.iat*1000<=now && c.exp*1000>now && c.exp-c.iat<=300,invalid,401)
    requireThat(c.kind!=='guest' && c.role!=='guest',signIn)
    return c
  }

  function principal(c:Claims) {
    const host=c.iss==='openskill'? c.host:c.iss
    requireThat(label(host) && issuers.has(host) && label(c.sub) &&
      typeof c.owner_version==='number' && Number.isSafeInteger(c.owner_version) && c.owner_version>=0,mismatch)
    return {host,subject:c.sub,owner_version:c.owner_version}
  }

  return {
    canManage(request) {
      try {
        const c=claims(request)
        return c.kind==='member_task' && c.action==='submit' && verified.has(c.iss) && label(c.session)
      } catch {return false}
    },
    deadline(request) {
      const c=claims(request)
      requireThat(c.kind!=='app_session',mismatch)
      return c.exp*1000
    },
    workspaceWriter(request) {
      const c=claims(request)
      requireThat(c.kind==='workspace_private' && workspaceWriters.has(c.iss) && !request.transport &&
        c.exp-c.iat<=60 && c.digest===digest(request.body),mismatch)
      return {owner:principal(c),expires_at:c.exp*1000}
    },
    sessionWriter(request) {
      const c=claims(request)
      requireThat(c.kind==='session_private' && sessionWriters.has(c.iss) && !request.transport &&
        c.exp-c.iat<=60 && c.digest===digest(request.body),mismatch)
      return {owner:principal(c),expires_at:c.exp*1000}
    },
    login(request) {
      const c=claims(request)
      requireThat(c.iss!=='openskill' && c.kind==='app_session' && c.exp-c.iat<=60 &&
        typeof c.session==='string' && /^[a-f0-9]{64}$/.test(c.session),mismatch)
      requireThat(c.association===undefined || c.association==='application-v1',mismatch)
      return {owner:principal(c),session:c.session,expires_at:c.exp*1000,
        ...(c.association==='application-v1'?{association:'application-v1' as const}:{})}
    },
    async grants(request,input) {
      const c=claims(request)
      requireThat(c.iss!=='openskill' && c.kind==='grants' && c.digest===digest(input),mismatch)
      return {owner:principal(c),expires_at:c.exp*1000}
    },
    async resource(request,target) {
      const c=claims(request)
      // 绑定号唯一指向已冻结的任务、渠道、用途、技能和库。取绑定本身不返回题面。
      const verifiedDelivery=c.kind==='resource_verified' && verified.has(c.iss)
      requireThat(c.iss!=='openskill' && (c.kind==='resource'||verifiedDelivery) && label(c.binding_id) &&
        (target.scope===undefined || (target.projection===c.projection && target.selection===c.selection && target.search_digest===c.search_digest && (!target.projection || verifiedDelivery))) &&
        c.binding_id===target.binding_id && label(c.scope) && (c.uid===null || label(c.uid)) &&
        (target.scope===undefined || (target.scope===c.scope && (target.uid??null)===c.uid)),mismatch)
      return {owner:principal(c),expires_at:c.exp*1000,verifiedDelivery}
    },
    async owner(request) {
      const c=claims(request)
      if (request.params.intent!==undefined) {
        requireThat(c.iss==='openskill' && c.kind==='confirmation',mismatch)
      } else {
        requireThat(c.iss!=='openskill' && c.kind==='binding' && label(c.digest) &&
          c.digest===(request.body as {digest:string}).digest,mismatch)
      }
      return principal(c)
    },
    offerStatus(request,intent) {
      const c=claims(request)
      requireThat(c.iss==='openskill' && c.kind==='offer_status' && label(c.principal_id) &&
        c.digest===digest({intent}),mismatch)
      return {owner:principal(c),principal_id:c.principal_id,expires_at:c.exp*1000}
    },
    async confirmPurchase(request,target) {
      const c=claims(request)
      return c.iss==='openskill' && c.kind==='confirmation' && c.digest===digest(target) &&
        label(c.principal_id) && c.principal_id
    },
    async member(request,target) {
      const c=claims(request)
      requireThat(c.iss!=='openskill' && c.kind==='member_task' && label(c.session) && c.action===target.action,mismatch)
      if(target.action==='submit') {
        if(target.input.capability==='data.manage.v1')requireThat(verified.has(c.iss),mismatch)
        requireThat(c.iss===target.input.app && c.digest===digest(target.input),mismatch)
      } else {
        requireThat(c.digest===digest({task_id:target.task_id}),mismatch)
      }
      const owner=principal(c)
      return {owner,session:digest([owner,c.session]),expires_at:c.exp*1000}
    }
  }
}

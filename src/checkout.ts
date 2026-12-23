import Fastify,{type FastifyReply,type FastifyRequest} from 'fastify'
import {readFileSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {LruMap} from 'toad-cache'
import qrcode from 'qrcode-generator'
import {digest,RequestError,requireThat} from './db.ts'
import {checkoutLogin,checkoutSigner,type Buyer} from './accounts/checkout.ts'
import {authentication,type Trust} from './accounts/tickets.ts'
import type {Settings} from './accounts/authorization.ts'
import type {Owner} from './accounts/identity.ts'
import type {PurchaseTarget} from './datasets/access.ts'
import {validLink} from './commerce/wechat-native.ts'

type Config={accounts:Settings,trust:Trust,checkout:{enabled:boolean,clientId:string,port:number}}
type Link={owner:Owner,target:PurchaseTarget,until:number}
type Session={link:Link,buyer:Buyer,confirmation?:{nonce:string,quote:string}}
type Quote={
  intent:string,revision:string,quote_status:string,expires_at:number,scope:{skill_id:string,database_id:string},
  publisher:string,amount:number,currency:string,units:number|null,duration_ms:number|null,
  order:null|{state:string,native?:{state:string,code_url?:string,expires_at:number}}
}
const random=()=>randomBytes(32).toString('base64url')
const cookieName='__Host-checkout'
const retry='暂时无法确认，请重新查询订单。'
const denied='请使用原报价关联的账号重新打开收银页面。'
const label=(v:unknown):v is string=>typeof v==='string' && v.length<=512 && !!v.trim() && !/[\x00-\x1f]/.test(v)
const escape=(s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
const page=(content:string)=>'<!doctype html><html lang="zh-CN"><meta charset="utf-8">'+
  '<meta name="viewport" content="width=device-width, initial-scale=1"><title>核对数据库订单</title>'+
  '<main><h1>核对数据库订单</h1>'+content+'<p><a href="/checkout/order">重新查询订单</a></p></main></html>'

function setCookie(reply:FastifyReply,key:string){
  reply.header('set-cookie',cookieName+'='+key+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300')
}
function cookie(request:FastifyRequest){
  const matches=(request.headers.cookie??'').split(';').map(v=>v.trim()).filter(v=>v.startsWith(cookieName+'='))
  const key=matches[0]?.slice(cookieName.length+1)
  requireThat(matches.length===1 && /^[A-Za-z0-9_-]{43}$/.test(key),denied,401)
  return key
}

function targetOf(body:unknown):PurchaseTarget {
  requireThat(body && typeof body==='object' && !Array.isArray(body),denied,400)
  const {binding_id,action,scope,uid,intent,revision}=body as Record<string,unknown>
  requireThat(Object.keys(body).every(k=>['binding_id','action','scope','uid','intent','revision'].includes(k)) &&
    label(binding_id) && action==='read' && label(scope) && (uid===undefined || label(uid)) &&
    label(intent) && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(intent) && label(revision),denied,400)
  return {binding_id,action,scope,...(uid===undefined?{}:{uid}),intent,revision}
}

function summary(q:Quote){
  requireThat(label(q.publisher) && label(q.scope?.skill_id) && label(q.scope.database_id) &&
    q.currency==='CNY' && Number.isSafeInteger(q.amount) && q.amount>0,retry,503)
  const terms:string[]=[]
  if(q.units!==null){
    requireThat(Number.isSafeInteger(q.units) && q.units>0,retry,503)
    terms.push(q.units+' 次')
  }
  if(q.duration_ms!==null){
    requireThat(Number.isSafeInteger(q.duration_ms) && q.duration_ms>0,retry,503)
    terms.push('有效时长 '+q.duration_ms/86400000+' 天')
  }
  requireThat(terms.length,retry,503)
  return '<p>发布者 '+escape(q.publisher)+'</p><p>技能 '+escape(q.scope.skill_id)+'</p><p>数据库 '+
    escape(q.scope.database_id)+'</p><p>'+terms.join('，')+'</p><p>金额 ¥'+(q.amount/100).toFixed(2)+'</p>'
}

function orderView(order:NonNullable<Quote['order']>,now:number){
  if(order.state!=='pending')return order.state==='paid'?'<p>订单已支付。</p>':'<p>订单已结束，请返回原应用核对。</p>'
  const charge=order.native
  if(!charge || !Number.isSafeInteger(charge.expires_at) || charge.expires_at<=now)
    return '<p>请返回原应用重新查询付款状态。</p>'
  if(charge.state==='queued' || charge.state==='creating')return '<p>付款码正在生成，请稍后重新查询。</p>'
  if(charge.state!=='checking' || !validLink(charge.code_url))return '<p>正在核对支付状态，请稍后重新查询。</p>'
  const qr=qrcode(0,'M')
  qr.addData(charge.code_url)
  qr.make()
  return '<p>请用微信扫码并核对收款方与金额。</p><img alt="微信付款码" src="'+qr.createDataURL(4)+'">'
}

// 独立进程只持有短期收银状态，报价、订单和支付凭据的判定由原服务完成。
export function buildCheckout(config:Config,secret:string,pem:string,clock=Date.now,send:typeof fetch=fetch){
  const {accounts,checkout,trust}=config
  requireThat(checkout?.enabled===true,'请先配置独立收银服务')
  const {audience}=accounts
  const auth=authentication(trust,clock)
  const login=checkoutLogin(accounts,checkout.clientId,secret,clock,send)
  const signer=checkoutSigner(trust,pem,clock)
  const links=new LruMap<Link>(2048,60000)
  const pending=new LruMap<{link:Link,flow:ReturnType<typeof login.begin>}>(2048,300000)
  const sessions=new LruMap<Session>(2048,300000)
  const app=Fastify({logger:false,bodyLimit:8192})
  app.addContentTypeParser('application/x-www-form-urlencoded',{parseAs:'string'},(_req,body,done)=>done(null,body))
  app.addHook('onRequest',async(_request,reply)=>{
    reply.headers({'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff',
      'content-security-policy':"default-src 'none'; img-src data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"})
  })
  app.setErrorHandler((error,request,reply)=>{
    const status=error instanceof RequestError?error.statusCode:
      error instanceof Error && 'statusCode' in error && (error.statusCode===400 || error.statusCode===415)?400:503
    const reason=status===409?'原报价已变化，请重新查询。':status===503?retry:denied
    reply.code(status)
    if(request.routeOptions.url==='/checkout/links')return reply.send({message:reason})
    return reply.type('text/html; charset=utf-8').send(page('<p>'+reason+'</p>'))
  })
  app.post('/checkout/links',async request=>{
    const target=targetOf(request.body)
    const {binding_id,scope,uid}=target
    const {owner,expires_at}=await auth.resource!({headers:request.headers,params:{},query:{},body:target},
      {binding_id,scope,uid,action:'read'})
    const key=random()
    links.set(key,{owner,target,until:Math.min(expires_at,clock()+60000)})
    return {checkout_url:audience+'/checkout/open/'+key}
  })
  app.get<{Params:{key:string}}>('/checkout/open/:key',async(request,reply)=>{
    const {key}=request.params
    const link=links.get(key)
    requireThat(link && link.until>clock(),denied,401)
    links.delete(key)
    const id=random(),flow=login.begin()
    pending.set(id,{link,flow})
    setCookie(reply,id)
    return reply.redirect(flow.url,303)
  })
  app.get<{Querystring:Record<string,unknown>}>('/checkout/callback',async(request,reply)=>{
    const key=cookie(request),state=pending.get(key)
    requireThat(state,denied,401)
    pending.delete(key)
    const buyer=await state.flow.complete(request.query)
    const id=random()
    sessions.set(id,{link:state.link,buyer})
    setCookie(reply,id)
    return reply.redirect('/checkout/order',303)
  })
  function current(request:FastifyRequest){
    const key=cookie(request),session=sessions.get(key)
    requireThat(session && session.buyer.expires>clock(),denied,401)
    return session
  }
  async function post(intent:string,action:'status'|'confirm',authorization:string,body:object){
    const response=await send(audience+'/v1/database-offers/'+intent+'/'+action,{
      method:'POST',headers:{authorization,'content-type':'application/json'},body:JSON.stringify(body),
      redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(5000)})
    if(!response.ok){
      const status=response.status
      throw new RequestError(denied,status===404?403:[400,401,403,409].includes(status)?status:503)
    }
    return response.json()
  }
  async function status({link:{target,owner},buyer}:Session){
    const {intent}=target
    const q=await post(intent,'status',await signer.status(buyer,owner,intent),{}) as Quote
    requireThat(q?.intent===intent && q.revision===target.revision && Number.isSafeInteger(q.expires_at),denied,409)
    return q
  }
  function available(q:Quote){
    return q.order===null && q.quote_status==='current' && q.expires_at>clock()
  }
  app.get('/checkout/order',async(request,reply)=>{
    const session=current(request)
    session.confirmation=undefined
    const q=await status(session)
    let content=summary(q)
    if(q.order)content+=orderView(q.order,clock())
    else if(available(q)){
      const nonce=random()
      session.confirmation={nonce,quote:digest(q)}
      content+='<form method="post" action="/checkout/confirm"><input type="hidden" name="nonce" value="'+nonce+
        '"><button type="submit">确认并获取微信付款码</button></form>'
    }else content+='<p>原报价已过期或发生变化，请返回原应用重新获取。</p>'
    return reply.type('text/html; charset=utf-8').send(page(content))
  })
  app.post('/checkout/confirm',async(request,reply)=>{
    const session=current(request)
    const confirmation=session.confirmation
    requireThat(request.headers.origin===audience && confirmation &&
      request.headers['content-type']?.split(';')[0].trim().toLowerCase()==='application/x-www-form-urlencoded' &&
      request.body==='nonce='+confirmation.nonce,denied)
    // 在首次异步等待前消费本页确认，失败后只允许重新查询并核对。
    session.confirmation=undefined
    const q=await status(session)
    requireThat(available(q) && digest(q)===confirmation.quote,denied,409)
    const {owner,target}=session.link
    const purchase={...target,payment_method:'wechat_native' as const}
    const {intent,...body}=purchase
    await post(intent,'confirm',await signer.confirm(session.buyer,owner,purchase),body)
    return reply.redirect('/checkout/order',303)
  })
  app.addHook('onClose',async()=>{links.clear();pending.clear();sessions.clear()})
  return app
}

if(import.meta.main){
  try{
    const config:Config=JSON.parse(readFileSync(new URL('../application.json',import.meta.url),'utf8'))
    const {port}=config.checkout
    requireThat(Number.isSafeInteger(port) && port>0 && port<65536,'请核对收银端口')
    const app=buildCheckout(config,process.env.OPENSKILL_CHECKOUT_SECRET??'',process.env.OPENSKILL_CHECKOUT_PRIVATE_KEY??'')
    await app.listen({host:'127.0.0.1',port})
  }catch{
    console.error('独立收银服务启动失败，请核对启用开关、监听端口及专用客户端配置')
    process.exitCode=1
  }
}

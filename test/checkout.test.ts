import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createHash,generateKeyPairSync} from 'node:crypto'
import {provider,identity,authenticate} from '../src/accounts/authorization.ts'
import {authentication} from '../src/accounts/tickets.ts'
import {checkoutLogin,checkoutSigner} from '../src/accounts/checkout.ts'

const start=1700000000000
const issuer='https://accounts.example.org/realms/openskill',audience='https://api.example.org'
const config={issuer,audience,clientId:'api',agentClients:['skillplus'],reviewClient:'review',mfa:'2'}
const client='checkout'
const token='temporary-access-token'
const claims={active:true,token_type:'Bearer',iss:issuer,sub:'platform-user',aud:audience,client_id:client,
  scope:'checkout:confirm',iat:start/1000,exp:start/1000+600,auth_time:start/1000,acr:'2'}

test('收银使用独立机密客户端、固定回调、S256 和在线校验，不接受重复或其他签发方回跳',async()=>{
  let now=start,exchanges=0,checks=0
  let challenge=''
  let response:unknown=claims
  const send:typeof fetch=async(url,options)=>{
    const body=options?.body as URLSearchParams
    assert.equal(options?.method,'POST')
    assert.equal(options?.redirect,'error')
    assert.equal(options?.cache,'no-store')
    assert.equal((options?.headers as Record<string,string>).authorization,'Basic '+Buffer.from('checkout:secret').toString('base64'))
    if(url===issuer+'/protocol/openid-connect/token'){
      exchanges++
      assert.equal(body.get('grant_type'),'authorization_code')
      assert.equal(body.get('code'),'temporary-code')
      assert.equal(body.get('redirect_uri'),audience+'/checkout/callback')
      assert.equal(createHash('sha256').update(body.get('code_verifier')!).digest('base64url'),challenge)
      return Response.json({token_type:'Bearer',access_token:token,refresh_token:'do-not-retain'})
    }
    checks++
    assert.equal(url,issuer+'/protocol/openid-connect/token/introspect')
    assert.equal(body.get('token'),token)
    return Response.json(response)
  }
  for(const name of ['api','skillplus','review',''])assert.throws(()=>checkoutLogin(config,name,'secret',()=>now,send))
  const login=checkoutLogin(config,client,'secret',()=>now,send)
  const begin=login.begin()
  const redirect=new URL(begin.url)
  assert.equal(redirect.origin+redirect.pathname,issuer+'/protocol/openid-connect/auth')
  assert.equal(redirect.searchParams.get('client_id'),client)
  assert.equal(redirect.searchParams.get('scope'),'checkout:confirm')
  assert.equal(redirect.searchParams.get('code_challenge_method'),'S256')
  assert.equal(redirect.searchParams.get('redirect_uri'),audience+'/checkout/callback')
  assert.equal(redirect.searchParams.get('prompt'),'login')
  assert.equal(redirect.searchParams.get('max_age'),'0')
  assert.equal(redirect.searchParams.get('acr_values'),'2')
  challenge=redirect.searchParams.get('code_challenge')!
  const reply={iss:issuer,code:'temporary-code',state:redirect.searchParams.get('state')!}
  assert.ok(challenge && reply.state)
  assert.doesNotMatch(begin.url,/temporary-access-token|secret/)
  for(const patch of [{iss:'elsewhere'},{state:'other'},{state:[reply.state]},{code:['code']},{error:'denied'}])
    await assert.rejects(begin.complete({...reply,...patch}))
  assert.equal(exchanges,0)
  const [first,second]=await Promise.allSettled([begin.complete(reply),begin.complete(reply)])
  assert.equal(second.status,'rejected')
  if(first.status!=='fulfilled')throw first.reason
  const session=first.value
  const principal=identity(issuer,'platform-user')
  assert.equal(exchanges,1)
  assert.equal(checks,1)
  assert.equal(session.id,principal)
  assert.equal(session.expires,start+300000)
  assert.doesNotMatch(JSON.stringify(session),/temporary|refresh|retain|secret|platform-user/)
  await session.verify()
  assert.equal(checks,2)
  for(const patch of [{sub:'other'},{acr:'1'},{client_id:'skillplus'},{client_id:'review'},{scope:'library:read'},
    {active:false},{auth_time:start/1000-300},{auth_time:start/1000+1},{iss:audience},{aud:issuer},{cnf:{}},{exp:start/1000+901}]){
    response={...claims,...patch}
    await assert.rejects(session.verify())
  }
  response=claims
  const ordinary=provider(config,'secret',async()=>Response.json(response))
  await assert.rejects(authenticate('Bearer '+token,ordinary,()=>now))
  const expired=login.begin()
  now+=300000
  await assert.rejects(session.verify())
  await assert.rejects(expired.complete({...reply,state:new URL(expired.url).searchParams.get('state')}))
  assert.equal(exchanges,1)
})

test('本人票据只签当前账号和原目标，撤销、过期和签名密钥错配均拒绝',async()=>{
  const key=()=>generateKeyPairSync('ed25519')
  const pair=key(),app=key()
  const pub=(k:typeof pair)=>k.publicKey.export({type:'spki',format:'pem'}).toString()
  const pem=(k:typeof pair)=>k.privateKey.export({type:'pkcs8',format:'pem'}).toString()
  const trust={issuers:{web:pub(app)},confirmationKey:pub(pair)}
  let now=start,active=true
  const auth=authentication(trust,()=>now)
  const login=checkoutLogin(config,client,'secret',()=>now,async url=>{
    if(String(url).endsWith('/token'))return Response.json({access_token:token,token_type:'Bearer'})
    return Response.json({...claims,sub:'me',active,exp:start/1000+2})
  }).begin()
  const actor=await login.complete({state:new URL(login.url).searchParams.get('state'),iss:issuer,code:'test'})
  assert.throws(()=>checkoutSigner(trust,pem(app),()=>now))
  assert.throws(()=>checkoutSigner({...trust,confirmationKey:pub(app)},pem(app),()=>now))
  const signer=checkoutSigner(trust,pem(pair),()=>now)
  const owner={host:'web',subject:'u',owner_version:1}
  const intent='original'
  const target={intent,binding_id:'mine',action:'read',scope:'chapter',revision:'r1',payment_method:'wechat_native' as const}
  const request=(authorization:string)=>({params:{intent},query:{},body:{},headers:{authorization}})
  for(const mixed of [{...actor,id:identity(issuer,'other')},{...actor,expires:actor.expires+300000},
    {...actor,async verify(){return {id:actor.id,expires:actor.expires}}}]){
    await assert.rejects(signer.status(mixed,owner,intent))
    await assert.rejects(signer.confirm(mixed,owner,target))
  }
  assert.ok(Object.isFrozen(actor))
  const read=request(await signer.status(actor,owner,intent))
  assert.deepEqual(auth.offerStatus!(read,intent),{owner,principal_id:actor.id,expires_at:start+2000})
  assert.equal(await auth.confirmPurchase!(read,target,owner),false)
  const pay=request(await signer.confirm(actor,owner,target))
  assert.throws(()=>auth.offerStatus!(pay,intent))
  assert.deepEqual(await auth.owner(pay),owner)
  assert.equal(await auth.confirmPurchase!(pay,target,owner),actor.id)
  assert.equal(await auth.confirmPurchase!(pay,{...target,revision:'r2'},owner),false)
  assert.equal(await auth.confirmPurchase!(pay,{...target,payment_method:undefined},owner),false)
  active=false
  await assert.rejects(signer.confirm(actor,owner,target))
  await assert.rejects(signer.status(actor,owner,intent))
  active=true
  now+=2000
  assert.throws(()=>auth.offerStatus!(read,intent))
  await assert.rejects(signer.confirm(actor,owner,target))
})

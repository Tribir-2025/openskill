import {test} from 'node:test'
import assert from 'node:assert/strict'
import {configureLogin} from '../src/accounts/broker.ts'

const site={issuer:'https://id.example/identity/realms/demo',broker:{
  issuer:'https://app.example/oidc',alias:'app',clientId:'sample',displayName:'应用账号登录'}}
const approval={admin_token:'sample-token',client_secret:'x'.repeat(36)}
function realm(){
  const profile={attributes:['username','email','firstName','lastName'].map(name=>({name,
    ...(name==='username'?{}:{required:{roles:['user']}}),validations:{length:{max:128}}}))}
  const config={realm:'demo',registrationEmailAsUsername:true,loginWithEmailAllowed:true,
    verifyEmail:true,duplicateEmailsAllowed:false,registrationAllowed:true,browserFlow:'original'}
  const flows:any[]=[],steps:any[]=[],providers:any[]=[],mappers:any[]=[],writes:string[]=[]
  const call:typeof fetch=async (address,options={})=>{
    const prefix='https://id.example/identity/admin/realms/demo'
    assert.ok(String(address).startsWith(prefix))
    assert.equal(options.redirect,'error')
    assert.equal(new Headers(options.headers).get('authorization'),'Bearer '+approval.admin_token)
    const path=String(address).slice(prefix.length)
    const method=options.method??'GET'
    const body=options.body?JSON.parse(String(options.body)):null
    if(method==='GET'){
      if(!path)return Response.json(config)
      if(path==='/users/profile')return Response.json(profile)
      if(path==='/authentication/flows')return Response.json(flows)
      if(path.endsWith('/executions'))return Response.json(steps)
      if(path==='/identity-provider/instances')return Response.json(providers)
      if(path.endsWith('/mappers'))return Response.json(mappers)
      if(path.endsWith('/app'))return Response.json(providers[0])
    }
    writes.push(method+' '+path)
    if(!path)Object.assign(config,body)
    else if(path==='/users/profile')Object.assign(profile,body)
    else if(path==='/authentication/flows')flows.push(body)
    else if(path.endsWith('/execution'))steps.push({id:'one',providerId:body.provider,requirement:'DISABLED'})
    else if(path.endsWith('/executions'))Object.assign(steps[0],body)
    else if(path==='/identity-provider/instances')providers.push(body)
    else if(path.endsWith('/mappers'))mappers.push(body)
    else if(path.endsWith('/app'))Object.assign(providers[0],body)
    else throw Error('未知请求')
    return new Response(null,{status:204})
  }
  return {call,writes,config,profile,flows,steps,providers,mappers}
}

test('先预览再确认，保留邮箱登录和原多因素流程，授权只取独立主体且重复运行无副作用',async()=>{
  const r=realm()
  const plan=await configureLogin(site,approval,r.call)
  assert.equal(plan.ready,false)
  assert.equal(plan.changeProfile,true)
  assert.equal(plan.callback,site.issuer+'/broker/app/endpoint')
  assert.equal(r.writes.length,0)
  assert.ok(!JSON.stringify(plan).includes(approval.admin_token) && !JSON.stringify(plan).includes(approval.client_secret))
  await assert.rejects(configureLogin(site,{...approval,apply:'wrong'},r.call))
  await assert.rejects(configureLogin(site,{...approval,client_secret:'~'.repeat(32),apply:plan.digest},r.call))
  assert.equal(r.writes.length,0)
  const result=await configureLogin(site,{...approval,apply:plan.digest},r.call)
  assert.equal(result.ready,true)
  assert.equal(r.config.registrationEmailAsUsername,false)
  assert.ok(r.config.loginWithEmailAllowed && r.config.registrationAllowed && r.config.verifyEmail)
  assert.equal(r.config.browserFlow,'original')
  for(const attr of r.profile.attributes){
    assert.equal(attr.required,undefined)
    assert.equal(attr.validations.length.max,128)
  }
  assert.deepEqual(r.steps.map(s=>[s.providerId,s.requirement]),[['idp-create-user-if-unique','REQUIRED']])
  const idp=r.providers[0]
  assert.ok(idp.enabled && !idp.trustEmail && !idp.storeToken)
  assert.equal(idp.config.clientSecret,approval.client_secret)
  assert.equal(idp.config.defaultScope,'openid')
  assert.equal(idp.config.validateSignature,'true')
  assert.equal(idp.config.pkceEnabled,'true')
  assert.equal(idp.config.pkceMethod,'S256')
  assert.equal(idp.config.disableUserInfo,'true')
  assert.equal(idp.config.clientAuthMethod,'client_secret_basic')
  assert.equal(r.mappers[0].config.template,'${ALIAS}.${CLAIM.sub}')
  assert.equal(r.mappers[0].config.target,'LOCAL')
  const count=r.writes.length
  assert.ok((await configureLogin(site,approval,r.call)).ready)
  assert.equal(r.writes.length,count)
})

test('不接受不安全地址、同名陌生配置、可重复邮箱或过时确认，不向其他来源转发凭据',async()=>{
  const r=realm()
  for(const issuer of ['http://id.example/realms/demo','https://id.example/realms/master',
    'https://id.example/realms/demo?a','https://test@id.example/realms/demo']){
    await assert.rejects(configureLogin({...site,issuer},approval,async()=>{throw Error('不应请求')}),/签发|身份|配置/)
  }
  for(const alias of ['..','a/b','a?','']){
    await assert.rejects(configureLogin({...site,broker:{...site.broker,alias}},approval,r.call))
  }
  const plan=await configureLogin(site,approval,r.call)
  r.config.registrationEmailAsUsername=false
  await assert.rejects(configureLogin(site,{...approval,apply:plan.digest},r.call))
  r.config.duplicateEmailsAllowed=true
  await assert.rejects(configureLogin(site,approval,r.call))
  r.config.duplicateEmailsAllowed=false
  r.providers.push({alias:'app',providerId:'oidc',config:{issuer:'https://other.example'}})
  await assert.rejects(configureLogin(site,approval,r.call))
  assert.equal(r.writes.length,0)
})

test('配置中断后仅继续已核对的停用入口，重试不重复创建流程和映射',async()=>{
  const r=realm()
  const first=await configureLogin(site,approval,r.call)
  const failOnce:typeof fetch=async (address,opts)=>String(address).endsWith('/users/profile') && opts?.method==='PUT'?
    new Response('failed',{status:503}) : r.call(address,opts)
  await assert.rejects(configureLogin(site,{...approval,apply:first.digest},failOnce))
  assert.equal(r.providers[0].enabled,false)
  const next=await configureLogin(site,approval,r.call)
  assert.notEqual(next.digest,first.digest)
  assert.equal(next.ready,false)
  await assert.rejects(configureLogin(site,{...approval,apply:first.digest},r.call))
  assert.ok((await configureLogin(site,{...approval,apply:next.digest},r.call)).ready)
  assert.deepEqual([r.flows.length,r.steps.length,r.providers.length,r.mappers.length],[1,1,1,1])
  r.providers[0].enabled=false
  const rotation=await configureLogin(site,approval,r.call)
  const replacement='r'.repeat(40)
  assert.ok((await configureLogin(site,{...approval,client_secret:replacement,apply:rotation.digest},r.call)).ready)
  assert.equal(r.providers[0].config.clientSecret,replacement)
})

test('部署配置缺失、身份服务异常、资料约束不明确时中止，不暴露身份服务响应',async()=>{
  const r=realm()
  await assert.rejects(configureLogin(site,{...approval,admin_token:''},r.call))
  await assert.rejects(configureLogin(site,approval,async()=>new Response('private-message',{status:403})),e=>!String(e).includes('private-message'))
  Object.assign(r.profile.attributes[1],{required:{scopes:['profile']}})
  await assert.rejects(configureLogin(site,approval,r.call))
  assert.equal(r.writes.length,0)
})

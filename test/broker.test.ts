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
  const consoleClient={clientId:'account-console',id:'account-id',enabled:true,publicClient:true,
    protocol:'openid-connect',fullScopeAllowed:false,standardFlowEnabled:true,rootUrl:'${authBaseUrl}',
    redirectUris:['/realms/demo/account/*'],webOrigins:[] as string[]}
  const effective:any[]=['oidc-audience-resolve-mapper','oidc-sub-mapper','oidc-usermodel-client-role-mapper']
    .map((protocolMapper,i)=>({id:'mapping-'+i,protocol:'openid-connect',protocolMapper,
      containerId:'scope-'+i,containerType:'client-scope',config:{'access.token.claim':'true',
        ...(i===2?{multivalued:'true','jsonType.label':'String','claim.name':'resource_access.${client_id}.roles'}:{})}}))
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
      if(path==='/clients?clientId=account-console')return Response.json([consoleClient])
      if(path==='/clients/account-id/evaluate-scopes/protocol-mappers')return Response.json(
        effective.map(({id,containerId,containerType,protocolMapper})=>({mapperId:id,containerId,containerType,protocolMapper})))
      if(path.includes('/protocol-mappers/models/')){
        const mapper=effective.find(m=>path===(m.containerType==='client'?'/clients/':'/client-scopes/')+
          m.containerId+'/protocol-mappers/models/'+m.id)
        return mapper?Response.json(mapper):new Response(null,{status:404})
      }
      if(path==='/users/profile')return Response.json(profile)
      if(path==='/authentication/flows')return Response.json(flows)
      if(path.endsWith('/executions'))return Response.json(steps)
      if(path==='/identity-provider/instances')return Response.json(providers)
      if(path.endsWith('/mappers'))return Response.json(mappers)
      if(path.endsWith('/app'))return Response.json(providers[0])
    }
    writes.push(method+' '+path)
    if(!path)Object.assign(config,body)
    else if(path==='/clients/account-id/protocol-mappers/models')effective.push({
      ...body,id:'added-'+effective.length,containerType:'client',containerId:'account-id'})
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
  return {call,writes,config,profile,flows,steps,providers,mappers,consoleClient,effective}
}

test('先预览再确认，保留邮箱登录和原多因素流程，授权只取独立主体且重复运行无副作用',async()=>{
  const r=realm()
  const plan=await configureLogin(site,approval,r.call)
  assert.equal(plan.ready,false)
  assert.equal(plan.changeProfile,true)
  assert.deepEqual(plan.accountMappers,[])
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

test('精简身份域缺少个人设置所需的主体与角色，预览后只补账号客户端，不赋予用户新权限',async()=>{
  const r=realm()
  r.effective.splice(1)
  const plan=await configureLogin(site,approval,r.call)
  assert.deepEqual(plan.accountMappers,['sub','account client roles'])
  assert.equal(r.writes.length,0)
  const updated=await configureLogin(site,{...approval,apply:plan.digest},r.call)
  assert.equal(updated.ready,true)
  assert.deepEqual(updated.accountMappers,[])
  const roles=r.effective[2].config
  assert.equal(roles['usermodel.clientRoleMapping.clientId'],'account')
  assert.equal(roles['claim.name'],'resource_access.account.roles')
  assert.equal(roles['access.token.claim'],'true')
  assert.equal(roles['id.token.claim'],'false')
  assert.equal(roles['userinfo.token.claim'],'false')
  assert.deepEqual(r.writes.filter(v=>v.includes('/clients')||v.includes('/roles')||v.includes('/users/role')),
    Array(2).fill('POST /clients/account-id/protocol-mappers/models'))
  const existing=r.writes.length
  r.effective.pop()
  const repair=await configureLogin(site,approval,r.call)
  assert.equal(repair.ready,false)
  assert.deepEqual(repair.accountMappers,['account client roles'])
  assert.ok((await configureLogin(site,{admin_token:approval.admin_token,apply:repair.digest},r.call)).ready)
  assert.deepEqual(r.writes.slice(existing),['POST /clients/account-id/protocol-mappers/models'])
})

test('控制台回调、来源、有效映射或授权范围变化，旧确认不得写入',async()=>{
  const r=realm()
  const plan=await configureLogin(site,approval,r.call)
  r.effective.splice(1)
  await assert.rejects(configureLogin(site,{...approval,apply:plan.digest},r.call))
  for(const patch of [{fullScopeAllowed:true},{redirectUris:['https://other.example/*']},
    {webOrigins:['*']},{id:'../another'},{publicClient:false},{enabled:false},{rootUrl:'https://other.example'}]){
    const original={...r.consoleClient}
    Object.assign(r.consoleClient,patch)
    await assert.rejects(configureLogin(site,approval,r.call))
    Object.assign(r.consoleClient,original)
  }
  r.effective.splice(0)
  await assert.rejects(configureLogin(site,approval,r.call))
  assert.equal(r.writes.length,0)
})

test('按来源核验实际访问令牌，不把同类型的无效映射认作可用配置',async()=>{
  for(const [idx,patch] of [
    [0,{'access.token.claim':'false'}],[1,{'access.token.claim':'false'}],
    [2,{'usermodel.clientRoleMapping.clientId':'other'}],[2,{'claim.name':'other'}],
    [2,{'claim.name':'resource_access.account.roles'}],[2,{multivalued:'false'}]
  ] as const){
    const r=realm()
    Object.assign(r.effective[idx].config,patch)
    await assert.rejects(configureLogin(site,approval,r.call))
    assert.equal(r.writes.length,0)
  }
  const r=realm()
  const first=await configureLogin(site,approval,r.call)
  r.effective[2].config['introspection.token.claim']='true'
  await assert.rejects(configureLogin(site,{...approval,apply:first.digest},r.call))
  r.effective[2].containerId='../unrelated'
  await assert.rejects(configureLogin(site,approval,r.call))
  assert.equal(r.writes.length,0)
})

test('补第二个映射中断后重新预览，只补缺失的一项，已有入口和密钥保留',async()=>{
  const r=realm()
  const plan=await configureLogin(site,approval,r.call)
  await configureLogin(site,{...approval,apply:plan.digest},r.call)
  r.effective.splice(1)
  r.writes.length=0
  const previous=structuredClone(r.providers)
  const first=await configureLogin(site,approval,r.call)
  const interrupt:typeof fetch=(url,opts)=>opts?.method==='POST'&&String(opts.body).includes('account client roles')?
    Promise.resolve(new Response(null,{status:503})):r.call(url,opts)
  await assert.rejects(configureLogin(site,{...approval,apply:first.digest},interrupt))
  assert.equal(r.writes.length,1)
  await assert.rejects(configureLogin(site,{...approval,apply:first.digest},r.call))
  const resumed=await configureLogin(site,approval,r.call)
  assert.deepEqual(resumed.accountMappers,['account client roles'])
  assert.ok((await configureLogin(site,{...approval,apply:resumed.digest},r.call)).ready)
  assert.deepEqual(r.providers,previous)
  assert.equal(r.writes.length,2)
})

test('管理端口不对外开放时只在显式指定的本机模式连接，用户回调仍使用公开签发方',async t=>{
  t.mock.property(process,'env',{})
  const r=realm()
  const discovery='http://127.0.0.1:8080/identity/realms/demo/.well-known/openid-configuration'
  let issuer=site.issuer,probes=0,requests=0
  const local:typeof fetch=async (url,options={})=>{
    const target=String(url)
    assert.equal(options.redirect,'error')
    assert.equal(options.credentials,'omit')
    if(target===discovery){
      assert.equal(new Headers(options.headers).has('authorization'),false)
      assert.ok(!options.body)
      probes++
      return Response.json({issuer})
    }
    assert.ok(target.startsWith('http://127.0.0.1:8080/identity/admin/realms/demo'))
    requests++
    return r.call(target.replace('http://127.0.0.1:8080','https://id.example'),options)
  }
  const original=await configureLogin(site,approval,r.call)
  issuer='https://other.example/realms/demo'
  await assert.rejects(configureLogin(site,approval,local,true))
  assert.equal(requests,0)
  issuer=site.issuer
  const plan=await configureLogin(site,approval,local,true)
  assert.equal(plan.callback,original.callback)
  assert.notEqual(plan.digest,original.digest)
  await assert.rejects(configureLogin(site,{...approval,apply:original.digest},local,true))
  assert.equal(r.writes.length,0)
  const result=await configureLogin(site,{...approval,apply:plan.digest},local,true)
  assert.ok(result.ready && probes===5 && requests>0)
  assert.equal(result.callback,site.issuer+'/broker/app/endpoint')
  assert.equal(r.providers[0].config.issuer,site.broker.issuer)
})

test('本机管理模式拒绝进程代理设置，不发送身份请求或管理凭据',async t=>{
  t.mock.property(process,'env',{})
  async function deniedBeforeDiscovery(){
    let sent=false
    await assert.rejects(configureLogin(site,approval,async()=>{sent=true;throw Error()},true),/代理/)
    assert.equal(sent,false)
  }
  for(const name of ['HTTP_PROXY','http_proxy','HTTPS_PROXY','ALL_PROXY','NODE_USE_ENV_PROXY']){
    process.env[name]=name==='NODE_USE_ENV_PROXY'?'1':'http://proxy.invalid'
    await deniedBeforeDiscovery()
    delete process.env[name]
  }
  process.env.NODE_OPTIONS='--use-env-proxy'
  await deniedBeforeDiscovery()
  delete process.env.NODE_OPTIONS
  t.mock.property(process,'execArgv',['--use-env-proxy'])
  await deniedBeforeDiscovery()
})

test('部署配置缺失、身份服务异常、资料约束不明确时中止，不暴露身份服务响应',async()=>{
  const r=realm()
  await assert.rejects(configureLogin(site,{...approval,admin_token:''},r.call))
  await assert.rejects(configureLogin(site,approval,async()=>new Response('private-message',{status:403})),e=>!String(e).includes('private-message'))
  Object.assign(r.profile.attributes[1],{required:{scopes:['profile']}})
  await assert.rejects(configureLogin(site,approval,r.call))
  assert.equal(r.writes.length,0)
})

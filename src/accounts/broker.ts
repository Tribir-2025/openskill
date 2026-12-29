// 部署控制台专用。仅连接当前实例预先配置的身份服务，运行进程不具备管理权限。
import {readFileSync} from 'node:fs'
import {digest,requireThat} from '../db.ts'

type Site={issuer:string,broker:{issuer:string,alias:string,clientId:string,displayName:string}}
type Input={admin_token:string,client_secret?:string,apply?:string}
type Row=Record<string,any>
const invalid='请先核对身份服务、回调和应用配置'
const conflict='已有登录配置与预期不同，请核对原有流程和资料要求'
const slug=(v:string)=>typeof v==='string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(v)
function address(v:string){
  requireThat(typeof v==='string' && /^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?(?:\/[a-zA-Z0-9._~-]+)*$/.test(v) &&
    URL.canParse(v) && new URL(v).href.replace(/\/$/,'')===v,invalid)
  return new URL(v)
}

function optionalProfile(profile:Row) {
  const next=structuredClone(profile)
  for(const name of ['email','firstName','lastName']){
    const attr=next.attributes.find((item:Row)=>item.name===name)
    requireThat(attr,conflict)
    const rule=attr.required
    if(rule===undefined)continue
    requireThat(Object.keys(rule).length===1 && Array.isArray(rule.roles) && rule.roles.length &&
      rule.roles.every((role:string)=>role==='user'||role==='admin'),conflict)
    if(rule.roles.includes('admin'))rule.roles=['admin']
    else delete attr.required
  }
  return next
}

const matching=(row:Row,expected:Row)=>Object.entries(expected).every(([k,v])=>row?.[k]===v)

async function accountSettings(call:(path:string)=>Promise<Row|undefined>,realm:string){
  // 精简身份域可能没有默认的 basic 和 roles。仅向本人设置页传递已拥有的账号权限。
  const consoles=await call('/clients?clientId=account-console'),consoleClient=consoles?.[0]
  requireThat(Array.isArray(consoles) && consoles.length===1 && slug(consoleClient?.id) &&
    matching(consoleClient,{clientId:'account-console',enabled:true,protocol:'openid-connect',publicClient:true,
      fullScopeAllowed:false,standardFlowEnabled:true,rootUrl:'${authBaseUrl}'}) &&
    Array.isArray(consoleClient.webOrigins) && !consoleClient.webOrigins.length &&
    Array.isArray(consoleClient.redirectUris) && consoleClient.redirectUris.length===1 &&
    consoleClient.redirectUris[0]==='/realms/'+realm+'/account/*',conflict)
  const consolePath='/clients/'+consoleClient.id
  const effective=await call(consolePath+'/evaluate-scopes/protocol-mappers')
  requireThat(Array.isArray(effective) && effective.every(m=>typeof m?.protocolMapper==='string'),conflict)
  // 实际映射可能继承自公共作用域，同类型也可能只传递其他客户端的角色。
  const audience='oidc-audience-resolve-mapper',roles='oidc-usermodel-client-role-mapper'
  const refs=effective.filter(m=>[audience,roles,'oidc-sub-mapper'].includes(m.protocolMapper))
  requireThat(refs.some(m=>m.protocolMapper===audience),conflict)
  const proofs:string[]=[]
  for(const {mapperId,protocolMapper,containerId,containerType} of refs){
    requireThat(slug(mapperId) && slug(containerId) && (containerType==='client-scope' ||
      (containerType==='client' && containerId===consoleClient.id)),conflict)
    const source=containerType==='client'?consolePath:'/client-scopes/'+containerId
    const mapper=await call(source+'/protocol-mappers/models/'+mapperId),cfg=mapper?.config
    requireThat(matching(mapper,{id:mapperId,protocol:'openid-connect',protocolMapper}) &&
      cfg?.['access.token.claim']==='true',conflict)
    if(protocolMapper===roles){
      const client=cfg['usermodel.clientRoleMapping.clientId'],claim=cfg['claim.name']
      requireThat(cfg.multivalued==='true' && cfg['jsonType.label']==='String' &&
        !cfg['usermodel.clientRoleMapping.rolePrefix'] && (!client || client==='account') &&
        (claim==='resource_access.${client_id}.roles' || (client==='account' && claim==='resource_access.account.roles')),conflict)
    }
    proofs.push(digest({source,mapperId,protocolMapper,cfg}))
  }
  const additions=[
    {name:'sub',protocolMapper:'oidc-sub-mapper',config:{'access.token.claim':'true','introspection.token.claim':'true'}},
    {name:'account client roles',protocolMapper:'oidc-usermodel-client-role-mapper',
      config:{'usermodel.clientRoleMapping.clientId':'account',multivalued:'true','access.token.claim':'true',
        'claim.name':'resource_access.account.roles','jsonType.label':'String','id.token.claim':'false',
        'userinfo.token.claim':'false','introspection.token.claim':'false'}}
  ].filter(m=>!refs.some(ref=>ref.protocolMapper===m.protocolMapper))
  return {consolePath,additions,proofs:proofs.sort()}
}

export async function configureLogin(site:Site,input:Input,send:typeof fetch=fetch,localAdmin=false){
  const service=address(site.issuer),b=site.broker
  const realm=/^(.*)\/realms\/([^/]+)$/.exec(service.pathname)
  requireThat(realm && slug(realm[2]) && realm[2]!=='master' && b && slug(b.alias) && slug(b.clientId) &&
    typeof b.displayName==='string' && /^[^<>\x00-\x1f\x7f]{1,72}$/.test(b.displayName) &&
    typeof input.admin_token==='string' && /^[a-zA-Z0-9._~+/-]+=*$/.test(input.admin_token),invalid)
  address(b.issuer)
  const origin=localAdmin?'http://127.0.0.1:8080':service.origin
  if(localAdmin){
    const proxy=Object.entries(process.env).some(([key,value])=>value && /^(?:https?_proxy|all_proxy|node_use_env_proxy)$/i.test(key))
    requireThat(!proxy && !process.execArgv.includes('--use-env-proxy') &&
      !process.env.NODE_OPTIONS?.includes('--use-env-proxy'),'请在未使用代理的身份服务网络内执行登记')
    // 仅供身份服务的专用网络命名空间使用。先无凭据核对同一签发方，禁止跨站跳转。
    const discovery=await send(origin+service.pathname+'/.well-known/openid-configuration',{
      redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(10000)})
    requireThat(discovery.ok && (await discovery.json()).issuer===site.issuer,invalid)
  }
  const root=origin+realm[1]+'/admin/realms/'+realm[2]
  async function call(path:string,body?:Row,method=body?'POST':'GET') {
    const response=await send(root+path,{method,redirect:'error',credentials:'omit',cache:'no-store',
      headers:{authorization:'Bearer '+input.admin_token,'content-type':'application/json'},
      body:body && JSON.stringify(body),signal:AbortSignal.timeout(10000)})
    requireThat(response.ok,'身份管理请求未完成，请重新预览并核对权限')
    if(method==='GET')return await response.json() as Row
  }
  const flow='external-'+b.alias+'-v1',flows='/authentication/flows'
  const actions=flows+'/'+flow+'/executions'
  const instances='/identity-provider/instances',path=instances+'/'+b.alias
  const username={identityProviderAlias:b.alias,identityProviderMapper:'oidc-username-idp-mapper',
    name:'Issuer subject',config:{template:'${ALIAS}.${CLAIM.sub}',target:'LOCAL',syncMode:'INHERIT'}}
  const config={clientId:b.clientId,issuer:b.issuer,authorizationUrl:b.issuer+'/authorize',
    tokenUrl:b.issuer+'/token',jwksUrl:b.issuer+'/jwks',useJwksUrl:'true',validateSignature:'true',
    defaultScope:'openid',prompt:'consent',clientAuthMethod:'client_secret_basic',disableUserInfo:'true',
    pkceEnabled:'true',pkceMethod:'S256',syncMode:'IMPORT',loginHint:'false',passMaxAge:'false'}
  const idp={alias:b.alias,displayName:b.displayName,providerId:'oidc',trustEmail:false,storeToken:false,
    linkOnly:false,firstBrokerLoginFlowAlias:flow}
  const current=await call(''),profile=await call('/users/profile')
  requireThat(current?.realm===realm[2] && current.loginWithEmailAllowed && !current.duplicateEmailsAllowed &&
    profile && Array.isArray(profile.attributes),conflict)
  const {consolePath,additions,proofs}=await accountSettings(call,realm[2])
  const next=optionalProfile(profile)
  const changeProfile=digest(profile)!==digest(next)
  const definition={alias:flow,description:'OpenSkill external login v1',providerId:'basic-flow',topLevel:true,builtIn:false}
  const flowRow=(await call(flows))?.find((r:Row)=>r.alias===flow)
  const steps=flowRow?await call(actions):[]
  const step=steps?.[0],provider='idp-create-user-if-unique'
  requireThat(!flowRow || (matching(flowRow,definition) && steps && (steps.length===0 || (steps.length===1 &&
    step.providerId===provider && !step.authenticationConfig && ['REQUIRED','DISABLED','ALTERNATIVE'].includes(step.requirement)))),conflict)
  const all=await call(instances)
  requireThat(Array.isArray(all) && !all.some(r=>r.alias!==b.alias && r.firstBrokerLoginFlowAlias===flow),conflict)
  const prior=all.some(r=>r.alias===b.alias)?await call(path):undefined
  const mappers=prior?await call(path+'/mappers'):[]
  requireThat(!prior || (matching(prior,idp) && matching(prior.config,config) &&
    !prior.config.forwardedParameters && prior.config.disableNonce!=='true' &&
    !prior.postBrokerLoginFlowAlias && mappers && (mappers.length===0 || (mappers.length===1 &&
    mappers[0].identityProviderMapper===username.identityProviderMapper && matching(mappers[0].config,username.config)))),conflict)
  const changeUsername=current.registrationEmailAsUsername===true
  const loginReady=!!prior?.enabled && step?.requirement==='REQUIRED' && mappers?.length===1 &&
    !changeProfile && !changeUsername
  const plan={callback:site.issuer+'/broker/'+b.alias+'/endpoint',changeUsername,changeProfile,
    accountMappers:additions.map(m=>m.name),ready:loginReady && !additions.length,
    digest:digest({site,root,profile,consolePath,proofs,additions,current:[current.registrationEmailAsUsername,current.browserFlow,current.registrationAllowed],
      flow:flowRow?.id,steps,provider:prior?.internalId,enabled:prior?.enabled,mappers})}
  if(input.apply===undefined)return plan
  requireThat(input.apply===plan.digest,'配置已经变化，请重新预览并确认')
  if(plan.ready)return plan
  requireThat(loginReady || (!prior?.enabled && typeof input.client_secret==='string' &&
    /^[a-zA-Z0-9._-]{32,256}$/.test(input.client_secret)),invalid)
  for(const mapper of additions)await call(consolePath+'/protocol-mappers/models',{protocol:'openid-connect',...mapper})
  if(loginReady)return verify()
  if(!flowRow)await call(flows,definition)
  if(!step)await call(actions+'/execution',{provider})
  const actual=await call(actions)
  requireThat(actual?.length===1 && actual[0].providerId===provider && !actual[0].authenticationConfig,conflict)
  if(actual[0].requirement!=='REQUIRED')await call(actions,{...actual[0],requirement:'REQUIRED'},'PUT')
  const settings={...idp,config:{...config,clientSecret:input.client_secret}}
  // 在用户名映射和资料规则就绪之前，始终保持新入口关闭。
  if(!prior)await call(instances,{...settings,enabled:false})
  if(!mappers?.length)await call(path+'/mappers',username)
  if(changeUsername)await call('',{registrationEmailAsUsername:false},'PUT')
  if(changeProfile)await call('/users/profile',next,'PUT')
  await call(path,{...settings,enabled:true},'PUT')
  return verify()

  async function verify(){
    const verified=await configureLogin(site,{admin_token:input.admin_token},send,localAdmin)
    requireThat(verified.ready,conflict)
    return verified
  }
}

if(import.meta.main){
  try{
    const {accounts}=JSON.parse(readFileSync(new URL('../../application.json',import.meta.url),'utf8'))
    const input=JSON.parse(readFileSync(0,'utf8'))
    const options=process.argv.slice(2)
    requireThat(!options.length || (options.length===1 && options[0]==='--local-admin'),invalid)
    console.log(JSON.stringify(await configureLogin(accounts,input,fetch,options.length===1)))
  }catch{
    console.error('登录入口配置未完成，请核对独立身份域、权限和预览结果')
    process.exitCode=1
  }
}

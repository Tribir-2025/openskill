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

export async function configureLogin(site:Site,input:Input,send:typeof fetch=fetch){
  const service=address(site.issuer),b=site.broker
  const realm=/^(.*)\/realms\/([^/]+)$/.exec(service.pathname)
  requireThat(realm && slug(realm[2]) && realm[2]!=='master' && b && slug(b.alias) && slug(b.clientId) &&
    typeof b.displayName==='string' && /^[^<>\x00-\x1f\x7f]{1,72}$/.test(b.displayName) &&
    typeof input.admin_token==='string' && /^[a-zA-Z0-9._~+/-]+=*$/.test(input.admin_token),invalid)
  address(b.issuer)
  const root=service.origin+realm[1]+'/admin/realms/'+realm[2]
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
  const matching=(row:Row,expected:Row)=>Object.entries(expected).every(([k,v])=>row?.[k]===v)
  const current=await call(''),profile=await call('/users/profile')
  requireThat(current?.realm===realm[2] && current.loginWithEmailAllowed && !current.duplicateEmailsAllowed &&
    profile && Array.isArray(profile.attributes),conflict)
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
  const ready=!!prior?.enabled && step?.requirement==='REQUIRED' && mappers?.length===1 &&
    !changeProfile && !changeUsername
  const plan={callback:site.issuer+'/broker/'+b.alias+'/endpoint',changeUsername,changeProfile,ready,
    digest:digest({site,profile,current:[current.registrationEmailAsUsername,current.browserFlow,current.registrationAllowed],
      flow:flowRow?.id,steps,provider:prior?.internalId,enabled:prior?.enabled,mappers})}
  if(input.apply===undefined)return plan
  requireThat(input.apply===plan.digest,'配置已经变化，请重新预览并确认')
  if(ready)return plan
  requireThat(!prior?.enabled && typeof input.client_secret==='string' &&
    /^[a-zA-Z0-9._-]{32,256}$/.test(input.client_secret),invalid)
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
  const verified=await configureLogin(site,{admin_token:input.admin_token},send)
  requireThat(verified.ready,conflict)
  return verified
}

if(import.meta.main){
  try{
    const {accounts}=JSON.parse(readFileSync(new URL('../../application.json',import.meta.url),'utf8'))
    const input=JSON.parse(readFileSync(0,'utf8'))
    console.log(JSON.stringify(await configureLogin(accounts,input)))
  }catch{
    console.error('登录入口配置未完成，请核对独立身份域、权限和预览结果')
    process.exitCode=1
  }
}

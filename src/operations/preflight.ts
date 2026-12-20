import {readFileSync} from 'node:fs'
import type {Pool} from '../db.ts'
import {provider,type Accounts} from '../accounts/authorization.ts'
import {authentication} from '../accounts/tickets.ts'
import {clamav} from '../registry/scanner.ts'
import {buildApp,openPool,nativeMerchant,type Config} from '../server.ts'

// 只在部署前由操作员执行。不开监听端口，不启动扫描队列，不领取任务。
export async function preflight(config:Pick<Config,'accounts'|'trust'|'clamdSocket'|'settlement'>,host:string,
  pool:Pool|undefined,secret:string|undefined,send:typeof fetch=fetch,scan=clamav(config.clamdSocket)) {
  const result={database:false,app:false,login:false,scanner:false}
  let merchant
  let accounts:Accounts|undefined
  try {accounts=provider(config.accounts,secret,send)} catch { /* 仍检查其余组件。 */ }
  try {
    authentication(config.trust)
    merchant=nativeMerchant(config.settlement,config.trust)
    result.app=Object.hasOwn(config.trust.issuers,host)
  } catch { /* 公钥缺失或配置错误，保留失败结果。 */ }

  // 仅在内存中调用固定路由，各项单独报告。公钥检查失败时不尝试任何应用授权。
  const server=buildApp(pool??{connect:async()=>{throw Error('缺少数据库配置')}},
    merchant?config.trust:{issuers:{}},Date.now,undefined,accounts,merchant)
  try {
    if(pool)result.database=(await server.inject('/ready')).statusCode===200
    if(accounts) {
      const link=await server.inject('/login')
      const info=await server.inject('/v1/account/login')
      const {audience,issuer,agentClients}=accounts.config
      if(link.statusCode===302 && link.headers.location===issuer+'/account/' && info.statusCode===200) {
        const data=info.json()
        if(data.login_url===audience+'/login' && data.issuer===issuer && data.client_id===agentClients[0]){
          // 使用固定无效值核查内省端点，绝不发送真实用户令牌。
          try {
            const response=await accounts.resolve('openskill-preflight.invalid') as {active?:unknown}|null
            result.login=response?.active===false
          } catch { /* 不回显上游响应。 */ }
        }
      }
    }
  } finally {await server.close()}
  try {
    result.scanner=(await scan(Buffer.from('OpenSkill preflight'))).status==='clean'
  } catch { /* 不回显套接字路径。 */ }
  return result
}

async function main() {
  const host=process.argv[2]
  if(!host || process.argv.length!==3)throw Error('缺少应用名')
  const config:Config=JSON.parse(readFileSync(new URL('../../application.json',import.meta.url),'utf8'))
  let pool:Pool|undefined
  try {pool=openPool(config.postgres,process.env.OPENSKILL_DB_PASSWORD)} catch { /* 继续核查登录与扫描。 */ }
  const result=await preflight(config,host,pool,process.env.OPENSKILL_INTROSPECTION_SECRET)
  const labels={database:'数据库结构与接口权限',app:'指定应用验签公钥',login:'注册登录入口与令牌内省',scanner:'本机病毒扫描与特征库'}
  for(const key of Object.keys(labels) as (keyof typeof labels)[])
    console.log(labels[key],result[key]?'通过':'未通过')
  if(!Object.values(result).every(Boolean))process.exitCode=1
}

if(import.meta.main)main().catch(()=>{
  console.error('请核对 application.json 并提供一个应用名')
  process.exitCode=1
})

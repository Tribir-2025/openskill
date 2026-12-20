import {test} from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync} from 'node:crypto'
import {database} from './database.ts'
import {preflight} from '../src/operations/preflight.ts'

const accounts={issuer:'https://id.example/realms/store',audience:'https://store.example',
  clientId:'api',agentClients:['skillplus'],reviewClient:'staff',mfa:'2'}
const publicKey=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'}).toString()
const configuration={accounts,trust:{issuers:{web:publicKey}},clamdSocket:'/run/clamav/clamd.ctl'}
const secret='synthetic-test-secret'
const clean=async(bytes:Buffer)=>{
  assert.equal(bytes.toString(),'OpenSkill preflight')
  return {status:'clean' as const,engine:'test'}
}

test('核查接口与数据库、登录、OpenSkill验签和扫描，不建用户或写入业务记录',async t=>{
  const {pool,sqlite}=database()
  t.after(()=>sqlite.close())
  const before=sqlite.prepare('SELECT total_changes() AS n').get()
  const requests:string[]=[]
  const result=await preflight(configuration,'web',pool,secret,async(url,init)=>{
    requests.push(String(url))
    assert.equal(init?.redirect,'error')
    assert.equal(String(init?.body),'token=openskill-preflight.invalid&token_type_hint=access_token')
    return Response.json({active:false})
  },clean)
  assert.deepEqual(requests,[accounts.issuer+'/protocol/openid-connect/token/introspect'])
  assert.deepEqual(result,{database:true,app:true,login:true,scanner:true})
  assert.deepEqual(sqlite.prepare('SELECT total_changes() AS n').get(),before)
})

test('公开读取就绪不能代替登录、指定应用公钥或扫描就绪，检查结果不带密钥与上游内容',async t=>{
  const {pool,sqlite}=database()
  t.after(()=>sqlite.close())
  let requests=0
  const result=await preflight({...configuration,accounts:{...accounts,issuer:''}},'miniprogram',pool,
    secret,async()=>{requests++;throw Error(secret)},async()=>{throw Error(secret)})
  assert.equal(requests,0)
  assert.deepEqual(result,{database:true,app:false,login:false,scanner:false})
  for(const response of [{active:true},{active:'false'},{}]){
    const broken=await preflight(configuration,'web',undefined,secret,async()=>Response.json(response),
      async()=>({status:'infected',engine:secret}))
    assert.deepEqual(broken,{database:false,app:true,login:false,scanner:false})
  }
})

test('扫码支付预检必须核对本人确认公钥和扫码队列',async t=>{
  const {pool,sqlite}=database()
  t.after(()=>sqlite.close())
  const payment={enabled:true,native:{enabled:true},wechat:{appId:'wx1234',merchantId:'1900000001'}}
  const probe=(trust:typeof configuration.trust & {confirmationKey?:string})=>preflight(
    {...configuration,trust,settlement:payment},'web',pool,secret,async()=>Response.json({active:false}),clean)
  assert.equal((await probe(configuration.trust)).app,false)
  const confirmationKey=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'}).toString()
  const trust={...configuration.trust,confirmationKey}
  assert.equal((await probe(trust)).database,true)
  sqlite.exec('ALTER TABLE native_charge RENAME COLUMN code_url TO missing')
  assert.equal((await probe(trust)).database,false)
})

test('错误的应用公钥不掩盖其他组件的检查结果',async t=>{
  const {pool,sqlite}=database()
  t.after(()=>sqlite.close())
  const result=await preflight({...configuration,trust:{issuers:{web:'invalid'}}},'web',
    pool,secret,async()=>Response.json({active:false}),clean)
  assert.deepEqual(result,{database:true,app:false,login:true,scanner:true})
})

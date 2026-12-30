import type {TestContext} from 'node:test'
import {spawn} from 'node:child_process'
import {mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {run} from '../.agents/skills/skillplus/scripts/skillplus.ts'
import {session,deviceLogin,login,AccountError} from '../.agents/skills/skillplus/scripts/account.ts'
import {buildApp} from '../src/server.ts'
import {identity} from '../src/accounts/authorization.ts'
import {database} from './database.ts'
import {sample} from './standalone.ts'
import {digest} from '../src/db.ts'

// Fixed UUIDv4 layouts for synthetic dataset and delivery fixtures.
const syntheticDatasetId='xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replaceAll('x','c')
const syntheticDeliveryId='xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replaceAll('x','d')
const origin='https://store.example',issuer='https://login.example/realm',subject='author'
const config={issuer,audience:origin,agentClients:['skillplus'],reviewClient:'control',mfa:'2',clientId:'api'}
const now=1800000000
function fixture() {
  const {pool,sqlite}=database()
  const requests:{path:string,method:string}[]=[]
  const app=buildApp(pool,{issuers:{}},()=>now*1000,undefined,{config,resolve:async token=>
    ({active:token==='test-data',sub:subject,iss:issuer,aud:origin,iat:now,exp:now+60,client_id:'skillplus',token_type:'Bearer',
      scope:'library:read library:write publication:submit'})})
  const send:typeof fetch=async(url,options)=>{
    const u=new URL(String(url))
    assert.equal(u.origin,origin)
    assert.equal(options?.redirect,'error')
    assert.equal(options.credentials,'omit')
    const method=options.method==='POST'?'POST':'GET'
    requests.push({path:u.pathname,method})
    const headers=Object.fromEntries(new Headers(options.headers).entries())
    const res=await app.inject({method,url:u.pathname+u.search,headers,
      ...(options.body?{payload:String(options.body)}:{})})
    return new Response(res.body,{status:res.statusCode})
  }
  return {pool,requests,send,close:async()=>{await app.close();sqlite.close()}}
}
test('本人普通会话缺少数据库授权时给出对应步骤，拒绝后不自动重试',async t=>{
  const {send,requests,close}=fixture()
  t.after(close)
  const api=session(origin,send,{origin,access_token:'test-data'})
  const id=syntheticDatasetId
  for(const op of [()=>api.datasets(),()=>api.data(id),()=>api.saveData({}),()=>api.submitData(id,'a'.repeat(64)),
    ()=>api.withdrawData(id)]){
    await assert.rejects(op(),e=>{
      assert.ok(e instanceof AccountError)
      assert.match(e.message,/dataset:(read|write|submit).*login --datasets.*--profile/)
      assert.doesNotMatch(e.message,/游客|注册|已过期|https?:/)
      return true
    })
  }
  assert.deepEqual(requests.map(r=>r.method+' '+r.path),
    ['GET /v1/me/datasets','GET /v1/me/datasets/'+id,'GET /v1/account','GET /v1/account','GET /v1/account'])
})

test('数据库设备登录后首次账号核验失效仍引导授权数据库',async()=>{
  const send:typeof fetch=async url=>{
    const path=String(url)
    if(path===origin+'/v1/account/login')return Response.json({issuer,client_id:'skillplus',login_url:origin+'/login'})
    if(path===issuer+'/protocol/openid-connect/auth/device')return Response.json({
      verification_uri:issuer+'/device',user_code:'ABCD',device_code:'synthetic',interval:1,expires_in:60})
    if(path===issuer+'/protocol/openid-connect/token')
      return Response.json({access_token:'expired',token_type:'Bearer',expires_in:60})
    assert.equal(path,origin+'/v1/account')
    return Response.json({login_url:origin+'/login'},{status:401})
  }
  await assert.rejects(login(origin,send,()=>{},true),e=>{
    assert.ok(e instanceof AccountError)
    assert.ok(e.message.includes(origin+'/login'))
    assert.match(e.message,/登录 OpenSkill 并授权数据库/)
    return true
  })
})

test('已获范围的写入若被拒绝，不劝本人再次登录或重试写入',async()=>{
  const author=identity(issuer,subject)
  let posts=0
  const api=session(origin,async(url,opts)=>{
    if(String(url)===origin+'/v1/account')
      return Response.json({id:author,role:'author',permissions:['dataset:write']})
    assert.equal(opts?.method,'POST')
    posts++
    return Response.json({login_url:origin+'/login'},{status:403})
  },{origin,access_token:'test-data'})
  await assert.rejects(api.saveData({author}),e=>{
    assert.ok(e instanceof AccountError)
    assert.match(e.message,/归属/)
    assert.doesNotMatch(e.message,/登录|注册|--datasets|https?:/)
    return true
  })
  assert.equal(posts,1)
})

test('游客本地拦截所有上传和提审，返回当前服务登录链接和指引，不读文件或发送正文',async t=>{
  const {requests,send,close}=fixture()
  t.after(close)
  for(const args of [['save','unknown.json'],['submit','bad-id'],['withdraw','bad-id'],['mine'],['reuse','bad-id'],
    ['data-save','unknown.json'],['data-submit','bad-id'],['data-mine'],['data-reuse','bad-id'],['data-withdraw','bad-id']]){
    await assert.rejects(run([...args,'--origin',origin],send),error=>{
      assert.ok(error instanceof AccountError)
      assert.match(error.message,/注册或登录/)
      assert.match(error.message,/受信应用.*无需.*注册/)
      assert.match(error.message,/已有.*原账号.*关联/)
      assert.ok(error.message.includes(origin+'/login'))
      assert.match(error.message,/如未开放.*联系管理员.*下载/)
      assert.match(error.message,/返回 Agent/)
      assert.match(error.message,/重新发起/)
      assert.ok(error.message.includes(args[0].startsWith('data-')?'登录 OpenSkill 并授权数据库':'登录 OpenSkill”'))
      assert.equal(error.message.includes('授权数据库'),args[0].startsWith('data-'))
      assert.match(error.message,/请勿.*密码或令牌/)
      return true
    })
  }
  assert.equal(requests.length,0)
  const first=session(origin,send)
  const a=await first.account()
  assert.equal(a.role,'guest')
  assert.equal((await first.account()).id,a.id)
  assert.notEqual((await session(origin,send).account()).id,a.id)
  assert.ok(requests.every(r=>r.method==='GET'))
})
test('失效会话未获可信登录网址时保留本地草稿，不附带地址也不重试',async()=>{
  for(const login_url of [undefined,'https://invalid.example/login',origin+'/other']){
    let count=0
    const client=session(origin,async()=>{
      count++
      return Response.json({login_url,message:'https://invalid.example'},{status:401})
    },{origin,access_token:'stale'})
    await assert.rejects(client.account(),error=>{
      assert.ok(error instanceof AccountError)
      assert.match(error.message,/联系管理员.*注册和登录/)
      assert.doesNotMatch(error.message,/https|设备码/)
      return true
    })
    assert.equal(count,1)
  }
})
test('登录入口未开通时说明联系管理员并停止设备授权',async()=>{
  let calls=0
  await assert.rejects(deviceLogin(origin,async url=>{
    calls++
    assert.equal(String(url),origin+'/v1/account/login')
    return Response.json({message:'不要信任网络回复'},{status:503})
  },()=>assert.fail('没有设备码')),/联系管理员.*注册和登录/)
  assert.equal(calls,1)
})
test('捕获输出时不启动设备授权，不把验证码写入 Agent 日志',async()=>{
  const calls:string[]=[]
  const send:typeof fetch=async url=>{calls.push(String(url));throw Error('不应联系身份服务')}
  for(const args of [[],['--datasets']]){
    await assert.rejects(run(['login','--origin',origin,...args],send),e=>{
      assert.ok(e instanceof AccountError)
      assert.ok(e.message.includes(origin+'/login') && e.message.includes('个人终端'))
      assert.match(e.message,/本次.*--profile.*重试/)
      assert.match(e.message,/如未开放.*联系管理员.*下载/)
      assert.ok(e.message.includes('node scripts/skillplus.ts login --origin '+origin+args.map(a=>' '+a).join('')))
      return true
    })
  }
  assert.deepEqual(calls,[])
})
test('已授权客户端可保存和多次取回私有版本，不把凭据发送到别的服务',async t=>{
  const {send,close}=fixture()
  t.after(close)
  const api=session(origin,send,{origin,access_token:'test-data'})
  const archive=sample('math')
  const manifest={skill_id:'math',name:'分数',version:'1',publisher:identity(issuer,subject),category:'business',
    package_digest:digest(archive),sources:[],dependencies:[],datasets:[],capabilities:[]}
  const {id}=await api.save({manifest,archive})
  assert.equal((await api.mine()).items[0].id,id)
  assert.deepEqual(await api.repository(id),{skill_id:'math',visibility:'private',revision:0,published:false,members:[],data:[]})
  const other=identity(issuer,'member')
  const receipt=await api.repository(id,{revision:0,members:[other]})
  assert.deepEqual(receipt.members,[other])
  assert.equal(receipt.revision,1)
  await assert.rejects(api.repository(id,{revision:0,members:[]}))
  assert.deepEqual((await api.shared()).items,[])
  await assert.rejects(api.sharedVersion(id))
  assert.equal((await api.reuse(id)).archive,archive)
  assert.equal((await api.reuse(id)).archive,archive)
  assert.throws(()=>session('https://elsewhere.example',send,{origin,access_token:'test-data'}))
  const stale=session(origin,send,{origin,access_token:'expired'})
  await assert.rejects(stale.account(),/注册或登录/)
  assert.ok(!JSON.stringify(api).includes('test-data'))
})
test('取回接近上传上限的本人数据时允许包含额外审核信息',async()=>{
  const id=syntheticDatasetId
  const dataset={database_id:'db',data_version:'v1',author:'me',records:[{uid:'u',scope:'s',content:'a'.repeat(261950)}]}
  assert.ok(Buffer.byteLength(JSON.stringify(dataset))<262144)
  const api=session(origin,async()=>Response.json({id,dataset,source_digest:digest(dataset),reviews:[{reason:'a'.repeat(512)}]}),
    {origin,access_token:'author'})
  assert.deepEqual((await api.data(id)).dataset,dataset)
  const unsafe=session(origin,async()=>Response.json({id,dataset,reviews:[{reason:'Bearer synthetic-untrusted-example'}]}),
    {origin,access_token:'author'})
  await assert.rejects(unsafe.data(id),/凭据/)
})
test('设备码申请被拒时按原因指引，不展示服务端原文、不轮询或降低申请权限',async()=>{
  for(const [status,error,hint] of [
    [400,'invalid_scope',/管理员.*授权范围/],
    [401,'invalid_client',/管理员.*客户端/],
    [400,'unauthorized_client',/管理员.*客户端/],
    [400,'invalid_request',/管理员.*设备授权/],
    [429,'slow_down',/稍后重试/],
    [503,'temporarily_unavailable',/稍后重试/],
    [403,'opaque-example',/管理员.*设备授权/],
    [200,'invalid_scope',/管理员.*授权范围/]
  ] as const){
    const calls:string[]=[]
    const send:typeof fetch=async url=>{
      calls.push(String(url))
      if(String(url)===origin+'/v1/account/login')return Response.json({issuer,client_id:'skillplus',login_url:origin+'/login'})
      return Response.json({error,error_description:'private-detail',user_code:'TEST',device_code:'private-code',
        verification_uri:issuer+'/device',expires_in:60},{status})
    }
    await assert.rejects(deviceLogin(origin,send,()=>assert.fail('不应展示设备码'),async()=>assert.fail('不应轮询'),true,true),e=>{
      assert.ok(e instanceof AccountError)
      assert.match(e.message,hint)
      assert.doesNotMatch(e.message,/验证码|核对设备授权地址|private-|opaque-|TEST|https?:|invalid_|unauthorized_/)
      return true
    })
    assert.deepEqual(calls,[origin+'/v1/account/login',issuer+'/protocol/openid-connect/auth/device'])
  }
})

test('设备授权只展示核验地址和用户码，遵循轮询减速，拒绝跳转到仿冒网址',async()=>{
  const output:string[]=[],delays:number[]=[]
  let polls=0,evil=false
  const send:typeof fetch=async(url,options)=>{
    assert.equal(options?.redirect,'error')
    const path=String(url)
    if(path===origin+'/v1/account/login')return Response.json({issuer,client_id:'skillplus',login_url:origin+'/login'})
    if(path===issuer+'/protocol/openid-connect/auth/device'){
      const scope=new URLSearchParams(String(options.body)).get('scope')!
      assert.ok(scope.includes('library:read') && !scope.includes('review:decide'))
      return Response.json({verification_uri:evil?'https://fake.example/device':issuer+'/device',
        user_code:'ABCD-EFGH',device_code:'private-code',interval:1,expires_in:600})
    }
    assert.equal(path,issuer+'/protocol/openid-connect/token')
    assert.equal(new URLSearchParams(String(options.body)).get('device_code'),'private-code')
    polls++
    if(polls<3)return Response.json({error:polls===1?'authorization_pending':'slow_down'},{status:400})
    return Response.json({token_type:'Bearer',expires_in:300,access_token:'test-data',refresh_token:'discard'})
  }
  const login=()=>deviceLogin(origin,send,s=>output.push(s),async ms=>{delays.push(ms)})
  const credentials=await login()
  assert.deepEqual(delays,[1000,1000,6000])
  assert.equal(credentials.origin,origin)
  assert.equal(credentials.access_token,'test-data')
  assert.deepEqual(Object.keys(credentials).sort(),['access_token','origin'])
  assert.ok(output.join('').includes(issuer+'/device') && output.join('').includes('ABCD-EFGH'))
  assert.doesNotMatch(output.join(''),/private-code|test-data|discard|如无账号请先注册/)
  assert.match(output.join(''),/受信应用.*无需.*注册/)
  evil=true
  await assert.rejects(login(),/授权地址/)
  assert.equal(polls,3)
})

const inspect={app:'web',channel:'public',purpose:'learn',skill_id:'math',version:'1',
  package_digest:'a'.repeat(64),manifest_digest:'b'.repeat(64),database_id:'fractions'}
const reading={...inspect,scope:'分数',operation:'request-1',uid:'item-1',limit:1,format:'choice-v1'}
const preview={status:'available',database_id:'fractions',scopes:['分数'],expires_at:null,free:false}
const page={status:'available',database_id:'fractions',delivery_id:syntheticDeliveryId,
  items:[{uid:'item-1',content:'比较大小'}],next_cursor:null,expires_at:1800604800000}

async function privateHome(t:TestContext) {
  const root=await mkdtemp(join(tmpdir(),'skillplus-guest-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  return root
}

// 每条命令在隔离的个人目录和新进程中运行。只返回身份摘要，凭据不进入测试输出。
async function command(home:string,args:string[],response?:object,status=200,ready=async()=>{}) {
  const source=`
    import {run} from ${JSON.stringify(new URL('../.agents/skills/skillplus/scripts/skillplus.ts',import.meta.url).href)}
    import {openSession} from ${JSON.stringify(new URL('../.agents/skills/skillplus/scripts/account.ts',import.meta.url).href)}
    import {homedir} from 'node:os'
    import {createHash} from 'node:crypto'
    if(homedir()!==process.env.HOME)throw Error('未进入隔离的个人目录')
    const {args,response,status}=JSON.parse(process.argv[1])
    const calls=[]
    await new Promise(resolve=>{
      process.once('message',resolve)
      process.send('ready')
    })
    process.disconnect()
    const send=async(url,options)=>{
      const key=/^Guest ([a-zA-Z0-9_-]{43})$/.exec(new Headers(options.headers).get('authorization'))?.[1]
      if(!key || options.redirect!=='error' || options.credentials!=='omit')throw Error('需要独立游客凭据')
      const id=createHash('sha256').update(JSON.stringify(['openskill:guest:v1',key])).digest('hex')
      calls.push({url,method:options.method,id,...(options.body?{body:JSON.parse(options.body)}:{})})
      return Response.json(response??{id,role:'guest',permissions:[]},{status})
    }
    try{
      const result=args[0]==='direct'
        ? await (await openSession(args[1],send)).trial(true,JSON.parse(args[2]))
        : await run(args,send)
      console.log(JSON.stringify({result,calls}))
    }
    catch(e){console.log(JSON.stringify({error:e.message,calls}))}
  `
  // Process startup includes parsing every CLI module. Time the operation only after all
  // participants have loaded them and verified their isolated home.
  const child=spawn(process.execPath,['--input-type=module','--eval',source,JSON.stringify({args,response,status})],
    {env:{HOME:home,USERPROFILE:home},windowsHide:true,stdio:['ignore','pipe','pipe','ipc']})
  return new Promise<any>((resolve,reject)=>{
    let stdout='',phase='startup'
    const stop=()=>{
      child.kill()
      reject(Error('guest process timed out during '+phase))
    }
    let timer=setTimeout(stop,60000)
    child.stdout!.on('data',part=>{stdout+=part})
    child.stderr!.resume()
    child.once('error',reject)
    child.once('close',code=>{
      clearTimeout(timer)
      if(code!==0)return reject(Error('guest process exited during '+phase))
      try{resolve(JSON.parse(stdout))}catch(e){reject(e)}
    })
    child.once('message',async message=>{
      if(message!=='ready')return stop()
      phase='barrier'
      await ready()
      if(!child.connected)return
      clearTimeout(timer)
      phase='operation'
      timer=setTimeout(stop,10000)
      child.send('start')
    })
  })
}

test('个人命令并发首建和跨进程重开保持同一游客，不在不同服务或个人目录间共用',async t=>{
  const home=await privateHome(t)
  const account=(dir=home,site=origin)=>command(dir,['account','--origin',site])
  const gate=Promise.withResolvers<void>()
  let prepared=0
  const first=()=>command(home,['account','--origin',origin],undefined,200,async()=>{
    if(++prepared===3)gate.resolve()
    await gate.promise
  })
  const [a,b,c]=await Promise.all([first(),first(),first()])
  assert.equal(prepared,3)
  assert.equal(a.result?.role,'guest')
  assert.deepEqual(a,b)
  assert.deepEqual(a,c)
  assert.deepEqual(await account(),a)
  assert.notEqual((await account(home,'https://other.example')).result.id,a.result.id)
  assert.notEqual((await account(await privateHome(t))).result.id,a.result.id)
  for(const value of ['', 'a'.repeat(32)]){
    const bad=await command(home,['account','--profile',value,'--origin',origin])
    assert.ok(bad.error)
    assert.deepEqual(bad.calls,[])
  }
  assert.deepEqual(await account(),a)
})

test('游客文件损坏后拒绝换号和联网，保留原文件以便恢复',async t=>{
  const home=await privateHome(t)
  const args=['account','--origin',origin]
  const user=await command(home,args)
  assert.equal(user.result?.role,'guest')
  const folder=join(home,'.skillplus')
  const [name]=await readdir(folder)
  const path=join(folder,name,'identity.json')
  await writeFile(path,'{}')
  for(const request of [args,['guest-read',JSON.stringify(reading),'--origin',origin]]){
    const result=await command(home,request)
    assert.match(result.error,/游客.*(恢复|检查|核对)/)
    assert.deepEqual(result.calls,[])
  }
  assert.equal(await readFile(path,'utf8'),'{}')
})

test('游客客户端按指定格式取题，不改变分页操作号',async t=>{
  const home=await privateHome(t)
  for(const format of ['multi-blank-v1','written-v1','short-answer-v1']){
    const input={...reading,format}
    const response=await command(home,['guest-read',JSON.stringify(input),'--origin',origin],page)
    assert.deepEqual(response.result,page)
    assert.deepEqual(response.calls.at(-1).body,input)
  }
})

test('直接调用客户端也拒绝附带会话正文或本机路径，不能用私库命令误导试读用户',async t=>{
  const home=await privateHome(t)
  for(const extra of [{content:'会话正文'},{scope:'C:/Users/alice/personal.pdf'},{uid:{text:'会话'}}]){
    const denied=await command(home,['direct',origin,JSON.stringify({...reading,...extra})],page)
    assert.ok(denied.error)
    assert.deepEqual(denied.calls,[])
  }
  for(const status of [404,409]){
    const {error,calls}=await command(home,['guest-read',JSON.stringify(reading),'--origin',origin],{},status)
    assert.equal(calls.length,1)
    assert.match(error,/公开.*版本/)
    assert.doesNotMatch(error,/私库|审核|上传/)
  }
})

test('游客试读沿用账号身份，只发公开版本与读取参数，支持空结果与待确认',async t=>{
  const home=await privateHome(t)
  const {result}=await command(home,['account','--origin',origin])
  for(const [name,body,reply] of [['inspect',inspect,preview],['read',reading,page],
    ['read',{...reading,cursor:'page-2'},{status:'empty',database_id:inspect.database_id}],
    ['read',reading,{status:'checking',database_id:inspect.database_id}]] as const){
    const answer=await command(home,['guest-'+name,JSON.stringify(body),'--origin',origin],reply)
    assert.deepEqual(answer.result,reply)
    assert.deepEqual(answer.calls,[{method:'POST',url:origin+'/v1/trials/'+name,id:result.id,body}])
  }
})

test('游客试读拒绝登录会话、额外字段、凭据及缺少原操作号，均不发请求',async t=>{
  const home=await privateHome(t)
  for(const [kind,payload,extra] of [['guest-read',reading,['--profile','f'.repeat(32)]],
    ['guest-read',{...reading,content:'会话正文'},[]],['guest-inspect',{...inspect,price:3},[]],
    ['guest-read',{...reading,scope:'Bearer private-synthetic-token'},[]],
    ['guest-read',{...reading,operation:'我的会话正文'},[]],['guest-read',{...reading,operation:undefined},[]],['guest-read',{...reading,limit:51},[]],
    ['guest-inspect',{...inspect,manifest_digest:'wrong'},[]]] as const){
    const {error,calls}=await command(home,[kind,JSON.stringify(payload),'--origin',origin,...extra])
    assert.ok(error)
    assert.deepEqual(calls,[])
  }
})

test('游客过期只给可信的注册登录与回原应用确认价格指引，不发起购买或重放',async t=>{
  const home=await privateHome(t)
  for(const [name,body] of [['guest-inspect',inspect],['guest-read',reading]] as const){
    for(const login_url of [origin+'/login',undefined,'https://elsewhere.example/login']){
      const {error,calls}=await command(home,[name,JSON.stringify(body),'--origin',origin],
        {code:'guest_trial_expired',login_url,message:'https://elsewhere.example'},403)
      assert.equal(calls.length,1)
      assert.match(error,/试用.*(到期|结束)/)
      assert.doesNotMatch(error,/elsewhere|设备码|--datasets/)
      if(login_url===origin+'/login'){
        assert.ok(error.includes(origin+'/login'))
        assert.match(error,/注册.*登录/)
        assert.match(error,/第三方账号/)
        assert.match(error,/受信应用.*无需.*注册/)
        assert.match(error,/不.*合并/)
        assert.match(error,/原应用.*(价格|报价)/)
      }else{
        assert.match(error,/联系管理员/)
        assert.doesNotMatch(error,/https:/)
      }
    }
  }
  const {error,calls}=await command(home,['guest-read',JSON.stringify(reading),'--origin',origin],
    {code:'denied',login_url:origin+'/login'},403)
  assert.equal(calls.length,1)
  assert.doesNotMatch(error,/试用已|已到期|注册|https:/)
})

test('本人整卷读回允许审核信息，列表和其他接口保持原限额',async()=>{
  const id=syntheticDatasetId
  const dataset={database_id:'db',data_version:'v1',author:'me',records:[{uid:'u',content:'a'.repeat(2*1024*1024-160)}]}
  const body={dataset,reviews:[{reason:'核对'.repeat(255)}]}
  const api=session(origin,async()=>Response.json(body),{origin,access_token:'author'})
  assert.equal(digest((await api.data(id)).dataset),digest(dataset))
  await assert.rejects(api.datasets())
  const excess=session(origin,async()=>Response.json({...body,extra:'x'.repeat(512*1024)}),{origin,access_token:'author'})
  await assert.rejects(excess.data(id))
})

test('个人 CLI 经文件摘要和仓库基线确认后才修改团队，目标和版本不能串用',async t=>{
  const home=await privateHome(t)
  const {send,close,pool}=fixture()
  t.after(close)
  const before=process.env.HOME
  const profileHome=process.env.USERPROFILE
  process.env.HOME=home
  process.env.USERPROFILE=home
  try{
    const {mkdir}=await import('node:fs/promises')
    const dir=join(home,'.skillplus')
    await mkdir(dir,{mode:0o700})
    const profile='c'.repeat(32)
    await writeFile(join(dir,digest(origin)+'-'+profile+'.json'),JSON.stringify({origin,access_token:'test-data'}),{mode:0o600})
    const api=session(origin,send,{origin,access_token:'test-data'})
    const archive=sample('math')
    const manifest={skill_id:'math',name:'分数',version:'1',publisher:identity(issuer,subject),category:'business',
      package_digest:digest(archive),sources:[],dependencies:[],datasets:[],capabilities:[]}
    const {id}=await api.save({manifest,archive})
    const args=['--origin',origin,'--profile',profile]
    const file=join(home,'change.json')
    const body=JSON.stringify({id,revision:0,members:[identity(issuer,'reader')]})
    await writeFile(file,body,{mode:0o600})
    const input=['repo-set',id,...args,'--base-file',file,'--reviewed']
    await assert.rejects(run([...input,digest('wrong')],send))
    const result=await run([...input,digest(body)],send)
    assert.deepEqual(result,await run(['repo-get',id,...args],send))
    assert.deepEqual(result.members,[identity(issuer,'reader')])
    const share=['share',id,...args,'--reviewed',digest(manifest)]
    await assert.rejects(run(share,send))
    await assert.rejects(run([...share,'--private','--public'],send))
    await assert.rejects(run([...args,'mine','--public'],send))
    await assert.rejects(run([...share,'--private'],send))
    const {scanOne}=await import('../src/registry/scanner.ts')
    await scanOne(pool,async()=>({status:'clean',engine:'ClamAV/1.5.0/31234'}),()=>now*1000)
    const key=identity(issuer,'next')
    const invite=[...share,'--private','--member',key]
    const beforeInvite=await api.repository(id)
    const preview=await run([...invite,'--dry-run'],send) as any
    assert.equal(preview.status,'preview')
    assert.equal(preview.effect,'invite')
    assert.equal(preview.member_count,2)
    assert.equal(preview.versions,1)
    assert.ok(!JSON.stringify(preview).includes(key))
    assert.deepEqual(await api.repository(id),beforeInvite)
    const shared=await run(invite,send) as any
    assert.equal(shared.visibility,'private')
    assert.equal(shared.member_count,2)
    assert.deepEqual(await run(invite,send),shared)
    await assert.rejects(run([...share,'--public','--member',key],send))
    const publicPreview=await run([...share,'--public','--dry-run'],send) as any
    assert.equal(publicPreview.effect,'submit')
    assert.equal(publicPreview.current_visibility,'private')
    assert.equal(publicPreview.requested_visibility,'public')
    assert.deepEqual((await api.reuse(id)).reviews,[])
    const review=await run([...share,'--public'],send) as any
    assert.equal((await run([...share,'--public','--dry-run'],send) as any).effect,'pending')
    assert.equal(review.status,'pending')
    assert.match(review.review_digest,/^[0-9a-f]{64}$/)
    assert.equal((await api.repository(id)).visibility,'private')
    await assert.rejects(run(invite,send))
    await assert.rejects(run([...input,digest(body)],send))
  }finally{
    if(before===undefined)delete process.env.HOME
    else process.env.HOME=before
    if(profileHome===undefined)delete process.env.USERPROFILE
    else process.env.USERPROFILE=profileHome
  }
})

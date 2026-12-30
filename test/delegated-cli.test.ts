import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {deviceLogin,session} from '../.agents/skills/skillplus/scripts/account.ts'
import {run} from '../.agents/skills/skillplus/scripts/skillplus.ts'

const owner='a'.repeat(64),admin='b'.repeat(64),origin='https://example.test'
const credentials={origin,access_token:'exampletoken'}
function endpoint(permissions:string[],role='admin'){
  const paths:string[]=[]
  const fetcher=async (input:string|URL|Request)=>{
    const path=new URL(String(input)).pathname
    paths.push(path)
    return new Response(JSON.stringify(path==='/v1/account'?{id:admin,role,permissions}:{items:[],next:null}),{status:200})
  }
  return {paths,fetcher:fetcher as typeof fetch}
}
test('代办设备登录明确说明用途，不索取审核或提审权限',async()=>{
  const issuer=origin+'/identity'
  let message='',scope=''
  await deviceLogin(origin,async (url,options)=>{
    if(String(url).endsWith('/login'))return Response.json({issuer,client_id:'skillplus',login_url:origin+'/login'})
    if(String(url).endsWith('/device')){
      scope=new URLSearchParams(String(options?.body)).get('scope')!
      return Response.json({verification_uri:issuer+'/device',user_code:'TEST',device_code:'example',interval:1,expires_in:60})
    }
    return Response.json({token_type:'Bearer',expires_in:300,access_token:'sample'})
  },s=>{message=s},async()=>{},true,true)
  assert.deepEqual(scope.split(' ').sort(),['authoring:delegate','dataset:read','dataset:write','library:read','library:write'])
  assert.match(message,/代办.*多因素/)
})
test('即使同时拥有个人提审权限也不代办提审',async()=>{
  const mock=endpoint(['authoring:delegate','library:write','publication:submit'])
  const api=session(origin,mock.fetcher,credentials,owner)
  await assert.rejects(api.submit('00000000-0000-4000-8000-000000000000','a'.repeat(64),
    {app:'web',channel:'public',purpose:'learn'}),/代办仅支持/)
  assert(mock.paths.every(p=>p==='/v1/account'))
})
test('管理员委托只使用目标作者路径',async()=>{
  const mock=endpoint(['authoring:delegate','library:read'])
  await session(origin,mock.fetcher,credentials,owner).mine()
  assert.equal(mock.paths.at(-1),'/v1/admin/owners/'+owner+'/skills')
  assert(!mock.paths.some(x=>x.startsWith('/v1/me/')))
})
test('缺少管理员角色、委托权限或原权限均失败',async()=>{
  for(const [role,permissions] of [['author',['authoring:delegate','library:read']],['admin',['library:read']],['admin',['authoring:delegate']]] as [string,string[]][]){
    const mock=endpoint(permissions,role)
    await assert.rejects(session(origin,mock.fetcher,credentials,owner).mine())
    assert(!mock.paths.some(x=>x.includes('/owners/')))
  }
})
test('空作者及不支持的命令拒绝执行',async()=>{
  await assert.rejects(run(['mine','--owner','','--profile','1'.repeat(32)]))
  await assert.rejects(run(['submit','--owner',owner,'--profile','1'.repeat(32)]))
  assert.throws(()=>session(origin,fetch,credentials,''))
})
test('委托数据必须由目标作者持有',async()=>{
  const mock=endpoint(['authoring:delegate','dataset:write'])
  const api=session(origin,mock.fetcher,credentials,owner)
  await assert.rejects(api.saveData({author:admin,records:[]}))
  assert(!mock.paths.some(x=>x.includes('/owners/')))
  await api.saveData({author:owner,records:[]})
  assert.equal(mock.paths.at(-1),'/v1/admin/owners/'+owner+'/datasets')
})
test('个人上下文不接受委托身份或管理员登录选项',async()=>{
  const mock=endpoint(['authoring:delegate','library:read'])
  await assert.rejects(run(['context','bad','--owner',owner],mock.fetcher),/作者标识/)
  await assert.rejects(run(['context','bad','--admin'],mock.fetcher),/仅登录/)
  assert.throws(()=>session(origin,mock.fetcher,credentials,owner).context(),/代办/)
  assert.equal(mock.paths.length,0)
})
test('代办数据库写入冲突提示核对原件，保留普通追加指引并隐藏上游回复',async()=>{
  const mock=endpoint(['authoring:delegate','dataset:read','dataset:write'])
  const send:typeof fetch=async (url,options)=>String(url).endsWith('/account')?mock.fetcher(url,options):
    Response.json({message:'private-reason'},{status:409})
  const delegated=session(origin,send,credentials,owner)
  const delta={database_id:'test',data_version:'2',author:owner,records:[{uid:'one',scope:'unit',content:'example'}]}
  const append=(api:ReturnType<typeof session>,author:string)=>api.appendData('00000000-0000-4000-8000-000000000000','a'.repeat(64),{...delta,author})
  for(const action of [()=>delegated.saveData(delta),()=>append(delegated,owner)]){
    await assert.rejects(action(),e=>{
      assert.match(String(e),/目标作者.*库号.*原件.*版本/)
      assert.doesNotMatch(String(e),/private-reason/)
      return true
    })
  }
  await assert.rejects(append(session(origin,send,credentials),admin),/基线版本、分片或题号冲突/)
})

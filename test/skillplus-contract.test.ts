import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {client} from '../.agents/skills/skillplus/scripts/skillplus.ts'
import {routes,type Handler} from '../src/routes.ts'
import {database} from './database.ts'
import {service} from './approved.ts'
import {sample} from './standalone.ts'
import {digest} from '../src/db.ts'
import {session} from '../.agents/skills/skillplus/scripts/account.ts'
import {dataLibraryRoutes} from '../src/accounts/data-library.ts'
import {authorRoutes} from '../src/accounts/authoring.ts'
import {identity} from '../src/accounts/authorization.ts'

test('作者分片追加与服务注册的接口一致，原库、增量与完整回执分离',async t=>{
  const {pool,sqlite}=database()
  t.after(()=>sqlite.close())
  const origin='https://store.example',issuer='https://id.example/realm',now=1800000000
  const owner=identity(issuer,'author')
  const config={issuer,audience:origin,agentClients:['agent'],reviewClient:'reviewer',clientId:'api',mfa:'2'}
  const resolve=async()=>({active:true,token_type:'Bearer',iss:issuer,aud:origin,sub:'author',
    iat:now,exp:now+30,client_id:'agent',scope:'dataset:read dataset:write'})
  const handlers=new Map<string,Handler>()
  const router={get:(p:string,h:Handler)=>handlers.set('GET '+p,h),post:(p:string,h:Handler)=>handlers.set('POST '+p,h)}
  authorRoutes(router,pool,{config,resolve},()=>now*1000)
  dataLibraryRoutes(router,pool,{config,resolve},()=>now*1000)
  const send:typeof fetch=async(url,init)=>{
    const {pathname}=new URL(String(url))
    const key=pathname.split('/')[4]
    const route=init!.method+' '+(key?pathname.replace('/'+key,'/:id'):pathname)
    const handle=handlers.get(route)
    assert.ok(handle,route)
    const value=await handle({params:{id:key},headers:init?.headers as Record<string,string>,
      query:{},body:init?.body?JSON.parse(String(init.body)):undefined})
    return Response.json(value)
  }
  const api=session(origin,send,{origin,access_token:'author'})
  const data={author:owner,database_id:'chapter',data_version:'1',records:[{uid:'one',content:'第一段',scope:'第一章'}]}
  const base=await api.saveData(data)
  const delta={...data,data_version:'2',records:[{uid:'two',content:'第二段',scope:'第二章'}]}
  const next=await api.appendData(base.id,base.source_digest,delta)
  const full={...delta,records:[...data.records,...delta.records]}
  assert.equal(next.source_digest,digest(full))
  assert.deepEqual((await api.data(next.id)).dataset,full)
  assert.equal((await api.data(base.id)).head_id,next.id)
  assert.deepEqual((await api.data(base.id)).dataset,data)
})

// 使用服务实际注册的处理器，避免客户端和手写响应同时过期。
function setup(t:import('node:test').TestContext){
  const {pool,sqlite}=database()
  t.after(()=>sqlite.close())
  const api=service(pool)
  const handlers=new Map<string,Handler>()
  const reject=async()=>assert.fail('匿名请求不应进入鉴权')
  routes({get:(path,h)=>handlers.set('GET '+path,h),post:(path,h)=>handlers.set('POST '+path,h)},
    api,{member:reject,owner:reject})
  return {handlers,api}
}

test('SkillPlus 与当前服务端的目录、版本和下载摘要一致',async t=>{
  const {handlers,api}=setup(t)
  const scope={channel:'public',app:'web',purpose:'learn'}
  const text=sample('math')
  const manifest={skill_id:'math',version:'1.0.0+build',name:'分数',publisher:'teacher',category:'business' as const,
    sources:[],dependencies:[],datasets:[],capabilities:[],package_digest:digest(text)}
  await api.publish({...scope,rank:1,reviewed:true,permitted:true,manifest_digest:digest(manifest)},manifest,text)
  const reader=client({...scope,origin:'https://store.example'},async input=>{
    const url=new URL(String(input))
    for(const [key,handler] of handlers){
      const parts=key.slice(4).split('/')
      const values=url.pathname.split('/')
      if(!key.startsWith('GET ')||parts.length!==values.length||
          !parts.every((v,i)=>v.startsWith(':')||v===values[i]))continue
      const params=Object.fromEntries(parts.flatMap((v,i)=>v.startsWith(':')?[[v.slice(1),values[i]]]:[]))
      const result=await handler({params,body:null,query:Object.fromEntries(url.searchParams)})
      return typeof result==='string'?new Response(result):Response.json(result)
    }
    throw Error('SkillPlus 请求未匹配当前服务路由')
  })
  const page=await reader.search('分数','1')
  assert.equal(page.items.length,1)
  const download=await reader.download(page.items[0].skill_id)
  assert.deepEqual(download.item,page.items[0])
  assert.equal(download.text,text)
})

test('受信宿主 v1 的每个操作都必须调用对应方法和服务端路由',t=>{
  const {handlers}=setup(t)
  const requests=JSON.parse(execFileSync(process.platform==='win32'?'python':'python3',
    ['-I','-B',fileURLToPath(new URL('./host_routes.py',import.meta.url))],{encoding:'utf8'}))
  const task='a'.repeat(36)
  const expected={
    catalog:'GET /v1/catalog', resolve:'GET /v1/skills/math',
    download:'GET /v1/skills/math/1/package',replay:'GET /v1/skills/math/1/replay',
    manage:'POST /v1/data/manage',bind:'POST /v1/bindings', binding:'GET /v1/bindings/'+task,login:'POST /v1/app/session',
    grants:'POST /v1/grants/list',submit:'POST /v1/tasks',
    renew:'POST /v1/tasks/'+task+'/renew',status:'POST /v1/tasks/'+task+'/status',
    cancel:'POST /v1/tasks/'+task+'/cancel',read:'POST /v1/resources/read',
    papers:'POST /v1/resources/interview-papers',authorize:'POST /v1/resources/authorize',
    receipt:'POST /v1/resources/receipt'
  }
  assert.deepEqual(requests,expected)
  const actual=[...handlers.keys()].filter(k=>k.includes(' /v1/'))
  const covered=new Set(['POST /v1/trials/inspect','POST /v1/trials/read','POST /v1/database-offers/:intent/status'])
  for(const call of [...Object.values(expected),'POST /v1/database-offers/id/confirm']){
    const matches=actual.filter(route=>{
      const parts=route.split('/')
      const values=call.split('/')
      return parts.length===values.length && parts.every((p,i)=>p.startsWith(':')||p===values[i])
    })
    assert.equal(matches.length,1,'服务未唯一匹配 '+call)
    covered.add(matches[0])
  }
  assert.deepEqual(new Set(actual),covered,'请评估新接口并同步客户端或标明非宿主用途')
})

import {run as runCli} from '../.agents/skills/skillplus/scripts/skillplus.ts'
import {mkdtempSync,writeFileSync,unlinkSync,rmdirSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
test('本地核对数据操作只给摘要和影响，不回显文档、不联网',async t=>{
 const root=mkdtempSync(join(tmpdir(),'data-check-'))
 const file=join(root,'content.json')
 t.after(()=>{unlinkSync(file);rmdirSync(root)})
 const command={action:'create',title:'合成',content:'示例文档'}
 writeFileSync(file,JSON.stringify(command))
 const view:any=await runCli(['data-intent',file],async()=>assert.fail('不能联网'))
 assert.equal(view.input_ref,digest(command))
 assert.equal(view.reviewed,digest([command.title,command.content]))
 assert.equal(view.write,true)
 assert.doesNotMatch(JSON.stringify(view),/示例文档/)
 writeFileSync(file,JSON.stringify({action:'execute'}))
 await assert.rejects(runCli(['data-intent',file]))
})

import {previewDelta} from '../.agents/skills/skillplus/scripts/share.ts'
test('本地增量预览按稳定题号去重，冲突阻止自动合并，变更来源须单独建库',()=>{
 const a={uid:'a',content:'材料'}
 const b={uid:'b',content:'材料'}
 const base={author:'a',database_id:'db',data_version:'1',records:[a]}
 const delta={...base,data_version:'2',records:[a,b,{...a,content:'不同内容'}]}
 const result=previewDelta(base,delta)
 assert.equal(result.conflicts,1)
 assert.equal(result.skipped,1)
 assert.equal(result.added,1)
 assert.equal(result.commit,false)
 assert.equal(result.base_digest,digest(base))
 assert.doesNotMatch(JSON.stringify(result),/材料|不同内容/)
 assert.throws(()=>previewDelta(base,{...delta,database_id:'db-2'}))
 assert.throws(()=>previewDelta(base,{...delta,author:'b'}))
})

test('预览复用标准回执并按实际上传字节校验，拒绝过期头和换库',async t=>{
 const root=mkdtempSync(join(tmpdir(),'preview-check-'))
 const file=join(root,'delta.json'),receipt=join(root,'base.json')
 t.after(()=>{unlinkSync(file);unlinkSync(receipt);rmdirSync(root)})
 const old={author:'creator',database_id:'db',data_version:'1',records:[{uid:'a',content:'内容'}]}
 const base={id:'11111111-1111-1111-1111-111111111111',source_digest:digest(old)}
 const delta={...old,data_version:'2',append_to:base,records:[{uid:'b',content:'新内容'}]}
 const content=JSON.stringify(delta,null,2)+'\n'
 writeFileSync(file,content)
 writeFileSync(receipt,JSON.stringify({...base,head_id:base.id,dataset:old}))
 const view:any=await runCli(['data-preview',file,'--base-file',receipt])
 assert.equal(view.reviewed,digest(content))
 assert.equal(view.commit,true)
 assert.equal(previewDelta(old,{...old,data_version:'2'}).commit,false)
 assert.throws(()=>previewDelta({...base,dataset:old,head_id:'old'},delta))
 assert.throws(()=>previewDelta({...base,dataset:old},{...delta,append_to:{...base,source_digest:'wrong'}}))
})

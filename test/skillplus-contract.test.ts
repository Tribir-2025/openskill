import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {client} from '../.agents/skills/skillplus/scripts/skillplus.ts'
import {routes,type Handler} from '../src/routes.ts'
import {database} from './database.ts'
import {service} from './approved.ts'
import {sample} from './standalone.ts'
import {digest} from '../src/db.ts'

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

test('受信宿主 v1 的调用路径与服务端注册表一致',t=>{
  const {handlers}=setup(t)
  const source=readFileSync(new URL('../.agents/skills/skillplus/scripts/host_v1.py',import.meta.url),'utf8')
  assert.match(source,/^API_VERSION = 1$/m)
  const paths=new Set<string>()
  for(const [,template] of source.matchAll(/"(\/v1\/[^"]+)"/g)){
    const path=template.replaceAll(/\{[^}]+\}/g,':')
    const variants=path==='/v1/tasks/:/:'?['renew','status','cancel'].map(a=>'/v1/tasks/:'+ '/'+a):
      path==='/v1/resources/:'?['interview-papers','read','authorize'].map(a=>'/v1/resources/'+a):[path]
    for(const p of variants) paths.add(p)
  }
  const supported=new Set([...handlers.keys()].filter(k=>k.includes(' /v1/')).map(k=>k.split(' ')[1].replace(/:\w+/g,':')))
  for(const path of paths)assert.ok(supported.has(path),'服务缺少宿主路由 '+path)
  for(const path of supported){
    if(path.startsWith('/v1/trials/')||path==='/v1/database-offers/:/status')continue
    assert.ok(paths.has(path),'请评估新增接口并同步 SkillPlus 或标明非宿主路由 '+path)
  }
})

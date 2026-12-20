import {test} from 'node:test'
import assert from 'node:assert/strict'
import {database} from './database.ts'
import {service} from './approved.ts'
import {routes,type Handler} from '../src/routes.ts'
import {digest} from '../src/db.ts'
import {sample} from './standalone.ts'

const scope={channel:'public',app:'web',purpose:'learn'}
function setup(){
  const {pool,sqlite}=database()
  const api=service(pool)
  const add=(id:string,rank=1,changes={})=>{
    const archive=sample(id)
    const m={skill_id:id,version:'1.0.0+build',name:id,category:'business',publisher:'teacher',
      package_digest:digest(archive),sources:[],capabilities:[],dependencies:[],datasets:[],...changes}
    return api.publish({...scope,rank,reviewed:true,permitted:true,manifest_digest:digest(m)},m,archive)
  }
  const handlers=new Map<string,Handler>()
  const reject=async()=>{throw Error('公共目录不应调用身份接口')}
  routes({get:(path,h)=>handlers.set('GET '+path,h),post:(path,h)=>handlers.set('POST '+path,h)},
    api,{member:reject,owner:reject})
  const list=async (query:Record<string,string>)=>await handlers.get('GET /v1/catalog')!(
    {query:{...scope,...query},params:{},body:null}) as {items:{skill_id:string}[],next_cursor:string|null}
  return {sqlite,add,list,handlers}
}

test('v5_t07 对外目录字段及摘要必须能原样跨宿主消费',async()=>{
  const {add,list}=setup()
  for (const change of [{sources:[' ']},{publisher:' 老师'},{name:'字'.repeat(513)},
    {version:'1/2'},{version:'..'},{dependencies:[null]},{capabilities:['']},{sources:['字'.repeat(512)].concat(Array(128).fill('字'.repeat(512)))}]){
    await assert.rejects(add('math',1,change),/目录/)
  }
  await add('math')
  assert.equal((await list({})).items[0].skill_id,'math')
})

test('v5_t07 目录按排序位和标识分页，异常旧版单独跳过，MCP 可续读',async()=>{
  const {add,list,sqlite,handlers}=setup()
  await add('book',2)
  await add('test',1)
  await add('math',1)
  const first=await list({limit:'1'})
  assert.deepEqual(first.items.map(s=>s.skill_id),['math'])
  assert.ok(first.next_cursor)
  const next=await list({cursor:first.next_cursor})
  assert.deepEqual(next.items.map(s=>s.skill_id),['test','book'])
  assert.equal(next.next_cursor,null)
  const call=await handlers.get('POST /mcp')!({query:{},params:{},body:{
    jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'catalog.search',arguments:{...scope,cursor:first.next_cursor,limit:1}}
  }}) as {result:{structuredContent:typeof first}}
  assert.deepEqual(call.result.structuredContent.items.map(s=>s.skill_id),['test'])
  await assert.rejects(list({cursor:'oops'}))
  await assert.rejects(list({limit:'51'}))
  await assert.rejects(list({cursor:first.next_cursor,channel:'other'}))
  sqlite.exec("UPDATE skill_version SET manifest='{}' WHERE skill_id='math'")
  assert.deepEqual((await list({})).items.map(s=>s.skill_id),['test','book'])
})

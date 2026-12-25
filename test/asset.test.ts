import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {digest} from '../src/db.ts'
import {artifact,validateBundle,listScenes} from '../src/artifacts.ts'
import {database} from './database.ts'

const make=(name:string)=>({title:name,license:'CC0-1.0',origin:'synthetic',runtime:'scene-v1',entry:'scene.json',
 permissions:[],dependencies:[],files:[['scene.json',JSON.stringify({steps:[{label:name,x:1,y:2,ms:1000}]})],
 ['source.ts','export const x=1']].map(([path,content])=>({path,content,sha256:digest(content)}))})
test('制品路径、运行时、权限、依赖、数值与摘要关闭式校验',()=>{
 const b=make('演示')
 validateBundle(b)
 for(const bad of [{runtime:'node'},{entry:'../demo'},{permissions:['net']},{dependencies:['xyz']},
    {files:[...b.files,b.files[0]]},{files:[{...b.files[0],content:'{}'},b.files[1]]},
    {files:[{path:'scene.json',content:'{}',sha256:digest('{}')},b.files[1]]}]){
   assert.throws(()=>validateBundle({...b,...bad}))
 }
})
test('制品提交、切换、重放、撤权、撤回、恢复与播放用途隔离',async t=>{
 const {pool,sqlite}=database()
 const folder=await mkdtemp(join(tmpdir(),'sandbox-'))
 t.after(async()=>{sqlite.close();await rm(folder,{recursive:true})})
 sqlite.exec(readFileSync(new URL('../src/artifact-schema.sql',import.meta.url),'utf8'))
 sqlite.exec("INSERT INTO principal_link VALUES('web','a',1,'p',1),('web','b',1,'q',1)")
 const user=(subject:string)=>({host:'web',subject,owner_version:1})
 const author=digest(['web','a',1,'p']),reader=digest(['web','b',1,'q'])
 const doc='demo',bundle=make('演示'),sha=digest(bundle)
 const policy={folder,identities:{author,reader},approved:[{author,doc,sha}]}
 let now=1
 const send=(actor:string,op:string,values:object={},id=randomUUID())=>artifact(pool,()=>now,100000,user(actor),id,
   {action:'artifact',op,doc,...values},policy,async()=>({status:'clean',engine:'test'}))
 const visible=async()=>{
   const db=await pool.connect()
   try{return await listScenes(db,user('b'),'q',policy)}finally{db.release()}
 }
 const stage=await send('a','stage',{bundle})
 assert.equal(stage.sha,sha)
 await assert.rejects(send('b','promote',{epoch:0,sha}))
 const id=randomUUID()
 const promote=await send('a','promote',{epoch:0,sha},id)
 assert.deepEqual(await send('a','promote',{epoch:0,sha},id),promote)
 await assert.rejects(send('a','withdraw',{epoch:1},id))
 assert.equal(promote.epoch,1)
 await assert.rejects(send('b','describe'))
 await send('a','grant',{reader:'reader',scope:'play',epoch:1})
 assert.equal((await visible())[0].sha,sha)
 const access=await send('b','play',{epoch:2})
 await assert.rejects(send('b','source',{epoch:2}))
 const read=()=>send('b','chunk',{epoch:2,ticket:access.ticket,index:0})
 assert.equal((await read()).content,bundle.files[0].content)
 policy.approved.push({author,doc,sha})
 assert.deepEqual(await visible(),[])
 await assert.rejects(read())
 policy.approved.pop()
 Object.assign(policy.approved[0],{skill:{skill_id:'hidden',version:'1',package_digest:'f'.repeat(64)}})
 assert.deepEqual(await visible(),[])
 await assert.rejects(read())
 await assert.rejects(send('b','play',{epoch:2}))
 policy.approved=[{author,doc,sha}]
 await assert.rejects(send('a','chunk',{epoch:2,ticket:access.ticket,index:0}))
 now+=31000
 await assert.rejects(read())
 const ticket=(await send('b','play',{epoch:2})).ticket
 await send('a','revoke',{epoch:2,reader:'reader',scope:'play'})
 assert.deepEqual(await visible(),[])
 await assert.rejects(send('b','chunk',{epoch:2,ticket,index:0}))
 await send('a','withdraw',{epoch:3})
 await assert.rejects(send('a','describe'))
 assert.equal((await send('a','rollback',{epoch:4,sha})).epoch,5)
 await assert.rejects(send('b','describe'))
 policy.approved=[]
 await assert.rejects(send('a','describe'))
})

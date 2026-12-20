import {test} from 'node:test'
import assert from 'node:assert/strict'
import {guest,identity} from '../src/accounts/authorization.ts'
import {digest} from '../src/db.ts'
import {type Dataset,projectRecord,type Review} from '../src/datasets/hosting.ts'
import {scanOne} from '../src/registry/scanner.ts'
import {buildApp} from '../src/server.ts'
import {database} from './database.ts'
import {session} from '../.agents/skills/skillplus/scripts/account.ts'

test('向已有库分批追加，丢失回执后断点续传，只创建一个完整待审版本',async t=>{
  const {save,request,count,scan,submit}=setup(t)
  const base=(await save(typed)).data
  const records=Array.from({length:340},(_,i)=>({...typed.records[0],uid:'extra-'+i,
    content:'请比较这两个数的大小。'+String(i)+'甲'.repeat(2140)}))
  const delta={...typed,data_version:'2',records:[...typed.records,...records]}
  const result={...delta,records:[...typed.records,...records]}
  let fail=true,first=0
  const origin='https://store.example'
  const api=session(origin,async(url,options)=>{
    const path=String(url).slice(origin.length+4)
    const input=options?.body?JSON.parse(String(options.body)):undefined
    const response=await request('author',path,input)
    if(input?.action==='part' && input.index===0){
      first++
      if(fail){fail=false;throw Error('断开')}
    }
    return Response.json(response.data,{status:response.status})
  },{origin,access_token:'author'})
  assert.ok(Buffer.byteLength(JSON.stringify(delta))>2*1024*1024)
  await assert.rejects(api.appendData(base.id,base.source_digest,delta),/断开/)
  assert.equal(count('private_dataset'),1)
  const done=await api.appendData(base.id,base.source_digest,delta)
  assert.equal(first,1)
  assert.equal(done.source_digest,digest(result))
  assert.equal(done.scan,'pending')
  assert.equal((await api.appendData(base.id,base.source_digest,delta)).id,done.id)
  assert.equal(count('private_dataset'),2)
  assert.equal(count('dataset_append_part'),0)
  assert.deepEqual((await api.data(done.id)).dataset,result)
  assert.deepEqual((await api.data(base.id)).dataset,typed)
  assert.equal((await submit(done.id,result)).status,409)
  await scan();await scan()
  assert.equal((await submit(done.id,result)).status,200)
})

test('追加按作者、基线和内容隔离，拒绝丢片、冲突、串库和旧版本分叉',async t=>{
  const {save,request,count}=setup(t)
  const base=(await save()).data
  const url=mine+'/'+base.id+'/append'
  const next={...item,uid:'second'}
  const meta={base_digest:base.source_digest,database_id:source.database_id,data_version:'2',
    delta_digest:digest([next]),parts:1}
  const chunk={...meta,action:'part',index:0,records:[next]}
  const call=(payload:object)=>request('author',url,payload)
  for(const u of ['reader','other','guest','skill'])assert.notEqual((await request(u,url,chunk)).status,200)
  for(const change of [{database_id:'wrong'},{index:1},{base_digest:digest('other')},{parts:0},
    {records:[{...next,content:'token=invalid'}]},{data_version:'1'}])
    assert.notEqual((await call({...chunk,...change})).status,200)
  assert.equal(count('dataset_append_part'),0)
  assert.equal((await call({...meta,action:'commit'})).status,409)
  assert.equal((await call(chunk)).status,200)
  assert.equal((await call(chunk)).status,200)
  assert.equal((await call({...chunk,records:[item]})).status,409)
  assert.equal((await call({...meta,action:'cancel',data_version:'other'})).status,409)
  assert.equal((await call({...meta,action:'cancel'})).status,200)
  const conflict={...chunk,records:[{...item,content:'改动旧题'}]}
  conflict.delta_digest=digest(conflict.records)
  assert.equal((await call(conflict)).status,200)
  assert.equal((await call({...meta,delta_digest:conflict.delta_digest,action:'commit'})).status,409)
  await call({...meta,delta_digest:conflict.delta_digest,action:'cancel'})
  assert.equal((await call(chunk)).status,200)
  await save({...source,data_version:'3'})
  await save(source)
  assert.equal((await call({...meta,action:'commit'})).status,409)
  assert.equal(count('private_dataset'),2)
})

const config={issuer:'https://id.example/realm',audience:'https://store.example',clientId:'api',
  agentClients:['agent'],reviewClient:'console',mfa:'2'}
const author=identity(config.issuer,'author'),reviewer=identity(config.issuer,'reviewer')
const item={uid:'first',scope:'第一章',content:'请比较三分之一与四分之一的大小。'}
const source:Dataset={database_id:'fractions',data_version:'1',author,records:[item]}
const typed:Dataset={...source,records:[{...item,question:{format:'choice-v1',type:'single_choice',
  difficulty:'easy',topic_path:['数学','分数比较'],options:[{id:'A',text:'前者更大'},{id:'B',text:'后者更大'}],
  correct_ids:['A'],origin_sha256:digest('合成题源'),locator:'第 1 页',authority_digest:digest('合成依据')}}]}
const questionReview={reviewer,rights_digest:digest('合成许可'),review_digest:digest('合成复核'),answer_verified:true}
function evidence(data:Dataset):Review {
  return {source_digest:digest(data),reviewed:true,permitted:true,quality:data.records.map(record=>({
    record_digest:digest(record),complete:true,safe_for_practice:true,...(record.question?{question_review:questionReview}:{})
  }))}
}
const mine='me/datasets',queue='admin/dataset-reviews'
function setup(t:import('node:test').TestContext) {
  const {pool,sqlite}=database()
  let now=1800000000000
  const clock=()=>now
  const resolve=async(token:string)=>{
    const staff=['reviewer','self','outsider'].includes(token)
    const sub=token==='self'||token==='reader'?'author':token
    return {active:true,token_type:'Bearer',iss:config.issuer,aud:config.audience,sub,
      client_id:staff?'console':'agent',iat:now/1000,auth_time:now/1000,acr:'2',exp:now/1000+300,
      scope:staff?'review:decide':token==='reader'?'dataset:read':
        token==='skill'?'library:read library:write publication:submit':'dataset:read dataset:write dataset:submit'}
  }
  const app=buildApp(pool,{issuers:{}},clock,undefined,{config,resolve})
  t.after(async()=>{await app.close();sqlite.close()})
  for(const id of [author,reviewer])sqlite.prepare('INSERT INTO review_admin(principal_id,active) VALUES (?,1)').run(id)
  async function request(user:string,path:string,payload?:object) {
    const headers=user?{authorization:user==='guest'?'Guest '+guest():'Bearer '+user}:{}
    const response=await app.inject({url:'/v1/'+path,method:payload?'POST':'GET',headers,...(payload?{payload}:{})})
    return {status:response.statusCode,data:response.json()}
  }
  const scan=()=>scanOne(pool,async()=>({status:'clean',engine:'合成扫描器'}),clock)
  const save=(dataset:Dataset=source)=>request('author',mine,dataset)
  const submit=(id:string,data:Dataset=source)=>request('author',mine+'/'+id+'/submit',{source_digest:digest(data)})
  const pending=async(data:Dataset=source)=>{
    const {id}=(await save(data)).data
    assert.equal(await scan(),true)
    const entry=await submit(id,data)
    assert.equal(entry.status,200)
    const path=queue+'/'+entry.data.id
    const approve={decision:'approve',reason:'合成复核',review_digest:entry.data.review_digest,review:evidence(data)}
    return {id,path,approve,entry:entry.data}
  }
  const count=(table:string)=>sqlite.prepare('SELECT COUNT(*) n FROM '+table).get()!.n
  return {save,request,submit,scan,pool,sqlite,clock,tick:()=>now+=61000,pending,count}
}

test('多版本旧库由作者显式选定基线，不能改选、覆盖历史同内容版本或取消下一批',async t=>{
  const {save,request,sqlite,count}=setup(t)
  const extra={...item,uid:'new'}
  const one=(await save({...source,records:[item,extra]})).data
  const two=(await save({...source,data_version:'2'})).data
  sqlite.exec('DELETE FROM dataset_head')
  const path=mine+'/'+two.id
  const call=(body:object)=>request('author',path+'/append',body)
  const chunk={action:'part',base_digest:two.source_digest,database_id:two.database_id,data_version:'1',
    delta_digest:digest([extra]),parts:1,index:0,records:[extra]}
  assert.equal((await call(chunk)).status,409)
  assert.equal((await call({action:'select',base_digest:two.source_digest})).status,200)
  assert.equal((await request('author',mine+'/'+one.id+'/append',{action:'select',base_digest:one.source_digest})).status,409)
  assert.equal((await call(chunk)).status,409)
  assert.equal((await call({...chunk,data_version:'3'})).status,200)
  const op=(await request('author',path)).data.pending_append
  assert.match(op,/^[a-f0-9]{64}$/)
  assert.equal((await call({action:'discard',operation:op})).status,200)
  assert.equal((await call({...chunk,data_version:'4'})).status,200)
  assert.equal((await call({action:'discard',operation:op})).status,409)
  assert.equal(count('dataset_append_part'),1)
  assert.equal(count('private_dataset'),2)
})

test('大库完整审核凭证允许超过 2 MiB，缺少一题凭证仍拒绝',async t=>{
  const {save,request,scan,submit,count}=setup(t)
  const base=(await save(typed)).data
  const records=Array.from({length:6000},(_,i)=>({...typed.records[0],uid:'row-'+i}))
  const source={...typed,data_version:'2',records:[...typed.records,...records]}
  const parts=20
  const meta={database_id:source.database_id,data_version:'2',base_digest:base.source_digest,parts,delta_digest:digest(records)}
  const path=mine+'/'+base.id+'/append'
  for(let index=0;index<parts;index++){
    const chunk=records.slice(index*300,(index+1)*300)
    assert.equal((await request('author',path,{...meta,action:'part',index,records:chunk})).status,200)
  }
  const done=await request('author',path,{...meta,action:'commit'})
  assert.equal(done.status,200)
  await scan();await scan()
  const entry=await submit(done.data.saved.id,source)
  const decision={decision:'approve',reason:'合成审核凭证',review_digest:entry.data.review_digest,review:evidence(source)}
  assert.ok(Buffer.byteLength(JSON.stringify(decision))>2*1024*1024)
  const url=queue+'/'+entry.data.id+'/decision'
  const missing={...decision,review:{...decision.review,quality:decision.review.quality.slice(1)}}
  assert.notEqual((await request('reviewer',url,missing)).status,200)
  assert.equal(count('dataset_record'),0)
  assert.equal((await request('reviewer',url,decision)).status,200)
  assert.equal(count('dataset_record'),6001)
})

test('完整重放相同记录不生成空版本，错误摘要不发布，取消可恢复',async t=>{
  const {save,request,count}=setup(t)
  const base=(await save()).data
  const call=(input:object)=>request('author',mine+'/'+base.id+'/append',input)
  const meta={base_digest:base.source_digest,database_id:source.database_id,data_version:'2',parts:1,
    delta_digest:digest([item])}
  await call({...meta,action:'part',index:0,records:[{...item,uid:'wrong'}]})
  assert.equal((await call({...meta,action:'commit'})).status,409)
  await call({...meta,action:'cancel'})
  await call({...meta,action:'part',index:0,records:[item]})
  assert.deepEqual((await call({...meta,action:'commit'})).data.saved,base)
  assert.equal(count('private_dataset'),1)
})

test('数据集只接收本人原文，不接受游客、技能授权、额外凭据或自报审核结果',async t=>{
  const {request,save,count}=setup(t)
  for(const [user,code] of [['',401],['guest',403],['skill',403],['reader',403],['reviewer',403]] as const)
    assert.equal((await request(user,mine,source)).status,code)
  assert.equal((await request('other',mine,source)).status,403)
  for(const input of [{reviewed:true},{credentials:'example'},{review:evidence(source)},
    {records:[{...item,question_review:questionReview}]},{records:[{...item,content:'password=example'}]},
    {records:[{...typed.records[0],question:{...typed.records[0].question,token:'example'}}]}])
    assert.equal((await request('author',mine,{...source,...input})).status,400)
  assert.equal(count('private_dataset'),0)
  const draft={...source,records:[{...item,content:'待补充'}]}
  const first=await save(draft)
  assert.equal(first.status,200)
  assert.deepEqual(first.data,{id:first.data.id,database_id:source.database_id,data_version:'1',
    source_digest:digest(draft),scan:'pending'})
  assert.deepEqual(await save(draft),first)
  assert.equal((await save()).status,409)
  assert.equal((await request('other',mine+'/'+first.data.id)).status,404)
  assert.deepEqual((await request('other',mine)).data.items,[])
  assert.deepEqual((await request('reader',mine+'/'+first.data.id)).data.dataset,draft)
  assert.equal((await request('reader',mine+'/'+first.data.id+'/submit',{source_digest:digest(draft)})).status,403)
  assert.equal((await request('reviewer',queue)).data.items.length,0)
  assert.equal(count('hosted_dataset'),0)
})

test('数据集扫描失败和检出不得提审，本人仍可修改后另存，敏感材料不能通过',async t=>{
  const {save,submit,scan,pool,clock,tick,request,count}=setup(t)
  const {id}=(await save()).data
  assert.equal((await submit(id)).status,409)
  await scanOne(pool,async()=>{throw Error('断开')},clock)
  assert.equal((await submit(id)).status,409)
  assert.equal(await scan(),false)
  tick()
  let bytes=''
  await scanOne(pool,async contents=>{
    bytes=contents.toString()
    return {status:'infected',engine:'合成扫描器'}
  },clock)
  assert.deepEqual(JSON.parse(bytes),source)
  const original=(await request('author',mine+'/'+id)).data
  assert.equal(original.scan,'infected')
  assert.deepEqual(original.dataset,source)
  assert.equal((await submit(id)).status,409)
  const sensitive={...source,data_version:'2',records:[{...item,content:'ghp_'+'0'.repeat(36)}]}
  assert.equal((await save(sensitive)).status,400)
  assert.equal(count('private_dataset'),1)
  assert.equal(count('hosted_dataset'),0)
})

test('仅本人可提审和撤回，管理员独立查看、退回和复审，旧决定和调包均失效',async t=>{
  const {request,submit,pending,sqlite,count}=setup(t)
  const {id,path,approve,entry}=await pending()
  assert.deepEqual((await submit(id)).data,entry)
  assert.equal((await request('author',mine+'/'+id+'/submit',{source_digest:digest('错误版本')})).status,409)
  assert.equal((await request('other',mine+'/'+id+'/submit',{source_digest:digest(source)})).status,404)
  assert.equal((await request('outsider',path)).status,403)
  assert.equal((await request('self',queue)).data.items.length,0)
  assert.equal((await request('self',path)).status,403)
  assert.equal((await request('self',path+'/decision',approve)).status,403)
  assert.equal((await request('author',path+'/decision',approve)).status,403)
  assert.deepEqual((await request('reviewer',path)).data.dataset,source)
  const withdraw='me/dataset-reviews/'+entry.id+'/withdraw'
  assert.equal((await request('other',withdraw,{})).status,404)
  assert.equal((await request('author',withdraw,{})).status,200)
  assert.equal((await request('reviewer',path)).status,409)
  assert.equal((await request('reviewer',path+'/decision',approve)).status,409)
  const second=(await submit(id)).data
  assert.notEqual(second.review_digest,entry.review_digest)
  const decision=queue+'/'+second.id+'/decision'
  assert.equal((await request('reviewer',decision,approve)).status,409)
  const reject={decision:'reject',reason:'请补充来源',review_digest:second.review_digest}
  assert.equal((await request('reviewer',decision,{...reject,reason:'Bearer synthetic-untrusted-example'})).status,400)
  assert.equal((await request('reviewer',decision,reject)).status,200)
  const owned=(await request('author',mine+'/'+id)).data
  assert.ok(owned.reviews.some((r:{reason:string})=>r.reason==='请补充来源'))
  const third=(await submit(id)).data
  sqlite.prepare('UPDATE private_dataset SET archive=? WHERE id=?').run(JSON.stringify(typed),id)
  assert.notEqual((await request('reviewer',queue+'/'+third.id+'/decision',{...approve,review_digest:third.review_digest})).status,200)
  assert.equal(count('hosted_dataset'),0)
})

test('选择题须有当前审核人的独立答案和传播权凭证，完整批准才可进入托管库，查询投影不含答案',async t=>{
  const {pending,request,sqlite,count,submit}=setup(t)
  const {id,path,approve}=await pending(typed)
  const decide=(change:object)=>request('reviewer',path+'/decision',{...approve,...change})
  const proof=approve.review.quality[0]
  const checked=(change:object)=>({review:{...approve.review,quality:[{...proof,...change}]}})
  for(const invalid of [{review:undefined},{review:{...approve.review,permitted:false}},
    {review:{...approve.review,reviewed:false}}, {review:{...approve.review,source_digest:digest('替换')}},
    checked({complete:false}),checked({record_digest:digest('调包')}),checked({safe_for_practice:false}),
    checked({question_review:undefined}),checked({question_review:{...questionReview,reviewer:'其他人'}}),
    checked({question_review:{...questionReview,answer_verified:false}})])
    assert.notEqual((await decide(invalid)).status,200)
  assert.equal(count('hosted_dataset'),0)
  assert.equal((await decide({})).status,200)
  assert.equal((await decide({})).status,409)
  assert.equal((await submit(id,typed)).status,409)
  const stored=sqlite.prepare('SELECT * FROM dataset_record').get()!
  const shown=projectRecord(stored,digest(typed),item.scope,author)
  assert.ok('question' in shown)
  assert.ok(!JSON.stringify(shown).includes('correct_ids'))
  for(const table of ['database_trial','dataset_grant','database_order','publication'])assert.equal(count(table),0)
})

test('普通记录也走原质量门，失败不占用库号，作者不能以新版本替换他人的正式数据库',async t=>{
  const {pending,request,scan,count}=setup(t)
  const bad=await pending({...source,records:[{...item,content:'答案：A'}]})
  assert.notEqual((await request('reviewer',bad.path+'/decision',bad.approve)).status,200)
  assert.equal(count('dataset_publisher'),0)
  const ok=await pending({...source,data_version:'2'})
  assert.equal((await request('reviewer',ok.path+'/decision',ok.approve)).status,200)
  const other={...source,author:identity(config.issuer,'other'),data_version:'3'}
  const saved=await request('other',mine,other)
  assert.equal(saved.status,200)
  await scan()
  const submitted=await request('other',mine+'/'+saved.data.id+'/submit',{source_digest:digest(other)})
  assert.equal(submitted.status,200)
  const attempt=await request('reviewer',queue+'/'+submitted.data.id+'/decision',
    {...ok.approve,review_digest:submitted.data.review_digest,review:evidence(other)})
  assert.equal(attempt.status,409)
  assert.equal(count('hosted_dataset'),1)
})

test('私库和审核队列按主体分页，摘要列表不泄露正文，游客和无权限用户不能读取',async t=>{
  const {pending,request}=setup(t)
  for(let i=1;i<=26;i++)await pending({...source,data_version:String(i)})
  for(const [user,path] of [['reader',mine],['reviewer',queue]]){
    const first=await request(user,path)
    assert.equal(first.data.items.length,25)
    assert.ok(first.data.next)
    const next=await request(user,path+'?after='+first.data.next)
    assert.equal(next.data.items.length,1)
    assert.equal(next.data.next,null)
    const ids=first.data.items.concat(next.data.items).map((entry:{id:string})=>entry.id)
    assert.equal(new Set(ids).size,26)
    assert.ok(!JSON.stringify([first,next]).includes(item.content))
    assert.equal((await request(user,path+'?after=bad')).status,400)
    assert.equal((await request('guest',path)).status,403)
    assert.equal((await request('skill',path)).status,403)
  }
  assert.deepEqual((await request('other',mine)).data.items,[])
  assert.deepEqual((await request('self',queue)).data.items,[])
})

test('过期扫描的迟到成功不得清除后续风险，失效扫描凭证不得替换旧审核原件',async t=>{
  const {save,clock,pool,tick,request,submit,pending,sqlite,count}=setup(t)
  const {id}=(await save()).data
  const started=Promise.withResolvers<void>(),complete=Promise.withResolvers<void>()
  const old=scanOne(pool,async()=>{
    started.resolve()
    await complete.promise
    return {status:'clean',engine:'较早的合成扫描器'}
  },clock)
  await started.promise
  tick()
  await scanOne(pool,async()=>({status:'infected',engine:'后续合成扫描器'}),clock)
  complete.resolve()
  await old
  assert.equal((await request('author',mine+'/'+id)).data.scan,'infected')
  assert.equal((await submit(id)).status,409)
  const next=await pending({...source,data_version:'2'})
  sqlite.prepare("UPDATE private_dataset SET scan_digest='错误回执' WHERE id=?").run(next.id)
  assert.equal((await request('reviewer',next.path+'/decision',next.approve)).status,409)
  assert.equal(count('hosted_dataset'),0)
})

test('迁移前已正式托管的库号仍归原作者，不能用新版本接管',async t=>{
  const {pending,request,sqlite,count}=setup(t)
  sqlite.prepare('INSERT INTO hosted_dataset(database_id,data_version,author,source_digest,record_count) VALUES (?,?,?,?,1)')
    .run(source.database_id,'0','已登记作者',digest('旧版本'))
  const {path,approve}=await pending()
  assert.equal((await request('reviewer',path+'/decision',approve)).status,409)
  assert.equal(count('dataset_publisher'),0)
  assert.equal(count('hosted_dataset'),1)
})

test('2500 条短记录的逐条审核凭证可提交，普通数据和管理员决定分别限 256 KiB 与 2 MiB',async t=>{
  const {pending,save,request,count}=setup(t)
  const records=Array.from({length:2500},(_,i)=>({uid:'q'+i,scope:'算术',content:`求 ${i} 与 1 的和。`}))
  const {path,approve}=await pending({...source,records})
  const url=path+'/decision'
  assert.ok(Buffer.byteLength(JSON.stringify(approve))>256*1024)
  assert.equal((await save({...source,data_version:'2',records:[{...item,content:'x'.repeat(256*1024)}]})).status,413)
  assert.equal((await request('reviewer',url,{...approve,reason:'x'.repeat(2*1024*1024)})).status,413)
  assert.equal(count('dataset_record'),0)
  assert.equal((await request('reviewer',url,approve)).status,200)
  assert.equal(count('dataset_record'),2500)
  assert.equal((await request('author',url,approve)).status,403)
})

test('审核后按原图位交付公开 PNG 路径，原图和 SVG 依据仅保留在私库',async t=>{
  const {pending,request,sqlite,save}=setup(t)
  const sha256=digest('公开图'),path='/api/v1/cloud/question-assets/'+'c'.repeat(32)+'/'+sha256+'.png'
  const visible={path,image_id:'img_1',sha256,width:360,height:222,bytes_size:3760}
  const stem_image={...visible,original_sha256:digest('原图'),registered_svg_sha256:digest('重绘')}
  const content=item.content+'\n[图片#1]'
  const question={...typed.records[0].question!,stem_image,explanation:'通分比较。',
    answer_explanation:{status:'ready',version:1,original_answer:'A. 前者更大',original_explanation:'通分比较。',
      markdown:'先统一分母为十二，再比较两个分子。'}}
  const data={...typed,records:[{...item,content,question}]} as Dataset
  assert.equal((await save({...data,records:[{...item,content,question:{...question,
    stem_image:{...stem_image,object_key:'私有文件'}}}]} as Dataset)).status,400)
  const {path:review,approve}=await pending(data)
  assert.equal((await request('reviewer',review+'/decision',approve)).status,200)
  const stored=sqlite.prepare('SELECT * FROM dataset_record').get()!
  assert.deepEqual(JSON.parse(String(stored.question_json)).question.stem_image,stem_image)
  const result=projectRecord(stored,digest(data),item.scope,author)
  assert.ok('question' in result && 'stem_image' in result.question)
  assert.deepEqual(result.question.stem_image,visible)
  assert.ok(!JSON.stringify(result).includes(stem_image.original_sha256))
  assert.throws(()=>projectRecord({...stored,question_json:String(stored.question_json).replace(path,path+'?other')},
    digest(data),item.scope,author))
})

test('结构化整卷可超过 256 KiB，普通草稿、混合数据和超限请求仍拒绝',async t=>{
  const {save,request,pending,submit,count}=setup(t)
  const long={...typed,records:Array.from({length:66},(_,i)=>({...typed.records[0],uid:'q'+i,
    content:'请根据以下材料比较大小。'+'分数比较练习。'.repeat(740)}))}
  assert.ok(Buffer.byteLength(JSON.stringify(long))>1024000)
  assert.equal((await save({...long,records:[...long.records,item]})).status,413)
  assert.equal((await save({...long,records:[...long.records,...long.records,...long.records]})).status,413)
  assert.equal((await request('author','me/skills',long)).status,413)
  const first=await save(long)
  assert.equal(first.status,200)
  assert.deepEqual(await save(long),first)
  assert.equal((await submit(first.data.id,long)).status,409)
  assert.deepEqual((await request('author',mine+'/'+first.data.id)).data.dataset,long)
  const {path,approve}=await pending(long)
  assert.deepEqual((await request('reviewer',path)).data.dataset,long)
  assert.equal((await request('reviewer',path+'/decision',approve)).status,200)
  assert.equal(count('dataset_record'),66)
})

test('单层知识点与卷后原解经作者私库、独立复审、托管后仍只在授权题面显示原知识点',async t=>{
  const {pending,request,sqlite,count}=setup(t)
  const row=typed.records[0]
  const source_note={status:'source_only' as const,page:2,answer_page:7,number:1,explanation:'通分可知，四份中的一份更小。'}
  assert.ok(row.question?.format==='choice-v1')
  const q={...row.question,source_topic_path:['分数比较'],source_note,explanation:'',
    answer_explanation:{status:'ready' as const,version:1 as const,original_answer:'A. 前者更大',
      original_explanation:'',markdown:'把两数都化为分母十二的分数，前者分子为四，后者为三，因此前者较大。'}}
  const data={...typed,records:[{...row,question:q}]}
  for(const bad of [{source_topic_path:['其他']},{source_topic_path:undefined},{source_note:{...source_note,answer_page:1}},
      {source_note:{...source_note,status:'ready'}},{source_note:{...source_note,other:true}},
      {source_note:{...source_note,explanation:q.answer_explanation.markdown}}]) {
    const result=await request('author',mine,{...typed,records:[{...row,question:{...q,...bad}}]})
    assert.equal(result.status,400)
  }
  assert.equal(count('private_dataset'),0)
  const {id,path,approve}=await pending(data)
  assert.deepEqual((await request('author',mine+'/'+id)).data.dataset,data)
  assert.deepEqual((await request('reviewer',path)).data.dataset,data)
  assert.equal((await request('reviewer',path+'/decision',approve)).status,200)
  const record=sqlite.prepare('SELECT * FROM dataset_record').get()!
  const shown=projectRecord(record,digest(data),row.scope,author)
  assert.ok('question' in shown && shown.question.format==='choice-v1')
  assert.deepEqual(shown.question.source_topic_path,q.source_topic_path)
  assert.ok(!JSON.stringify(shown).includes('explanation') && !JSON.stringify(shown).includes('source_note'))
})

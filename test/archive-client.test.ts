import {test,type TestContext} from 'node:test'
import {strict as assert} from 'node:assert'
import {createHash,randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,rmdir,unlink,writeFile} from 'node:fs/promises'
import {homedir,tmpdir} from 'node:os'
import {join} from 'node:path'
import {session} from '../.agents/skills/skillplus/scripts/account.ts'
import {run} from '../.agents/skills/skillplus/scripts/skillplus.ts'

const origin='https://example.test',grant='a'.repeat(64),author='b'.repeat(64),admin='c'.repeat(64)
const access={origin,access_token:randomUUID()},profile='e'.repeat(32)
const permissions=['authoring:delegate','dataset:read','dataset:write']
const args=['--archive',grant,'--origin',origin,'--profile',profile]
const path='/v1/admin/archives/'+grant
const sha=(s:string)=>createHash('sha256').update(s).digest('hex')
const id='00000000-0000-4000-8000-000000000001'
const dataset={author,data_version:'1',database_id:'practice',records:[{content:'计算三加五。',scope:'unit',uid:'first'}]}
const summary={id,database_id:'practice',data_version:'1',source_digest:sha(JSON.stringify(dataset)),scan:'clean'}
const base={...summary,dataset,reviews:[],head_id:id,pending_append:null}
const preview={database_id:'practice',data_version:'1',source_digest:summary.source_digest,
  author,record_count:1,review_digest:sha(JSON.stringify(['recover-archive-v1',grant,summary.source_digest]))}
const delta={database_id:'practice',data_version:'2',author,records:[{uid:'next',scope:'unit',content:'计算五加七。'}]}
// 固定使用规范键序的合成数据，独立构造预期整库，不调用客户端的合并逻辑。
const second={content:'计算五加七。',scope:'unit',uid:'next'}
const merged=(records:typeof dataset.records)=>sha(JSON.stringify({...dataset,data_version:'2',records}))
const saved={...summary,id:'00000000-0000-4000-8000-000000000002',data_version:'2',
  source_digest:merged([...dataset.records,second]),scan:'pending'}

test('历史版本题号逐字保留，新增记录仍拒绝不规范题号',async()=>{
  const data={...dataset,records:[{...dataset.records[0],uid:'first '}]}
  const prior={...base,dataset:data,source_digest:sha(JSON.stringify(data))}
  const reply={...saved,source_digest:merged([...data.records,second])}
  const append=(input:typeof delta)=>service([prior,{saved:reply}]).api.appendData(id,prior.source_digest,input)
  assert.deepEqual(await append(delta),reply)
  await assert.rejects(append({...delta,records:[{...second,uid:'next '}]}))
  for(const uid of ['\u200b','\x00','x'.repeat(513)]){
    const invalid={...dataset,records:[{...dataset.records[0],uid}]}
    const s=sha(JSON.stringify(invalid))
    const {api,calls}=service([{...base,dataset:invalid,source_digest:s}])
    await assert.rejects(api.appendData(id,s,delta))
    assert.equal(calls.length,1)
  }
})

async function isolated(t:TestContext){
  const home=await mkdtemp(join(tmpdir(),'archive-client-'))
  const key=process.platform==='win32'?'USERPROFILE':'HOME',previous=process.env[key]
  process.env[key]=home
  const dir=join(home,'.skillplus'),file=join(dir,sha(origin)+'-'+profile+'.json')
  const changes=join(home,'delta.json')
  t.after(async()=>{
    if(previous===undefined)delete process.env[key]
    else process.env[key]=previous
    await unlink(changes)
    await unlink(file)
    await rmdir(dir)
    await rmdir(home)
  })
  assert.equal(homedir(),home)
  await mkdir(dir,{mode:0o700})
  await writeFile(file,JSON.stringify(access),{mode:0o600})
  const bytes=JSON.stringify({...delta,append_to:{id,source_digest:summary.source_digest}})
  await writeFile(changes,bytes,{mode:0o600})
  return [changes,...args,'--reviewed',sha(bytes)]
}

function service(responses:object[],scopes=permissions,role='admin'){
  const calls:{method:string,url:string,body?:any}[]=[]
  const send:typeof fetch=async(input,options)=>{
    const url=String(input)
    if(url===origin+'/v1/account')return Response.json({id:admin,role,permissions:scopes})
    const body=options?.body?JSON.parse(String(options.body)):undefined
    calls.push({method:String(options?.method),url,body})
    const answer=responses.shift()
    if(!answer)return Response.json({},{status:404})
    return answer instanceof Response?answer:Response.json(answer)
  }
  const api=session(origin,send,access,undefined,grant)
  return {send,calls,api}
}

test('历史库预览只传空对象，确认绑定预览摘要和原私库版本',async t=>{
  await isolated(t)
  const confirmed={...preview,saved:summary}
  const {send,calls}=service([preview,confirmed])
  assert.deepEqual(await run(['data-restore',...args],send),preview)
  assert.deepEqual(await run(['data-restore',...args,'--reviewed',preview.review_digest],send),confirmed)
  assert.deepEqual(calls,[
    {method:'POST',url:origin+path+'/recover',body:{}},
    {method:'POST',url:origin+path+'/recover',body:{reviewed:preview.review_digest}}
  ])
})

test('历史库翻页和单版读取只能使用批准范围，读取和预览无需写权限',async t=>{
  await isolated(t)
  const list={items:[summary],next:null}
  const {send,calls}=service([list,base,preview],permissions.slice(0,2))
  assert.deepEqual(await run(['data-mine',...args,'--cursor',id],send),list)
  assert.deepEqual(await run(['data-reuse',id,...args],send),base)
  assert.deepEqual(await run(['data-restore',...args],send),preview)
  assert.deepEqual(calls.map(c=>c.url),[origin+path+'/datasets?after='+id,origin+path+'/datasets/'+id,origin+path+'/recover'])
  assert.deepEqual(calls.map(c=>c.method),['GET','GET','POST'])
})

test('批准编号与普通代办互斥，拒绝无会话、错误编号、越权命令及无目标恢复',async t=>{
  await isolated(t)
  const {send,calls}=service([])
  for(const input of [
    ['data-restore','--origin',origin,'--profile',profile],['data-restore','--archive',grant,'--origin',origin],
    ['data-restore',...args,'--owner',author],['data-restore',...args,'--reviewed',''],
    ['data-restore','多余参数',...args],['data-mine','--archive',grant.toUpperCase(),'--origin',origin,'--profile',profile],
    ...['mine','save','account','login','data-save','data-select','data-discard','data-submit','data-withdraw'].map(cmd=>[cmd,...args])
  ])await assert.rejects(run(input,send))
  assert.equal(calls.length,0)
  assert.throws(()=>session(origin,send,access,author,grant))
  assert.throws(()=>session(origin,send,undefined,undefined,grant))
})

test('历史会话即便持有其他权限也不能访问普通私库、另建库、选基线或提审',async()=>{
  const {api,calls}=service([],permissions.concat('dataset:submit','library:read'))
  await assert.rejects(api.mine())
  await assert.rejects(api.saveData({...dataset,author:admin}))
  await assert.rejects(api.manageAppend(id,summary.source_digest,'select'))
  await assert.rejects(api.submitData(id,summary.source_digest))
  assert.equal(calls.length,0)
})

test('非管理员、缺少委托或读取权限不能查询，缺写权限不能确认恢复',async()=>{
  for(const [scopes,role] of [[permissions,'author'],[permissions.slice(1),'admin'],[['authoring:delegate','dataset:write'],'admin']] as [string[],string][]){
    const {api,calls}=service([{items:[],next:null}],scopes,role)
    await assert.rejects(api.datasets())
    assert.equal(calls.length,0)
  }
  const {api,calls}=service([],permissions.slice(0,2))
  await assert.rejects(api.restoreData(preview.review_digest))
  assert.equal(calls.length,0)
})

test('历史增量追加、回执重放和取消都先读同一基线且不向个人库发请求',async t=>{
  const input=await isolated(t)
  const {send,calls}=service([base,{received:[]},{received:0},{saved},{...base,head_id:saved.id},{saved},base,{cancelled:true}])
  assert.deepEqual(await run(['data-append',...input],send),saved)
  assert.deepEqual(await run(['data-append',...input],send),saved)
  assert.deepEqual(await run(['data-cancel',...input],send),{cancelled:true})
  const url=origin+path+'/datasets/'+id
  assert.deepEqual(calls.map(c=>[c.method,c.url,c.body?.action]),[
    ['GET',url,undefined],['POST',url+'/append','status'],['POST',url+'/append','part'],['POST',url+'/append','commit'],
    ['GET',url,undefined],['POST',url+'/append','status'],['GET',url,undefined],['POST',url+'/append','cancel']
  ])
  assert.deepEqual(calls[2].body.records,delta.records)
  assert.equal(calls[1].body.base_digest,summary.source_digest)
  assert.deepEqual(calls[1].body,calls[5].body)
})

test('增量的作者、同库新版本、回读版本或原件摘要不符时连分片状态都不发',async()=>{
  for(const [original,change] of [
    [base,{...delta,author:grant}],[base,{...delta,author:admin}],[base,{...delta,database_id:'other'}],
    [base,{...delta,data_version:'1'}],[{...base,data_version:'2'},delta],[{...base,id:saved.id},delta],
    [{...base,source_digest:saved.source_digest},delta],[{...base,dataset:{...dataset,records:[]}},delta]
  ] as const){
    for(const cancel of [false,true]){
      const {api,calls}=service([original])
      await assert.rejects(api.appendData(id,summary.source_digest,change,cancel))
      assert.ok(calls.every(c=>c.method==='GET'&&c.url===origin+path+'/datasets/'+id))
    }
  }
})

test('拒绝异常恢复回执、越界返回和错配的确认摘要',async()=>{
  for(const reply of [{...preview,record_count:0},{...preview,author:'名字'},{...preview,saved:summary},
    {...preview,review_digest:''},{...preview,records:dataset.records}]){
    await assert.rejects(service([reply]).api.restoreData())
  }
  for(const reply of [preview,{...preview,saved},{...preview,review_digest:grant,saved:summary},
    {...preview,saved:{...summary,source_digest:saved.source_digest}}]){
    await assert.rejects(service([reply]).api.restoreData(preview.review_digest))
  }
})

test('恢复预览和确认只能采用本次批准编号与原件的复算摘要',async()=>{
  const changed={...preview,source_digest:saved.source_digest}
  const wrongGrant=sha(JSON.stringify(['recover-archive-v1',admin,preview.source_digest]))
  await assert.rejects(service([{...preview,review_digest:wrongGrant}]).api.restoreData())
  await assert.rejects(service([changed]).api.restoreData())
  await assert.rejects(service([{...changed,saved:{...summary,source_digest:changed.source_digest}}])
    .api.restoreData(preview.review_digest))
  const other=sha(JSON.stringify(['recover-archive-v1',grant,changed.source_digest]))
  await assert.rejects(service([{...changed,review_digest:other,saved:{...summary,source_digest:changed.source_digest}}])
    .api.restoreData(preview.review_digest))
})

test('追加回执按原库和增量首次出现顺序去重，全部重复时必须回到原版',async()=>{
  const first=dataset.records[0],last={content:'比较八和九。',scope:'unit',uid:'last'}
  const change={...delta,records:[delta.records[0],first,second,last]}
  const expected={...saved,source_digest:merged([first,second,last])}
  const append=(reply:object)=>service([base,{saved:reply}]).api.appendData(id,summary.source_digest,change)
  assert.deepEqual(await append(expected),expected)
  for(const rows of [[first,second],[second,last],[first,last,second],[first,second,second,last],
    [first,{...second,content:'替换的记录'},last]])await assert.rejects(append({...saved,source_digest:merged(rows)}))
  const repeat=(reply:object)=>service([base,{saved:reply}]).api.appendData(id,summary.source_digest,{...delta,records:[first]})
  assert.deepEqual(await repeat(summary),summary)
  for(const reply of [saved,{...summary,data_version:'2'},{...summary,id:saved.id}])await assert.rejects(repeat(reply))
})

test('状态重放、分片重放和提交均拒绝伪造摘要、旧版本及多余回执字段',async()=>{
  for(const steps of [[],[{received:[]}],[{received:[]},{received:0}]]){
    const append=(reply:object)=>service([base,...steps,{saved:reply}]).api.appendData(id,summary.source_digest,delta)
    assert.deepEqual(await append(saved),saved)
    for(const reply of [summary,{...saved,id},{...saved,source_digest:'f'.repeat(64)},{...saved,records:delta.records}])
      await assert.rejects(append(reply))
  }
})

test('同一题号不同内容或基线重号均不能当作已成功的增量',async()=>{
  for(const records of [[{...dataset.records[0],content:'不同正文'}],[second,{...second,content:'不同正文'}]]){
    const {api,calls}=service([base,{saved}])
    await assert.rejects(api.appendData(id,summary.source_digest,{...delta,records}))
    assert.equal(calls.length,1)
  }
  const repeated={...dataset,records:[dataset.records[0],dataset.records[0]]}
  const duplicate={...base,dataset:repeated,source_digest:sha(JSON.stringify(repeated))}
  const {api,calls}=service([duplicate,{saved}])
  await assert.rejects(api.appendData(id,duplicate.source_digest,delta))
  assert.equal(calls.length,1)
})

test('重复指定批准编号或确认摘要时在联系服务前终止',async t=>{
  await isolated(t)
  const {send,calls}=service([preview,{...preview,saved:summary}])
  await assert.rejects(run(['data-restore',...args,'--archive',author],send))
  await assert.rejects(run(['data-restore',...args,'--reviewed',grant,'--reviewed',preview.review_digest],send))
  assert.equal(calls.length,0)
})

test('历史库列表拒绝混入其他库或完整原件',async()=>{
  for(const items of [[summary,{...saved,database_id:'other'}],[base]]){
    await assert.rejects(service([{items,next:null}]).api.datasets())
  }
})

test('等待授权时冻结增量，基线已前移且无成功回执时不再上传',async()=>{
  const change=structuredClone(delta)
  const pending=service([base,{received:[]},{received:0},{saved}])
  const result=pending.api.appendData(id,summary.source_digest,change)
  change.records[0].content='未经确认的更改'
  assert.deepEqual(await result,saved)
  assert.deepEqual(pending.calls.find(c=>c.body?.action==='part')?.body.records,delta.records)
  const stale=service([{...base,head_id:saved.id},{received:[]},{received:0},{saved}])
  await assert.rejects(stale.api.appendData(id,summary.source_digest,delta))
  assert.deepEqual(stale.calls.map(c=>c.body?.action),[undefined,'status'])
})

test('授权过期、拒绝或冲突时隐藏远端原因，不转入普通代办或个人库',async()=>{
  for(const status of [401,403,404,409]){
    const {api,calls}=service([Response.json({message:'受限的外部回复'},{status})])
    await assert.rejects(api.restoreData(),error=>{
      assert.doesNotMatch(String(error),/受限的外部回复/)
      assert.match(String(error),status===401?/--admin.*--datasets/:/历史库/)
      return true
    })
    assert.deepEqual(calls.map(c=>c.url),[origin+path+'/recover'])
  }
})

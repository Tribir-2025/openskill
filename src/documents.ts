import {readPermit} from './document-access.ts'
import {readFileSync} from 'node:fs'
import {queryMemo} from './datasets/search.ts'
import settings from '../application.json' with {type:'json'}
import {digest,requireThat,type Pool,type Connection} from './db.ts'
import {channel} from './integration.ts'
import {identify,type Owner} from './accounts/identity.ts'
import {resourceTransaction} from './datasets/access.ts'
import type {TaskInput} from './tasks/delivery.ts'
import {connectWiki} from './wiki-backend.ts'

type Config={folder:string,identities:Record<string,string>,documents:string[]}
type Binding={doc:string,author:string,body_sha:string,epoch:number,knowledge:string,kb:string}
type Command={action:string,doc?:string,reader?:string,title?:string,content?:string,epoch?:number,question?:string,base_sha?:string,target_sha?:string}
const config=(settings.integration as {syntheticWiki?:Config}).syntheticWiki
export const wikiPolicy=config
export const capability='document.wiki.v1'
const denied='请重新确认文档授权'
const invalid='请核对文档请求'
const packageDigest=digest(['documents.ts','wiki-backend.ts'].map(f=>
  digest(readFileSync(new URL(f,import.meta.url),'utf8'))))
export function validateTask(input:TaskInput & {command?:Command},host:string) {
  const c=input.command
  requireThat(input.app===host && input.channel===channel && input.purpose==='learn' &&
    input.capability===capability && input.skill_id==='synthetic-documents' && input.version==='1.0.0' &&
    input.package_digest===packageDigest && /^[0-9a-f-]{36}$/.test(input.operation) &&
    c && input.input_ref===digest(c),invalid)
  return checkDocument(c)
}
export function checkDocument(c:Command){
  const fields=new Map([['rollback','action,base_sha,doc,epoch,target_sha'],['publish','action,content,title'],['update','action,base_sha,content,doc,epoch,title'],['inspect','action,doc'],
    ['grant','action,doc,epoch,reader'],['revoke','action,doc,epoch,reader'],['ask','action,doc,epoch,question']])
  requireThat(fields.get(c.action)===Object.keys(c).sort().join(','),invalid,400)
  if(c.action==='publish'||c.action==='update'){
    requireThat(typeof c.title==='string' && typeof c.content==='string' && c.title.length<=128 &&
      c.content.length<=400 && c.content.trim(),invalid,400)
  }
  if(c.action==='rollback')requireThat(typeof c.target_sha==='string'&&/^[a-f0-9]{64}$/.test(c.target_sha)&&c.target_sha!==c.base_sha,invalid,400)
  if(c.action==='rollback'||c.action==='update')requireThat(typeof c.base_sha==='string'&&/^[a-f0-9]{64}$/.test(c.base_sha),invalid,400)
  if(c.action!=='publish'){
    requireThat(typeof c.doc==='string' && /^[a-f0-9]{64}$/.test(c.doc),invalid,400)
    if(c.action!=='inspect')requireThat(Number.isSafeInteger(c.epoch) && c.epoch!>0,invalid,400)
    if(c.action==='ask')requireThat(typeof c.question==='string' && c.question.trim() && c.question.length<=120,invalid,400)
    if(c.action==='grant'||c.action==='revoke')requireThat(typeof c.reader==='string',invalid,400)
  }
  return c
}

export async function documents(pool:Pool,clock:()=>number,deadline:number|undefined,owner:Owner,input:TaskInput){
  return documentRequest(pool,clock,deadline,owner,input.operation,validateTask(input,owner.host))
}
export async function documentRequest(pool:Pool,clock:()=>number,deadline:number|undefined,owner:Owner,op:string,command:Command){
  requireThat(config && deadline!==undefined,denied)
  const cfg=config
  const c=checkDocument(command)
  const intent=digest(c)
  function run<T>(work:(db:Connection,actor:string)=>Promise<T>){
    return resourceTransaction(pool,clock,deadline,async db=>{
      const actor=digest([owner.host,owner.subject,owner.owner_version,await identify(db,owner)])
      requireThat(Object.values(cfg.identities).includes(actor),denied)
      return work(db,actor)
    })
  }
  if(c.action==='publish'){
    const source={title:c.title!,content:c.content!}
    const sha=digest([source.title,source.content])
    requireThat(cfg.documents.includes(sha),denied)
    return run(async(db,who)=>{
      // 同一合成作者已在账号关联行加锁，重放不发起第二次导入。
      const doc=digest([who,op])
      const {rows:[old]}=await db.query('SELECT body_sha FROM synthetic_document_v1 WHERE doc=$1',[doc])
      if(old){
        const {rows:[first]}=await db.query('SELECT body_sha FROM synthetic_history_v1 WHERE doc=$1 ORDER BY epoch LIMIT 1',[doc])
        requireThat((first??old).body_sha===sha,invalid,409)
      }
      else{
        const wiki=await connectWiki(cfg.folder)
        const item=await wiki.publish(doc,source)
        await db.query('INSERT INTO synthetic_document_v1(doc,author,body_sha,kb,knowledge) VALUES($1,$2,$3,$4,$5)',
          [doc,who,sha,item.kb,item.knowledge])
      }
      return {doc,state:'accepted',sha256:sha}
    })
  }
  const doc=c.doc!
  async function access(db:Connection,actor:string,write=false){
    const {rows:[row]}=await db.query('SELECT * FROM synthetic_document_v1 WHERE doc=$1 '+(write?'FOR UPDATE':'FOR SHARE'),[doc])
    requireThat(row && cfg.documents.includes(String(row.body_sha)),denied)
    if(row.author!==actor){
      requireThat(!write,denied)
      const grant=await db.query('SELECT 1 FROM synthetic_reader_v1 WHERE doc=$1 AND reader=$2',[doc,actor])
      requireThat(grant.rows.length,denied)
    }
    return row as Binding
  }
  if(c.action==='update'||c.action==='rollback'){
    const sha=c.action==='rollback'?c.target_sha!:digest([c.title,c.content])
    requireThat(cfg.documents.includes(sha) && sha!==c.base_sha,denied)
    async function current(db:Connection,who:string){
      const row=await access(db,who,true)
      const {rows:[old]}=await db.query('SELECT * FROM synthetic_change_v1 WHERE actor=$1 AND operation=$2',[who,op])
      if(old){
        requireThat(old.intent===intent && old.epoch===row.epoch && row.body_sha===sha,invalid,409)
        return {row,who,done:true}
      }
      requireThat(row.body_sha===c.base_sha && row.epoch===c.epoch,invalid,409)
      return {row,who,done:false}
    }
    const done=(epoch:number)=>({doc,epoch,state:c.action==='rollback'?'restored':'updated',sha256:sha})
    const before=await run(current)
    if(before.done)return done(before.row.epoch)
    const wiki=await connectWiki(cfg.folder)
    const key=digest(['revision',before.who,doc,op,intent])
    const item=c.action==='rollback'?await run(async(db,who)=>{
      await current(db,who)
      const {rows:[previous]}=await db.query('SELECT kb,knowledge FROM synthetic_history_v1 WHERE doc=$1 AND body_sha=$2 ORDER BY epoch DESC LIMIT 1',[doc,sha])
      requireThat(previous,invalid,409)
      return {kb:String(previous.kb),knowledge:String(previous.knowledge)}
    }):await queryMemo(['stage-v1',key],()=>wiki.publish(key,{title:c.title!,content:c.content!}))
    const candidate={...item,body_sha:sha}
    const info=await wiki.inspect(candidate)
    if(info.state==='failed')return {doc,state:'failed'}
    if(info.state!=='ready'||!(await wiki.retrieve(candidate,info.topics.join(' '))).length)return {doc,state:'processing'}
    return run(async(db,actor)=>{
      const {row,done:replayed}=await current(db,actor)
      if(replayed)return done(row.epoch)
      const epoch=row.epoch+1
      await db.query('INSERT INTO synthetic_history_v1(doc,epoch,kb,knowledge,body_sha) VALUES($1,$2,$3,$4,$5)',
        [doc,row.epoch,row.kb,row.knowledge,row.body_sha])
      await db.query('UPDATE synthetic_document_v1 SET epoch=$1,kb=$2,knowledge=$3,body_sha=$4 WHERE doc=$5',
        [epoch,item.kb,item.knowledge,sha,doc])
      await db.query('DELETE FROM synthetic_reader_v1 WHERE doc=$1',[doc])
      await db.query('INSERT INTO synthetic_change_v1(actor,operation,doc,intent,epoch) VALUES($1,$2,$3,$4,$5)',
        [actor,op,doc,intent,epoch])
      return done(epoch)
    })
  }
  if(c.action==='grant'||c.action==='revoke')return run(async(db,who)=>{
    const record=await access(db,who,true)
    const reader=c.reader && Object.hasOwn(cfg.identities,c.reader) && cfg.identities[c.reader]
    requireThat(reader && reader!==who,denied)
    const {rows:[prev]}=await db.query('SELECT * FROM synthetic_change_v1 WHERE actor=$1 AND operation=$2',[who,op])
    if(prev){
      requireThat(prev.intent===intent && prev.epoch===record.epoch,invalid,409)
      return {doc,epoch:record.epoch,state:c.action}
    }
    requireThat(record.epoch===c.epoch,invalid,409)
    await db.query(c.action==='grant'?'INSERT INTO synthetic_reader_v1(doc,reader) VALUES($1,$2) ON CONFLICT DO NOTHING':
      'DELETE FROM synthetic_reader_v1 WHERE doc=$1 AND reader=$2',[doc,reader])
    const epoch=record.epoch+1
    await db.query('UPDATE synthetic_document_v1 SET epoch=$1 WHERE doc=$2',[epoch,doc])
    await db.query('INSERT INTO synthetic_change_v1(actor,operation,doc,intent,epoch) VALUES($1,$2,$3,$4,$5)',
      [who,op,doc,intent,epoch])
    return {doc,state:c.action,epoch}
  })
  // 外部检索、推理期间不持有数据库连接。返回前重验主体和授权代次。
  const row=await readPermit(pool,owner,doc,cfg,clock,deadline)
  if(c.action==='ask') requireThat(row.epoch===c.epoch,denied)
  const verify=async()=>{
    const latest=await readPermit(pool,owner,doc,cfg,clock,deadline)
    requireThat(latest.epoch===row.epoch && latest.knowledge===row.knowledge && latest.body_sha===row.body_sha,denied)
  }
  const cacheKey=['wiki-answer-v1',digest(owner),doc,row.epoch,row.body_sha,row.knowledge,c.question]
  let result
  if(c.action==='inspect'){
    result=await queryMemo(['index-info-v1',...cacheKey],async()=>{
      const wiki=await connectWiki(cfg.folder)
      const info=await wiki.inspect(row)
      const indexed=info.state==='ready' && (await wiki.retrieve(row,info.topics.join(' '))).length>0
      return {state:info.state==='ready'&&!indexed?'index_pending':info.state,
        topics:info.topics,pages:info.pages,indexed,sha256:row.body_sha}
    },value=>value.indexed)
  }else result=await queryMemo(cacheKey,async()=>{
    const wiki=await connectWiki(cfg.folder)
    return wiki.answer(row,c.question!,verify)
  })
  await verify()
  return {doc,epoch:row.epoch,...result}
}

export async function verifyDocument(pool:Pool,owner:Owner,doc:string,epoch:number,clock:()=>number,deadline:number){
  requireThat(config,denied)
  const row=await readPermit(pool,owner,doc,config,clock,deadline)
  requireThat(row.epoch===epoch,denied)
}

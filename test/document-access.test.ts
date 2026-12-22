import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readPermit} from '../src/document-access.ts'
import {database} from './database.ts'
import {digest} from '../src/db.ts'

test('并行读快照仅合并未发出的鉴权，撤权、换代或超时后立即拒绝',async t=>{
 const {sqlite,pool}=database()
 t.after(()=>sqlite.close())
 sqlite.exec("CREATE TABLE synthetic_document_v1(doc text,author text,body_sha text,epoch integer,kb text,knowledge text); CREATE TABLE synthetic_reader_v1(doc text,reader text); INSERT INTO synthetic_document_v1 VALUES('doc','author','sha',2,'k','i'); INSERT INTO principal_link VALUES ('web','a',1,'p',1),('web','b',1,'q',1)")
 const who=digest(['web','a',1,'p'])
 sqlite.prepare("INSERT INTO synthetic_reader_v1 VALUES ('doc',?)").run(who)
 let connections=0
 const counted={connect(){connections++;return pool.connect()}}
 const allow=(subject='a',owner_version=1,now=0)=>readPermit(counted,{host:'web',subject,owner_version},'doc',{identities:{a:who},documents:['sha']},()=>now,1)
 const values=await Promise.allSettled([...Array.from({length:100},()=>allow()),allow('b'),allow('a',2)])
 assert.equal(connections,1)
 assert.equal(values.filter(v=>v.status==='fulfilled').length,100)
 sqlite.exec("DELETE FROM synthetic_reader_v1")
 await assert.rejects(allow())
 await assert.rejects(allow('a',1,2))
 assert.ok(connections>1)
})

import {validateDelivery} from '../src/data-router.ts'
test('一批中慢项完成之后，末次核对在同一事务内锁住快项，旧代次整批不得交付',async()=>{
 const actor={host:'web',subject:'a',owner_version:1}
 const who=digest(['web','a',1,'p'])
 const queries:string[]=[]
 let epoch=1
 const db={release(){},async query(sql:string,args:any[]=[]){
  queries.push(sql)
  if(sql.includes('principal_link'))return {rows:[{principal_id:'p'}]}
  if(sql.includes('synthetic_document_v1'))return {rows:[{author:who,body_sha:'sha',epoch:args[0]==='late'?epoch:1}]}
  return {rows:[]}
 }}
 const pool={connect:async()=>db}
 const check=()=>validateDelivery(pool,actor,[{doc:'fast',epoch:1},{doc:'late',epoch:1}],[],()=>1,100,{identities:{reader:who},documents:['sha']})
 await check()
 assert.equal(queries[0],'BEGIN')
 assert.equal(queries.at(-1),'COMMIT')
 assert.equal(queries.filter(q=>q.includes('synthetic_document_v1')&&q.includes('FOR SHARE')).length,2)
 epoch=2
 await assert.rejects(check())
 assert.equal(queries.at(-1),'ROLLBACK')
})

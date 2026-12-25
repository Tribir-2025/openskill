import {type Owner,AccountRequired} from './accounts/identity.ts'
import {type Pool,digest,requireThat} from './db.ts'
type Binding={doc:string,author:string,body_sha:string,epoch:number,knowledge:string,kb:string}
type Row=Binding & {principal_id:string,reader:string}
type Work={owner:Owner,doc:string,ok:(rows:Row[])=>void,fail:(e:unknown)=>void}
const pending=new WeakMap<Pool,Work[]>()
const denied='请重新确认文档授权'
// 仅把同一轮尚未发出的读合成一条语句，每个返回行仍绑定自己的账号、代次和文档。
async function flush(pool:Pool,batch:Work[]){
 if(pending.get(pool)===batch) pending.delete(pool)
 try{
  const values:(string|number)[]=[]
  const keys=new Map<string,Work[]>()
  for(const item of batch){
    const key=JSON.stringify([item.owner.host,item.owner.subject,item.owner.owner_version,item.doc])
    if(!keys.has(key))keys.set(key,[])
    keys.get(key)!.push(item)
  }
  const rowsByKey=Array.from(keys,()=>[] as Row[])
  const args=Array.from(keys.keys(),(k,i)=>{
    const offset=values.length
    values.push(...JSON.parse(k))
    return '('+i+',$'+(offset+1)+',$'+(offset+2)+',CAST($'+(offset+3)+' AS BIGINT),$'+(offset+4)+')'
  })
  const db=await pool.connect()
  try{
   const {rows}=await db.query('WITH wanted(i,h,s,v,d) AS (VALUES '+args.join(',')+
    ') SELECT w.i,l.principal_id,b.doc,b.author,b.epoch,b.body_sha,b.kb,b.knowledge,r.reader FROM wanted w '+
    'JOIN principal_link l ON l.host=w.h AND l.subject=w.s AND l.owner_version=w.v AND l.active=1 '+
    'LEFT JOIN synthetic_document_v1 b ON b.doc=w.d LEFT JOIN synthetic_reader_v1 r ON r.doc=b.doc',values)
   for(const row of rows)rowsByKey[Number(row.i)].push(row as Row)
  }finally{db.release()}
  Array.from(keys.values()).forEach((jobs,i)=>jobs.forEach(j=>j.ok(rowsByKey[i])))
 }catch(error){batch.forEach(j=>j.fail(error))}
}
export async function readPermit(pool:Pool,owner:Owner,doc:string,config:{identities:Record<string,string>,documents:string[]},clock:()=>number,deadline:number){
 requireThat(clock()<deadline,denied)
 const rows=await new Promise<Row[]>((ok,fail)=>{
   let batch=pending.get(pool)
   if(!batch||batch.length>=128){
     const fresh:Work[]=[]
     batch=fresh
     pending.set(pool,fresh)
     setImmediate(()=>void flush(pool,fresh))
   }
   batch.push({ok,fail,owner,doc})
 })
 if(!rows.length)throw new AccountRequired()
 const row=rows[0]
 const actor=digest([owner.host,owner.subject,owner.owner_version,String(row.principal_id)])
 requireThat(clock()<deadline&&row.doc===doc&&config.documents.includes(row.body_sha)&&
   Object.values(config.identities).includes(actor)&&
   (row.author===actor||rows.some(r=>r.reader===actor&&r.principal_id===row.principal_id)),denied)
 return {doc,author:row.author,body_sha:row.body_sha,epoch:row.epoch,knowledge:row.knowledge,kb:row.kb}
}

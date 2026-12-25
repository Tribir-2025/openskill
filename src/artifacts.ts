import {randomBytes} from 'node:crypto'
import {readFile,writeFile,link,unlink,stat} from 'node:fs/promises'
import {isAbsolute,join} from 'node:path'
import {digest,requireThat,type Pool} from './db.ts'
import {resolve,visibleVersions} from './registry/version.ts'
import {channel} from './integration.ts'
import {RequestError} from './db.ts'
import {identify,type Owner} from './accounts/identity.ts'
import {resourceTransaction} from './datasets/access.ts'
import {clamav} from './registry/scanner.ts'
import {containsSecret} from './registry/checks.ts'
import settings from '../application.json' with {type:'json'}
const invalid='请核对演示包、操作和版本'
const denied='请重新确认演示权限'
type Policy={folder:string,identities:Record<string,string>,approved:{author:string,doc:string,sha:string,title?:string,skill?:{skill_id:string,version:string,package_digest:string}}[]}
type File={path:string,content:string,sha256:string}
type Bundle={title:string,runtime:string,entry:string,license:string,origin:string,permissions:[],dependencies:[],files:File[]}
type Command={action:string,op:string,doc:string,bundle?:Bundle,sha?:string,epoch?:number,scope?:string,reader?:string,ticket?:string,index?:number}
const pathName=(s:unknown)=>typeof s==='string'&&/^[a-z0-9][a-z0-9_-]{0,63}$/.test(s)
const hash=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s)
function only(v:unknown,k:string){
 return !!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join(',')===k
}
function label(v:unknown){
 return typeof v==='string'&&v.trim()&&v.length<=100&&!/[<>\u0000-\u001f]/u.test(v)&&v.isWellFormed()
}
// 运行包只包含声明式帧。源码仅归档，不作为解释器、索引器或模型的输入。
export function validateBundle(b:any):asserts b is Bundle {
 requireThat(only(b,'dependencies,entry,files,license,origin,permissions,runtime,title')&&
   b.runtime==='scene-v1'&&b.entry==='scene.json'&&label(b.title)&&label(b.origin)&&label(b.license)&&
   Array.isArray(b.permissions)&&!b.permissions.length&&Array.isArray(b.dependencies)&&!b.dependencies.length&&
   Array.isArray(b.files)&&b.files.length===2&&Buffer.byteLength(JSON.stringify(b))<=60000&&!containsSecret(b),invalid,400)
 for(const [i,file] of b.files.entries()){
   requireThat(only(file,'content,path,sha256')&&file.path===['scene.json','source.ts'][i]&&
     typeof file.content==='string'&&file.content.trim()&&file.content.isWellFormed()&&!file.content.includes('\0')&&
     file.sha256===digest(file.content),invalid,400)
 }
 let scene
 try{scene=JSON.parse(b.files[0].content)}catch{requireThat(false,invalid,400)}
 requireThat(only(scene,'steps')&&Array.isArray(scene.steps)&&scene.steps.length>0&&scene.steps.length<=64,invalid,400)
 for(const step of scene.steps){
  requireThat(only(step,'label,ms,x,y')&&label(step.label)&&[step.x,step.y].every(n=>Number.isSafeInteger(n)&&n>=0&&n<=100)
    &&Number.isSafeInteger(step.ms)&&step.ms>=100&&step.ms<=10000,invalid,400)
 }
}

const config=(settings.integration as {sandboxArtifacts?:Policy}).sandboxArtifacts
const shape=new Map(Object.entries({
 stage:'bundle',promote:'epoch,sha',rollback:'epoch,sha',withdraw:'epoch',describe:'',
 grant:'epoch,reader,scope',revoke:'epoch,reader,scope',play:'epoch',source:'epoch',chunk:'epoch,index,ticket'
}))
async function fetchObject(folder:string,sha:string){
 requireThat(hash(sha),denied)
 const pack=JSON.parse(await readFile(join(folder,sha),'utf8'))
 requireThat(digest(pack)===sha,denied)
 validateBundle(pack)
 return pack
}

function approvalMap(policy:Policy){
 const rules=new Map<string,Policy['approved'][number]|null>()
 for(const record of policy.approved){
   const key=JSON.stringify([record.doc,record.sha,record.author])
   rules.set(key,rules.has(key)?null:record)
 }
 return (doc:unknown,sha:unknown,author:unknown)=>rules.get(JSON.stringify([doc,sha,author]))
}

async function visibleBinding(db:import('./db.ts').Connection,principal:string,host:string,rule:Policy['approved'][number]){
 if(!rule.skill)return {}
 try{
   const {manifest}=await resolve(db,{...rule.skill,app:host,channel,purpose:'learn'},principal)
   return {skill_id:manifest.skill_id,skill_version:manifest.version,skill_name:manifest.name}
 }catch(err){
   if(err instanceof RequestError&&[403,404,409].includes(err.statusCode))return null
   throw err
 }
}

export async function listScenes(db:import('./db.ts').Connection,owner:Owner,principal:string,policy=config,
 selection?:{skill_id:string,version:string,package_digest:string}){
 const actor=digest([owner.host,owner.subject,owner.owner_version,principal])
 if(!policy||!Object.values(policy.identities).includes(actor))return []
 requireThat(isAbsolute(policy.folder)&&((await stat(policy.folder)).mode&0o077)===0,denied)
 const {rows}=await db.query(`SELECT h.* FROM artifact_head_v1 h WHERE h.withdrawn=0 AND
   (h.author=$1 OR EXISTS(SELECT 1 FROM artifact_acl_v1 a WHERE a.doc=h.doc AND a.reader=$1 AND a.scope='play'))
   ORDER BY h.doc FOR SHARE`,[actor])
 const items=[]
 const rule=approvalMap(policy)
 const ruleFor=(r:Record<string,unknown>)=>rule(r.doc,r.sha,r.author)
 const ids=new Set(rows.flatMap(r=>ruleFor(r)?.skill?.skill_id?[ruleFor(r)!.skill!.skill_id]:[]))
 const versions=await visibleVersions(db,{channel,app:owner.host,purpose:'learn'},principal,ids)
 for(const row of rows){
   const binding=ruleFor(row)
   if(!binding||!pathName(binding.doc)||!hash(binding.sha))continue
   const target=binding.skill
   if(selection&&(!target||selection.skill_id!==target.skill_id||selection.version!==target.version||
     selection.package_digest!==target.package_digest))continue
   const m=target&&versions.get(target.skill_id)
   if(target&&(!m||m.version!==target.version||m.package_digest!==target.package_digest))continue
   const skill=m?{skill_id:m.skill_id,skill_version:m.version,skill_name:m.name}:{}
   items.push({kind:'scene',name:label(binding.title)?binding.title:binding.doc,doc:binding.doc,epoch:Number(row.epoch),sha:binding.sha,
     origin:row.author===actor?'private':'shared',state:'published',runtime:'scene-v1',...skill})
 }
 return items
}

async function store(folder:string,sha:string,body:Buffer){
 const temp=join(folder,randomBytes(24).toString('hex')+'.part')
 await writeFile(temp,body,{mode:0o600,flag:'wx',flush:true})
 try{await link(temp,join(folder,sha))}
 catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
 finally{await unlink(temp)}
 await fetchObject(folder,sha)
}

export async function artifact(pool:Pool,clock:()=>number,deadline:number,owner:Owner,operation:string,c:Command,
 policy=config,scanner=clamav(settings.clamdSocket)):Promise<any>{
 requireThat(policy&&isAbsolute(policy.folder)&&((await stat(policy.folder)).mode&0o077)===0,denied)
 const {op,doc}=c
 const fields=shape.get(op)
 requireThat(c.action==='artifact'&&fields!==undefined&&pathName(doc)&&
    only(c,['action','doc','op',...(fields?fields.split(','):[])].sort().join(',')),invalid,400)
 const intent=digest(c)
 const lookup=approvalMap(policy)
 const approved=(author:string,sha:string)=>!!lookup(doc,sha,author)
 const who=async(db:import('./db.ts').Connection)=>{
   const actor=digest([owner.host,owner.subject,owner.owner_version,await identify(db,owner)])
   requireThat(Object.values(policy.identities).includes(actor),denied)
   return actor
 }
 if(op==='stage'){
   const actor=await resourceTransaction(pool,clock,deadline,who)
   const b=c.bundle
   validateBundle(b)
   const sha=digest(b)
   requireThat(approved(actor,sha),denied)
   const bytes=Buffer.from(JSON.stringify(b))
   const scan=await scanner(bytes)
   requireThat(scan.status==='clean',denied)
   for(const file of b.files)requireThat((await scanner(Buffer.from(file.content))).status==='clean',denied)
   await store(policy.folder,sha,bytes)
   return resourceTransaction(pool,clock,deadline,async(db,now)=>{
    requireThat(await who(db)===actor,denied)
    await db.query('INSERT INTO artifact_object_v1 VALUES($1,$2,$3,$4,$5) ON CONFLICT(author,doc,sha) DO UPDATE SET engine=excluded.engine,scanned=excluded.scanned',
      [actor,doc,sha,scan.engine,now()])
    await db.query("INSERT INTO artifact_event_v1 VALUES($1,$2,$3,0,$4,'stage',$5,$6) ON CONFLICT DO NOTHING",[actor,operation,doc,intent,sha,now()])
    const {rows:[prev]}=await db.query('SELECT intent FROM artifact_event_v1 WHERE author=$1 AND operation=$2',[actor,operation])
    requireThat(prev?.intent===intent,invalid,409)
    return {doc,state:'staged',sha}
   })
 }
 return resourceTransaction(pool,clock,deadline,async(db,now)=>{
  const actor=await who(db)
  const write=['promote','rollback','withdraw','grant','revoke'].includes(op)
  const {rows:[head]}=await db.query('SELECT * FROM artifact_head_v1 WHERE doc=$1 '+(write?'FOR UPDATE':'FOR SHARE'),[doc])
  const epoch=Number(head?.epoch??0)
  if(write){
    requireThat(head?head.author===actor:op==='promote',denied)
    const {rows:[prev]}=await db.query('SELECT * FROM artifact_event_v1 WHERE author=$1 AND operation=$2',[actor,operation])
    if(prev){
      requireThat(prev.intent===intent&&epoch===prev.epoch,invalid,409)
      return {doc,epoch,state:op,sha:head.sha}
    }
    requireThat(c.epoch===epoch,invalid,409)
    const fresh=epoch+1
    const change=op==='promote'||op==='rollback'
    const sha=change?c.sha!:String(head.sha)
    if(change){
      requireThat(hash(sha)&&approved(actor,sha),denied)
      if(op==='rollback'){
       const {rows}=await db.query("SELECT 1 FROM artifact_event_v1 WHERE author=$1 AND doc=$2 AND sha=$3 AND action='promote'",[actor,doc,sha])
       requireThat(rows.length,denied)
      }
      const {rows:[obj]}=await db.query('SELECT scanned FROM artifact_object_v1 WHERE author=$1 AND doc=$2 AND sha=$3',[actor,doc,sha])
      requireThat(obj&&Number(obj.scanned)>now()-72*3600000,denied)
      await fetchObject(policy.folder,sha)
      if(!head)await db.query('INSERT INTO artifact_head_v1 VALUES($1,$2,$3,1,0)',[doc,actor,sha])
    }
    if(change||op==='withdraw')await db.query('DELETE FROM artifact_acl_v1 WHERE doc=$1',[doc])
    else{
      const reader=c.reader&&Object.hasOwn(policy.identities,c.reader)&&policy.identities[c.reader]
      requireThat(reader&&reader!==actor&&head.withdrawn===0&&['source','play'].includes(c.scope!),denied)
      await db.query(op==='grant'?'INSERT INTO artifact_acl_v1 VALUES($1,$2,$3) ON CONFLICT DO NOTHING':
       'DELETE FROM artifact_acl_v1 WHERE doc=$1 AND reader=$2 AND scope=$3',[doc,reader,c.scope!])
    }
    if(head)await db.query('UPDATE artifact_head_v1 SET epoch=$2,sha=$3,withdrawn=$4 WHERE doc=$1',[doc,fresh,sha,Number(op==='withdraw')])
    await db.query('INSERT INTO artifact_event_v1 VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[actor,operation,doc,fresh,intent,op,sha,now()])
    return {doc,epoch:fresh,state:op,sha}
  }
  requireThat(head&&head.withdrawn===0&&approved(String(head.author),String(head.sha))&&(op==='describe'||c.epoch===epoch),denied)
  const sha=String(head.sha)
  let scope=op,expiry=0
  if(op==='chunk'){
    requireThat(hash(c.ticket)&&Number.isSafeInteger(c.index)&&c.index!>=0,invalid,400)
    const {rows:[permit]}=await db.query('SELECT scope,expires FROM artifact_ticket_v1 WHERE id=$1 AND actor=$2 AND doc=$3 AND epoch=$4 AND sha=$5',
      [digest(c.ticket!),actor,doc,epoch,sha])
    requireThat(permit&&Number(permit.expires)>now(),denied)
    scope=String(permit.scope);expiry=Number(permit.expires)
  }
  if(head.author!==actor){
    const {rows}=await db.query('SELECT scope FROM artifact_acl_v1 WHERE doc=$1 AND reader=$2',[doc,actor])
    requireThat(rows.some(r=>scope==='describe'||scope===r.scope),denied)
  }
  const rule=lookup(doc,sha,head.author)
  requireThat(rule&&await visibleBinding(db,await identify(db,owner),owner.host,rule),denied)
  const b=await fetchObject(policy.folder,sha)
  if(op==='describe')return {doc,epoch,sha,title:b.title,license:b.license,runtime:b.runtime,origin:b.origin}
  requireThat(['source','play'].includes(scope),denied)
  const file=b.files[scope==='source'?1:0]
  const chars=Array.from(file.content),size=512,count=Math.ceil(chars.length/size)
  if(op==='chunk'){
    const i=c.index!
    requireThat(i<count&&expiry>now(),denied)
    const content=chars.slice(i*size,(i+1)*size).join('')
    return {doc,epoch,sha,index:i,count,content,digest:digest(content)}
  }
  const ticket=randomBytes(32).toString('hex'),expires=Math.min(now()+30000,deadline)
  await db.query('DELETE FROM artifact_ticket_v1 WHERE expires<=$1',[now()])
  await db.query('INSERT INTO artifact_ticket_v1 VALUES($1,$2,$3,$4,$5,$6,$7)',[digest(ticket),actor,doc,epoch,sha,scope,expires])
  return {doc,epoch,sha,scope,ticket,count,expires,sha256:file.sha256}
 })
}

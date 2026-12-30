import {requireThat,type Connection} from '../db.ts'
import {report} from '../registry/scanner.ts'
import {reserve,type Principal as Actor,type Options} from './operations.ts'
import {index,concepts,patch,project,type Entry} from './retrieval.ts'
import {checked} from '../channel/publication.ts'
import {isolated} from '../accounts/authoring.ts'
import {assemble,check,exact,hash,identifier,label,pin,validateSection,validateTable,verify,
  type Pin,type Bundle,type Target,type Section} from '../../.agents/skills/skillplus/scripts/bundles.ts'

type Kind='document'|'snapshot'|'bundle'
type ObjectKey={owner:string,kind:Kind,id:string,version:string}
type Policy={ref:string,state:string,permissions:string,content:string,sha:string,scan:string,proof:string,concepts:string,search_index:string}
const ref=({owner,kind,id,version}:ObjectKey)=>{
  check([id,version].every(identifier) && ['document','snapshot','bundle'].includes(kind) &&
    typeof owner==='string' && /^[a-f0-9]{64}$/.test(owner),'invalid_reference')
  return hash([owner,kind,id,version])
}
const key=(p:Pin):ObjectKey=>({owner:p.owner,kind:'bundle',id:p.skill,version:p.version})
export const access=(actor:Actor,permission:string)=>requireThat(actor.permissions.includes(permission),'access_denied')
const allowed=(actor:Actor,owner:string,policy:string,action:string)=>
  actor.same(owner) && (owner===actor.id || JSON.parse(policy)[actor.id]?.includes(action)===true)
const write=(actor:Actor,kind:Kind)=>access(actor,kind==='snapshot'?'dataset:write':'library:write')
const read=(actor:Actor,kind:Kind)=>access(actor,kind==='snapshot'?'dataset:read':'library:read')

// Acquire every policy lock before reading scan evidence in a new statement.
async function policies(db:Connection,keys:[ObjectKey]|[ObjectKey,ObjectKey]|[ObjectKey,ObjectKey,ObjectKey],readOnly:boolean){
  const ids=keys.map(ref)
  const where=ids.length===1?'=$1':ids.length===2?' IN ($1,$2)':' IN ($1,$2,$3)'
  const {rows}=await db.query('SELECT ref,state,permissions FROM context_policy WHERE ref'+where+
    (readOnly?' FOR SHARE':' FOR UPDATE'),ids)
  const current=new Map(rows.map(r=>[r.ref,r]))
  const records=new Map<string,Policy>()
  if(rows.length){
    const data=await db.query(`SELECT o.ref,o.content,o.sha,i.state AS scan,i.proof,i.concepts,i.search_index
      FROM context_object o LEFT JOIN context_inspection i ON o.ref=i.ref WHERE o.ref${where}`,ids)
    for(const row of data.rows){
      const policy=current.get(row.ref)
      if(policy)records.set(String(row.ref),{...row,...policy} as Policy)
    }
  }
  return ids.map(id=>records.get(id))
}
async function find(db:Connection,k:ObjectKey,readOnly=false){
  return (await policies(db,[k],readOnly))[0]
}
const projection=(k:ObjectKey,member:string)=>hash([k.owner,k.id,member])
function clean(row:Policy){
  requireThat(row.scan==='clean' && row.proof===hash([row.ref,row.sha,row.concepts,row.search_index]),'scan_required')
}
async function inspect(db:Connection,k:ObjectKey,data:unknown,groups:string,options:Options){
  let scan='pending'
  if(options.scanner){
    try{
      const result=await options.scanner(Buffer.from(JSON.stringify({data,groups:JSON.parse(groups)})))
      scan=result.engine?.trim() && ['clean','infected'].includes(result.status)?result.status:'error'
    }catch{scan='error'}
  }
  const entries=JSON.stringify(scan==='clean'?index(k.kind,data):[])
  const proof=scan==='clean'?hash([ref(k),hash(data),groups,entries]):''
  await db.query(`INSERT INTO context_inspection VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT(ref) DO UPDATE SET state=excluded.state,proof=excluded.proof,search_index=excluded.search_index`,
    [ref(k),scan,proof,groups,entries])
  return scan
}
async function status(db:Connection,actor:Actor,k:ObjectKey,name:string,options:Options){
  requireThat(k.owner===actor.id,'access_denied')
  read(actor,k.kind)
  const row=await find(db,k)
  requireThat(row,'version_missing',404)
  let scan=row.scan??'pending'
  if(!name.endsWith('.status')){
    write(actor,k.kind)
    requireThat(row.state==='bound','source_unavailable')
    const data=JSON.parse(row.content)
    check(hash(data)===row.sha,'source_integrity')
    scan=await inspect(db,k,data,row.concepts??'[]',options)
  }
  return {id:k.id,version:k.version,sha256:row.sha,scan,state:row.state}
}
async function insert(db:Connection,actor:Actor,k:ObjectKey,data:unknown,options:Options,goal='',groups='[]'){
  let scan
  const sha=hash(data)
  const result=await db.query(`INSERT INTO context_object(ref,owner_id,kind,name,version,goal,content,sha)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING ref`,
    [ref(k),k.owner,k.kind,k.id,k.version,goal,JSON.stringify(data),sha])
  if(result.rows.length){
    const now=Date.now()
    await reserve(db,actor,options,{operation:'write:'+ref(k),fingerprint:hash([sha,groups]),category:'write',
      units:0,bytes:Buffer.byteLength(JSON.stringify(data))+Buffer.byteLength(groups),started:now,deadline:now,done:true})
    scan=await inspect(db,k,data,groups,options)
    await db.query("INSERT INTO context_policy VALUES ($1,'bound','{}')",[ref(k)])
  }else{
    const existing=await find(db,k)
    scan=existing?.scan??'pending'
    requireThat(existing?.sha===sha && (existing?.concepts??'[]')===groups,'version_conflict',409)
    requireThat(existing!.state==='bound','source_unavailable')
  }
  return {id:k.id,version:k.version,sha256:sha,scan}
}

async function accessible(db:Connection,actor:Actor,k:ObjectKey){
  check(k.kind==='document'||k.kind==='snapshot')
  read(actor,k.kind)
  return permitted(db,actor,k,await find(db,k,true),false)
}
async function permitted(db:Connection,actor:Actor,k:ObjectKey,row:Policy|undefined,historical:boolean){
  requireThat(row && allowed(actor,k.owner,row.permissions,'read'),'access_denied')
  requireThat(row.state==='bound' || historical && row.state!=='revoked','source_unavailable')
  if(k.kind==='snapshot' && actor.id!==k.owner){
    requireThat(allowed(actor,k.owner,row.permissions,'bulk'),'access_denied')
    const {rows}=await db.query('SELECT permitted FROM context_projection WHERE scope=$1 FOR SHARE',[projection(k,actor.id)])
    requireThat(!rows.length||rows[0].permitted===row.ref,'access_denied')
  }
  clean(row)
  return row
}
export async function searchIndex(db:Connection,actor:Actor,args:any){
  const {kind,id,version,owner=actor.id}=args
  const row=await accessible(db,actor,{owner,kind,id,version})
  return {owner,kind,id,version,sha256:row.sha,entries:JSON.parse(row.search_index) as Entry[],groups:JSON.parse(row.concepts)}
}
async function source(db:Connection,actor:Actor,k:ObjectKey,section?:string){
  return content(await accessible(db,actor,k),k,section)
}
function content(row:Policy,k:ObjectKey,section?:string){
  const value=JSON.parse(row.content)
  check(hash(value)===row.sha,'source_integrity')
  if(k.kind==='snapshot')return {id:k.id,version:k.version,sha256:row.sha,content:value}
  check(identifier(section) && Object.hasOwn(value,section!),'missing_section')
  const content=value[section!]
  return {id:k.id,version:k.version,section:section!,sha256:hash(content),content}
}
async function originalSkill(db:Connection,actor:Actor,target:Target){
  read(actor,'bundle')
  requireThat(actor.id===target.owner,'access_denied')
  check(identifier(target.skill) && identifier(target.version),'invalid_reference')
  const {rows:[row]}=await db.query(`SELECT * FROM private_skill
    WHERE owner_id=$1 AND skill_id=$2 AND version=$3 FOR SHARE`,[actor.id,target.skill,target.version])
  requireThat(row,'version_missing',404)
  const manifest=checked(row)
  requireThat(row.scan==='clean' && row.engine && row.scan_digest===report(row) && !await isolated(db,manifest),'source_unavailable')
  return {archive:String(row.archive),reference:{id:String(row.id),version:manifest.version,
    manifest_digest:String(row.manifest_digest),sha256:manifest.package_digest}}
}

function sources(b:Bundle):[ObjectKey,ObjectKey]{
  const {owner,document:d,snapshot:s}=b.manifest
  return [{owner,kind:'document',id:d.id,version:d.version},{owner,kind:'snapshot',id:s.id,version:s.version}]
}
async function selected(db:Connection,actor:Actor,b:Bundle,historical:boolean,locked?:(Policy|undefined)[]){
  const {document:d,snapshot:s}=b.manifest
  read(actor,'document')
  read(actor,'snapshot')
  const [document,snapshot]=sources(b)
  const [docRow,dataRow]=locked??await policies(db,[document,snapshot],true)
  if(locked)check(docRow?.ref===ref(document) && dataRow?.ref===ref(snapshot),'source_integrity')
  const doc=content(await permitted(db,actor,document,docRow,historical),document,d.section)
  const data=content(await permitted(db,actor,snapshot,dataRow,historical),snapshot)
  const original=b.manifest.original
  if(original){
    const {archive,reference}=await originalSkill(db,actor,b.manifest)
    check(hash(reference)===hash(original) && b.prompt===archive,'original_mismatch')
  }
  // Both callers already verified the complete bundle and its manifest. Match
  // the freshly authenticated source contents against those exact digests.
  check(doc.sha256===d.sha256 && data.sha256===s.sha256,'source_integrity')
}
export async function authorized(db:Connection,actor:Actor,p:Pin,actions:string[],prior?:Bundle){
  read(actor,'bundle')
  // The lease supplies keys only. Re-read and authenticate all three records
  // under fresh shared locks, including the exact references in the new manifest.
  const [row,...locked]=await policies(db,prior?[key(p),...sources(prior)]:[key(p)],true)
  requireThat(row && row.state==='bound' && actions.every(a=>allowed(actor,p.owner,row.permissions,a)),'access_denied')
  requireThat(row.sha===p.sha256,'wrong_version',409)
  clean(row)
  const bundle=verify(JSON.parse(row.content),p)
  await selected(db,actor,bundle,true,prior?locked:undefined)
  return bundle
}
async function manage(db:Connection,actor:Actor,k:ObjectKey,args:any){
  write(actor,k.kind)
  requireThat(k.owner===actor.id,'access_denied')
  const row=await find(db,k)
  requireThat(row,'access_denied')
  if(k.kind==='bundle'){
    const bundle=JSON.parse(row.content)
    check(hash(pin(bundle))===hash(args.pin),'wrong_version')
    requireThat(!bundle.manifest.original || args.action!=='grant' || !args.rights?.length,'private_original')
  }
  const {action,member,rights}=args
  const acl=JSON.parse(row.permissions)
  let state=row.state
  if(action==='grant'){
    if(rights?.length){clean(row);requireThat(actor.same(member),'access_denied')}
    const permitted=k.kind==='bundle'?['search','download','run','evaluate','report']:k.kind==='snapshot'?['read','bulk']:['read']
    check(typeof member==='string' && /^[a-f0-9]{64}$/.test(member) && Array.isArray(rights) &&
      rights.every(x=>permitted.includes(x)),'invalid_grant')
    acl[member]=rights
  }else if(action==='revoke')state='revoked'
  else{
    check(k.kind!=='bundle' && ['unbind','bind','delete'].includes(action) &&
      !['deleted','revoked'].includes(state),'invalid_transition')
    if(action==='delete')check(args.confirmHistory===true,'history_retained')
    state=action==='delete'?'deleted':action==='bind'?'bound':'unbound'
  }
  await db.query('UPDATE context_policy SET permissions=$1,state=$2 WHERE ref=$3',[JSON.stringify(acl),state,row.ref])
  return {id:k.id,version:k.version,state,historyRetained:state==='deleted',
    ...(action==='grant'?{member,rights}:{})}
}
export async function registry(db:Connection,actor:Actor,name:string,args:any,options:Options){
  if(name==='skill.lookup')return (await originalSkill(db,actor,args)).reference
  if(name==='bundle.attach'){
    write(actor,'bundle')
    const {owner,original,document:d,snapshot:s}=args
    check(exact(d,['id','version','section']) && exact(s,['id','version']),'invalid_reference')
    const {archive,reference}=await originalSkill(db,actor,args)
    check(hash(reference)===hash(original),'original_mismatch')
    const doc=await source(db,actor,{owner,kind:'document',id:d.id,version:d.version},d.section)
    const table=await source(db,actor,{owner,kind:'snapshot',id:s.id,version:s.version})
    const bundle=assemble(args,{...doc,section:d.section},table,archive,reference,'text')
    const receipt=await registry(db,actor,'bundle.upload',{bundle},options)
    return {...receipt,manifest:bundle.manifest}
  }
  if(name.startsWith('source.')){
    const {kind,id,version}=args
    let {content}=args
    check(kind==='document'||kind==='snapshot','invalid_source')
    const k={owner:args.owner??actor.id,kind,id,version}
    if(name==='source.get')return source(db,actor,k,args.section)
    if(name==='source.manage')return manage(db,actor,k,args)
    requireThat(k.owner===actor.id,'access_denied')
    write(actor,kind)
    if(['source.status','source.rebuild','source.rescan'].includes(name))return status(db,actor,k,name,options)
    let groups=JSON.stringify(concepts(args.concepts??[]))
    if(name==='source.patch'||name==='source.project'){
      const base=await accessible(db,actor,{...k,version:args.base})
      check(version!==args.base,'version_conflict')
      const value=JSON.parse(base.content)
      check(hash(value)===base.sha,'source_integrity')
      if(name==='source.project'){
        requireThat(kind==='snapshot' && actor.same(args.member) && args.member!==actor.id,'access_denied')
        content=project(value,args.rows,args.fields)
      }else{
        content=patch(kind,value,args.changes)
        if(!args.concepts)groups=base.concepts
      }
    }else check(name==='source.put','unsupported_operation')
    if(kind==='document'){
      check(content && typeof content==='object' && !Array.isArray(content) && Object.keys(content).length &&
        Object.keys(content).every(identifier),'invalid_document')
      Object.values(content).forEach(x=>validateSection(x as Section))
    }else validateTable(content)
    check(Buffer.byteLength(JSON.stringify(content))<=180000,'content_limit')
    const saved=await insert(db,actor,k,content,options,'',groups)
    if(name==='source.project'){
      await db.query(`INSERT INTO context_projection VALUES ($1,$2)
        ON CONFLICT(scope) DO UPDATE SET permitted=excluded.permitted`,[projection(k,args.member),ref(k)])
    }
    return {owner:k.owner,...saved}
  }
  if(['bundle.status','bundle.rescan'].includes(name))return status(db,actor,key(args.pin),name,options)
  if(name==='bundle.manage')return manage(db,actor,key(args.pin),args)
  if(name==='bundle.upload'){
    write(actor,'bundle')
    const b:Bundle=args.bundle
    check(b?.manifest && Object.keys(args).length===1,'invalid_bundle')
    const p=pin(b)
    requireThat(p.owner===actor.id,'access_denied')
    verify(b,p)
    const previous=await find(db,key(p))
    if(previous)requireThat(previous.sha===p.sha256,'version_conflict',409)
    await selected(db,actor,b,!!previous)
    const {scan}=await insert(db,actor,key(p),b,options,p.goal)
    return {pin:p,scan,visibility:'private',generated:b.manifest.generated}
  }
  if(name==='bundle.search'){
    read(actor,'bundle')
    const {goal,owner,skill,version}=args
    check(label(goal),'invalid_goal')
    const {rows}=await db.query(`SELECT o.name,o.owner_id,o.version,o.sha,p.permissions FROM context_object o
      JOIN context_policy p ON p.ref=o.ref JOIN context_inspection i ON i.ref=o.ref AND i.state='clean' WHERE o.kind='bundle' AND o.goal=$1 AND p.state='bound'
      ORDER BY o.owner_id,o.name,o.version`,[goal])
    const items=rows.filter(r=>(!owner||r.owner_id===owner)&&(!skill||r.name===skill)&&(!version||r.version===version) &&
      allowed(actor,String(r.owner_id),String(r.permissions),'search')).map(r=>
        ({owner:r.owner_id,skill:r.name,version:r.version,goal,sha256:r.sha}))
    return {items}
  }
  check(name==='bundle.fetch','unsupported_operation')
  return {bundle:await authorized(db,actor,args.pin,['download'])}
}

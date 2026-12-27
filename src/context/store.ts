import {requireThat,type Connection} from '../db.ts'
import type {Actor} from '../accounts/authorization.ts'
import {checked} from '../channel/publication.ts'
import {isolated} from '../accounts/authoring.ts'
import {assemble,check,exact,hash,identifier,label,pin,validateSection,validateTable,verify,textFormat,
  type Pin,type Bundle,type Target,type Section} from '../../.agents/skills/skillplus/scripts/bundles.ts'

type Kind='document'|'snapshot'|'bundle'
type ObjectKey={owner:string,kind:Kind,id:string,version:string}
type Policy={ref:string,state:string,permissions:string,content:string,sha:string}
const ref=({owner,kind,id,version}:ObjectKey)=>{
  check([id,version].every(identifier) && ['document','snapshot','bundle'].includes(kind) &&
    typeof owner==='string' && /^[a-f0-9]{64}$/.test(owner),'invalid_reference')
  return hash([owner,kind,id,version])
}
const key=(p:Pin):ObjectKey=>({owner:p.owner,kind:'bundle',id:p.skill,version:p.version})
export const access=(actor:Actor,permission:string)=>requireThat(actor.permissions.includes(permission),'access_denied')
const allowed=(actor:Actor,owner:string,policy:string,action:string)=>
  owner===actor.id || JSON.parse(policy)[actor.id]?.includes(action)===true
const write=(actor:Actor,kind:Kind)=>access(actor,kind==='snapshot'?'dataset:write':'library:write')
const read=(actor:Actor,kind:Kind)=>access(actor,kind==='snapshot'?'dataset:read':'library:read')

async function find(db:Connection,k:ObjectKey){
  const row=(await db.query('SELECT ref,content,sha FROM context_object WHERE ref=$1',[ref(k)])).rows[0]
  if(!row)return
  // Lock just the policy. Content is immutable. Re-read after waiting for concurrent revocation.
  const current=(await db.query('SELECT state,permissions FROM context_policy WHERE ref=$1 FOR UPDATE',[ref(k)])).rows[0]
  return {...row,...current} as Policy
}
async function insert(db:Connection,k:ObjectKey,data:unknown,goal=''){
  const sha=hash(data)
  const result=await db.query(`INSERT INTO context_object(ref,owner_id,kind,name,version,goal,content,sha)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING ref`,
    [ref(k),k.owner,k.kind,k.id,k.version,goal,JSON.stringify(data),sha])
  if(result.rows.length){
    await db.query("INSERT INTO context_policy VALUES ($1,'bound','{}')",[ref(k)])
  }else{
    const existing=await find(db,k)
    requireThat(existing?.sha===sha,'version_conflict',409)
    requireThat(existing!.state==='bound','source_unavailable')
  }
  return {id:k.id,version:k.version,sha256:sha}
}

async function source(db:Connection,actor:Actor,k:ObjectKey,section?:string,historical=false){
  check(k.kind==='document'||k.kind==='snapshot')
  read(actor,k.kind)
  const row=await find(db,k)
  requireThat(row && allowed(actor,k.owner,row.permissions,'read'),'access_denied')
  requireThat(row.state==='bound' || historical && row.state!=='revoked','source_unavailable')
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
  requireThat(['pending','clean'].includes(String(row.scan)) && !await isolated(db,manifest),'source_unavailable')
  return {archive:String(row.archive),reference:{id:String(row.id),version:manifest.version,
    manifest_digest:String(row.manifest_digest),sha256:manifest.package_digest}}
}

async function selected(db:Connection,actor:Actor,b:Bundle,historical:boolean){
  const {owner,document:d,snapshot:s}=b.manifest
  const doc=await source(db,actor,{owner,kind:'document',id:d.id,version:d.version},d.section,historical)
  const data=await source(db,actor,{owner,kind:'snapshot',id:s.id,version:s.version},undefined,historical)
  const original=b.manifest.original
  if(original){
    const {archive,reference}=await originalSkill(db,actor,b.manifest)
    check(hash(reference)===hash(original) && b.prompt===archive,'original_mismatch')
  }
  check(hash(assemble(b.manifest,{...doc,section:d.section},data,b.manifest.generated?'':b.prompt,
    original,b.manifest.format===textFormat?'text':'decision'))===hash(b),'source_integrity')
}
export async function authorized(db:Connection,actor:Actor,p:Pin,actions:string[]){
  read(actor,'bundle')
  const row=await find(db,key(p))
  requireThat(row && row.state==='bound' && actions.every(a=>allowed(actor,p.owner,row.permissions,a)),'access_denied')
  requireThat(row.sha===p.sha256,'wrong_version',409)
  const bundle=verify(JSON.parse(row.content),p)
  await selected(db,actor,bundle,true)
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
    const permitted=k.kind==='bundle'?['search','download','run','evaluate','report']:['read']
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
export async function registry(db:Connection,actor:Actor,name:string,args:any){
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
    const receipt=await registry(db,actor,'bundle.upload',{bundle})
    return {...receipt,manifest:bundle.manifest}
  }
  if(name.startsWith('source.')){
    const {kind,id,version,content}=args
    check(kind==='document'||kind==='snapshot','invalid_source')
    const k={owner:args.owner??actor.id,kind,id,version}
    if(name==='source.get')return source(db,actor,k,args.section)
    if(name==='source.manage')return manage(db,actor,k,args)
    requireThat(k.owner===actor.id,'access_denied')
    write(actor,kind)
    if(kind==='document'){
      check(content && typeof content==='object' && !Array.isArray(content) && Object.keys(content).length &&
        Object.keys(content).every(identifier),'invalid_document')
      Object.values(content).forEach(x=>validateSection(x as Section))
    }else validateTable(content)
    check(Buffer.byteLength(JSON.stringify(content))<=180000,'content_limit')
    return {owner:k.owner,...await insert(db,k,content)}
  }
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
    await insert(db,key(p),b,p.goal)
    return {pin:p,visibility:'private',generated:b.manifest.generated}
  }
  if(name==='bundle.search'){
    read(actor,'bundle')
    const {goal,owner,skill,version}=args
    check(label(goal),'invalid_goal')
    const {rows}=await db.query(`SELECT o.name,o.owner_id,o.version,o.sha,p.permissions FROM context_object o
      JOIN context_policy p ON p.ref=o.ref WHERE o.kind='bundle' AND o.goal=$1 AND p.state='bound'
      ORDER BY o.owner_id,o.name,o.version`,[goal])
    const items=rows.filter(r=>(!owner||r.owner_id===owner)&&(!skill||r.name===skill)&&(!version||r.version===version) &&
      allowed(actor,String(r.owner_id),String(r.permissions),'search')).map(r=>
        ({owner:r.owner_id,skill:r.name,version:r.version,goal,sha256:r.sha}))
    return {items}
  }
  check(name==='bundle.fetch','unsupported_operation')
  return {bundle:await authorized(db,actor,args.pin,['download'])}
}

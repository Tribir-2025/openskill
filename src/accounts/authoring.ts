import {randomUUID} from 'node:crypto'
import {digest,requireThat,transaction,type Connection,type Pool} from '../db.ts'
import {authenticate,permit,type Accounts,type Actor} from './authorization.ts'
import {identify,lockIdentity} from './identity.ts'
import {approvedArchive,type ArchiveGrant} from './archive.ts'
import type {Dataset} from '../datasets/hosting.ts'
import type {Trust} from './tickets.ts'
import {chargeUpload,scope,type Options} from '../context/operations.ts'
import {report} from '../registry/scanner.ts'
import type {Router,Request,Auth} from '../routes.ts'
import type {Manifest,Scope} from '../registry/version.ts'
import {containsSecret} from '../registry/checks.ts'
import {manifestBytes,validatePackage,validatePublic} from '../registry/validation.ts'
import {checked,proof,release} from '../channel/publication.ts'

type Row=Record<string,unknown>
const missing='请在自己的技能库中选择已有版本'
const invalid='请核对提交的字段和版本'
const uuid=(s:string)=>/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s)
const label=(v:unknown)=>typeof v==='string' && v.isWellFormed() && v.trim()===v && v.length>0 &&
  v.length<=512 && !/[\x00-\x1f\x7f]/.test(v)
const segment=(v:unknown)=>typeof v==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/.test(v)
export function fields(v:unknown,keys:string[],optional:string[]=[]):asserts v is Row {
  requireThat(v && typeof v==='object' && !Array.isArray(v) && keys.every(k=>Object.hasOwn(v,k)) &&
    Object.keys(v).every(k=>keys.includes(k)||optional.includes(k)),invalid,400)
}
export async function staff(db:Connection,user:Actor) {
  const result=await db.query('SELECT principal_id FROM review_admin WHERE principal_id=$1 AND active=1 FOR SHARE',[user.id])
  requireThat(user.role==='reviewer' && result.rows.length===1,'请由 OpenSkill 管理员审核')
}
function summary(r:Row) {
  return {id:r.id,skill_id:r.skill_id,version:r.version,manifest_digest:r.manifest_digest,
    name:checked(r).name,scan:r.scan}
}
export async function mine(db:Connection,actor:Actor,id:string,lock:boolean|'share'=false) {
  const {rows:[r]}=await db.query('SELECT * FROM private_skill WHERE owner_id=$1 AND id=$2'+(lock==='share'?' FOR SHARE':lock?' FOR UPDATE':''),
    [actor.id,id])
  requireThat(r,missing,404)
  return r
}

// 仅影响与隔离原件一致的私库版本，未发布的同名草稿仍按本人权限读取。
export async function isolated(db:Connection,m:Manifest) {
  const {rows:[row]}=await db.query(`SELECT isolated FROM skill_version
    WHERE skill_id=$1 AND version=$2 AND manifest_digest=$3 FOR SHARE`,[m.skill_id,m.version,digest(m)])
  return row?.isolated===1
}
const isolatedMessage='该版本已隔离，请核对原件和发布许可'

async function publishingRight(db:Connection,owner:string,m:Manifest,publish=false) {
  if(m.publisher===owner){
    requireThat(!publish || m.category==='business','个人工具可以保存和自用，公开上架请联系平台')
    return
  }
  requireThat(label(m.publisher) && !/^[a-f0-9]{64}$/.test(m.publisher),'请核对作者身份')
  const {rows:[entry]}=await db.query(`SELECT platform FROM verified_publisher
    WHERE publisher=$1 AND principal_id=$2 AND active=1 FOR SHARE`,[m.publisher,owner])
  requireThat(entry && (!publish || m.category==='business' || entry.platform===1),'请核对发布者登记和平台工具上架资格')
}

// 恢复公开和首次发布沿用同一套发布者、数据版本和隔离检查。
export async function validateListing(db:Connection,owner:string,m:Manifest){
  await publishingRight(db,owner,m,true)
  for(const d of m.datasets){
    const {rows}=await db.query(`SELECT author FROM hosted_dataset WHERE database_id=$1 AND data_version=$2
      AND source_digest=$3 AND author=$4 AND isolated=0 FOR SHARE`,[d.database_id,d.data_version,d.source_digest,d.author])
    requireThat(rows.length,'请先核对关联数据库的版本、作者和来源',409)
  }
}

export async function savePrivateSkill(db:Connection,user:Actor,body:unknown,at:number) {
  return (await savePrivateSkillRecord(db,user,body,at)).skill
}

export async function savePrivateSkillRecord(db:Connection,user:Actor,body:unknown,at:number) {
  fields(body,['manifest','archive'])
  requireThat(!containsSecret(body),'请移除凭据后再保存',400)
  const {archive,manifest:m}=body as {archive:string,manifest:Manifest}
  fields(m,['skill_id','version','category','name','publisher','package_digest','dependencies','sources','capabilities','datasets'],
    ['material_requirement'])
  await publishingRight(db,user.id,m)
  const item=validatePackage(archive)
  requireThat(segment(m.skill_id) && segment(m.version) && label(m.name) && item.name===m.skill_id.split('.').at(-1) &&
    ['business','tool'].includes(m.category) && item.material===(m.material_requirement??'required') &&
    [m.sources,m.dependencies,m.capabilities].every(list=>Array.isArray(list) && list.every(label)) &&
    (item.material==='required'||m.sources.length>0) && Array.isArray(m.datasets) &&
    m.package_digest===digest(archive) && Buffer.byteLength(JSON.stringify(m))<=manifestBytes,invalid,400)
  for(const d of m.datasets) {
    fields(d,['database_id','data_version','author','source_digest','actions'])
    requireThat(label(d.database_id) && label(d.data_version) && label(d.author) && typeof d.source_digest==='string' &&
      /^[a-f0-9]{64}$/.test(d.source_digest) && Array.isArray(d.actions) && d.actions.length===1 &&
      d.actions[0]==='read',invalid,400)
  }
  const hash=digest(m),id=randomUUID()
  await db.query(`INSERT INTO private_skill(id,owner_id,skill_id,version,manifest,manifest_digest,archive,client,scan,next_scan)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9) ON CONFLICT DO NOTHING`,
    [id,user.id,m.skill_id,m.version,JSON.stringify(m),hash,archive,user.client,at])
  const {rows:[saved]}=await db.query('SELECT * FROM private_skill WHERE owner_id=$1 AND skill_id=$2 AND version=$3',
    [user.id,m.skill_id,m.version])
  requireThat(saved?.manifest_digest===hash,'此版本已保存，修改内容请另存新版本',409)
  return {created:saved.id===id,skill:summary(saved)}
}


// 只允许在已确认关联的账号下新建私有业务版本。不给宿主个人库读权或提审权。
export function sessionRoutes(app:Router,pool:Pool,auth:Auth,clock:()=>number) {
  app.post('/v1/app/private-sessions',async request=>{
    const access=auth.sessionWriter?.(request)
    requireThat(access,'请确认应用的私存权限')
    const body=request.body
    fields(body,['draft'])
    const draft=body.draft
    fields(draft,['archive','manifest'])
    const m=draft.manifest as Manifest
    requireThat(m && m.publisher==='self' && m.category==='business' && /^session-[0-9a-f]{32}$/.test(m.skill_id)
      && typeof m.version==='string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(m.version)
      && m.version.split('.').every(n=>Number.isSafeInteger(Number(n)))
      && [m.dependencies,m.capabilities,m.datasets].every(a=>Array.isArray(a)&&a.length===0),
      '只接受本人新建的独立业务技能',400)
    return transaction(pool,async db=>{
      const owner=await identify(db,access.owner)
      const user:Actor={id:owner,client:access.owner.host,role:'author',permissions:[],expires:access.expires_at}
      const skill=await savePrivateSkill(db,user,{archive:draft.archive,manifest:{...m,publisher:owner}},clock())
      const row=await mine(db,user,String(skill.id),'share')
      const entry=checked(row)
      const key=[owner,m.skill_id]
      const profile=await db.query('SELECT * FROM repository_profile WHERE owner_id=$1 AND skill_id=$2 FOR SHARE',key)
      const members=await db.query('SELECT principal_id FROM repository_member WHERE owner_id=$1 AND skill_id=$2 AND active=1',key)
      requireThat(!members.rows.length && (!profile.rows.length||profile.rows[0].visibility==='private')
        && row.client===user.client && !await isolated(db,entry),'请为此会话另建独立私库',409)
      if(row.scan==='clean')requireThat(row.engine && row.scan_digest===report(row),'请重新检查文件',409)
      requireThat(clock()<access.expires_at,'请更新本次投递授权',401)
      return {id:row.id,scan:row.scan,visibility:'private',skill_id:entry.skill_id,version:entry.version,
        package_digest:entry.package_digest,manifest_digest:row.manifest_digest}
    })
  })
}

export async function submit(db:Connection,user:Actor,id:string,input:unknown,clock:()=>number,preview=false) {
  fields(input,['channel','app','purpose','manifest_digest'])
  const target=input as Scope
  const {channel,app,purpose}=target
  requireThat([channel,app,purpose].every(segment),invalid,400)
  const r=await mine(db,user,id,preview?'share':true)
  const m=checked(r)
  requireThat(r.manifest_digest===input.manifest_digest,'版本已变化，请重新核对',409)
  requireThat(!await isolated(db,m),isolatedMessage,409)
  await publishingRight(db,user.id,m,true)
  validatePublic(String(r.archive),m)
  const key=randomUUID()
  const review=proof(r,target,key)
  const {rows:[open]}=await db.query(`SELECT id,review_digest FROM publication_review
    WHERE private_id=$1 AND channel=$2 AND app=$3 AND purpose=$4 AND state='pending'`,[id,channel,app,purpose])
  if(preview)return {effect:open?'pending':'submit'}
  if(open)return open
  await db.query(`INSERT INTO publication_review(id,private_id,channel,app,purpose,review_digest,submitted_by,submitted_at,state)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending')`,[key,id,channel,app,purpose,review,user.client,clock()])
  return {id:key,review_digest:review}
}

async function review(db:Connection,id:string) {
  const {rows:[a]}=await db.query("SELECT * FROM publication_review WHERE id=$1 AND state='pending' FOR UPDATE",[id])
  requireThat(a,'此审核已处理，请刷新队列',409)
  const {rows:[r]}=await db.query('SELECT * FROM private_skill WHERE id=$1 FOR UPDATE',[String(a.private_id)])
  const target={channel:String(a.channel),app:String(a.app),purpose:String(a.purpose)}
  requireThat(r && proof(r,target,id)===a.review_digest,'审核内容已变化，请重新提审',409)
  return {review:a,owner_id:String(r.owner_id),manifest:checked(r),archive:r.archive,scan:{engine:r.engine,at:r.scanned_at,digest:r.scan_digest}}
}

export function after(query:Row) {
  fields(query,[],['after'])
  requireThat(query.after===undefined || (typeof query.after==='string' && uuid(query.after)),invalid,400)
  return String(query.after??'')
}
export function page(rows:Row[],convert:(r:Row)=>Row) {
  return {items:rows.slice(0,25).map(convert),next:rows.length>25?rows[24].id:null}
}

import {gate} from '../data-policy.ts'
async function checkAdmin(db:Connection,user:Actor) {
  const {rows}=await db.query('SELECT principal_id FROM authoring_admin WHERE principal_id=$1 AND active=1 FOR SHARE',[user.id])
  requireThat(user.role==='admin' && rows.length===1,'请核对代办管理员登记')
}

export async function independentReviewer(db:Connection,id:string,reviewer:string) {
  const {rows}=await db.query("SELECT id FROM delegated_action WHERE private_id=$1 AND operator_id=$2 AND action IN ('skill.save','dataset.save','dataset.commit') LIMIT 1",[id,reviewer])
  requireThat(!rows.length,'请由未经办此版本的其他管理员审核')
}

type Work=(db:Connection,user:Actor,req:Request,operator?:string,grant?:ArchiveGrant,dataset?:Dataset)=>Promise<unknown>
export function createAccess(pool:Pool,accounts:Accounts|undefined,clock:()=>number,trust?:Trust,strict?:Options) {
  const auth=(req:Request)=>authenticate(req.headers?.authorization,accounts,clock)
  return (permission:string,work:Work,delegated?:string)=>async(req:Request)=>{
    const input={...req,body:structuredClone(req.body),params:structuredClone(req.params),query:structuredClone(req.query)}
    if(delegated==='dataset.restore')input.headers={'openskill-archive-receipt':req.headers?.['openskill-archive-receipt']}
    const user=await auth(req)
    permit(user,permission,clock)
    return gate(pool).run(['account',user.id],permission.endsWith(':read')?'read':'write',()=>transaction(pool,async db=>{
      permit(user,permission,clock)
      if(permission==='review:decide')await staff(db,user)
      if(user.role==='admin')await checkAdmin(db,user)
      if(!delegated){
        const result=await work(db,user,input)
        permit(user,permission,clock)
        return result
      }
      permit(user,'authoring:delegate',clock)
      let owner=input.params.owner
      let grant:ArchiveGrant|undefined
      let dataset:Dataset|undefined
      if(input.params.grant!==undefined){
        requireThat(user.role==='admin'&&accounts?.config,invalid)
        const verified=await approvedArchive(db,accounts.config.issuer,user.id,input.params.grant,trust)
        grant=verified.grant
        dataset=verified.dataset
        owner=grant.owner_id
        if(strict)requireThat(scope(user,strict).same(owner),'access_denied')
      }else{
        requireThat(typeof owner==='string' && /^[0-9a-f]{64}$/.test(owner),'请核对目标作者的主体标识',400)
        requireThat(owner!==user.id,'个人作品请使用本人入口')
        if(strict)requireThat(scope(user,strict).same(owner),'access_denied')
        // 原应用的历史摘要不是本站个人身份。即使审批失效也不能切回个人代办通道。
        await lockIdentity(db,owner)
        const legacy=await db.query('SELECT 1 FROM dataset_archive_grant WHERE historical_owner=$1 OR grant_id=$1 LIMIT 1 FOR SHARE',[owner])
        requireThat(!legacy.rows.length,'请使用原库的受信登记编号')
      }
      // 仅下方显式注册的私库操作可选作者，鉴权、限流、留痕始终使用经办人。
      const action=delegated==='dataset.append'?String((input.body as Row)?.action):''
      if(delegated==='dataset.append')requireThat(typeof (input.body as Row)?.action==='string' && ['part','status','commit','cancel'].includes(action),'仅允许追加或取消本人代办的增量')
      const result=await work(db,{...user,id:owner},input,user.id,grant,dataset) as Row
      const operation=delegated==='dataset.restore'?(result.saved?'dataset.save':'dataset.inspect'):delegated
      const saved=result.saved as Row|undefined
      const privateId=saved?.id??result.id??input.params.id??null
      await db.query(`INSERT INTO delegated_action(id,operator_id,owner_id,client,action,private_id,acted_at,archive_grant)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,[randomUUID(),user.id,owner,user.client,
          action?'dataset.'+action:operation,privateId===null?null:String(privateId),clock(),input.params.grant??null])
      permit(user,permission,clock)
      return result
    }))
  }
}

export function privateRoutes(app:Router,access:ReturnType<typeof createAccess>) {
  return (method:'get'|'post',path:string,permission:string,action:string,work:Work)=>{
    app[method]('/v1/me/'+path,access(permission,work))
    app[method]('/v1/admin/owners/:owner/'+path,access(permission,work,action))
    if(['dataset.read','dataset.list','dataset.append'].includes(action))
      app[method]('/v1/admin/archives/:grant/'+path,access(permission,work,action))
  }
}

export function authorRoutes(app:Router,pool:Pool,accounts:Accounts|undefined,clock:()=>number,strict?:Options) {
  const auth=(req:Request)=>authenticate(req.headers?.authorization,accounts,clock)
  const access=createAccess(pool,accounts,clock,undefined,strict)
  app.get('/v1/account',async req=>{
    const user=await auth(req)
    if(user.role==='admin')await transaction(pool,async db=>{
      await checkAdmin(db,user)
      permit(user,'authoring:delegate',clock)
    })
    if(user.role==='reviewer')await transaction(pool,async db=>{
      await staff(db,user)
      permit(user,'review:decide',clock)
    })
    return {id:user.id,role:user.role,permissions:user.permissions}
  })
  const library=privateRoutes(app,access)
  library('post','skills','library:write','skill.save',async(db,u,r)=>{
    const saved=await savePrivateSkill(db,u,r.body,clock())
    if(strict)await chargeUpload(db,u,strict,saved.id,r.body)
    return saved
  })
  library('get','skills','library:read','skill.list',async(db,u,r)=>{
    const {rows}=await db.query('SELECT * FROM private_skill WHERE owner_id=$1 AND id>$2 ORDER BY id LIMIT 26',
      [u.id,after(r.query)])
    return page(rows,summary)
  })
  library('get','skills/:id','library:read','skill.read',async(db,u,r)=>{
    const row=await mine(db,u,r.params.id)
    const {rows}=await db.query(`SELECT id,channel,app,purpose,state,reason,decided_at FROM publication_review
      WHERE private_id=$1 ORDER BY submitted_at DESC,id LIMIT 25`,[r.params.id])
    const manifest=checked(row)
    if(await isolated(db,manifest))return {id:row.id,skill_id:row.skill_id,version:row.version,
      manifest_digest:row.manifest_digest,isolated:true,reviews:rows}
    if(strict && !(row.scan==='clean' && row.engine && report(row)===row.scan_digest))return summary(row)
    return {...summary(row),manifest,archive:row.archive,reviews:rows}
  })
  app.post('/v1/me/skills/:id/submit',access('publication:submit',(db,u,r)=>submit(db,u,r.params.id,r.body,clock)))
  app.post('/v1/me/reviews/:id/withdraw',access('publication:submit',async(db,u,r)=>{
    const {rows}=await db.query(`UPDATE publication_review SET state='withdrawn',decided_at=$1 WHERE id=$2
      AND state='pending' AND private_id IN (SELECT id FROM private_skill WHERE owner_id=$3) RETURNING state`,
      [clock(),r.params.id,u.id])
    requireThat(rows.length,missing,404)
    return rows[0]
  }))
  app.get('/v1/admin/reviews',access('review:decide',async(db,u,r)=>{
    const {rows}=await db.query(`SELECT a.id,a.channel,a.app,a.purpose,a.submitted_at,s.skill_id,s.version
      FROM publication_review a JOIN private_skill s ON s.id=a.private_id
      WHERE a.state='pending' AND s.owner_id<>$1
        AND NOT EXISTS (SELECT 1 FROM delegated_action x WHERE x.private_id=s.id AND x.operator_id=$1 AND x.action='skill.save')
        AND a.id>$2 ORDER BY a.id LIMIT 26`,[u.id,after(r.query)])
    return page(rows,row=>row)
  }))
  app.get('/v1/admin/reviews/:id',access('review:decide',async(db,u,r)=>{
    const data=await review(db,r.params.id)
    requireThat(data.owner_id!==u.id,'请由其他管理员审核')
    await independentReviewer(db,String(data.review.private_id),u.id)
    if(await isolated(db,data.manifest))return {isolated:true,
      review:{id:data.review.id,review_digest:data.review.review_digest}}
    return data
  }))
  app.post('/v1/admin/reviews/:id/decision',access('review:decide',async(db,u,r)=>{
    fields(r.body,['decision','reason','review_digest'],['rank'])
    const {decision,reason,review_digest,rank=0}=r.body
    requireThat(!containsSecret(reason),'请移除审核说明中的凭据',400)
    requireThat((decision==='approve'||decision==='reject') && typeof reason==='string' && label(reason) &&
      typeof rank==='number' && Number.isInteger(rank) && rank>=0 && rank<=2147483647,invalid,400)
    const {id}=r.params
    const {review:a,manifest:m,owner_id}=await review(db,id)
    requireThat(owner_id!==u.id,'请由其他管理员审核')
    await independentReviewer(db,String(a.private_id),u.id)
    if(decision==='approve')await validateListing(db,owner_id,m)
    requireThat(a.review_digest===review_digest,'审核内容已变，请重新核实',409)
    const state=decision==='approve'?'approved':'rejected'
    await db.query('UPDATE publication_review SET state=$1,reason=$2,reviewer=$3,decided_at=$4 WHERE id=$5',
      [state,reason,u.id,clock(),id])
    if(state==='approved')await release(db,id,rank)
    return {id,state}
  }))
}

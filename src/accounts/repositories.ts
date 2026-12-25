import {requireThat,type Connection,type Pool} from '../db.ts'
import type {Router} from '../routes.ts'
import {permit,type Accounts} from './authorization.ts'
import {after,createAccess,fields,page,mine,isolated,submit,validateListing} from './authoring.ts'
import {checked,proof} from '../channel/publication.ts'
import {validatePublic} from '../registry/validation.ts'
import {report} from '../registry/scanner.ts'

type Row=Record<string,unknown>
const absent='请核对仓库和访问权限'
const stale='仓库设置已更新，请刷新后重新确认'
const invalid='请核对仓库设置'
const principal=(id:unknown):id is string=>typeof id==='string'&&/^[0-9a-f]{64}$/.test(id)
function people(value:unknown,owner:string):string[]{
  requireThat(Array.isArray(value)&&value.length<=100&&value.every(p=>principal(p)&&p!==owner)&&
    new Set(value).size===value.length,invalid,400)
  return value
}

async function settings(db:Connection,owner:string,source:Row,write:boolean){
  const skill=String(source.skill_id)
  const {rows:[row]}=await db.query('SELECT * FROM repository_profile WHERE owner_id=$1 AND skill_id=$2'+
    (write?' FOR UPDATE':' FOR SHARE'),[owner,skill])
  const members=await db.query('SELECT principal_id FROM repository_member WHERE owner_id=$1 AND skill_id=$2 AND active=1 ORDER BY principal_id',[owner,skill])
  const data=[]
  const live=row?.published===1 && (await db.query(`SELECT 1 FROM publication
    WHERE skill_id=$1 AND version=$2 AND approved_digest=$3 LIMIT 1`,[skill,String(source.version),String(source.manifest_digest)])).rows.length>0
  if(live){
    for(const {database_id} of checked(source).datasets){
      const key=[skill,database_id]
      const {rows:[rule]}=await db.query('SELECT mode FROM repository_gate WHERE skill_id=$1 AND database_id=$2',key)
      const readers=await db.query('SELECT principal_id FROM repository_reader WHERE skill_id=$1 AND database_id=$2 AND active=1 ORDER BY principal_id',key)
      data.push({database_id,mode:rule?.mode??'open',readers:readers.rows.map(r=>r.principal_id)})
    }
  }
  return {skill_id:skill,revision:Number(row?.revision??0),published:row?.published===1,
    visibility:row?.visibility??'private',members:members.rows.map(r=>r.principal_id),data}
}

// 收紧范围立即生效。恢复公开前复查各渠道的原件、扫描和独立审批记录。
async function confirmListings(db:Connection,owner:string,skill:string){
  const {rows:[pending]}=await db.query(`SELECT 1 FROM private_skill s WHERE s.owner_id=$1 AND s.skill_id=$2
    AND (s.scan IN ('pending','checking','error') OR EXISTS (SELECT 1 FROM publication_review a WHERE a.private_id=s.id AND a.state='pending')) LIMIT 1`,[owner,skill])
  requireThat(!pending,'仓库仍有版本正在扫描或等待审核，请处理后再恢复公开',409)
  const {rows}=await db.query(`SELECT s.*,p.channel,p.app,p.purpose,v.isolated,
    v.archive AS approved_archive,v.manifest AS approved_manifest FROM publication p
    LEFT JOIN skill_version v ON v.skill_id=p.skill_id AND v.version=p.version AND v.manifest_digest=p.approved_digest
    LEFT JOIN private_skill s ON s.owner_id=$1 AND s.skill_id=p.skill_id AND s.version=p.version AND s.manifest_digest=p.approved_digest
    WHERE p.skill_id=$2`,[owner,skill])
  const message='请重新核对各渠道的原件、扫描和独立审核结果'
  requireThat(rows.length,message,409)
  for(const row of rows){
    requireThat(row.id && row.isolated===0 && row.scan==='clean' && row.engine && row.scan_digest===report(row)
      && row.archive===row.approved_archive && row.manifest===row.approved_manifest,message,409)
    const scope={channel:String(row.channel),app:String(row.app),purpose:String(row.purpose)}
    const approvals=await db.query(`SELECT id,review_digest FROM publication_review WHERE private_id=$1
      AND channel=$2 AND app=$3 AND purpose=$4 AND state='approved' AND reviewer<>$5 AND decided_at IS NOT NULL`,
      [String(row.id),scope.channel,scope.app,scope.purpose,owner])
    requireThat(approvals.rows.some(a=>proof(row,scope,String(a.id))===a.review_digest),message,409)
    const manifest=checked(row)
    await validateListing(db,owner,manifest)
    validatePublic(String(row.archive),manifest)
  }
}

export function repositoryRoutes(app:Router,pool:Pool,accounts:Accounts|undefined,clock:()=>number) {
  const access=createAccess(pool,accounts,clock)
  async function own(db:Connection,owner:string,id:string){
    const {rows:[s]}=await db.query('SELECT * FROM private_skill WHERE owner_id=$1 AND id=$2 FOR SHARE',[owner,id])
    requireThat(s,absent,404)
    return s
  }
  const share=(preview:boolean)=>access('library:write',async(db,u,r)=>{
    permit(u,'library:read',clock)
    fields(r.body,['visibility','manifest_digest'],['member','channel','app','purpose'])
    const {visibility,manifest_digest}=r.body
    requireThat(visibility==='private'||visibility==='public',invalid,400)
    if(visibility==='public')permit(u,'publication:submit',clock)
    const id=r.params.id
    // 预检和正式提交均按版本、仓库的顺序持锁，预检不升级锁。
    const s=await mine(db,u,id,preview?'share':true)
    requireThat(s.manifest_digest===manifest_digest,'版本已变化，请重新核对',409)
    const skill=String(s.skill_id)
    if(!preview)await db.query('INSERT INTO repository_profile(owner_id,skill_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[u.id,skill])
    const current=await settings(db,u.id,s,!preview)
    const previewResult=async(effect:string,memberCount:number)=>{
      const {rows:[row]}=await db.query('SELECT COUNT(*) AS n FROM private_skill WHERE owner_id=$1 AND skill_id=$2',[u.id,skill])
      return {status:'preview',id,skill_id:skill,version:s.version,manifest_digest,revision:current.revision,
        current_visibility:current.visibility,requested_visibility:visibility,effect,
        versions:Number(row.n),member_count:memberCount,datasets:checked(s).datasets.length,
        warnings:effect==='invite'?['成员可读取仓库中通过检查的历史和未来版本']:
          visibility==='public'?['独立审批通过后才会公开，数据授权单独管理']:[]}
    }
    requireThat(!current.published || current.visibility===visibility,'已有仓库可见性不同，请单独确认并修改仓库设置',409)
    if(visibility==='public'){
      fields(r.body,['visibility','manifest_digest','channel','app','purpose'])
      const {channel,app,purpose}=r.body
      const review=await submit(db,u,id,{manifest_digest,channel,app,purpose},clock,preview)
      if(preview)return previewResult(String(review.effect),current.members.length)
      return {status:'pending',requested_visibility:visibility,...review}
    }
    fields(r.body,['visibility','manifest_digest'],['member'])
    requireThat(s.scan==='clean' && s.engine && s.scan_digest===report(s),'请等待扫描通过后再分享',409)
    requireThat(!await isolated(db,checked(s)),'请先核对版本的隔离状态',409)
    const pending=await db.query(`SELECT 1 FROM publication_review a JOIN private_skill s ON s.id=a.private_id
      WHERE s.owner_id=$1 AND s.skill_id=$2 AND a.state='pending' LIMIT 1`,[u.id,skill])
    requireThat(!pending.rows.length,'仓库还有待审的公开申请，请先核实或撤回',409)
    // 邀请只增加指定成员，不能覆盖并发变更或借此修改已有仓库的可见性。
    if('member' in r.body){
      const [member]=people([r.body.member],u.id)
      if(!current.members.includes(member)){
        requireThat(current.members.length<100,invalid,400)
        if(preview)return previewResult('invite',current.members.length+1)
        await db.query(`INSERT INTO repository_member VALUES($1,$2,$3,1)
          ON CONFLICT(owner_id,skill_id,principal_id) DO UPDATE SET active=1`,[u.id,skill,member])
        await db.query('UPDATE repository_profile SET revision=revision+1 WHERE owner_id=$1 AND skill_id=$2',[u.id,skill])
        current.members.push(member)
        current.revision++
      }
    }
    if(preview)return previewResult('private',current.members.length)
    return {id,skill_id:skill,visibility,member_count:current.members.length,revision:current.revision}
  })
  app.post('/v1/me/skills/:id/share-preview',share(true))
  app.post('/v1/me/skills/:id/share',share(false))
  app.get('/v1/me/repositories/:id',access('library:read',async(db,u,r)=>
    settings(db,u.id,await own(db,u.id,r.params.id),false)))
  app.post('/v1/me/repositories/:id',access('library:write',async(db,u,r)=>{
    permit(u,'library:read',clock)
    const s=await own(db,u.id,r.params.id)
    const skill=String(s.skill_id)
    fields(r.body,['revision'],['visibility','members','data'])
    const {revision,visibility,members,data}=r.body
    requireThat(Object.keys(r.body).length===2&&Number.isSafeInteger(revision),invalid,400)
    await db.query('INSERT INTO repository_profile(owner_id,skill_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[u.id,skill])
    const current=await settings(db,u.id,s,true)
    requireThat(current.revision===revision,stale,409)
    if(visibility!==undefined){
      requireThat(visibility==='private'||visibility==='public',invalid,400)
      requireThat(current.published,'请先由独立审核人通过公开发布申请',409)
      if(visibility==='public'){
        permit(u,'publication:submit',clock)
        if(current.visibility!=='public')await confirmListings(db,u.id,skill)
      }
      await db.query('UPDATE repository_profile SET visibility=$3 WHERE owner_id=$1 AND skill_id=$2',[u.id,skill,visibility])
    }else if(members!==undefined){
      const ids=people(members,u.id)
      await db.query('UPDATE repository_member SET active=0 WHERE owner_id=$1 AND skill_id=$2',[u.id,skill])
      for(const id of ids)await db.query(`INSERT INTO repository_member VALUES($1,$2,$3,1)
        ON CONFLICT(owner_id,skill_id,principal_id) DO UPDATE SET active=1`,[u.id,skill,id])
    }else{
      permit(u,'dataset:write',clock)
      fields(data,['database_id','mode','readers'])
      const {database_id,mode,readers}=data
      requireThat(current.published && current.visibility==='public' && typeof database_id==='string' &&
        current.data.some(d=>d.database_id===database_id) && (mode==='open'||mode==='after_7_days'),invalid,400)
      const ids=people(readers,u.id)
      requireThat(mode==='after_7_days'||!ids.length,invalid,400)
      const key=[skill,database_id]
      await db.query(`INSERT INTO repository_gate VALUES($1,$2,$3)
        ON CONFLICT(skill_id,database_id) DO UPDATE SET mode=excluded.mode`,[...key,mode])
      await db.query('UPDATE repository_reader SET active=0 WHERE skill_id=$1 AND database_id=$2',key)
      for(const id of ids)await db.query(`INSERT INTO repository_reader VALUES($1,$2,$3,1)
        ON CONFLICT(skill_id,database_id,principal_id) DO UPDATE SET active=1`,[...key,id])
    }
    await db.query('UPDATE repository_profile SET revision=revision+1 WHERE owner_id=$1 AND skill_id=$2',[u.id,skill])
    return settings(db,u.id,s,false)
  }))
  // 团队共享只读且按仓库生效，不包含审核历史、未通过扫描的草稿或其他作者的原始数据。
  const shared=`SELECT s.* FROM private_skill s JOIN repository_member m ON m.owner_id=s.owner_id AND m.skill_id=s.skill_id
    WHERE m.principal_id=$1 AND m.active=1 AND s.scan='clean' AND NOT EXISTS
    (SELECT 1 FROM skill_version v WHERE v.skill_id=s.skill_id AND v.version=s.version AND v.manifest_digest=s.manifest_digest AND v.isolated<>0)`
  function inspect(s:Row){
    requireThat(s && s.engine && s.scan_digest===report(s),absent,404)
    const manifest=checked(s)
    return {id:s.id,skill_id:s.skill_id,version:s.version,name:manifest.name,manifest_digest:s.manifest_digest}
  }
  app.get('/v1/me/shared-skills',access('library:read',async(db,u,r)=>{
    const {rows}=await db.query(shared+' AND s.id>$2 ORDER BY s.id LIMIT 26 FOR SHARE',[u.id,after(r.query)])
    return page(rows,inspect)
  }))
  app.get('/v1/me/shared-skills/:id',access('library:read',async(db,u,r)=>{
    const {rows:[s]}=await db.query(shared+' AND s.id=$2 FOR SHARE',[u.id,r.params.id])
    return {...inspect(s),archive:s.archive,manifest:checked(s)}
  }))
}

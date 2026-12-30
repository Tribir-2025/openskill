import {trialPolicy,type TrialTarget} from './guest.ts'
import {randomUUID} from 'node:crypto'
import {digest,requireThat,transaction,type Pool,type Connection} from '../db.ts'
import {identify,lockIdentity,taskOwner,type Owner} from '../accounts/identity.ts'
import {allowScope,label} from '../datasets/hosting.ts'
import {once} from '../operations/receipt.ts'
import {resolve,type Selection} from '../registry/version.ts'

// 调用者须先核实身份、授权依据与原始凭证。仅可信审核服务使用，不对公开路由或工具注册。
type Evidence={confirmed:boolean,evidence_digest:string}
type Target=Selection & {database_id:string}
type Request=Target & {task_id:string,operation:string,scopes:string[],expires_at:number}
type Price=Target & {revision:string,previous:string|null,amount:number,author_amount:number,currency:string,
  units:number|null,duration_ms:number|null}

function proof(e:Evidence) {
  requireThat(e?.confirmed===true && typeof e.evidence_digest==='string' && /^[a-f0-9]{64}$/.test(e.evidence_digest),
    '请核对本人确认和原始审核凭证')
}
function integer(value:number) {
  return Number.isSafeInteger(value) && value>=0 && value<=2147483647
}

export async function linkInTransaction(db:Connection,owner:Owner,principal:string,e:Evidence,active:boolean) {
  proof(e)
  const {host,subject,owner_version}=owner
  requireThat([host,subject,principal].every(label) && !/^(?:guest(?:-policy)?|app:v1):/.test(principal) && integer(owner_version),'请核对应用、主体和账号代次')
  await lockIdentity(db,owner)
  await lockIdentity(db,principal)
  if (active) await db.query('INSERT INTO principal_link VALUES($1,$2,$3,$4,1) ON CONFLICT DO NOTHING',
    [host,subject,owner_version,principal])
  const {rows:[row]}=await db.query('SELECT * FROM principal_link WHERE host=$1 AND subject=$2 FOR UPDATE',[host,subject])
  requireThat(row && row.principal_id===principal,'已关联的来源账号不能改绑其他主体',409)
  const current=Number(row.owner_version)
  requireThat(active ? current<owner_version || (current===owner_version && row.active===1) : current===owner_version,
    '账号授权已变化，请重新确认',409)
  await once(db,digest(['account',host,subject]),(active?'link:':'unlink:')+owner_version,
    digest({owner,principal,e}),async()=>{
      // 与提交共用关联行锁。换代或解绑撤销原代所有会话，已完成记录保留。
      if(!active || current!==owner_version){
        await db.query(`UPDATE guest_task SET state='cancelled' WHERE owner_digest=$1
          AND state IN ('pending','running')`,[taskOwner({host,subject,owner_version:current})])
      }
      await db.query('UPDATE principal_link SET owner_version=$3,active=$4 WHERE host=$1 AND subject=$2',
        [host,subject,owner_version,active?1:0])
      return {active}
    })
}

async function dataset(db:Connection,input:Target,forGrant=false,principal?:string) {
  requireThat([input.app,input.channel,input.purpose,input.skill_id,input.version,input.database_id].every(label),
    '请核对受审版本和渠道')
  const {manifest}=await resolve(db,input,principal)
  const data=manifest.datasets.find(row=>row.database_id===input.database_id)
  requireThat(data && data.actions.includes('read'),'请选择当前批准的数据库')
  const {rows}=await db.query(`SELECT 1 FROM hosted_dataset
    WHERE database_id=$1 AND data_version=$2 AND author=$3 AND source_digest=$4 AND isolated=0 ${forGrant?'FOR UPDATE':'FOR SHARE'}`,
    [data.database_id,data.data_version,data.author,data.source_digest])
  requireThat(rows.length,'请核对托管库与发布版本')
  return {data,manifest,publisher:manifest.publisher}
}

export async function grantInTransaction(db:Connection,owner:Owner,input:Request,e:Evidence,clock:()=>number) {
  proof(e)
  const principal=await identify(db,owner)
  return saveGrant(db,principal,owner,input,e,clock)
}

type PublicTrial=Omit<Request,'task_id'> & TrialTarget

async function saveGrant(db:Connection,principal:string,owner:Owner,input:Request,e:Evidence,clock:()=>number,trial?:TrialTarget) {
  const {app,operation,skill_id,version,channel,database_id,purpose,task_id,scopes,expires_at}=input
  requireThat(app===owner.host && label(operation) && label(task_id) &&
    Array.isArray(scopes) && scopes.length>0 && scopes.every(label) && new Set(scopes).size===scopes.length &&
    Number.isSafeInteger(expires_at) && expires_at>clock(),'请核对授权应用、任务、章节和有效期')
  const {data,manifest}=await dataset(db,input,true,trial?undefined:principal)
  if(trial) requireThat(digest(manifest)===trial.manifest_digest &&
    manifest.datasets.filter(d=>d.database_id===database_id).length===1,'请核对批准开放的原始版本')
  const result=await once(db,trial ? principal : digest(['grant',owner.host,owner.subject]),operation,digest({owner,input,e}),async()=>{
    if(trial) {
      const {rows}=await db.query(`SELECT 1 FROM dataset_grant WHERE principal_id=$1 AND owner_version=-1
        AND revoked_at IS NULL AND expires_at>$2 FOR SHARE`,[principal,clock()])
      requireThat(!rows.length,'请先撤销同一版本的旧游客开放范围',409)
    }
    const grant_id=randomUUID()
    await db.query(`INSERT INTO dataset_grant(grant_id,principal_id,host,skill_id,version,database_id,
      data_version,grant_version,purpose,task_id,action,expires_at,revoked_at,invite_open,subject,owner_version,channel)
      VALUES($1,$2,$3,$4,$5,$6,$7,1,$8,$9,'read',$10,NULL,$14,$11,$12,$13)`,
      [grant_id,principal,app,skill_id,version,database_id,data.data_version,purpose,task_id,expires_at,
        owner.subject,owner.owner_version,channel,trial?1:0])
    for(const scope of scopes) await allowScope(db,grant_id,1,data.source_digest,scope,clock)
    // 审批完成即锁定范围，避免签发与首次使用之间追加未经确认的章节。
    await db.query('INSERT INTO frozen_grant VALUES($1,1,$2,$3)',
      [grant_id,data.source_digest,JSON.stringify([...scopes].sort())])
    return {grant_id,grant_version:1}
  })
  const {rows:[current]}=await db.query(`SELECT expires_at FROM dataset_grant
    WHERE grant_id=$1 AND grant_version=$2 AND revoked_at IS NULL FOR SHARE`,[result.grant_id,result.grant_version])
  requireThat(current && Number(current.expires_at)>clock(),'请核对原授权的当前状态')
  return result
}

async function price(db:Connection,publisher:string,input:Price,e:Evidence,clock:()=>number) {
  proof(e)
  const {skill_id,database_id,revision,previous,amount,author_amount,currency,units,duration_ms}=input
  requireThat(label(publisher) && label(revision) && (previous===null || label(previous)) && previous!==revision &&
    integer(amount) && integer(author_amount) && author_amount<=amount && typeof currency==='string' &&
    /^[A-Z]{3}$/.test(currency) && (units===null ?
      duration_ms!==null && Number.isSafeInteger(duration_ms) && duration_ms>0 &&
        duration_ms<=Number.MAX_SAFE_INTEGER-clock() :
      duration_ms===null && integer(units) && units>0),'请核对价格、分成和计费单位',400)
  // 以技能和数据库为范围，换渠道或修订版本不会创建第二份价格或重置试用。
  const {rows:[registered]}=await db.query('SELECT publisher FROM skill_publisher WHERE skill_id=$1 FOR UPDATE',[skill_id])
  requireThat(registered?.publisher===publisher,'请由原发布者确认定价')
  requireThat((await dataset(db,input)).publisher===publisher,'请由该技能的发布者确认定价')
  const {rows:[current]}=await db.query('SELECT publisher,revision FROM pricing WHERE skill_id=$1 AND database_id=$2 FOR UPDATE',
    [skill_id,database_id])
  requireThat(!current || current.publisher===publisher,'请核对原发布者')
  await once(db,digest(['price',skill_id,database_id]),revision,digest({publisher,input,e}),async()=>{
    requireThat((current?.revision??null)===previous,'当前价格已变化，请刷新后重试',409)
    await db.query(`INSERT INTO pricing VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
      ON CONFLICT(skill_id,database_id) DO UPDATE SET revision=excluded.revision,amount=excluded.amount,
      currency=excluded.currency,units=excluded.units,duration_ms=excluded.duration_ms,author_amount=excluded.author_amount`,
      [skill_id,database_id,publisher,revision,amount,currency,units,duration_ms,author_amount])
    return {revision}
  })
}

export function administration(pool:Pool,clock=Date.now) {
  function account(owner:Owner,id:string,e:Evidence,active:boolean) {
    const approved=structuredClone({owner,e})
    return transaction(pool,db=>linkInTransaction(db,approved.owner,id,approved.e,active))
  }
  return {
    link:(owner:Owner,id:string,e:Evidence)=>account(owner,id,e,true),
    unlink:(owner:Owner,id:string,e:Evidence)=>account(owner,id,e,false),
    async openTrial(request:PublicTrial,e:Evidence) {
      proof(e)
      const input=structuredClone({...request,task_id:request.manifest_digest})
      const owner={host:input.app,subject:'guest-policy',owner_version:-1}
      const approved={...e}
      return transaction(pool,db=>saveGrant(db,trialPolicy(input),owner,input,approved,clock,input))
    },
    grant(owner:Owner,input:Request,e:Evidence) {
      const approved=structuredClone({owner,input,e})
      return transaction(pool,db=>grantInTransaction(db,approved.owner,approved.input,approved.e,clock))
    },
    price(publisher:string,input:Price,e:Evidence) {
      const approved=structuredClone({input,e})
      return transaction(pool,db=>price(db,publisher,approved.input,approved.e,clock))
    }
  }
}

import {identify,type Owner} from './accounts/identity.ts'
import {listScenes} from './artifacts.ts'
import {resourceTransaction} from './datasets/access.ts'
import {requireThat,type Pool} from './db.ts'
import {visibleVersions} from './registry/version.ts'
import {channel,datasetName} from './integration.ts'

type Query={action:'library',kind:'bank'|'scene',offset:number,limit:number,query:string,target?:{skill_id:string,version:string,package_digest:string}}

// 目录不产生授权。只投影本人的私库和已有授权的版本，不复用任务票据，不返回题目或脚本。
export function library(pool:Pool,clock:()=>number,deadline:number,owner:Owner,c:Query) {
  const target=c.target
  if(target!==undefined)requireThat(target!==null&&typeof target==='object'&&
    Object.keys(target).sort().join(',')==='package_digest,skill_id,version'&&
    [target.skill_id,target.version].every(v=>typeof v==='string'&&v.length>0&&v.length<=512)&&
    typeof target.package_digest==='string'&&/^[0-9a-f]{64}$/.test(target.package_digest),'请核对技能版本及包摘要',400)
  requireThat(Object.keys(c).sort().join(',')==='action,kind,limit,offset,query'+(target?',target':'') &&
    ['bank','scene'].includes(c.kind) && Number.isSafeInteger(c.limit) && c.limit>=1 && c.limit<=20 &&
    Number.isSafeInteger(c.offset) && c.offset>=0 && c.offset<=100000 && typeof c.query==='string' &&
    c.query.isWellFormed() && !c.query.includes('\0') && c.query.length<=64,'请核对资源类型、关键词和页码',400)
  return resourceTransaction(pool,clock,deadline,async(db,now)=>{
    const principal=await identify(db,owner)
    const query=c.query.trim().toLowerCase()
    const title=(i:Record<string,unknown>)=>i.origin==='skill' && i.kind==='bank'
      ? datasetName(String(i.database_id),String(i.data_version)) : undefined
    const matches=(i:Record<string,unknown>)=>[i.name,i.skill_id,i.database_id,i.skill_name,title(i)].some(v=>typeof v==='string'&&v.toLowerCase().includes(query))
    const items:Record<string,unknown>[]=[]
    if(c.kind==='scene'){
      items.push(...await listScenes(db,owner,principal,undefined,target))
    }else{
      if(!target){
      const own=await db.query(`SELECT d.database_id,d.data_version,d.scan FROM dataset_head h JOIN private_dataset d
        ON d.id=h.private_id AND d.owner_id=h.owner_id AND d.database_id=h.database_id
        WHERE h.owner_id=$1 AND d.database_id NOT LIKE 'workspace-v1-bank-%' AND d.database_id NOT LIKE 'workspace-v1-scene-%' AND d.scan NOT IN ('infected','error') ORDER BY d.database_id FOR SHARE`,[principal])
      for(const r of own.rows)items.push({kind:'bank',name:r.database_id,data_version:r.data_version,
        origin:'private',state:r.scan==='clean'?'stored':'processing'})
      }
      // 写入仓库规则和成员时均递增仓库修订。统计前按稳定次序持有共享锁，防止跨代交付。
      await db.query(`SELECT rp.skill_id FROM repository_profile rp WHERE EXISTS (
        SELECT 1 FROM dataset_grant g WHERE g.skill_id=rp.skill_id AND g.principal_id=$1 AND g.host=$2
          AND g.subject=$3 AND g.owner_version=$4 AND g.channel=$5 AND g.revoked_at IS NULL AND g.expires_at>$6)
        ORDER BY rp.skill_id FOR SHARE`,[principal,owner.host,owner.subject,owner.owner_version,channel,now()])
      const rows=await db.query(`SELECT g.skill_id,g.version,g.database_id,g.data_version,g.expires_at,
        h.author,h.source_digest,f.scopes,s.scope,
        (SELECT w.expires_at FROM repository_profile rp
          JOIN repository_gate gate ON gate.skill_id=rp.skill_id AND gate.database_id=g.database_id
          JOIN database_trial t ON t.skill_id=gate.skill_id AND t.database_id=gate.database_id AND t.principal_id=g.principal_id
          JOIN repository_window w ON w.scope_id=t.scope_id
          WHERE rp.skill_id=g.skill_id AND rp.published=1 AND rp.visibility='public' AND rp.owner_id<>g.principal_id
            AND gate.mode='after_7_days' AND NOT EXISTS (SELECT 1 FROM repository_reader r
              WHERE r.skill_id=gate.skill_id AND r.database_id=gate.database_id AND r.principal_id=t.principal_id AND r.active=1 FOR SHARE)
            AND NOT EXISTS (SELECT 1 FROM repository_member m WHERE m.skill_id=rp.skill_id AND m.owner_id=rp.owner_id
              AND m.principal_id=t.principal_id AND m.active=1 FOR SHARE)) AS window_end
        FROM dataset_grant g JOIN hosted_dataset h ON h.database_id=g.database_id AND h.data_version=g.data_version
        JOIN frozen_grant f ON f.grant_id=g.grant_id AND f.grant_version=g.grant_version AND f.source_digest=h.source_digest
        JOIN dataset_scope s ON s.grant_id=f.grant_id AND s.grant_version=f.grant_version AND s.source_digest=f.source_digest
        WHERE g.principal_id=$1 AND g.host=$2 AND g.subject=$3 AND g.owner_version=$4 AND g.channel=$5
          AND g.purpose='learn' AND g.action='read' AND g.revoked_at IS NULL AND g.expires_at>$6 AND h.isolated=0
        ORDER BY g.skill_id,g.version,g.database_id,g.expires_at DESC FOR SHARE`,
        [principal,owner.host,owner.subject,owner.owner_version,channel,now()])
      const versions=await visibleVersions(db,{channel,app:owner.host,purpose:'learn'},principal,
        new Set(rows.rows.map(r=>String(r.skill_id))))
      const authorized=new Map<string,{scopes:Set<string>,row:Record<string,unknown>,expires:number}>()
      for(const r of rows.rows){
        const key=JSON.stringify([r.skill_id,r.version,r.source_digest])
        if(Number(r.expires_at)<=now())continue
        const m=versions.get(String(r.skill_id))
        if(target&&(target.skill_id!==r.skill_id||target.version!==r.version||target.package_digest!==m?.package_digest))continue
        if(!m||m.version!==r.version||!m.datasets.some(d=>d.database_id===r.database_id && d.data_version===r.data_version &&
          d.author===r.author && d.source_digest===r.source_digest && d.actions.includes('read')))continue
        const frozen=JSON.parse(String(r.scopes))
        if(!Array.isArray(frozen))continue
        const entry=authorized.get(key)??{scopes:new Set<string>(),expires:Number(r.expires_at),
          row:{kind:'bank',origin:'skill',name:m.name,skill_id:m.skill_id,skill_version:m.version,
            database_id:r.database_id,data_version:r.data_version,sha:r.source_digest,state:'published'}}
        if(!frozen.includes(r.scope))continue
        entry.scopes.add(String(r.scope))
        entry.expires=Math.min(entry.expires,Number(r.expires_at),Number(r.window_end??Infinity))
        if(entry.scopes.size)authorized.set(key,entry)
      }
      const available=new Map<Record<string,unknown>,{scopes:Set<string>,expires:number}>()
      for(const {scopes,row,expires} of authorized.values()){
        if(!matches(row))continue
        const end=expires
        if(end<=now())continue
        available.set(row,{scopes,expires:end})
        items.push(row)
      }
      const found=items.filter(matches)
      const page=found.slice(c.offset,c.offset+c.limit)
      for(const row of page){
        const grant=available.get(row)
        if(!grant)continue
        const values=[...grant.scopes]
        const stats=await db.query(`SELECT question_json::jsonb->'question'->>'format' AS format,count(*) AS amount
          FROM dataset_record WHERE source_digest=$1 AND scope IN (${values.map((_,i)=>'$'+(i+2)).join(',')})
          AND question_json IS NOT NULL GROUP BY question_json::jsonb->'question'->>'format'`,[String(row.sha),...values])
        const formats:string[]=[]
        let count=0
        for(const g of stats.rows){
          if(!['choice-v1','short-answer-v1','written-v1','multi-blank-v1'].includes(String(g.format)))continue
          formats.push(String(g.format))
          count+=Number(g.amount)
        }
        Object.assign(row,{name:title(row) ?? row.name,count,formats:formats.sort()})
      }
      const at=now()
      requireThat([...available.values()].every(g=>at<g.expires),'授权刚刚到期，请刷新资源目录',409)
      return {version:1,engine:'library',kind:c.kind,offset:c.offset,total:found.length,items:page}
    }
    const found=items.filter(matches)
    return {version:1,engine:'library',kind:c.kind,offset:c.offset,total:found.length,items:found.slice(c.offset,c.offset+c.limit)}
  })
}

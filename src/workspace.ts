import {digest,requireThat,transaction,type Pool} from './db.ts'
import {identify} from './accounts/identity.ts'
import {fields} from './accounts/authoring.ts'
import {savePrivateDataset} from './accounts/data-library.ts'
import {gate} from './data-policy.ts'
import {report} from './registry/scanner.ts'
import type {Router,Auth} from './routes.ts'

const bad='请核对资源内容和版本'
const uuid=(v:unknown):v is string=>typeof v==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v)
const text=(v:unknown,max:number)=>typeof v==='string' && v.trim() && v.length<=max && v.isWellFormed() && !v.includes('\0')
function check(kind:unknown,value:unknown){
  fields(value,['name','items'])
  requireThat(text(value.name,80) && Array.isArray(value.items) && value.items.length && value.items.length<=64 &&
    Buffer.byteLength(JSON.stringify(value))<=48000,bad,400)
  for(const item of value.items){
    if(kind==='bank'){
      fields(item,['stem','answer','explanation'])
      requireThat(text(item.stem,2000)&&text(item.answer,2000)&&(item.explanation===''||text(item.explanation,2000)),bad,400)
    }else{
      fields(item,['label','x','y','ms'])
      const range=(v:unknown,min:number,max:number)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>=min&&v<=max
      requireThat(text(item.label,100)&&range(item.x,0,100)&&range(item.y,0,100)&&range(item.ms,100,10000),bad,400)
    }
  }
}
type Row=Record<string,unknown>
function decode(row:Row,kind:string){
  requireThat(row.scan==='clean'&&row.engine&&report(row)===row.scan_digest,'请等待文件检查通过后重试',409)
  const d=JSON.parse(String(row.archive))
  requireThat(d.author===row.owner_id&&d.database_id===row.database_id&&d.data_version===row.data_version&&
    digest(d)===row.source_digest&&d.records.length===1&&d.records[0].scope==='workspace-v1',bad,409)
  const v=JSON.parse(d.records[0].content)
  fields(v,['kind','archived','resource','base','action'])
  requireThat(v.kind===kind&&typeof v.archived==='boolean',bad,409)
  check(kind,v.resource)
  return v as {resource:{name:string,items:unknown[]},archived:boolean}
}

// 私人编辑稿沿用私库的版本、扫描和账号关联。不能直接成为正式供题或可执行脚本。
export function workspaceRoutes(app:Router,pool:Pool,auth:Auth,clock:()=>number){
  app.post('/v1/app/workspace',async request=>{
    const access=auth.workspaceWriter?.(request)
    requireThat(access,'请确认应用的资源管理权限')
    const c=request.body
    fields(c,['action','kind'],['id','base','revision','resource','offset'])
    const {kind,action,id,base,revision}=c
    requireThat(kind==='bank'||kind==='scene',bad,400)
    const prefix='workspace-v1-'+kind+'-'
    const lane=action==='read'||action==='list'?'read':'write'
    return gate(pool).run(access.owner,lane,()=>transaction(pool,async db=>{
      const owner=await identify(db,access.owner)
      const done=<T>(result:T)=>{requireThat(clock()<access.expires_at,'请重新登录',401);return result}
      const select=`SELECT d.* FROM dataset_head h JOIN private_dataset d ON d.id=h.private_id
        AND d.database_id=h.database_id AND d.owner_id=h.owner_id WHERE h.owner_id=$1`
      const summary=(r:Row)=>({id:String(r.database_id).slice(prefix.length),revision:r.data_version,scan:r.scan})
      if(action==='list'){
        fields(c,['kind','action','offset'])
        requireThat(typeof c.offset==='number'&&Number.isSafeInteger(c.offset)&&c.offset>=0&&c.offset<=100000,bad,400)
        const {rows}=await db.query(select+' AND h.database_id LIKE $2 ORDER BY h.database_id LIMIT 21 OFFSET $3 FOR SHARE',[owner,prefix+'%',c.offset])
        return done({more:rows.length>20,items:rows.slice(0,20).map(r=>{
          if(r.scan!=='clean')return summary(r)
          const v=decode(r,kind)
          return {...summary(r),name:v.resource.name,archived:v.archived,count:v.resource.items.length}
        })})
      }
      requireThat(uuid(id),bad,400)
      const database_id=prefix+id
      const {rows:[head]}=await db.query(select+' AND h.database_id=$2 FOR UPDATE',[owner,database_id])
      if(action==='read'){
        fields(c,['action','kind','id','base'])
        requireThat(head&&head.data_version===base,'资源已变更，请刷新列表',409)
        const {resource,archived}=decode(head,kind)
        return done({...summary(head),resource,archived})
      }
      requireThat(uuid(revision)&&(base===null||uuid(base))&&['save','archive','restore'].includes(String(action)),bad,400)
      fields(c,['action','kind','id','revision','base',...(action==='save'?['resource']:[])])
      const retry=head&&head.data_version===revision
      requireThat(retry||(!head&&base===null&&id===revision)||(head&&base===head.data_version),'资源已变更，请刷新列表',409)
      // 同版本重试只返回回执。归档后的新版本可能仍在扫描，不能再次读取或复制其正文。
      if(retry){
        const archive=JSON.parse(String(head.archive))
        requireThat(archive.author===owner&&archive.database_id===database_id&&archive.data_version===revision&&
          digest(archive)===head.source_digest&&archive.records?.[0]?.scope==='workspace-v1',bad,409)
        const prior=JSON.parse(archive.records[0].content)
        requireThat(prior.action===action&&prior.base===base&&prior.kind===kind&&
          (action!=='save'||digest(prior.resource)===digest(c.resource)),bad,409)
        return done(summary(head))
      }
      const before=head?decode(head,kind):undefined
      requireThat(action==='save'?!before?.archived:before&&before.archived===(action==='restore'),bad,409)
      const resource=action==='save'?c.resource:before!.resource
      check(kind,resource)
      const content=JSON.stringify({kind,archived:action==='archive',resource,base,action})
      const saved=await savePrivateDataset(db,owner,{database_id,data_version:revision,author:owner,
        records:[{uid:id,scope:'workspace-v1',content}]},clock())
      return done({id,revision,scan:saved.scan})
    }))
  })
}

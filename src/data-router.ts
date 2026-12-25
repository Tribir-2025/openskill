import {library} from './resource-library.ts'
import {artifact} from './artifacts.ts'
import {digest,requireThat,RequestError,type Pool} from './db.ts'
import {channel} from './integration.ts'
import {type Search} from './datasets/search.ts'
import {checkPlan,planGroup,comparePlans,planData,resourceTransaction} from './datasets/access.ts'
import {documentRequest,verifyDocument,wikiPolicy} from './documents.ts'
import {gate,checkProviderVersions} from './data-policy.ts'
import {identify,type Owner} from './accounts/identity.ts'
import type {TaskInput} from './tasks/delivery.ts'
import providers from './data-providers.json' with {type:'json'}
import pkg from '../package.json' with {type:'json'}

checkProviderVersions(pkg.dependencies)
const manifest=providers.contract
export const management=manifest.capability
const invalid='请核对数据请求、版本和授权范围'
const unsupported='请说明要统计的题型、难度、关键词或要查询的文档'
type Dataset={binding_id:string,scope:string,task_id:string}
type Document={doc:string,epoch:number}
type Query={action:'query',question:string,dataset?:Dataset,document?:Document,requested?:number}
function exact(x:unknown,keys:string){
  return x && typeof x==='object' && !Array.isArray(x) && Object.keys(x).sort().join(',')===keys
}
export function choose(q:Query){
  const text=q.question
  requireThat(typeof text==='string'&&text.trim()&&text.length<=120&&!/[\r\n\0]/u.test(text) &&
    Object.keys(q).every(k=>['action','question','document','dataset','requested'].includes(k)),invalid,400)
  requireThat(!/(导出|原始数据|整库|修改|删除|撤权|更新|上传|写入|创建|执行|SQL|答案明细)/iu.test(text),unsupported,422)
  if(q.dataset)requireThat(exact(q.dataset,'binding_id,scope,task_id')&&
    Object.values(q.dataset).every(v=>typeof v==='string'&&v.trim()&&v.length<=512),invalid,400)
  if(q.document)requireThat(exact(q.document,'doc,epoch')&&typeof q.document.doc==='string'&&
    /^[a-f0-9]{64}$/.test(q.document.doc)&&Number.isSafeInteger(q.document.epoch)&&q.document.epoch>0,invalid,400)
  if(q.requested!==undefined)requireThat(Number.isSafeInteger(q.requested)&&q.requested>=1&&q.requested<=1000000,invalid,400)
  const table=/(题库|多少道|多少题|题量|单选|多选|选择题|题型|缺口|难度|统计)/u.test(text)
  const doc=/(文档|手册|原文|哪一段|资料中)/u.test(text)
  requireThat(!(table&&doc),unsupported,422)
  if(table || (!doc && q.dataset&&!q.document)){
    requireThat(q.dataset,invalid,403)
    return 'statistics'
  }
  requireThat(q.document && !q.requested && (doc||!q.dataset),unsupported,422)
  return 'wiki'
}
// 对封闭统计口径采取保守解析。未识别的条件不能静默丢掉。
export function statistics(text:string):Search{
  const filters:Search={}
  const terms:string[]=[]
  const types=new Set<string>(),levels=new Set<string>()
  let rest=text.replace(/(?:包含|含有|关键词为|涉及)([\p{Script=Han}]{2,24}?)的(?=(?:简单|中等|困难|单选题|多选题|选择题|题量))/gu,
      (whole,term)=>{requireThat(!/(?:时间|年份|年级|并且|或者|不含|以及)/u.test(term),unsupported,422);terms.push(term);return ''})
    .replace(/[“「"]([^”」"]{1,64})[”」"]/gu,(_,term)=>{terms.push(term);return ''})
    .replace(/单选题?|多选题?/gu,t=>{types.add(t.startsWith('单')?'single_choice':'multiple_choice');return ''})
    .replace(/简单|容易|中等|较难|困难/gu,t=>{levels.add(['简单','容易'].includes(t)?'easy':t==='中等'?'medium':'hard');return ''})
  const statistical=/(多少|几道|分布|统计|题量|总数|缺口|数量)/u.test(text)
  rest=rest.replace(/请问|请|帮我|查询|统计|题库|选择题|题型|难度|分布|汇总|题量|总数|数量|关键词|包含|含有|含|涉及|多少|几道|一共|总共|共有|还差|缺口|分别|当前|其中|所有|全部|以及|数据|有|道|和|与|、|的|了|为|是|及|题|中|[？?，,。\s]/gu,'')
  requireThat(statistical&&!rest&&terms.length<=8&&!/(不含|排除|除了|或者|分别统计)/u.test(text),unsupported,422)
  requireThat(terms.every(t=>t.trim()===t&&t.length>0),unsupported,422)
  if(terms.length)filters.terms=terms
  if(types.size)filters.types=[...types]
  if(levels.size)filters.difficulties=[...levels]
  return filters
}
export function intent(q:Query){
  const engine=choose(q)
  if(engine==='wiki')return {engine} as const
  let requested=q.requested
  const text=q.question.replace(/(?:目标(?:是|为)?|计划(?:要|准备)?)[ ]*([1-9][0-9]{0,6})[ ]*道(?:题)?/gu,(_,n)=>{
    const count=Number(n)
    requireThat(count<=1000000&&(!requested||requested===count),unsupported,422)
    requested=count
    return ''
  })
  requireThat(!/(缺口|还差)/u.test(text)||!!requested,unsupported,422)
  return {engine,filter:statistics(text),requested} as const
}

export function compileRequest(q:Query & {datasets?:Dataset[]}) {
  if(q.datasets!==undefined){
    const {datasets,...rest}=q
    requireThat(Array.isArray(datasets)&&datasets.length>=2&&datasets.length<=4&&!q.dataset&&!q.document&&
      typeof q.question==='string' && new Set(datasets.map(d=>digest(d))).size===datasets.length,invalid,400)
    const question=q.question.replace(/^(?:请)?(?:对比|比较|去重统计|合计)/u,'统计')
    const plans=datasets.map(dataset=>intent({...rest,question,dataset}))
    const first=plans[0]
    requireThat(first.engine==='statistics',unsupported,422)
    return {...first,engine:'comparison'} as const
  }
  if(q.document&&q.dataset&&typeof q.question==='string'&&/[;；]/u.test(q.question)){
    const {document,dataset,requested,...rest}=q
    const parts=q.question.split(/[;；]/u).map(x=>x.trim())
    requireThat(parts.length===2 && /(手册|文档|资料|原文)/u.test(parts[0]),unsupported,422)
    requireThat(intent({...rest,document,question:parts[0]}).engine==='wiki',unsupported,422)
    const table=intent({...rest,requested,dataset,question:parts[1]})
    requireThat(table.engine==='statistics',unsupported,422)
    return {...table,engine:'combined',question:parts[0]} as const
  }
  return intent(q)
}

// 所有慢计算结束后再进入短事务。共享锁一直持有到最终提交，不在事务内等待模型。
export async function validateDelivery(pool:Pool,owner:Owner,documents:Document[],
  sources:{source:Dataset,sha:string}[],clock:()=>number,deadline:number,
  cfg:{identities:Record<string,string>,documents:string[]}|undefined=wikiPolicy){
 const docs=Array.from(new Map(documents.map(d=>[digest(d),d])).values())
 const tables=Array.from(new Map(sources.map(d=>[digest(d),d])).values())
 if(!tables.length&&docs.length===1&&cfg===wikiPolicy){
  return verifyDocument(pool,owner,docs[0].doc,docs[0].epoch,clock,deadline)
 }
 if(!docs.length&&!tables.length)return
 return resourceTransaction(pool,clock,deadline,async(db,now)=>{
   const actor=digest([owner.host,owner.subject,owner.owner_version,await identify(db,owner)])
   let cutoff=deadline
   for(const {source,sha} of tables.sort((a,b)=>a.source.binding_id.localeCompare(b.source.binding_id))){
     const b=await checkPlan(db,owner,source,now)
     requireThat(sha===b.source_digest,invalid)
     cutoff=Math.min(cutoff,b.expires_at)
   }
   for(const {doc,epoch} of docs.sort((a,b)=>a.doc.localeCompare(b.doc))){
     requireThat(cfg&&Object.values(cfg.identities).includes(actor),invalid)
     const {rows:[row]}=await db.query('SELECT author,epoch,body_sha FROM synthetic_document_v1 WHERE doc=$1 FOR SHARE',[doc])
     requireThat(row&&row.epoch===epoch&&cfg.documents.includes(String(row.body_sha)),invalid)
     if(row.author!==actor){
       // 授权变更必须先独占同一文档行，此处共享锁已排除并发授权变更。
       const grant=await db.query('SELECT 1 FROM synthetic_reader_v1 WHERE doc=$1 AND reader=$2',[doc,actor])
       requireThat(grant.rows.length,invalid)
     }
   }
   requireThat(now()<cutoff,invalid)
 })
}

function statisticReply(filter:Search,requested:number|undefined,metrics:Awaited<ReturnType<typeof planData>>){
  const total=Number(metrics.total)
  return {version:1,engine:'statistics',applied:filter,metrics,answer:'匹配 '+total+' 道题。'+
    (requested?'还缺 '+Math.max(0,requested-total)+' 道。':''),
    ...(requested?{requested:requested,shortfall:Math.max(0,requested-total)}:{})}
}

export async function manage(pool:Pool,clock:()=>number,deadline:number|undefined,owner:Owner,input:TaskInput & {command?:any}):Promise<any>{
  const c=input.command
  requireThat(deadline!==undefined && input.app===owner.host && input.channel===channel &&
    input.purpose===manifest.purpose && input.skill_id===manifest.skill_id && input.version===manifest.version &&
    input.capability===management && input.package_digest===digest(manifest) && /^[a-f0-9-]{36}$/.test(input.operation) &&
    c && input.input_ref===digest(c),invalid)
  const key=[owner.host,owner.subject]
  if(c.action==='artifact_identity'){
    requireThat(exact(c,'action'),invalid,400)
    return gate(pool).run(key,'read',()=>resourceTransaction(pool,clock,deadline,async db=>({
      version:1,engine:'artifact_identity',actor:digest([owner.host,owner.subject,owner.owner_version,await identify(db,owner)])
    })))
  }
  if(c.action==='library')return gate(pool).run(key,'read',()=>library(pool,clock,deadline,owner,c))
  if(c.action==='artifact'){
    const lane=['revoke','withdraw'].includes(c.op)?'control':['describe','play','source','chunk'].includes(c.op)?'read':'write'
    return gate(pool).run(key,lane,async()=>({version:1,engine:'artifact',
      ...await artifact(pool,clock,deadline,owner,input.operation,c)}))
  }
  if(c.action==='batch'){
    requireThat(exact(c,'action,items')&&Array.isArray(c.items)&&c.items.length>0&&c.items.length<=32&&
      c.items.every((v:any)=>v?.action==='inspect'||(v?.action==='query'&&!Object.hasOwn(v,'document')&&!Object.hasOwn(v,'datasets')))&&
      Buffer.byteLength(JSON.stringify(c))<=32768,invalid,400)
    // 单一来源的有效统计共享一次冻结授权，其他组合保留逐项权限与最终联合复核。
    if(c.items.every((v:any)=>v.action==='query'&&v.dataset&&digest(v.dataset)===digest(c.items[0].dataset))){
      let plans:ReturnType<typeof intent>[]=[]
      try{plans=c.items.map(intent)}catch(e){if(!(e instanceof RequestError))throw e}
      if(plans.length&&plans.every(p=>p.engine==='statistics')){
        return gate(pool).run(key,'read',async()=>{
          try{
            const results=await planGroup(pool,owner,c.items[0].dataset,plans.map(p=>p.filter!),clock,deadline)
            const items=results.map((v,i)=>{
              const result=statisticReply(plans[i].filter!,plans[i].requested,v)
              return Buffer.byteLength(JSON.stringify(result))<=1800?result:{error:413}
            })
            requireThat(clock()<deadline,invalid)
            return {version:1,engine:'batch',items}
          }catch(e){
            return {version:1,engine:'batch',items:plans.map(()=>({error:e instanceof RequestError?e.statusCode:503}))}
          }
        },plans.length)
      }
    }
    const items=await Promise.all(c.items.map(async(command:any)=>{
      try{
        const value=await manage(pool,clock,deadline,owner,{...input,command,input_ref:digest(command)})
        return Buffer.byteLength(JSON.stringify(value))<=1800?value:{error:413}
      }catch(e){return {error:e instanceof RequestError?e.statusCode:503}}
    }))
    requireThat(clock()<deadline,invalid)
    const docs:Document[]=[],tables:{source:Dataset,sha:string}[]=[]
    items.forEach((value:any,i:number)=>{
      if(value.engine==='wiki')docs.push({doc:c.items[i].doc,epoch:value.epoch})
      if(value.engine==='statistics')tables.push({source:c.items[i].dataset,sha:value.metrics.source_digest})
    })
    await validateDelivery(pool,owner,docs,tables,clock,deadline)
    requireThat(clock()<deadline,invalid)
    return {version:1,engine:'batch',items}
  }
  if(c.action==='query'){
    let plan
    try{plan=compileRequest(c)}catch(error){
      if(!(error instanceof RequestError) || error.statusCode!==422)throw error
      return gate(pool).run(key,'read',async()=>({version:1,engine:'router',state:'clarify',
        message:'请选择一项需求。统计支持题型、难度和关键词，计算缺口还需目标数量。查询文档请指定已授权版本。'}))
    }
    const {engine}=plan
    if(plan.engine==='comparison'){
      const {filter,requested}=plan
      return gate(pool).run(key,'read',async()=>{
        const result=await comparePlans(pool,owner,c.datasets,filter,clock,deadline)
        const distinct=result.distinct!
        return {version:1,engine,applied:filter,...result,answer:'按原库和题号去重后共 '+distinct+' 道题。',
          ...(requested?{requested,shortfall:Math.max(0,requested-distinct)}:{})}
      })
    }
    if(plan.engine==='combined'){
      const {filter,requested,question}=plan
      await gate(pool).run(key,'read',()=>planData(pool,owner,c.dataset,filter,clock,deadline))
      const command={action:'ask',question,...c.document}
      const result=await gate(pool).run(key,'model',()=>documentRequest(pool,clock,deadline,owner,input.operation,command))
      const metrics=await gate(pool).run(key,'read',()=>planData(pool,owner,c.dataset,filter,clock,deadline))
      await validateDelivery(pool,owner,[c.document],[{source:c.dataset,sha:metrics.source_digest}],clock,deadline)
      return {version:1,engine,applied:filter,evidence:result,metrics,
        ...(requested?{requested,shortfall:Math.max(0,requested-Number(metrics.total))}:{})}
    }
    if(plan.engine==='statistics'){
      const {filter,requested}=plan
      return gate(pool).run(key,'read',async()=>{
        const metrics=await planData(pool,owner,c.dataset,filter,clock,deadline)
        return statisticReply(filter,requested,metrics)
      })
    }
    const command={action:'ask',question:c.question,...c.document}
    const result=await gate(pool).run(key,'model',()=>documentRequest(pool,clock,deadline,owner,input.operation,command))
    return {version:1,engine,...result}
  }
  requireThat(['create','update','rollback','inspect','grant','revoke'].includes(c.action),invalid,400)
  const lane=c.action==='revoke'?'control':c.action==='inspect'?'read':'write'
  const command=c.action==='create'?{...c,action:'publish'}:c
  const result=await gate(pool).run(key,lane,()=>documentRequest(pool,clock,deadline,owner,input.operation,command))
  return {version:1,engine:'wiki',...result}
}

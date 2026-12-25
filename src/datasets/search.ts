import {LruMap} from 'toad-cache'
import {digest,requireThat,type Connection} from '../db.ts'

export type Search = {
  terms?:string[], match?:'all'|'any', types?:string[], difficulties?:string[],
  topics?:string[], exclude?:string[], order?:'relevance'|'source'
}

// 只检索可公开的题面和分类，原答、解析及内部审核记录不参加匹配。
function strings(input:unknown,count:number,size:number,choices?:string[]):string[] {
  if(input===undefined) return []
  requireThat(Array.isArray(input) && input.length<=count && input.every(x=>typeof x==='string' &&
    x.trim()===x && !!x && x.length<=size && !x.includes('\0') && (!choices || choices.includes(x))),
    '请核对检索条件',400)
  return [...new Set(input)]
}
export function conditions(input:Search,prefix=4) {
  requireThat(input && typeof input==='object' && !Array.isArray(input)
    && Object.keys(input).every(k=>['terms','match','types','difficulties','topics','exclude','order'].includes(k))
    && (input.match===undefined || ['all','any'].includes(input.match))
    && (input.order===undefined || ['source','relevance'].includes(input.order)),'请核对检索条件',400)
  const terms=strings(input.terms,8,64)
  const types=strings(input.types,2,20,['single_choice','multiple_choice'])
  const levels=strings(input.difficulties,3,10,['easy','medium','hard'])
  const topics=strings(input.topics,12,128)
  const skip=strings(input.exclude,500,512)
  const values:string[]=[]
  const param=(v:string)=>{values.push(v);return '$'+(values.length+prefix)}
  const literal=(v:string)=>param('%'+v.replace(/[!%_]/gu,c=>'!'+c)+'%')
  const guard=[]
  const question="(question_json::jsonb->'question')"
  if(types.length) guard.push(question+"->>'type' IN ("+types.map(param).join(',')+")")
  if(levels.length) guard.push(question+"->>'difficulty' IN ("+levels.map(param).join(',')+")")
  if(skip.length) guard.push("uid NOT IN ("+skip.map(param).join(',')+")")
  const path=question+"->'topic_path'"
  if(topics.length) guard.push("("+topics.map(x=>path+" ? "+param(x)).join(' OR ')+")")
  const scores:string[]=[]
  const matches=terms.map(t=>{
    const value=literal(t)
    const test=(field:string)=>field+" ILIKE "+value+" ESCAPE '!'"
    const stem=test("content"), topic=test("("+path+")::text")
    const option=test("jsonb_path_query_array("+question+",'$.options[*].text')::text")
    scores.push("(CASE WHEN "+stem+" THEN 4 ELSE 0 END + CASE WHEN "+topic+" THEN 3 ELSE 0 END + CASE WHEN "+option+" THEN 1 ELSE 0 END)")
    return "("+[stem,topic,option].join(" OR ")+")"
  })
  if(matches.length) guard.push("("+matches.join(input.match==='any'?' OR ':' AND ')+")")
  return {values,filter:guard.length?' AND '+guard.join(" AND "):'',
    rank:input.order==='source'||!scores.length?'position':scores.join(' + ')+ ' DESC,position'}
}
export async function findChoices(db:Connection,source:string,scope:string,offset:number,limit:number,search:Search){
  const {values,filter,rank}=conditions(search)
  // 版本和范围已冻结。游标绑定检索参数，稳定题位消除同分跨页漂移。
  if(rank==='position') {
    // 沿用 v1 的筛选后序号。先按题位读取，到达页尾后无需解析剩余原题。
    const sql=`SELECT * FROM (
      SELECT uid,content,record_digest,quality_digest,question_json,position
      FROM dataset_record WHERE source_digest=$1 AND scope=$2 ORDER BY position OFFSET 0
    ) ordered WHERE question_json::jsonb->'question'->>'format'='choice-v1' ${filter}
    ORDER BY position LIMIT $4 OFFSET GREATEST($3::bigint,0)`
    const {rows}=await db.query(sql,[source,scope,offset,limit+1,...values])
    return {rows:rows.map((r,i)=>({...r,position:Math.max(offset,0)+i+1}))}
  }
  const sql=`WITH candidates AS (
      SELECT uid,content,record_digest,quality_digest,question_json,
        row_number() OVER (ORDER BY ${rank}) AS position
      FROM dataset_record WHERE source_digest=$1 AND scope=$2
        AND question_json::jsonb->'question'->>'format'='choice-v1' ${filter}
    ) SELECT * FROM candidates WHERE position>$3 ORDER BY position LIMIT $4`
  return db.query(sql,[source,scope,offset,limit+1,...values])
}

// 只保存验权后的统计和候选索引，单项上限为序列化后 64 KiB。游标与原题从不共享。
const memo=new LruMap<Promise<unknown>>(256,30_000)
export async function queryMemo<T>(parts:unknown[],compute:()=>Promise<T>,cacheable:(value:T)=>boolean=()=>true):Promise<T> {
  const key=digest(parts)
  const found=memo.get(key)
  if(found) return found as Promise<T>
  const pending=Promise.resolve().then(compute)
  memo.set(key,pending)
  try {
    const value=await pending
    if((!cacheable(value)||Buffer.byteLength(JSON.stringify(value))>65536) && memo.get(key)===pending) memo.delete(key)
    return value
  } catch(error) {
    if(memo.get(key)===pending) memo.delete(key)
    throw error
  }
}

// 同一批筛选结果一次性聚合。仅固定维度参与分组，知识点按末级名称统计。
export async function analyze(db:Connection,source:string,scope:string,search:Search) {
  const {filter,values}=conditions(search,2)
  const {rows}=await db.query(`WITH selected AS MATERIALIZED (
    SELECT question_json::jsonb->'question' AS q FROM dataset_record
    WHERE source_digest=$1 AND scope=$2 AND question_json::jsonb->'question'->>'format'='choice-v1' ${filter}
  ), dims AS (
    SELECT q->>'type' AS kind, q->>'difficulty' AS level, q->'topic_path'->>-1 AS topic,
      jsonb_array_length(q->'options')=4 AS standard FROM selected
  ), groups AS (
    SELECT grouping(kind,level,topic) AS axis, coalesce(kind,level,topic) AS name,
           count(*)::int AS n, (count(*) FILTER(WHERE standard))::int AS usable
    FROM dims GROUP BY GROUPING SETS ((kind),(level),(topic),())
  )
  SELECT * FROM (SELECT * FROM groups WHERE axis<>6 UNION ALL
    (SELECT * FROM groups WHERE axis=6 AND name IS NOT NULL ORDER BY n DESC,name LIMIT 12)) AS summary
  ORDER BY axis,n DESC,name`,[source,scope,...values])
  const total=rows.find(r=>r.axis===7)
  requireThat(total && Number.isSafeInteger(total.n),'请核对数据统计结果')
  const counts=(axis:number)=>Object.fromEntries(rows.filter(r=>r.axis===axis).map(r=>[String(r.name),r.n]))
  return {total:total.n,four_options:total.usable,types:counts(3),difficulties:counts(5),
    topics:rows.filter(r=>r.axis===6).map(r=>({name:r.name,count:r.n}))}
}

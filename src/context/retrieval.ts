import {check,hash,identifier,label,type Row,type Table} from '../../.agents/skills/skillplus/scripts/bundles.ts'

export type Embedder={
  id:string,contextSize:number,threshold:number,dimension:number,
  encode:(inputs:string[],signal:AbortSignal,firstIsQuery?:boolean)=>Promise<{vectors:number[][],tokens?:number,preprocessing?:object}>
}
export type Entry={section?:string,where?:Row,sha256:string,text:string,terms:string[]}
const tokens=(s:string)=>[...new Set(s.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu)??[])]
export function concepts(value:unknown):string[][]{
  check(Array.isArray(value)&&value.length<=64 && value.every(x=>Array.isArray(x)&&x.length>=2&&x.length<=16&&x.every(label)) &&
    Buffer.byteLength(JSON.stringify(value))<=8192,'invalid_concepts')
  return value
}
export function index(kind:string,value:any):Entry[]{
  if(kind==='bundle')return []
  const entry=(obj:unknown,text:string)=>({sha256:hash(obj),text,terms:tokens(text)})
  if(kind==='document')return Object.keys(value).sort().map(section=>{
    const v=value[section]
    return {...entry(v,typeof v==='string'?v:v.text),section}
  })
  const {keys,rows}=value as Table
  return rows.map(row=>({...entry(row,Object.keys(row).sort().map(k=>String(row[k])).join(' ')),
    where:Object.fromEntries(keys.map(k=>[k,row[k]]))}))
}
const same=(a:Row,b:Row,keys:string[])=>keys.every(k=>a[k]===b[k])
export function patch(kind:string,value:any,changes:any){
  check(Object.keys(changes).every(k=>['upsert','remove'].includes(k)),'invalid_patch')
  const {upsert,remove=[]}=changes
  check(Array.isArray(remove),'invalid_patch')
  if(kind==='document'){
    check(remove.every(identifier) && (!upsert||!Array.isArray(upsert)),'invalid_patch')
    const result={...value,...upsert}
    for(const k of remove)delete result[k]
    return result
  }
  const {keys,rows}=value as Table
  check(Array.isArray(upsert??[]) && [...remove,...upsert??[]].every(r=>r && keys.every(k=>Object.hasOwn(r,k))),'invalid_patch')
  const result=rows.filter(r=>!remove.some((x:Row)=>same(r,x,keys)))
  const seen=new Map<string,string>()
  for(const row of upsert??[]){
    const k=hash(keys.map(key=>row[key]))
    check(!seen.has(k)||seen.get(k)===hash(row),'ambiguous_row')
    seen.set(k,hash(row))
    const i=result.findIndex(x=>same(x,row,keys))
    if(i<0)result.push(row)
    else result[i]=row
  }
  return {keys,rows:result}
}

export function project(value:Table,rows:Row[],fields:string[]){
  check(fields.every(identifier)&&value.keys.every(k=>fields.includes(k)) &&
    rows.length>0 && rows.every(r=>r && Object.keys(r).length===value.keys.length &&
      value.keys.every(k=>Object.hasOwn(r,k))),'invalid_projection')
  return {keys:value.keys,rows:rows.map(key=>{
    const row=value.rows.find(r=>same(r,key,value.keys))
    check(row && fields.every(k=>Object.hasOwn(row,k)),'invalid_projection')
    return Object.fromEntries(fields.map(k=>[k,row[k]]))
  })}
}
export function rank(entries:Entry[],groups:string[][],query:string,mode='hybrid',limit=10,
  vectors?:number[][],threshold=1){
  check(label(query)&&Number.isInteger(limit)&&limit>0&&limit<=50 &&
    ['keyword','hybrid','semantic'].includes(mode),'invalid_query')
  check(mode!=='semantic'||vectors,'embedding_unavailable')
  const q=query.toLowerCase()
  const words=tokens(q)
  const synonyms=groups.filter(g=>g.some(s=>q.includes(s.toLowerCase()))).flat()
  function cosine(a:number[],b:number[]){
    const norm=(v:number[])=>Math.sqrt(v.reduce((s,x)=>s+x*x,0))
    check(a.length===b.length && a.length>0 && norm(a)>0 && norm(b)>0,'embedding_error')
    return a.reduce((s,x,i)=>s+x*b[i],0)/norm(a)/norm(b)
  }
  const scored=entries.map(({text,terms,...ref},i)=>{
    const literal=text.toLowerCase()
    const keyword=literal.includes(q)?1:words.filter(w=>terms.includes(w)).length/Math.max(1,words.length)
    const concept=synonyms.some(s=>literal.includes(s.toLowerCase()))?0.8:0
    const similarity=vectors?cosine(vectors[0],vectors[i+1]):0
    const semantic=similarity>=threshold?similarity:0
    return {...ref,text,keyword,concept,similarity,score:mode==='semantic'?semantic:Math.max(keyword,concept,semantic)}
  }).sort((a,b)=>b.score-a.score || b.similarity-a.similarity)
  if(mode==='semantic' && scored.length>1 && scored[0].similarity-scored[1].similarity<=1e-8)return []
  return scored.filter(x=>x.score>0).slice(0,limit)
}

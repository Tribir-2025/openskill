import {createHash,randomUUID} from 'node:crypto'
import {containsSecret} from './privacy.ts'

export type Row=Record<string,string|number>
export type Rule={text:string,parameter:string,formula:(string|number)[]}
export type Table={keys:string[],rows:Row[]}
export type Reference={id:string,version:string,sha256:string}
export type Part<T>=Reference & {content:T}
export type Selection={document:Reference & {section:string},snapshot:Reference}
export type Target={owner:string,skill:string,version:string,goal:string}
export type Pin=Target & {sha256:string}
export type Original=Reference & {manifest_digest:string}
export type Section=Rule|string|{text:string}
export type Bundle={
  manifest:Target & Selection & {format:string,tools:string[],prompt:Reference,generated:boolean,original?:Original}
  prompt:string,document:Section,snapshot:Table
}
export const textFormat='openskill.text/2'
export const textTools=['document.read','snapshot.read']
export const rawDigest=(text:string)=>createHash('sha256').update(text).digest('hex')
export const plainText=(v:unknown):v is string=>typeof v==='string' && !!v.trim() && v.isWellFormed() &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(v) && Buffer.byteLength(v)<=65536
export function validateSection(value:Section){
  if(typeof value==='string')check(plainText(value),'invalid_document')
  else if(exact(value,['text']))check(plainText(value.text),'invalid_document')
  else validateRule(value as Rule)
}
export const tools=['document.read','snapshot.query']
export const format='openskill.decision/2'
export const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v,(_,x)=>
  x && typeof x==='object' && !Array.isArray(x)?
    Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x)).digest('hex')
export class BundleError extends Error {}
export function check(ok:unknown,code='invalid_bundle'):asserts ok {
  if(!ok)throw new BundleError(code)
}
export const label=(x:unknown):x is string=>typeof x==='string' && x.length>0 && x.length<=256 &&
  x.trim()===x && x.isWellFormed() && !/[\x00-\x1f\x7f]/.test(x)
export const identifier=(x:unknown)=>label(x) && /^[\p{L}\p{N}_.+-]{1,80}$/u.test(x) &&
  !['constructor','prototype','__proto__'].includes(x)
export const exact=(x:unknown,fields:string[])=>!!x && typeof x==='object' && !Array.isArray(x) &&
  Object.keys(x).length===fields.length && fields.every(k=>Object.hasOwn(x,k))
export function validateRule(r:Rule){
  check(exact(r,['text','parameter','formula']) && label(r.text) && identifier(r.parameter))
  formula(r.formula)
}
export function formula(tokens:Rule['formula'],row?:Row){
  check(Array.isArray(tokens) && tokens.length>0 && tokens.length<=64,'invalid_formula')
  const stack:number[]=[]
  for(const t of tokens){
    if(typeof t==='string' && ['+','-','*','min','max'].includes(t)){
      check(stack.length>=2,'invalid_formula')
      const b=stack.pop()!,a=stack.pop()!
      stack.push(t==='+'?a+b:t==='-'?a-b:t==='*'?a*b:t==='max'?Math.max(a,b):Math.min(a,b))
    }else if(typeof t==='string'){
      check(t.startsWith('$') && identifier(t.slice(1)) && (!row || Object.hasOwn(row,t.slice(1))),'missing_field')
      stack.push(row?Number.isSafeInteger(row[t.slice(1)])?Number(row[t.slice(1)]):NaN:0)
    }else stack.push(t)
    check(Number.isSafeInteger(stack.at(-1)),'invalid_formula')
  }
  check(stack.length===1,'invalid_formula')
  return stack[0]
}
export function validateTable(table:Table){
  check(exact(table,['keys','rows']) && Array.isArray(table.keys) && table.keys.length>0 &&
    table.keys.length<=8 && table.keys.every(identifier) && new Set(table.keys).size===table.keys.length &&
    Array.isArray(table.rows) && table.rows.length<=2048,'invalid_table')
  const seen=new Set<string>()
  for(const row of table.rows){
    check(row && !Array.isArray(row) && typeof row==='object' && Object.keys(row).every(identifier) &&
      Object.values(row).every(x=>label(x)||Number.isSafeInteger(x)) &&
      table.keys.every(k=>Object.hasOwn(row,k)),'invalid_row')
    const key=JSON.stringify(table.keys.map(k=>row[k]))
    check(!seen.has(key),'ambiguous_row')
    seen.add(key)
  }
}
export function instruction(goal:string,rule:Rule,table:Table,program=rule.formula){
  return JSON.stringify({goal,rule:rule.text,keys:table.keys,parameter:rule.parameter,
    instruction:'Validate a positive integer, look up exact keys, return unknown on miss and compare the computed limit inclusively.',
    formula:program})
}
export function assemble(target:Target,document:Part<Section> & {section:string},snapshot:Part<Table>,
  prompt='',original?:Original,mode?:'text'|'decision'):Bundle {
  const {owner,skill,version,goal}=target
  check(/^[a-f0-9]{64}$/.test(owner) && identifier(skill) && identifier(version) && label(goal))
  const {content:rule,...doc}=document,{content:table,...data}=snapshot
  check(exact(doc,['id','version','section','sha256']) && exact(data,['id','version','sha256']) &&
    [doc.id,doc.version,doc.section,data.id,data.version].every(identifier) &&
    doc.sha256===hash(rule) && data.sha256===hash(table),'source_integrity')
  validateSection(rule)
  validateTable(table)
  check(typeof prompt==='string' && (!mode || mode==='text'||mode==='decision'),'invalid_prompt')
  const numeric=typeof rule==='object' && 'formula' in rule
  // JSON-shaped input is reserved for the strict structured instruction parser.
  const structured=/^\s*[\[{]/.test(prompt)
  const useText=mode==='text' || original!==undefined || (!mode && (prompt?!structured:!numeric))
  if(useText){
    check(!structured && mode!=='decision','invalid_prompt')
    const text=prompt || goal
    check(plainText(text),'invalid_prompt')
    if(original)check(exact(original,['id','version','sha256','manifest_digest']) &&
      identifier(original.id) && original.version===version && original.sha256===rawDigest(text) &&
      /^[a-f0-9]{64}$/.test(original.manifest_digest),'original_mismatch')
    const manifest={owner,skill,version,goal,format:textFormat,tools:textTools,generated:!prompt,document:doc,snapshot:data,
      prompt:{id:skill,version,sha256:hash(text)},...(original?{original}:{})}
    const result={manifest,prompt:text,document:rule,snapshot:table}
    check(!containsSecret(result) && Buffer.byteLength(JSON.stringify(result))<=220000,'invalid_content')
    return result
  }
  check(numeric && !table.keys.includes(rule.parameter),'invalid_prompt')
  const text=prompt || instruction(goal,rule,table)
  let parsed
  try{parsed=JSON.parse(text)}catch{throw new BundleError('invalid_prompt')}
  check(parsed && Array.isArray(parsed.formula) && text===instruction(goal,rule,table,parsed.formula),'invalid_prompt')
  formula(parsed.formula)
  for(const row of table.rows)formula(parsed.formula,row)
  const manifest={owner,skill,version,goal,format,tools,generated:!prompt,document:doc,snapshot:data,
    prompt:{id:skill,version,sha256:hash(text)}}
  const result={manifest,prompt:text,document:rule,snapshot:table}
  check(!containsSecret(result) && Buffer.byteLength(JSON.stringify(result))<=220000,'invalid_content')
  return result
}
export function pin(b:Bundle):Pin{
  const {owner,skill,version,goal}=b.manifest
  return {owner,skill,version,goal,sha256:hash(b)}
}
export function verify(b:Bundle,p:Pin){
  check(b?.manifest?.format===format || b?.manifest?.format===textFormat,'unsupported_format')
  check(hash(pin(b))===hash(p),'bundle_integrity')
  const expected=assemble(p,{...b.manifest.document,content:b.document},{...b.manifest.snapshot,content:b.snapshot},
    b.manifest.generated?'':b.prompt,b.manifest.original,b.manifest.format===textFormat?'text':'decision')
  check(hash(expected)===p.sha256,'manifest_integrity')
  return b
}

const source=['kind','id','version']
const controls=['member','rights','confirmHistory']
const contracts:Record<string,[string[],string[]]>={
  'skill.lookup':[['owner','skill','version'],[]],
  'bundle.attach':[['owner','skill','version','goal','original','document','snapshot'],[]],
  'source.put':[[...source,'content'],['owner','concepts']],
  'source.status':[source,[]],
  'source.patch':[[...source,'base','changes'],['concepts']],
  'source.project':[[...source,'base','member','fields','rows'],[]],
  'source.search':[[...source,'query'],['owner','mode','limit','operation','expand']],
  'source.rebuild':[source,[]],
  'source.rescan':[source,[]],
  'bundle.status':[['pin'],[]],
  'bundle.rescan':[['pin'],[]],
  'bundle.cancel':[['operation'],[]],
  'bundle.metrics':[[],[]],
  'source.get':[source,['owner','section']],
  'source.manage':[[...source,'action'],['owner','section',...controls]],
  'bundle.upload':[['bundle'],[]],
  'bundle.search':[['goal'],['owner','skill','version']],
  'bundle.manage':[['pin','action'],controls],
  'bundle.fetch':[['pin'],[]],
  'bundle.run':[['pin','input','allow'],['planId','slot','timeoutMs','operation']],
  'bundle.plan':[['pins','cases','attempts','allow'],['timeoutMs']],
  'bundle.report':[[],['runId','planId']]
}
export const operations=Object.keys(contracts)
export function schema(name:string){
  const [required,optional]=contracts[name]
  const properties=Object.fromEntries([...required,...optional].map(field=>[field,{
    type:['pin','bundle','input','content','original','document','snapshot','changes'].includes(field)?'object':
      ['allow','rights','pins','cases','concepts','fields','rows'].includes(field)?'array':
      ['slot','attempts','timeoutMs','limit'].includes(field)?'integer':['expand','confirmHistory'].includes(field)?'boolean':'string'
  }]))
  return {type:'object',required,properties,additionalProperties:false}
}
export function validateRequest(name:string,args:Record<string,unknown>){
  check(operations.includes(name),'unsupported_operation')
  const {required,properties}=schema(name)
  check(required.every(field=>Object.hasOwn(args,field)) && Object.entries(args).every(([k,v])=>{
    if(!Object.hasOwn(properties,k))return false
    const type=properties[k].type
    return type==='array'?Array.isArray(v):type==='integer'?Number.isSafeInteger(v):
      v!==null && !Array.isArray(v) && typeof v===type
  }),'invalid_request')
}
export type Call=(name:string,args:Record<string,unknown>)=>Promise<any>
export function mcp(endpoint:string,bearer:string,send:typeof fetch=fetch):Call{
  const url=new URL(endpoint)
  check((url.protocol==='https:' || (url.protocol==='http:' && url.hostname==='127.0.0.1')) &&
    url.pathname==='/mcp' && !url.username && !url.password && !url.search && !url.hash &&
    /^[a-zA-Z0-9._~+/-]+=*$/.test(bearer),'invalid_endpoint')
  return async(name,args)=>{
    check(operations.includes(name) && !containsSecret(args),'invalid_request')
    const id=randomUUID()
    const res=await send(url,{method:'POST',headers:{authorization:'Bearer '+bearer,'content-type':'application/json',
      'mcp-protocol-version':'2025-06-18'},redirect:'error',credentials:'omit',cache:'no-store',
      signal:AbortSignal.timeout(35000),body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})})
    check(res.status===200 && res.body,'transport_error')
    const chunks:Buffer[]=[]
    let size=0
    for await(const chunk of res.body){
      size+=chunk.length
      check(size<=2097152,'response_limit')
      chunks.push(Buffer.from(chunk))
    }
    const msg=JSON.parse(Buffer.concat(chunks).toString('utf8'))
    check(msg.jsonrpc==='2.0' && msg.id===id,'wrong_response')
    check(!msg.error && msg.result,'unsupported_operation')
    const code=msg.result.content?.[0]?.text
    check(!msg.result.isError,typeof code==='string' && /^[a-z_]{1,48}$/.test(code)?code:'access_denied')
    return msg.result.structuredContent
  }
}
export function bundles(call:Call){
  const cache=new Map<string,Bundle>()
  async function download(p:Pin){
    const {bundle}=await call('bundle.fetch',{pin:p})
    verify(bundle,p)
    cache.set(p.sha256,structuredClone(bundle))
    return bundle as Bundle
  }
  async function publish(request:Target & {document:{id:string,version:string,section:string},snapshot:{id:string,version:string},
    prompt?:string,original?:Original,mode?:'text'|'decision'}){
    const {owner,document,snapshot,prompt,original,mode}=request
    check(Object.keys(request).every(k=>['owner','skill','version','goal','document','snapshot','prompt','original','mode'].includes(k)) &&
      exact(document,['id','version','section']) && exact(snapshot,['id','version']),'invalid_request')
    if(original!==undefined){
      check(!!original && prompt===undefined && (!mode || mode==='text'),'invalid_prompt')
      const receipt=await call('bundle.attach',{owner,skill:request.skill,version:request.version,goal:request.goal,
        original,document,snapshot})
      check(receipt.pin.owner===owner && receipt.pin.skill===request.skill && receipt.pin.version===request.version &&
        receipt.pin.goal===request.goal && hash(receipt.manifest.original)===hash(original),'wrong_receipt')
      return receipt
    }
    const doc=await call('source.get',{owner,kind:'document',...document})
    const data=await call('source.get',{owner,kind:'snapshot',...snapshot})
    const bundle=assemble(request,doc,data,prompt,undefined,mode)
    const receipt=await call('bundle.upload',{bundle})
    check(hash(receipt.pin)===hash(pin(bundle)),'wrong_receipt')
    return {...receipt,manifest:bundle.manifest}
  }
  async function execute(p:Pin,input:Row,allow:string[],options:Record<string,unknown>={}){
    const start=performance.now()
    const hit=cache.has(p.sha256)
    const b=cache.get(p.sha256)??await download(p)
    verify(b,p)
    const downloadMs=hit?0:performance.now()-start
    const result=await call('bundle.run',{...options,pin:p,input,allow})
    check(hash(result.pin)===hash(p) && hash(result.input)===hash(input),'wrong_result')
    return {...result,cacheHit:hit,downloadMs}
  }
  async function lock(goal:string,owner:string,skill:string,version:string):Promise<Pin>{
    const {items}=await call('bundle.search',{goal,owner,skill,version})
    const p=items.find((x:Pin)=>x.goal===goal && x.owner===owner && x.skill===skill && x.version===version)
    check(p,'version_missing')
    return p
  }
  async function command(name:string,args:any){
    if(name==='publish')return publish(args)
    if(name==='attach'){
      const {owner,skill,version}=args
      return publish({...args,original:await call('skill.lookup',{owner,skill,version})})
    }
    if(name==='bundle.fetch')return download(args.pin)
    if(name==='bundle.run'){
      const {pin,input,allow,...options}=args
      return execute(pin,input,allow,options)
    }
    return call(name,args)
  }
  return {publish,lock,download,execute,command}
}

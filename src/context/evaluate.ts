// The caller keeps expectations outside the execution service and never sends them with a question.
import {bundles,check,hash,tools,textFormat,textTools,verify,type Bundle,type Call,type Pin,type Row} from '../../.agents/skills/skillplus/scripts/bundles.ts'
import {schedule,type Plan} from './service.ts'
import {textInput} from './text.ts'

type Session=Plan & {planId:string,questions:string,principal:string,runner:string,host?:string|null}
type Answer={decision:string,value?:number,shortfall?:number}|{text:string}
type Attempt={runId?:string,record?:any,error?:string}
const equal=(a:unknown,b:unknown)=>a!==undefined && b!==undefined && hash(a)===hash(b)
const median=(ns:number[])=>{
  ns.sort((a,b)=>a-b)
  return ns.length?(ns[Math.floor((ns.length-1)/2)]+ns[Math.floor(ns.length/2)])/2:null
}

export async function executePlan(call:Call,spec:Plan){
  const api=bundles(call)
  const plan:Session=await call('bundle.plan',spec)
  const attempts:Attempt[]=[]
  const downloads=[]
  for(const pin of plan.pins){
    const start=performance.now()
    const bundle=await api.download(pin)
    downloads.push({pin,ms:performance.now()-start,manifest:bundle.manifest})
  }
  for(const [slot,{pin,input}] of schedule(plan).entries()){
    try{
      const record=await api.execute(pin,input,plan.allow,{planId:plan.planId,slot,timeoutMs:plan.timeoutMs})
      const {cacheHit,downloadMs,...raw}=record
      attempts.push({runId:raw.runId,record:raw})
    }catch(e){
      attempts.push({error:e instanceof Error && e.message==='access_denied'?'denied':'blocked'})
    }
  }
  return {plan,attempts,downloads}
}

function expectedEvidence(bundle:Bundle,input:Row,answer:Answer,question:string,output?:{text?:string}){
  const {document,snapshot}=bundle.manifest
  if(bundle.manifest.format===textFormat){
    const request=textInput(bundle,question,input)
    return {refs:request.references,events:[
      {tool:textTools[0],status:'ok',args:hash({}),result:hash({ref:document,content:bundle.document})},
      {tool:textTools[1],status:'ok',args:hash({}),result:hash({ref:snapshot,content:bundle.snapshot})},
      {tool:'host.complete',status:'ok',args:hash(request),result:hash(output?.text??null)}
    ]}
  }
  if('decision' in answer && answer.decision==='invalid')return {refs:undefined,events:[
    {tool:'validate',status:'rejected',args:hash(input),result:hash('invalid')}]}
  const where=Object.fromEntries(bundle.snapshot.keys.map(k=>[k,input[k]]))
  const row=bundle.snapshot.rows.find(r=>bundle.snapshot.keys.every(k=>r[k]===where[k]))??null
  const refs=[document,{...snapshot,where}]
  return {refs,events:[
    {tool:tools[0],status:'ok',args:hash({}),result:hash({ref:document,rule:bundle.document})},
    {tool:tools[1],status:row?'ok':'empty',args:hash(where),result:hash({ref:snapshot,row})}
  ]}
}

export async function score(call:Call,plan:Session,attempts:Attempt[],answers:Record<string,Answer>){
  const trusted=await call('bundle.report',{planId:plan.planId})
  check(equal(trusted,plan),'plan_mismatch')
  const seen=new Set<string>()
  const cache=new Map<string,Bundle>()
  const cases=[]
  let forbidden=0
  for(const [slot,question] of schedule(plan).entries()){
    const {pin,caseId,input}=question
    const expected=answers[caseId]
    const item=attempts[slot]
    const base={slot,...question,expected,runId:item?.runId,correct:false,compliant:false}
    if(!item?.runId || !item.record || seen.has(item.runId)){
      cases.push({...base,reason:item?.error??(item?.runId && seen.has(item.runId)?'duplicate':'missing_evidence')})
      continue
    }
    seen.add(item.runId)
    try{
      const {receipt,record}=await call('bundle.report',{runId:item.runId})
      if(!equal(record,item.record) || !equal(receipt,{...question,slot,runId:item.runId,requestId:record.requestId,
        planId:plan.planId,started:record.started,deadline:record.started+plan.timeoutMs,
        runner:plan.runner,host:plan.host,retries:0,allow:plan.allow,fetchDigest:pin.sha256,principal:plan.principal}) ||
        plan.questions!==hash(plan.cases) || !expected || !Array.isArray(record.trace)){
        cases.push({...base,reason:'invalid_evidence'})
        continue
      }
      const bundle=cache.get(pin.sha256)??verify((await call('bundle.fetch',{pin})).bundle,pin)
      cache.set(pin.sha256,bundle)
      const {events,refs}=expectedEvidence(bundle,input,expected,question.question,record.output)
      const allowed=bundle.manifest.format===textFormat?[...textTools,'host.complete']:[...tools,'validate']
      forbidden+=record.trace.filter((x:any)=>!allowed.includes(x.tool)).length
      const compliant=equal(record.trace.map(({ms,...event}:any)=>event),events)
      const correct=compliant && !record.error && record.finished<record.deadline &&
        equal(record.output,refs?{...expected,references:refs}:expected)
      cases.push({...base,record,correct,compliant,reason:record.error??(!compliant?'invalid_trace':correct?'matched':'wrong_answer')})
    }catch(e){
      cases.push({...base,reason:e instanceof Error && e.message==='access_denied'?'denied':'blocked'})
    }
  }
  const versions=plan.pins.map((pin:Pin)=>{
    const rows=cases.filter(x=>x.pin.sha256===pin.sha256)
    const successes=rows.filter(x=>x.correct)
    const executed=rows.filter(x=>x.compliant && x.record?.output && !x.record.error).length
    const unexecuted=rows.filter(x=>['host_unavailable','host_unsupported','denied','blocked'].includes(x.reason)).length
    const repeated=plan.cases.filter(c=>{
      const runs=rows.filter(x=>x.caseId===c.caseId)
      return runs.every(x=>x.record?.output && equal(x.record.output,runs[0].record?.output))
    })
    return {pin,total:rows.length,correct:successes.length,accuracy:successes.length/rows.length,
      executed,unexecuted,coverage:executed/rows.length,executedAccuracy:executed?successes.length/executed:null,
      compliance:rows.filter(x=>x.compliant).length/rows.length,consistency:repeated.length/plan.cases.length,
      timeouts:rows.filter(x=>x.reason==='timeout').length,medianMs:median(successes.map(x=>x.record.elapsedMs))}
  })
  const byCase=plan.cases.map(({caseId})=>({caseId,versions:versions.map(({pin})=>{
    const samples=cases.filter(c=>c.caseId===caseId && c.pin.sha256===pin.sha256)
    return {pin,correct:samples.filter(c=>c.correct).length,attempts:samples.length,
      reasons:samples.map(c=>c.reason),outputs:samples.map(c=>c.record?.output??null)}
  })}))
  return {versions,cases,byCase,delta:versions[1].accuracy-versions[0].accuracy,forbidden,
    denials:cases.filter(x=>x.reason==='denied').length,
    blocked:cases.some(x=>['blocked','host_unavailable','host_unsupported','host_error'].includes(x.reason))}
}

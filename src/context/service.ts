import {randomUUID} from 'node:crypto'
import {authenticate,type Accounts} from '../accounts/authorization.ts'
import {transaction,requireThat,RequestError,type Pool,type Connection} from '../db.ts'
import type {Handler} from '../routes.ts'
import {containsSecret} from '../../.agents/skills/skillplus/scripts/privacy.ts'
import {runText,type TextHost} from './text.ts'
import {BundleError,check,exact,hash,identifier,label,textFormat,validateRequest,
  type Pin,type Row} from '../../.agents/skills/skillplus/scripts/bundles.ts'
import {registry,authorized} from './store.ts'
import {run,runner,timeout,type Trace,type ReadHook} from './runner.ts'
export type {ReadHook}
export type Question={caseId:string,question:string,input:Row}
export type Plan={pins:Pin[],cases:Question[],attempts:number,timeoutMs:number,allow:string[]}
const validInput=(input:Row)=>input && typeof input==='object' && !Array.isArray(input) &&
  Object.keys(input).length<=9 && Object.keys(input).every(identifier) &&
  Object.values(input).every(x=>label(x)||Number.isSafeInteger(x))
const validLimit=(ms:number)=>Number.isInteger(ms) && ms>=1 && ms<=timeout
const validateTools=(allow:string[],expected:string[])=>check(Array.isArray(allow) &&
  hash([...allow].sort())===hash(expected),'tool_denied')
export function schedule(plan:Plan){
  const slots=[]
  for(let attempt=1;attempt<=plan.attempts;attempt++){
    for(const c of plan.cases){
      for(const pin of plan.pins)slots.push({pin,...c,attempt})
    }
  }
  return slots
}
async function event(db:Connection,id:string,actor:string,kind:string,payload:unknown){
  await db.query('INSERT INTO context_event VALUES ($1,$2,$3,$4)',[id,actor,kind,JSON.stringify(payload)])
}
const reason=(error:unknown)=>error instanceof RequestError?'access_denied':
  error instanceof BundleError?error.message:'tool_error'

export function contextHandler(pool:Pool,accounts:Accounts|undefined,clock:()=>number,hook?:ReadHook,host?:TextHost):Handler{
  const capability=(format:string)=>format===textFormat?{runner:textFormat,host:host?.id??null}:{runner}
  return async req=>{
    const {name}=req.params
    const header=req.transport?.headers?.authorization
    const login=async()=>{
      const actor=await authenticate(header,accounts,clock)
      requireThat(actor.role==='author','access_denied')
      return actor
    }
    const actor=await login()
    if(name==='list')return actor.permissions.includes('library:read')
    const who=actor.id
    const requestId=/^[a-f0-9-]{36}$/i.test(req.query.requestId)?req.query.requestId:hash(req.query.requestId)
    const args=req.body as Record<string,any>
    const refresh=async()=>{
      const current=await login()
      requireThat(current.id===who && current.client===actor.client,'access_denied')
      return current
    }
    try{
      validateRequest(name,args)
      check(!containsSecret(args),'invalid_content')
      if(name==='bundle.plan'){
        const {pins,cases,attempts,allow,timeoutMs=timeout}=args
        check(Array.isArray(pins) && pins.length===2 && pins[0].sha256!==pins[1].sha256 &&
          Array.isArray(cases) && cases.length>0 && cases.length<=50 &&
          cases.every(c=>exact(c,['caseId','question','input']) && identifier(c.caseId) && label(c.question) && validInput(c.input)) &&
          new Set(cases.map(c=>c.caseId)).size===cases.length && Number.isInteger(attempts) && attempts>=1 &&
          attempts<=10 && validLimit(timeoutMs),'invalid_plan')
        const planId=randomUUID()
        return await transaction(pool,async db=>{
          const engines=[]
          for(const p of pins){
            const b=await authorized(db,actor,p,['download','run','evaluate','report'])
            validateTools(allow,b.manifest.tools)
            engines.push(capability(b.manifest.format))
          }
          check(hash(engines[0])===hash(engines[1]),'incompatible_plan')
          const spec={pins,cases,attempts,allow,timeoutMs,...engines[0],model:null,retries:0,questions:hash(cases),principal:who}
          await db.query('INSERT INTO context_plan VALUES ($1,$2,$3)',[planId,who,JSON.stringify(spec)])
          return {planId,...spec}
        })
      }
      if(name==='bundle.report'){
        const {runId,planId}=args
        if(planId!==undefined){
          check(runId===undefined && identifier(planId),'invalid_plan')
          return await transaction(pool,async db=>{
            const row=(await db.query('SELECT spec FROM context_plan WHERE id=$1 AND actor=$2',[planId,who])).rows[0]
            requireThat(row,'access_denied')
            const spec=JSON.parse(String(row.spec))
            for(const p of spec.pins)await authorized(db,actor,p,['evaluate','report','download'])
            return {planId,...spec}
          })
        }
        check(identifier(runId),'invalid_run')
        return await transaction(pool,async db=>{
          const row=(await db.query(`SELECT l.receipt,e.payload FROM context_lease l
            JOIN context_event e ON e.id=l.id WHERE l.id=$1 AND l.actor=$2 AND e.kind='result'`,[runId,who])).rows[0]
          requireThat(row,'access_denied')
          const receipt=JSON.parse(String(row.receipt))
          await authorized(db,actor,receipt.pin,receipt.planId?['evaluate','report','download']:['report','download'])
          return {receipt,record:JSON.parse(String(row.payload))}
        })
      }
      if(name!=='bundle.run')return await transaction(pool,async db=>{
        const result=await registry(db,actor,name,args)
        requireThat(actor.expires>clock(),'access_denied')
        return result
      })

      check(Object.hasOwn(args,'planId')===Object.hasOwn(args,'slot'),'invalid_plan')
      const {pin,input,allow,timeoutMs=timeout,planId,slot=0}=args
      check(validInput(input) && validLimit(timeoutMs) && Number.isSafeInteger(slot) && slot>=0,'invalid_input')
      const runId=randomUUID()
      const actions=['download','run']
      if(planId!==undefined){
        check(identifier(planId),'invalid_plan')
        actions.push('evaluate','report')
      }
      const started=Date.now(),deadline=started+timeoutMs
      const {prompt,receipt}=await transaction(pool,async db=>{
        const bundle=await authorized(db,actor,pin,actions)
        validateTools(allow,bundle.manifest.tools)
        const engine=capability(bundle.manifest.format)
        let question
        if(planId!==undefined){
          const row=(await db.query('SELECT spec FROM context_plan WHERE id=$1 AND actor=$2',[planId,who])).rows[0]
          requireThat(row,'access_denied')
          const plan=JSON.parse(String(row.spec))
          check(plan.runner===engine.runner && plan.host===engine.host,'host_changed')
          question=schedule(plan)[slot]
          check(question && hash(pin)===hash(question.pin) && hash(input)===hash(question.input) &&
            timeoutMs===plan.timeoutMs && hash(allow)===hash(plan.allow),'wrong_slot')
        }
        const receipt={runId,requestId,planId:planId??null,slot,...question,pin,input,allow,started,deadline,
          ...engine,retries:0,fetchDigest:hash(bundle),principal:who}
        const lease=await db.query(`INSERT INTO context_lease VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT DO NOTHING RETURNING id`,[runId,who,planId??runId,slot,deadline,JSON.stringify(receipt)])
        check(lease.rows.length===1,'duplicate_slot')
        return {prompt:bundle.prompt,receipt}
      })
      const trace:Trace[]=[]
      const reload=async()=>{
        const current=await refresh()
        return transaction(pool,db=>authorized(db,current,pin,actions))
      }
      let outcome
      try{
        const output=receipt.runner===textFormat?
          await runText(host,receipt.question??pin.goal,input,deadline,trace,reload):
          await run(prompt,input,allow,deadline,trace,reload,hook,runId)
        outcome={output}
      }
      catch(e){outcome={error:reason(e)}}
      // No transaction spans tool calls. A lease has one immutable terminal event.
      try{
        const current=await refresh()
        return await transaction(pool,async db=>{
          await authorized(db,current,pin,actions)
          requireThat(current.expires>clock(),'access_denied')
          const finished=Date.now()
          if(finished>=deadline)outcome={error:'timeout'}
          const record={...receipt,finished,elapsedMs:finished-started,trace,...outcome}
          await event(db,runId,who,'result',record)
          return record
        })
      }catch(error){
        await transaction(pool,db=>event(db,runId,who,'denied',{requestId,runId,at:Date.now(),calls:trace.length}))
        throw error
      }
    }catch(error){
      const code=error instanceof RequestError && /^[a-z_]+$/.test(error.message)?error.message:reason(error)
      await transaction(pool,db=>event(db,randomUUID(),who,'rejection',{requestId,name,code,at:Date.now()}))
      throw new RequestError(code,code==='access_denied'?403:400)
    }
  }
}

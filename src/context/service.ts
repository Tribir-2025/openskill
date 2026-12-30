import {randomUUID} from 'node:crypto'
import {authenticate,type Accounts} from '../accounts/authorization.ts'
import {transaction,requireThat,RequestError,type Pool,type Connection} from '../db.ts'
import type {Handler} from '../routes.ts'
import {containsSecret} from '../../.agents/skills/skillplus/scripts/privacy.ts'
import {runText,type TextHost} from './text.ts'
import {BundleError,check,exact,hash,identifier,label,textFormat,validateRequest,
  type Pin,type Row} from '../../.agents/skills/skillplus/scripts/bundles.ts'
import {registry,authorized,searchIndex} from './store.ts'
import {scope,limits,metrics,modelBudget,price,measured,open,reserve,settle,operationKey,isolate,type Options} from './operations.ts'
import {rank} from './retrieval.ts'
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

export function contextHandler(pool:Pool,accounts:Accounts|undefined,clock:()=>number,hook?:ReadHook,host?:TextHost,options:Options={}):Handler{
  const l=limits(options)
  const active=new Map<string,AbortController>()
  const pricing={inputRate:l.inputRate,outputRate:l.outputRate}
  const capability=(format:string)=>format===textFormat?{runner:textFormat,host:host?.id??null,model:host?.model??null,pricing}:{runner,model:null}
  return async req=>{
    const {name}=req.params
    const header=req.transport?.headers?.authorization
    const login=async()=>{
      const actor=await authenticate(header,accounts,clock)
      requireThat(actor.role==='author','access_denied')
      return scope(actor,options)
    }
    const actor=await login()
    if(name==='list')return actor.permissions.includes('library:read')
    const who=actor.id
    const requestId=/^[a-f0-9-]{36}$/i.test(req.query.requestId)?req.query.requestId:hash(req.query.requestId)
    const args=req.body as Record<string,any>
    const refresh=async()=>{
      const current=await login()
      requireThat(current.id===who && current.client===actor.client && current.tenant===actor.tenant,'access_denied')
      return current
    }
    try{
      validateRequest(name,args)
      check(!containsSecret(args),'invalid_content')
      await transaction(pool,db=>open(db,actor.tenant))
      const operation=args.operation??randomUUID()
      check(identifier(operation),'invalid_operation')
      const id=operationKey(actor,operation)
      if(name==='bundle.cancel'){
        const result=await transaction(pool,async db=>{
          const {rows}=await db.query("UPDATE context_meter SET state='cancelling' WHERE id=$1 AND state IN ('running','cancelling') RETURNING run_id",[id])
          requireThat(rows.length,'operation_unavailable')
          return {operation,state:'cancelling'}
        })
        active.get(id)?.abort(new BundleError('cancelled'))
        return result
      }
      if(name==='bundle.metrics')return transaction(pool,db=>metrics(db,actor.tenant,Date.now(),l))
      async function live(db:Connection,lock=false){
        const row=await meterState(db,lock)
        check(row?.state==='running','cancelled')
      }
      async function meterState(db:Connection,lock:boolean){
        const {rows:[row]}=await db.query(`SELECT state,(SELECT reason FROM context_guard WHERE tenant=$2) AS reason
          FROM context_meter WHERE id=$1`+(lock?' FOR UPDATE':''),[id,actor.tenant])
        requireThat(row && !row.reason,'isolated')
        return row
      }
      // Share only in-flight policy reads. Cancellation and isolation are still checked every tick.
      // Never reuse a completed check for a later tool call or delivery.
      let checking:Promise<unknown>|undefined
      function watch(controller:AbortController,verify:(db:Connection)=>Promise<unknown>){
        active.set(id,controller)
        let busy=false
        const timer=setInterval(async()=>{
          if(busy||controller.signal.aborted)return
          busy=true
          try{
            await refresh()
            await transaction(pool,async db=>{
              await live(db)
              if(!checking)await verify(db)
            })
          }
          catch{controller.abort(new BundleError('cancelled'))}
          finally{busy=false}
        },100)
        return ()=>{clearInterval(timer);active.delete(id)}
      }
      if(name==='source.search'){
        const mode=args.mode??'hybrid',expand=args.expand??(mode==='hybrid')
        check(['keyword','hybrid','semantic'].includes(mode) && label(args.query) &&
          (args.limit===undefined||args.limit>=1&&args.limit<=50) && !(mode==='semantic'&&expand),'invalid_query')
        const model=mode==='keyword'?undefined:options.embedder
        check(mode!=='semantic'||model,'embedding_unavailable')
        const started=Date.now(),deadline=started+timeout
        const data=await transaction(pool,async db=>{
          const data=await searchIndex(db,actor,args)
          if(model){
            check(data.entries.length<=63 && Number.isSafeInteger(model.contextSize) && model.contextSize>0 &&
              model.contextSize<=32768 && label(args.query),'unknown_bound')
            const units=(1+data.entries.length)*price(l,model.contextSize,0)
            const job=await reserve(db,actor,options,{operation,fingerprint:hash([name,args,model.id,pricing]),category:'embedding',
              units,started,deadline})
            check(!job.previous,'operation_used')
          }
          return data
        })
        const {entries,groups,...source}=data
        const terms=expand?groups:[]
        const info={...source,requestedMode:mode,mode:model?mode:'keyword',expand,
          fallback:mode==='hybrid'&&!model?'embedding_unavailable':null,index:hash([source,entries,groups,model?.id??null,model?.dimension??null])}
        if(!model)return {...info,items:rank(entries,terms,args.query,mode,args.limit)}
        const controller=new AbortController(),stop=watch(controller,db=>searchIndex(db,actor,args))
        const timer=setTimeout(()=>controller.abort(new BundleError('timeout')),Math.max(0,deadline-Date.now()))
        try{
          const result=await model.encode([args.query,...entries.map(e=>e.text)],controller.signal)
          const {vectors,tokens}=result
          check(vectors.length===entries.length+1 && vectors.every(v=>v.length===model.dimension&&v.every(Number.isFinite)),'embedding_error')
          check(tokens===undefined||Number.isSafeInteger(tokens)&&tokens>0&&tokens<=model.contextSize*vectors.length,'usage_violation')
          const items=rank(entries,terms,args.query,mode,args.limit,vectors,model.threshold)
          const current=await refresh()
          return await transaction(pool,async db=>{
            check(hash(await searchIndex(db,current,args))===hash(data),'source_integrity')
            await live(db,true)
            controller.signal.throwIfAborted()
            check(Date.now()<deadline,'timeout')
            const units=tokens?price(l,tokens,0):undefined
            await settle(db,id,Date.now(),'done',units)
            return {...info,items,operation,embedding:model.id,dimension:model.dimension,
              preprocessing:result.preprocessing,threshold:model.threshold,tokens:tokens??null,units:units??null}
          })
        }catch(e){
          await transaction(pool,db=>settle(db,id,Date.now(),'failed'))
          throw controller.signal.reason??e
        }finally{clearTimeout(timer);stop()}
      }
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
          const spec={client:actor.client,tenant:actor.tenant,pins,cases,attempts,allow,timeoutMs,...engines[0],retries:0,questions:hash(cases),principal:who}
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
            requireThat(spec.client===actor.client&&spec.tenant===actor.tenant,'access_denied')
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
          requireThat(receipt.client===actor.client&&receipt.tenant===actor.tenant,'access_denied')
          await authorized(db,actor,receipt.pin,receipt.planId?['evaluate','report','download']:['report','download'])
          return {receipt,record:JSON.parse(String(row.payload))}
        })
      }
      if(name!=='bundle.run')return await transaction(pool,async db=>{
        const result=await registry(db,actor,name,args,options)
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
      const job=await transaction(pool,async db=>{
        const bundle=await authorized(db,actor,pin,actions)
        validateTools(allow,bundle.manifest.tools)
        const engine=capability(bundle.manifest.format)
        let question
        if(planId!==undefined){
          const row=(await db.query('SELECT spec FROM context_plan WHERE id=$1 AND actor=$2',[planId,who])).rows[0]
          requireThat(row,'access_denied')
          const plan=JSON.parse(String(row.spec))
          requireThat(plan.client===actor.client&&plan.tenant===actor.tenant,'access_denied')
          check(plan.runner===engine.runner && plan.host===engine.host && hash([plan.model,plan.pricing])===hash([engine.model,engine.pricing]),'host_changed')
          question=schedule(plan)[slot]
          check(question && hash(pin)===hash(question.pin) && hash(input)===hash(question.input) &&
            timeoutMs===plan.timeoutMs && hash(allow)===hash(plan.allow),'wrong_slot')
        }
        const reserved=modelBudget(l,engine.model??undefined)
        const admission=await reserve(db,actor,options,{operation,runId,started,deadline,category:'execution',units:reserved,
          fingerprint:hash([name,args,engine,actor.client])})
        if(admission.previous){
          const saved=await db.query("SELECT payload FROM context_event WHERE id=$1 AND actor=$2 AND kind='result'",
            [String(admission.previous.run_id),who])
          requireThat(saved.rows.length,'operation_used')
          return {cached:JSON.parse(String(saved.rows[0].payload))}
        }
        const receipt={admissionMs:Date.now()-started,client:actor.client,tenant:actor.tenant,runId,requestId,operation,reserved,planId:planId??null,slot,...question,pin,input,allow,started,deadline,
          ...engine,retries:0,fetchDigest:hash(bundle),principal:who}
        const lease=await db.query(`INSERT INTO context_lease VALUES ($1,$2,$3,$4,$5,$6)
          ON CONFLICT DO NOTHING RETURNING id`,[runId,who,planId??runId,slot,deadline,JSON.stringify(receipt)])
        check(lease.rows.length===1,'duplicate_slot')
        return {bundle,receipt}
      })
      if('cached' in job)return job.cached
      const {bundle,receipt}=job
      const controller=new AbortController(),stop=watch(controller,db=>authorized(db,actor,pin,actions,bundle))
      const trace:Trace[]=[]
      const reload=async()=>{
        const current=await refresh()
        const pending=transaction(pool,async db=>{
          await live(db)
          return authorized(db,current,pin,actions,bundle)
        })
        checking=pending
        try{return await pending}finally{checking=undefined}
      }
      let outcome
      try{
        const output=receipt.runner===textFormat?
          await runText(host,receipt.question??pin.goal,input,deadline,trace,reload,controller.signal):
          await run(bundle.prompt,input,allow,deadline,trace,reload,hook,runId,controller.signal)
        outcome={output}
      }
      catch(e){outcome={error:reason(e)}}
      finally{stop()}
      // No transaction spans tool calls. A lease has one immutable terminal event.
      try{
        const current=await refresh()
        return await transaction(pool,async db=>{
          await authorized(db,current,pin,actions,bundle)
          requireThat(current.expires>clock(),'access_denied')
          const meter=await meterState(db,true)
          const finished=Date.now()
          if(finished>=deadline)outcome={error:'timeout'}
          if(meter.state==='cancelling')outcome={error:'cancelled'}
          const usage=outcome.error?null:measured(l,receipt.model??undefined,trace)
          await settle(db,id,finished,outcome.error?'failed':'done',usage?.units)
          const record={...receipt,usage,charged:usage?.units??receipt.reserved,finished,elapsedMs:finished-started,trace,...outcome}
          await event(db,runId,who,'result',record)
          return record
        })
      }catch(error){
        await transaction(pool,async db=>{
          await settle(db,id,Date.now(),'denied')
          await event(db,runId,who,'denied',{requestId,runId,at:Date.now(),calls:trace.length})
        })
        throw error
      }
    }catch(error){
      const code=error instanceof RequestError && /^[a-z_]+$/.test(error.message)?error.message:reason(error)
      if(code==='usage_violation')await isolate(pool,actor.tenant,code,options)
      await transaction(pool,db=>event(db,randomUUID(),who,'rejection',{requestId,name,code,at:Date.now(),
        operation:identifier(args?.operation)?operationKey(actor,args.operation):undefined}))
      throw new RequestError(code,code==='access_denied'?403:400)
    }
  }
}

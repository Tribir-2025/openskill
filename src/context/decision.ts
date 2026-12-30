// The worker receives only a verified instruction and the minimum requested read results.
import {parentPort,workerData} from 'node:worker_threads'
import {once} from 'node:events'
import {formula,exact,label,type Row} from '../../.agents/skills/skillplus/scripts/bundles.ts'

const port=parentPort!
const {prompt,input,stopAt}=workerData
const live=()=>Date.now()<stopAt
async function read(tool:string,args:Row){
  port.postMessage({tool,args})
  const [message]=await once(port,'message')
  return message
}

async function decide(){
  // Cold startup can outlast the lease before the parent processes its timer.
  if(!live())return
  const {keys,parameter,formula:program}=JSON.parse(prompt)
  if(!exact(input,[...keys,parameter]) || !Number.isSafeInteger(input[parameter]) || input[parameter]<=0 ||
    !keys.every((k:string)=>label(input[k])||Number.isSafeInteger(input[k])))return {decision:'invalid'}
  if(!live())return
  const doc=await read('document.read',{})
  if(!live())return
  const where=Object.fromEntries(keys.map((k:string)=>[k,input[k]]))
  const {ref,row}=await read('snapshot.query',where)
  if(!live())return
  const references=[doc.ref,{...ref,where}]
  if(!row)return {decision:'unknown',references}
  const value=formula(program,row)
  const shortfall=Math.max(0,input[parameter]-value)
  if(!Number.isSafeInteger(shortfall))throw Error('overflow')
  return {value,decision:shortfall?'deny':'allow',shortfall,references}
}
const output=await decide()
port.postMessage(output && live()?{output}:{error:'timeout'})

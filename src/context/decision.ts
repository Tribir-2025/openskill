// The worker receives only a verified instruction and the minimum requested read results.
import {parentPort,workerData} from 'node:worker_threads'
import {once} from 'node:events'
import {formula,exact,label,type Row} from '../../.agents/skills/skillplus/scripts/bundles.ts'

const port=parentPort!
const {prompt,input}=workerData
const {keys,parameter,formula:program}=JSON.parse(prompt)
async function read(tool:string,args:Row){
  port.postMessage({tool,args})
  const [message]=await once(port,'message')
  return message
}

async function decide(){
  if(!exact(input,[...keys,parameter]) || !Number.isSafeInteger(input[parameter]) || input[parameter]<=0 ||
    !keys.every((k:string)=>label(input[k])||Number.isSafeInteger(input[k])))return {decision:'invalid'}
  const doc=await read('document.read',{})
  const where=Object.fromEntries(keys.map((k:string)=>[k,input[k]]))
  const {ref,row}=await read('snapshot.query',where)
  const references=[doc.ref,{...ref,where}]
  if(!row)return {decision:'unknown',references}
  const value=formula(program,row)
  const shortfall=Math.max(0,input[parameter]-value)
  if(!Number.isSafeInteger(shortfall))throw Error('overflow')
  return {value,decision:shortfall?'deny':'allow',shortfall,references}
}
port.postMessage({output:await decide()})

import settings from '../config.json' with {type:'json'}
import {createHash} from 'node:crypto'

export const capabilities=Object.freeze({
  skill:'assist:skill','question-bank':'assist:question-bank',mindmap:'assist:mindmap',
  interview:'assist:interview','written-exam':'assist:written-exam'
})
export type Method=keyof typeof capabilities
export type BorrowedMethods={read(taskId:string,sessionId:string,method:Method):string}
export class AssistError extends Error {
  readonly missing:readonly Method[]
  constructor(message:string,missing:Method[]=[]){
    super(message)
    this.missing=Object.freeze(missing)
  }
}

export function selectMethods(text:string):Method[] {
  if(typeof text!=='string'||!text.trim())throw new AssistError('请说明希望从本次会话中提炼什么技能')
  const methods:Method[]=['skill']
  if(/题库|洗题|组卷|题集|question[ -]?bank/i.test(text))methods.push('question-bank')
  if(/脑图|思维导图|心智图|mind[ -]?map/i.test(text))methods.push('mindmap')
  if(/面试|面谈|interview/i.test(text))methods.push('interview')
  if(/笔试|笔考|written[ -]?(?:test|exam)/i.test(text))methods.push('written-exam')
  return methods
}

type Entry={
  skill_id:string,version:string,publisher:string,category:string,material_requirement:string,
  capabilities:string[],dependencies:string[],manifest_digest:string,package_digest:string
}
export type AssistClient={
  search(term:string,limit:string,after?:string):Promise<{items:Entry[],next_cursor:string|null}>
  download(id:string):Promise<{item:Entry,text:string}>
}
type Task={taskId:string,sessionId:string,methods:readonly Method[],signal?:AbortSignal}

// 独立安装的 SkillPlus 只带候选指纹。指纹不是上架凭证，不从仓库或用户安装目录读取正文。
const pins={
  skill:{title:'创建技能',id:'assist.guide-skill',version:'0.1.0',
    digest:'089b3f3391440933159821177f6c426cac1b867e838f064cb028b2927d5a225f'},
  'question-bank':{title:'创建题库',id:'assist.guide-question-bank',version:'0.1.0',
    digest:'117d57679069bb2df66c94cdcba8dfc6b1d20f05c1042a791844d279971b938e'},
  mindmap:{title:'脑图',id:'official.mindmap-generator',version:'0.1.3+openskill.1',
    digest:'f8f3e41ccda37ccf5d3c6d396f138d6813bafaa8ea1b192bcc4fa79494c08218'},
  interview:{title:'面试',id:'assist.guide-interview',version:'0.1.0',
    digest:'5b08f7d57ee1b6865bb3ba65e76b1e2e60d6cedaf9e86ed8d39ab041018d16c1'},
  'written-exam':{title:'笔试',id:'assist.guide-written-exam',version:'0.1.0',
    digest:'f68ee4944b29ce62fc7a7168482e78cb81ef213b5ffaaf58c7dbd06ce3936fb8'}
}
function matches(item:Entry,method:Method) {
  const pin=pins[method]
  return item.skill_id===pin.id && item.publisher===settings.publisher && item.category==='tool' &&
    item.version===pin.version && item.package_digest===pin.digest && /^[a-f0-9]{64}$/.test(item.manifest_digest) &&
    item.material_requirement==='required' && item.dependencies.length===0 &&
    (item.capabilities.includes(capabilities[method]) ||
     method==='mindmap' && item.capabilities.includes('mindmap-generator'))
}

function cancelled(){return new AssistError('本次借用已取消，如需继续请在原会话重试')}
// 等待期间即使网络或宿主尚未响应取消，也要结束本次借用，不消费迟到结果。
async function wait<T>(signal:AbortSignal|undefined,start:()=>T|Promise<T>):Promise<T> {
  if(!signal)return start()
  if(signal.aborted)throw cancelled()
  const stop=Promise.withResolvers<never>()
  const abort=()=>stop.reject(cancelled())
  signal.addEventListener('abort',abort,{once:true})
  try {
    const result=await Promise.race([stop.promise,Promise.resolve().then(()=>{
      if(signal.aborted)throw cancelled()
      return start()
    })])
    if(signal.aborted)throw cancelled()
    return result
  } finally {signal.removeEventListener('abort',abort)}
}

export async function withAssist<T>(task:Task,client:AssistClient,use:(methods:BorrowedMethods)=>T|Promise<T>):Promise<T> {
  const {taskId,sessionId,signal}=task
  if(![taskId,sessionId].every(id=>typeof id==='string' && id.length>0 && id.length<=512 &&
    id.trim()===id && id.isWellFormed() && !/[\x00-\x1f\x7f]/.test(id)))
    throw new AssistError('请核对本地任务与会话标识')
  if(!Array.isArray(task.methods)||!task.methods.length||!task.methods.every(m=>typeof m==='string'&&Object.hasOwn(pins,m)))
    throw new AssistError('请选择本次需要借用的创作方法')
  const requested=[...new Set<Method>(task.methods)]
  const selected=new Map<Method,string>()
  const seen=new Set<string>()
  let cursor:string|undefined
  for(;;){
    const page=await wait(signal,()=>client.search('','50',cursor))
    for(const method of requested){
      if(selected.has(method))continue
      const row=page.items.find(item=>matches(item,method))
      if(row)selected.set(method,row.manifest_digest)
    }
    if(selected.size===requested.length||page.next_cursor===null)break
    cursor=page.next_cursor
    if(seen.has(cursor)||seen.size>=100)throw new AssistError('目录分页未完成，请刷新公开目录后重试')
    seen.add(cursor)
  }
  const missing=requested.filter(m=>!selected.has(m))
  if(missing.length)throw new AssistError('当前公开目录缺少已审核的'+missing.map(m=>pins[m].title).join('、')+
    '方法，请核对发布渠道或在审核上架后重试',missing)

  const bodies=new Map<Method,string>()
  try {
    for(const method of requested){
      const pin=pins[method]
      const {item,text}=await wait(signal,()=>client.download(pin.id))
      if(!matches(item,method) || item.manifest_digest!==selected.get(method) ||
        !text.isWellFormed() || Buffer.byteLength(text)>8192 || createHash('sha256').update(text).digest('hex')!==pin.digest)
        throw new AssistError('创作方法与选定版本不符，请重新核对公开目录')
      bodies.set(method,text)
    }
    const methods:BorrowedMethods=Object.freeze({
      read(t:string,s:string,method:Method){
        const body=bodies.get(method)
        if(t!==taskId||s!==sessionId||signal?.aborted||!body)
          throw new AssistError('请在借用期间使用原任务、原会话和已选方法')
        return body
      }
    })
    return await wait(signal,()=>use(methods))
  } finally {
    bodies.clear()
  }
}

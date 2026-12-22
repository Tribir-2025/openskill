import {LruMap} from 'toad-cache'
import {digest,requireThat,RequestError} from './db.ts'
import config from './data-providers.json' with {type:'json'}

type Lane='read'|'write'|'control'|'model'
type Budget={tokens:number,at:number}
type Wait={start:()=>void,fail:()=>void}
type Limits=typeof config.capacity

// 同一个服务连接池共享。授权变更和交付确认不在普通查询队列内等待。
export function createGate(limits:Limits=config.capacity,time=()=>performance.now()) {
  const users=new LruMap<Budget>(16384,60000)
  const queue=new Set<Wait>()
  const stats={active:0,peak:0,rejected:0,completed:0,queued:0}
  let controls=0
  const reject=()=>{stats.rejected++;throw new RequestError('请求较密集，请稍后重试',429)}
  async function enter(){
    if(stats.active<limits.active){stats.active++;stats.peak=Math.max(stats.peak,stats.active);return}
    if(queue.size>=limits.waiting)return reject()
    stats.queued++
    await new Promise<void>((resolve,rejectPromise)=>{
      const timer=setTimeout(()=>item.fail(),limits.queueMs)
      const item:Wait={start:()=>{queue.delete(item);clearTimeout(timer);resolve()},
        fail:()=>{queue.delete(item);stats.rejected++;rejectPromise(new RequestError('排队超时，请稍后重试',429))}}
      queue.add(item)
    })
  }
  async function run<T>(actor:unknown,lane:Lane,work:()=>Promise<T>,cost=1):Promise<T>{
    const key=digest([actor,lane])
    const {burst,perSecond}=limits[lane]
    const at=time()
    const budget=users.get(key)??{tokens:burst,at}
    budget.tokens=Math.min(burst,budget.tokens+Math.max(0,at-budget.at)*perSecond/1000)
    budget.at=at
    if(!Number.isSafeInteger(cost)||cost<1||budget.tokens<cost)return reject()
    budget.tokens-=cost
    users.set(key,budget)
    if(lane==='control'){
      if(controls>=16)return reject()
      controls++
      try{return await work()}finally{controls--}
    }
    await enter()
    try{return await work()}
    finally{
      stats.completed++
      const next=queue.values().next().value
      if(next)next.start()
      else stats.active--
    }
  }
  return {run,metrics:()=>({...stats,waiting:queue.size,controls})}
}
const gates=new WeakMap<object,ReturnType<typeof createGate>>()
export function gate(pool:object){
  let local=gates.get(pool)
  if(!local){local=createGate();gates.set(pool,local)}
  return local
}
export function checkProviderVersions(pkg:Record<string,string>){
  for(const item of [config.engines.statistics,config.engines.memo,config.engines.intent])
    requireThat(pkg[item.package]===item.version,'请核对已审核的数据服务依赖版本',503)
}

import type { Handler, Request, Router } from '../routes.ts'
import {GuestExpired} from '../datasets/guest.ts'
import {operations,schema} from '../../.agents/skills/skillplus/scripts/bundles.ts'
import {targetFields} from '../rights/guest.ts'
import {signIn,guestId} from '../accounts/authorization.ts'
import {AccountRequired} from '../accounts/identity.ts'

const protocol = '2025-06-18'
const scope = ['channel','app','purpose']
const version = [...scope,'skill_id','version','package_digest']
const resource = ['binding_id','scope','action']

type Tool = {name:string,description:string,inputSchema:object,run:Handler}

function tool(name:string,description:string,required:string[],run:Handler,optional:string[]=[]):Tool {
  const properties = Object.fromEntries([...required,...optional].map(field=>[field,
    field==='command' ? {type:'object',required:['action'],properties:{action:{enum:['query','inspect','library']}}} :
    field==='limit' ? {type:'integer',minimum:1,maximum:50} :
    field==='format' ? {type:'string',enum:['choice-v1','short-answer-v1','written-v1','multi-blank-v1']} :
    field==='action' ? {type:'string',enum:['read']} : {type:'string'}]))
  return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},run}
}

type Message = {jsonrpc:string,id?:string|number,method:string,params?:{name?:string,arguments?:Record<string,string>}}

function allowed(req:Request) {
  // 此无状态入口只接受直接客户端。浏览器需先经可信网关校验 Origin。
  return req.headers?.origin===undefined
}

export function mountMcp(app:Router,handlers:Record<string,Handler>,guide?:string,accountGuide?:string,
  deadline?:(request:Request)=>number,expiredGuide?:string,canManage?:(request:Request)=>boolean,context?:Handler) {
  const data=tool('data.query','只读查询已授权的数据与文档',[...version,'operation','capability','input_ref','command'],handlers.manage)
  const loginGuide=guide??signIn
  const tools = [
    tool('catalog.search','搜索公开技能',scope,handlers.catalog,['limit','cursor']),
    tool('version.resolve','取得公开版本和材料要求',[...scope,'skill_id'],handlers.resolve),
    tool('package.fetch','校验版本并下载公开包',version,handlers.download),
    tool('resource.authorize','预检已授权的章节，不读取正文',resource,handlers.authorize,['uid']),
    tool('resource.read','读取获准片段，按原操作号继续翻页',[...resource,'operation'],handlers.read,['uid','limit','cursor','format']),
    tool('task.submit','按当前登录账号提交公开任务',[...version,'operation','capability','input_ref'],handlers.submit,['manifest_digest']),
    tool('task.status','在原登录会话查询本人任务',['task_id'],handlers.status),
    tool('task.cancel','在原登录会话取消本人任务',['task_id'],handlers.cancel)
  ]
  const trials=[
    tool('trial.inspect','查看游客可读章节和试用期限，不开始计时',targetFields,handlers.inspectTrial),
    tool('trial.read','读取已开放的章节，仅限时数据首次有效取得才开始计时',[...targetFields,'scope','operation'],
      handlers.readTrial,['uid','limit','cursor','format'])
  ]
  const basic=tools.filter(t=>['catalog.search','version.resolve','package.fetch'].includes(t.name))
  app.get('/mcp',async(req,reply)=>{
    reply!.code(allowed(req)?405:403)
    return null
  })
  app.post('/mcp',async(req,reply)=>{
    const version = req.headers?.['mcp-protocol-version']
    if (!allowed(req) || (version!==undefined && version!==protocol)) {
      reply!.code(!allowed(req)?403:400)
      return {message:!allowed(req)?'请通过可信宿主访问':'请重新协商协议版本'}
    }
    const msg = req.body as Message
    const id = msg?.id
    const error = (code:number,message:string)=>({jsonrpc:'2.0',id:id??null,error:{code,message}})
    const respond = (result:unknown)=>({jsonrpc:'2.0',id,result})
    if (msg?.jsonrpc!=='2.0' || typeof msg.method!=='string' ||
      (id!==undefined && typeof id!=='string' && !Number.isSafeInteger(id))) return error(-32600,'请发送有效请求')
    if (id===undefined) {
      reply!.code(202)
      return reply!.send()
    }
    const header=req.headers?.authorization
    const guest=(!header && guide!==undefined) || (typeof header==='string' && /^Guest /i.test(header))
    const privateTools:Tool[]=context && typeof header==='string' && header.startsWith('Bearer ') ?
      operations.map(name=>({name,description:'Private context v2 · '+name,
        inputSchema:schema(name),
        run:request=>context({...request,params:{name},query:{requestId:String(id)}})})):[]
    switch (msg.method) {
      case 'initialize': return respond({protocolVersion:protocol,capabilities:{tools:{}},
        serverInfo:{name:'openskill',version:'0.1.0'}})
      case 'ping': return respond({})
      case 'tools/list': {
        // 仅验票，不查询数据或消耗调用次数。工具实际执行时仍按操作重新核对范围。
        let verified=!guest && guide===undefined
        if(!guest && deadline){
          try {verified=Number.isSafeInteger(deadline(req))}
          catch {verified=false}
        }
        const visible=verified?(canManage?.(req)?[...tools,data]:tools):guestId(header)?[...basic,...trials]:basic
        let personal=false
        if(privateTools.length){
          try{personal=await context!({params:{name:'list'},query:{},body:{},transport:req})===true}
          catch{personal=false}
        }
        return respond({tools:[...visible,...(personal?privateTools:[])].map(({name,description,inputSchema})=>({name,description,inputSchema}))})
      }
      case 'tools/call': break
      default: return error(-32601,'请使用已声明的方法')
    }
    const trial=trials.find(t=>t.name===msg.params?.name)
    const selected = trial??privateTools.find(t=>t.name===msg.params?.name)??(msg.params?.name===data.name&&canManage?.(req)?data:tools.find(t=>t.name===msg.params?.name))
    if(trial ? !guestId(header) : guest && selected && !basic.includes(selected))
      return respond({isError:true,content:[{type:'text',text:loginGuide}]})
    const args = msg.params?.arguments
    if (!selected || !args || typeof args!=='object' || Array.isArray(args)) return error(-32602,'请核对工具和参数')
    try {
      // 身份读取原始传输上下文，模型参数不能覆盖连接或认证头。
      const input = {params:args,query:args,body:args,transport:req}
      const value = await selected.run(input)
      // 任务提交只向模型提供引用，REST 的短期凭据不得进入任一输出通道。
      const structuredContent = selected.name==='task.submit' ? {task_id:(value as {task_id:string}).task_id} :
        typeof value==='string' ? {archive:value} : value
      return respond({structuredContent,content:[{type:'text',text:JSON.stringify(structuredContent)}]})
    } catch (e) {
      if(e instanceof GuestExpired)
        return respond({isError:true,content:[{type:'text',text:expiredGuide??e.message}]})
      if(e instanceof AccountRequired && accountGuide)
        return respond({isError:true,content:[{type:'text',text:accountGuide}]})
      const failure = e as {statusCode?:number,message:string}
      const text = [400,401,403,404,409].includes(failure.statusCode??0)
        ? (failure.message===signIn?loginGuide:failure.message) : '暂未取得结果，请用原操作号重试'
      return respond({isError:true,content:[{type:'text',text}]})
    }
  })
}

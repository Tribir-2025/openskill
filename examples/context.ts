// Local synthetic identities only. Never mount this fixture on a public listener.
import {readFileSync} from 'node:fs'
import {buildApp,type ReadHook} from '../src/server.ts'
import {identity} from '../src/accounts/authorization.ts'
import {database} from '../test/database.ts'
import {bundles,instruction,mcp,tools,type Rule,type Table} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {executePlan,score} from '../src/context/evaluate.ts'

const issuer='https://identity.example',audience='https://registry.example'
export const principal=(sub:string)=>identity(issuer,sub)
export async function sandbox(hook?:ReadHook,host?:import('../src/context/text.ts').TextHost,https?:{key:string,cert:string}){
  const {pool,sqlite}=database()
  const scopes=new Map([
    ['author','library:read library:write dataset:read dataset:write'],
    ['other','library:read library:write dataset:read dataset:write'],
    ['reader','library:read dataset:read'],['searcher','library:read'],['limited','library:read']
  ])
  const accounts={
    config:{issuer,audience,clientId:'api',agentClients:['agent'],reviewClient:'staff',mfa:'2'},
    async resolve(subject:string){
      const now=Math.floor(Date.now()/1000)
      return {active:scopes.has(subject),token_type:'Bearer',iss:issuer,aud:audience,sub:subject,
        iat:now,exp:now+60,client_id:'agent',scope:scopes.get(subject)}
    }
  }
  const app=buildApp(pool,{issuers:{}},Date.now,https,accounts,undefined,hook,host)
  const endpoint=await app.listen({host:'127.0.0.1',port:0})+'/mcp'
  const call=mcp(endpoint,'author')
  return {endpoint,call,app,scopes,pool,sqlite,api:bundles(call),async close(){await app.close();sqlite.close()}}
}

export const example={
  skill:'capacity',goal:'预约剩余名额',document:{id:'guide',version:'a',section:'limit'},
  snapshot:{id:'sessions',version:'a'},parameter:'seats',text:'从总名额扣除已预约与保留名额，最低为零。',
  formula:['$capacity','$booked','-',3,'-',0,'max'],baseline:['$capacity',3,'-',0,'max'],
  table:{keys:['course'],rows:[{course:'art',capacity:20,booked:9},{course:'music',capacity:7,booked:5}]},
  versions:['first','revised']
}

export async function seed(env:Awaited<ReturnType<typeof sandbox>>,config:{
  skill:string,goal:string,document:{id:string,version:string,section:string},snapshot:{id:string,version:string},
  parameter:string,text:string,formula:Rule['formula'],baseline:Rule['formula'],table:Table,versions:string[]
}=example){
  const {skill,goal,document,snapshot,parameter,text,formula,baseline,table,versions}=config
  const owner=principal('author')
  const rule={parameter,text,formula}
  const put=async(kind:string,id:string,version:string,content:unknown)=>
    env.call('source.put',{kind,id,version,content})
  const sections={[document.section]:rule,unused:{...rule,text:'SYNTHETIC_UNUSED_SECTION'}}
  await put('document',document.id,document.version,sections)
  await put('snapshot',snapshot.id,snapshot.version,table)
  await put('document','ignored',document.version,{unselected:{...rule,text:'SYNTHETIC_UNUSED_DOCUMENT'}})
  await mcp(env.endpoint,'other')('source.put',{kind:'snapshot',...snapshot,
    content:{keys:table.keys,rows:table.rows.map(r=>({...r,marker:'SYNTHETIC_OTHER_OWNER'}))}})
  const target={owner,skill,goal,document,snapshot}
  const first=await env.api.publish({...target,version:versions[0],prompt:instruction(goal,rule,table,baseline)})
  const second=await env.api.publish({...target,version:versions[1],prompt:''})
  return {target,first,second,rule,put,sections}
}

export async function demonstrate(){
  const env=await sandbox()
  try{
    const {first,second}=await seed(env)
    const cases=[
      {caseId:'one',question:'美术课能约九人吗？',input:{course:'art',seats:9}},
      {caseId:'two',question:'舞蹈课还有一席吗？',input:{course:'dance',seats:1}}
    ]
    const run=await executePlan(env.call,{pins:[first.pin,second.pin],cases,attempts:3,allow:tools,timeoutMs:30000})
    const report=await score(env.call,run.plan,run.attempts,{
      one:{decision:'deny',value:8,shortfall:1},two:{decision:'unknown'}
    })
    console.log(JSON.stringify({...run,report},null,2))
  }finally{await env.close()}
}
if(import.meta.main){
  const [mode,file]=process.argv.slice(2)
  const data=file?JSON.parse(readFileSync(file,'utf8')):undefined
  if(mode==='serve'){
    const env=await sandbox()
    console.log(JSON.stringify({endpoint:env.endpoint,...await seed(env,data?.config)}))
  }else if(mode==='compare' && data){
    const env=await sandbox()
    try{
      const {first,second}=await seed(env,data.config)
      const run=await executePlan(env.call,{pins:[first.pin,second.pin],cases:data.cases,attempts:data.attempts,
        allow:tools,timeoutMs:30000})
      const report=await score(env.call,run.plan,run.attempts,data.answers)
      console.log(JSON.stringify({...run,report}))
    }finally{await env.close()}
  }else await demonstrate()
}

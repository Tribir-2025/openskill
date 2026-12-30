import {readFileSync} from 'node:fs'
import {sandbox,principal} from './context.ts'
import {skill} from './text.ts'
import {localModel} from '../src/context/model.ts'
import {bundles,mcp,rawDigest,textTools} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {executePlan,score} from '../src/context/evaluate.ts'

// This fixture uses synthetic identities and a test scanner. The service alone owns the model.
export async function prepare(env:Awaited<ReturnType<typeof sandbox>>,subject='author',padding=0){
  const owner=principal(subject),name=padding?'catalog-large':'catalog',goal='Read the catalog'
  const document={id:padding?'guide-large':'guide',version:'first',section:'rule'},snapshot={id:'books',version:'first'}
  const task='Return only the code for the selected title.'
  const target={owner,skill:name,goal,document,snapshot}
  const call=mcp(env.endpoint,subject),api=bundles(call)
  await call('source.put',{kind:'document',id:document.id,version:document.version,content:{rule:'Use the code column.'+' item'.repeat(padding)}})
  await call('source.put',{kind:'snapshot',...snapshot,content:{keys:['title'],rows:[
    {title:'Maps',code:'LK84'},{title:'Birds',code:'XY76'}]}})
  const archive=skill(name,task)
  const manifest={skill_id:name,version:'original',name:goal,publisher:owner,category:'business',
    sources:[],dependencies:[],capabilities:[],datasets:[],package_digest:rawDigest(archive)}
  const response=await env.app.inject({method:'POST',url:'/v1/me/skills',headers:{authorization:'Bearer '+subject},
    payload:{manifest,archive}})
  if(response.statusCode!==200)throw Error('upload failed')
  await env.scan()
  await api.command('attach',{...target,version:'original'})
  await api.publish({...target,version:'direct',prompt:task})
  const cold=bundles(mcp(env.endpoint,subject))
  return Promise.all(['original','direct'].map(v=>cold.lock(goal,owner,name,v)))
}
if(import.meta.main){
  const config=JSON.parse(readFileSync(process.argv[2],'utf8'))
  const env=await sandbox(undefined,await localModel(config))
  try{
    const pins=await prepare(env)
    const cases=[{caseId:'lookup',question:'What is the code for the title in input?',input:{title:'Maps'}}]
    const run=await executePlan(mcp(env.endpoint,'author'),{pins,cases,attempts:1,allow:textTools,timeoutMs:30000})
    const report=await score(env.call,run.plan,run.attempts,{lookup:{text:'LK84'}})
    console.log(JSON.stringify({downloads:run.downloads,report}))
  }finally{await env.close()}
}

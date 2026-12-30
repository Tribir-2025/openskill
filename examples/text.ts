import {sandbox,principal} from './context.ts'
import {isolatedHost} from '../src/context/text.ts'
import {bundles,mcp,rawDigest,textTools} from '../.agents/skills/skillplus/scripts/bundles.ts'
import {executePlan,score} from '../src/context/evaluate.ts'

export const offline=()=>isolatedHost(new URL('./table-host.mjs',import.meta.url))
export function skill(name:string,task:string){
  return ['---','name: '+name,'description: 整理选定的目录。','---','','# 整理目录','',
    '## 材料来源','必须提供目录和表格。','','## 步骤',task,'','## 可选数据库','仅使用选定的快照。',
    '','## 输出','每行一项。','','## 示例','根据所选列读取内容。','','## 失败与恢复','缺少字段时停止。',''].join('\n')
}

export async function experiment(){
  const env=await sandbox(undefined,offline())
  try{
    const owner=principal('author'),name='reading-list',goal='整理阅读清单'
    const document={id:'catalog',version:'spring',section:'selected'}
    const snapshot={id:'titles',version:'spring'}
    const request={owner,skill:name,goal,document,snapshot}
    await env.call('source.put',{kind:'document',id:document.id,version:document.version,content:{
      selected:'图集\n随笔\n散文',other:'SYNTHETIC_UNSELECTED'}})
    const table={keys:['类别'],rows:[{类别:'散文',书名:'雪',页数:24},{类别:'图集',书名:'云',页数:32},{类别:'随笔',书名:'雨',页数:18}]}
    await env.call('source.put',{kind:'snapshot',...snapshot,content:table})
    const pins=[]
    const originals=[]
    for(const [version,task] of [['first','按文档顺序列出书名，逐行输出。'],['second','按页数升序列出书名，逐行输出。']]){
      const archive=skill(name,task)
      const manifest={skill_id:name,version,name:goal,publisher:owner,category:'business',sources:[],dependencies:[],
        capabilities:[],datasets:[],package_digest:rawDigest(archive)}
      const saved=await env.app.inject({method:'POST',url:'/v1/me/skills',headers:{authorization:'Bearer author'},
        payload:{manifest,archive}})
      if(saved.statusCode!==200)throw Error('upload failed')
      await env.scan()
      const receipt=await env.api.command('attach',{...request,version})
      originals.push({saved:saved.json(),receipt})
      const cold=bundles(mcp(env.endpoint,'author'))
      pins.push(await cold.lock(goal,owner,name,version))
    }
    const cases=[{caseId:'titles',question:'列出书名。',input:{}}]
    const run=await executePlan(env.call,{pins,cases,attempts:1,allow:textTools,timeoutMs:30000})
    const report=await score(env.call,run.plan,run.attempts,{titles:{text:'雨\n雪\n云'}})
    return {originals,run,report}
  }finally{await env.close()}
}

if(import.meta.main)console.log(JSON.stringify(await experiment(),null,2))

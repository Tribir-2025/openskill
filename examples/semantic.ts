import {readFileSync} from 'node:fs'
import {localEmbedding,chineseEmbedding} from '../src/context/embedding.ts'
import {sandbox} from './context.ts'

const config=JSON.parse(readFileSync(process.argv[2],'utf8'))
const zh=config.encoder==='bert'
const embedder=await (zh?chineseEmbedding(config):localEmbedding(config))
const env=await sandbox(undefined,undefined,undefined,{embedder})
try{
  const source={kind:'document',id:'glossary',version:'one'}
  const [query,medicine,geology,negative]=zh?['大夫','医生','火山','圆周率']:['physician','doctor','volcano','trigonometry']
  await env.call('source.put',{...source,content:{medicine,geology},concepts:[[query,medicine]]})
  for(const mode of ['keyword','hybrid'])for(const expand of [false,true]){
    const result=await env.call('source.search',{...source,query,mode,expand})
    console.log(JSON.stringify(result))
  }
  const result=await env.call('source.search',{...source,query:negative,mode:'semantic',expand:false})
  console.log(JSON.stringify(result))
}finally{await env.close()}

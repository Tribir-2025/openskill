import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {once} from 'node:events'
import {mkdtemp,rm,writeFile} from 'node:fs/promises'
import {request} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {BundleError,check,hash} from '../../.agents/skills/skillplus/scripts/bundles.ts'
import {verifyFile,type ModelConfig} from './model.ts'
import type {Embedder} from './retrieval.ts'

type Config=Omit<ModelConfig,'maxTokens'|'seed'> & {threshold:number}
export async function localEmbedding(config:Config):Promise<Embedder>{
  const {executable,modelPath,executableSha256,modelSha256,threads,contextSize,threshold}=config
  check(Number.isInteger(threads)&&threads>0&&threads<=32&&Number.isInteger(contextSize)&&
    contextSize>=512&&contextSize<=32768&&threshold>0&&threshold<=1,'invalid_model')
  const verify=async(signal?:AbortSignal)=>{
    await verifyFile(executable,executableSha256,signal)
    await verifyFile(modelPath,modelSha256,signal)
  }
  await verify()
  const prefixes=['search_query: ','search_document: ']
  const dimension=768
  const id=hash(['llama-embedding/mean/l2/3',executableSha256,modelSha256,threads,contextSize,threshold,dimension,prefixes])
  return {id,contextSize,threshold,dimension,async encode(raw,signal,firstIsQuery=true){
    const inputs=raw.map((s,i)=>{
      check(!/^\s*search_(query|document)\s*:/i.test(s),'duplicate_prefix')
      return prefixes[firstIsQuery&&i===0?0:1]+s
    })
    check(inputs.every(s=>Buffer.byteLength(s)+8<=contextSize),'context_limit')
    await verify(signal)
    const dir=await mkdtemp(join(tmpdir(),'vectors-'))
    const secret=randomBytes(32).toString('hex')
    try{
      const file=join(dir,'key')
      await writeFile(file,secret+'\n',{mode:0o600,flag:'wx'})
      signal.throwIfAborted()
      const child=spawn(executable,['--offline','--host','127.0.0.1','--port','0','--api-key-file',file,
        '--embedding','--pooling','mean','--embd-normalize','2','-m',modelPath,'--no-warmup','-c',String(contextSize),'-t',String(threads),'-np','1'],{
        cwd:dir,env:{HOME:dir,USERPROFILE:dir,TEMP:dir,TMP:dir,...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{})},
        windowsHide:true,stdio:['ignore','pipe','pipe']})
      const kill=()=>{child.kill('SIGKILL')}
      const closed=once(child,'close').catch(()=>{})
      signal.addEventListener('abort',kill,{once:true})
      try{
        const port=await new Promise<number>((resolve,reject)=>{
          let log=''
          const fail=()=>reject(new BundleError('embedding_unavailable'))
          child.once('error',fail)
          child.once('close',fail)
          const parse=(chunk:Buffer)=>{
            log+=chunk.toString()
            if(log.length>262144)return fail()
            const m=/listening (?:at|on) http:\/\/(?:localhost|127\.0\.0\.1):(\d+)\s/.exec(log)
            if(m)resolve(Number(m[1]))
          }
          child.stdout.on('data',parse)
          child.stderr.on('data',parse)
        })
        const post=(path:string,data:object)=>new Promise<any>((resolve,reject)=>{
          const fail=()=>reject(new BundleError('embedding_error'))
          const req=request({hostname:'127.0.0.1',port,method:'POST',path,agent:false,
            signal,headers:{authorization:'Bearer '+secret,'content-type':'application/json'}},res=>{
            let body=''
            res.on('error',fail)
            res.on('data',b=>{body+=b;if(body.length>4194304)res.destroy(new Error())})
            res.once('end',()=>{
              if(res.statusCode!==200)return fail()
              try{resolve(JSON.parse(body))}catch{fail()}
            })
          })
          req.once('error',fail)
          req.end(JSON.stringify(data))
        })
        // Submit token IDs. No chat template or second string preprocessor can prefix the batch.
        const tokenIds:number[][]=[]
        for(const content of inputs){
          const {tokens}=await post('/tokenize',{content,add_special:true,parse_special:false})
          check(Array.isArray(tokens)&&tokens.length>0&&tokens.length<=contextSize&&tokens.every(Number.isInteger),'embedding_error')
          tokenIds.push(tokens)
        }
        const response=await post('/v1/embeddings',{input:tokenIds,encoding_format:'float'})
        const count=tokenIds.reduce((n,t)=>n+t.length,0)
        check(response.usage?.prompt_tokens===count,'embedding_token_mismatch')
        check(Array.isArray(response.data)&&response.data.length===inputs.length &&
          response.data.every((x:any,i:number)=>x.index===i && Array.isArray(x.embedding)),'embedding_error')
        return {vectors:response.data.map((x:any)=>x.embedding),tokens:count,
          preprocessing:{prefixes,input:hash(inputs),ids:tokenIds.map(t=>hash(t)),lengths:tokenIds.map(t=>t.length),pooling:'mean',normalization:'l2'}}
      }finally{signal.removeEventListener('abort',kill);kill();await closed}
    }finally{await rm(dir,{recursive:true,force:true})}
  }}
}

type BertConfig=Pick<Config,'executable'|'executableSha256'|'modelPath'|'modelSha256'|'threshold'> & {
  tokenizerPath:string,tokenizerSha256:string,configPath:string,configSha256:string,
  packages:string,packagesDigest:string
}
import {fileURLToPath} from 'node:url'
import {isAbsolute} from 'node:path'

export async function chineseEmbedding(c:BertConfig):Promise<Embedder>{
  const prefix='为这个句子生成表示以用于检索相关文章：'
  const {threshold}=c,dimension=512,contextSize=512
  check(isAbsolute(c.packages)&&/^[a-f0-9]{64}$/.test(c.packagesDigest)&&threshold>0&&threshold<=1,'invalid_model')
  const verify=async(signal?:AbortSignal)=>{
    await verifyFile(c.executable,c.executableSha256,signal)
    await verifyFile(c.modelPath,c.modelSha256,signal)
    await verifyFile(c.tokenizerPath,c.tokenizerSha256,signal)
    await verifyFile(c.configPath,c.configSha256,signal)
  }
  await verify()
  const id=hash(['bert/cls/l2/1',prefix,dimension,threshold,c.executableSha256,c.modelSha256,c.tokenizerSha256,c.configSha256,c.packagesDigest])
  return {id,threshold,dimension,contextSize,async encode(raw,signal,firstIsQuery=true){
    await verify(signal)
    check(!raw.some(s=>s.trimStart().startsWith(prefix)),'duplicate_prefix')
    const inputs=raw.map((s,i)=>firstIsQuery&&i===0?prefix+s:s)
    const dir=await mkdtemp(join(tmpdir(),'vectors-'))
    try{
      signal.throwIfAborted()
      const result=await new Promise<any>((resolve,reject)=>{
        const child=spawn(c.executable,['-I','-B',fileURLToPath(new URL('bert.py',import.meta.url)),
          c.packages,c.tokenizerPath,c.configPath,c.modelPath],{windowsHide:true,cwd:dir,signal,killSignal:'SIGKILL',
          stdio:['pipe','pipe','ignore'],env:{HOME:dir,USERPROFILE:dir,TMP:dir,TEMP:dir,
            HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1',HF_HUB_DISABLE_TELEMETRY:'1',
            ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot}:{})}})
        const fail=()=>reject(new BundleError('embedding_error'))
        let output=''
        child.once('error',fail)
        child.stdin.once('error',fail)
        child.stdout.on('data',b=>{output+=b;if(output.length>4194304)child.kill('SIGKILL')})
        child.once('close',code=>{
          if(code!==0)return fail()
          try{resolve(JSON.parse(output))}catch{fail()}
        })
        child.stdin.end(JSON.stringify(inputs))
      })
      const {lengths,vectors,ids}=result
      check(lengths.length===inputs.length&&lengths.every((n:number)=>Number.isInteger(n)&&n>0&&n<=contextSize),'usage_violation')
      return {vectors,tokens:lengths.reduce((a:number,b:number)=>a+b,0),
        preprocessing:{input:hash(inputs),prefixes:[prefix,''],lengths,ids,pooling:'cls',normalization:'l2'}}
    }finally{await rm(dir,{recursive:true,force:true})}
  }}
}

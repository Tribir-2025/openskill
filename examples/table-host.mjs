// A small offline host for controlled Chinese instructions, not a language model.
// Accept only a complete command. Neither the document nor the table can supply a command.
import {stdin,stdout} from 'node:process'

function transform({instruction,material}){
  const command=instruction.startsWith('---\n')?
    instruction.match(/^## 步骤\n([\s\S]*?)\n## /m)?.[1].trim():instruction.trim()
  if(!command)return
  const body=typeof material.document==='string'?material.document:material.document.text
  const lines=body.trim().split(/[\n、]+/u).map(s=>s.trim())
  const {keys,rows}=material.snapshot
  const replace=command.match(/^将正文中的「([^」]+)」替换为「([^」]*)」。?$/u)
  if(replace){
    const [,from,to]=replace
    const parts=body.split(from)
    if((parts.length-1)*to.length+body.length>65536)return
    return parts.join(to)
  }
  const distinct=command.match(/^统计正文中每个项目的出现次数，按首次出现顺序逐行输出。?$/u)
  if(distinct){
    const counts=new Map()
    for(const line of lines)counts.set(line,(counts.get(line)??0)+1)
    return [...counts].map(([line,count])=>line+' '+count).join('\n')
  }
  const select=command.match(/^(?:请)?按(?:照)?(文档原文顺序|文档顺序|([\p{L}\p{N}_]+?)(升序|降序|顺序))列出(?:所有|[一二三四五六七八九十0-9]+个)?([\p{L}\p{N}_]+)，逐行输出(?:，不添加解释)?。?$/u)
  if(!select || keys.length!==1)return
  const [, ,order,direction,field]=select
  const index=new Map(rows.map(row=>[String(row[keys[0]]),row]))
  const available=lines.map(line=>index.get(line))
  if(available.length>2048 || !available.every(row=>row && Object.hasOwn(row,field) && (!order || Object.hasOwn(row,order))))return
  if(order){
    const sign=direction==='降序'?-1:1
    available.sort((a,b)=>a[order]<b[order]?-sign:a[order]>b[order]?sign:0)
  }
  return available.map(row=>row[field]).join('\n')
}

if(!process.permission || process.permission.has('net') || process.permission.has('child') ||
    process.permission.has('fs.write'))throw Error('Missing host restrictions')
let message=''
stdin.setEncoding('utf8')
for await(const chunk of stdin)message+=chunk
const text=transform(JSON.parse(message))
stdout.write(JSON.stringify(text?{text}:{unsupported:true}))

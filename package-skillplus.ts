import {execFileSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {readFileSync,renameSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'

const root=import.meta.dirname
const source='.agents/skills/skillplus'
const files=[
  'LICENSE','config.json','SKILL.md','references/host.md','references/share.md',
  'scripts/account.ts','scripts/assist.ts','scripts/bundles.ts','scripts/host_v1.py','scripts/privacy.ts','scripts/share.ts','scripts/skillplus.ts'
]
const git=(...args:string[])=>execFileSync('git',args,{cwd:root,env:{...process.env,TZ:'UTC'}})
const args=process.argv.slice(2)
if(args.length>1 || (args.length===1 && !['--release','--check'].includes(args[0]))){
  throw new Error('用法为 node package-skillplus.ts [--release|--check]')
}
const commit=git('rev-parse','--verify','HEAD^{commit}').toString().trim()
function verifyHead(){
  if(git('status','--porcelain','--untracked-files=all','--',source).length ||
     git('rev-parse','HEAD').toString().trim()!==commit){
    throw new Error('技能目录存在未提交的修改或版本已变化，请核对后重新打包')
  }
  if(args[0]==='--release'){
    const main=git('ls-remote','--exit-code','https://github.com/Tribir-2025/openskill.git','refs/heads/main')
    if(main.toString().trim()!==commit+'\trefs/heads/main') throw new Error('正式发布须使用最新 main 提交')
  }
}

verifyHead()
const tree=commit+':'+source
const entries=git('ls-tree','-rz',tree).toString().split('\0').filter(Boolean)
if(entries.length!==files.length || entries.some(line=>{
  const [info,name]=line.split('\t')
  return !/^100644 blob [0-9a-f]+$/.test(info) || !files.includes(name)
})) throw new Error('技能文件不完整或包含未经核对的文件，请检查发布清单')
const manifest=git('show',tree+'/SKILL.md').toString()
if(!/^---\nname: skillplus\ndescription: [^\n]+\n/.test(manifest)) throw new Error('请核对 SKILL.md 的技能名称和描述')

// 固定时间、路径、文件模式与内容来源，避免本机换行和工作区文件混入。
const archive=git('-c','core.autocrlf=false','archive','--format=zip','--prefix=skillplus/',
  '--mtime=2000-01-01T00:00:00Z','-0',tree,...files)
const sha256=createHash('sha256').update(archive).digest('hex')
verifyHead()
if(args.length && (!git('show','HEAD:skillplus.zip').equals(archive) ||
    git('show','HEAD:skillplus.zip.sha256').toString()!==sha256+'  skillplus.zip\n')){
  throw new Error('提交中的发布包与技能文件不一致，请重新打包提交')
}
if(args.length){
  if(!readFileSync(join(root,'skillplus.zip')).equals(archive) ||
     readFileSync(join(root,'skillplus.zip.sha256'),'utf8')!==sha256+'  skillplus.zip\n')
    throw Error('工作目录的 ZIP 或摘要与当前技能不一致')
  // ZIP 与源码逐字节一致后，再用同版客户端调用已注册的服务处理器。
  execFileSync(process.execPath,['--test','test/skillplus-contract.test.ts','test/catalog.test.ts',
    'test/binding.test.ts','test/assist.test.ts','test/bundles.test.ts','test/text-context.test.ts','test/context-operations.test.ts',
    'test/delegated-authoring.test.ts','test/delegated-cli.test.ts',
    'test/managed-archive.test.ts','test/archive-client.test.ts','test/choice-provenance.test.ts','test/share.test.ts'],{cwd:root,stdio:'inherit'})
  verifyHead()
  console.log('SkillPlus 契约与发布包核对通过',commit,sha256)
  process.exit(0)
}
const output=join(root,'skillplus.zip')
const temp=output+'.'+randomUUID()+'.tmp'
writeFileSync(temp,archive,{flag:'wx'})
renameSync(temp,output)
writeFileSync(temp,sha256+'  skillplus.zip\n',{flag:'wx'})
renameSync(temp,output+'.sha256')
console.log(JSON.stringify({commit,output,sha256,files:files.length,release:args.length===1}))

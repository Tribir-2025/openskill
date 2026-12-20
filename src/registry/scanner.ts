import {randomUUID} from 'node:crypto'
import {createConnection} from 'node:net'
import {digest,requireThat,transaction,type Pool} from '../db.ts'
import {inspect,INITIAL_POLICY,licenseDeclaration} from './checks.ts'

type Finding={status:'clean'|'infected',engine:string}
type Scanner=(bytes:Buffer)=>Promise<Finding>
const policy='openskill-text-1'
const retry=60_000
const datasetPolicy=INITIAL_POLICY.filter(entry=>entry.checker!==licenseDeclaration)

// 仅允许受控本机套接字。按字节发送单文件内容，不让守护进程按用户路径读文件。
async function command(path:string,bytes?:Buffer):Promise<string> {
  requireThat((path.startsWith('/') || (process.platform==='win32' && path.startsWith('\\\\.\\pipe\\'))) && !path.includes('\0'),'请配置本机 ClamAV 套接字')
  return new Promise((resolve,reject)=>{
    const socket=createConnection({path})
    const timer=setTimeout(()=>socket.destroy(Error('扫描超时')),6000)
    let reply=''
    socket.on('error',reject)
    socket.on('close',()=>{
      clearTimeout(timer)
      if(!reply.endsWith('\0'))reject(Error('扫描中断'))
    })
    socket.on('data',chunk=>{
      reply+=chunk.toString('utf8')
      if(reply.length>2048){socket.destroy(Error('扫描响应超过限制'));return}
      if(reply.includes('\0')){
        socket.destroy()
        if(reply.indexOf('\0')!==reply.length-1)reject(Error('扫描响应错误'))
        else resolve(reply.slice(0,-1))
      }
    })
    socket.once('connect',()=>{
      if(!bytes){socket.write('zVERSION\0');return}
      const size=Buffer.alloc(4)
      size.writeUInt32BE(bytes.length)
      socket.write(Buffer.concat([Buffer.from('zINSTREAM\0'),size,bytes,Buffer.alloc(4)]))
    })
  })
}

export function clamav(socket:string,clock=Date.now):Scanner {
  return async bytes=>{
    const version=await command(socket)
    const info=/^(ClamAV [\w.+-]+\/[1-9]\d*)\/(.+)$/.exec(version)
    const age=info?clock()-Date.parse(info[2]+' UTC'):NaN
    requireThat(info && age>=-300_000 && age<=72*3600_000,'请更新病毒特征库并核对 UTC 时钟')
    const reply=await command(socket,bytes)
    const found=/^stream: .+ FOUND$/.test(reply)
    requireThat(reply==='stream: OK'||found,'请检查病毒扫描服务')
    return {status:found?'infected':'clean',engine:info[1]}
  }
}

export function report(row:Record<string,unknown>) {
  const source=row.source_digest===undefined ? row.manifest_digest : ['dataset',row.source_digest]
  return digest([policy,row.id,source,digest(row.archive),row.engine,Number(row.scanned_at),row.scan])
}

// 一次只认领一件，进程退出后租约到期可重试。扫描时不持有数据库连接。
export async function scanOne(pool:Pool,scanner:Scanner,clock=Date.now) {
  const lease=randomUUID()
  const job=await transaction(pool,async db=>{
    const due="scan IN ('pending','checking','error') AND next_scan<=$1"
    const now=clock()
    const {rows:[next]}=await db.query(`SELECT id,next_scan,'skill' AS kind FROM private_skill WHERE ${due}
      UNION ALL SELECT id,next_scan,'dataset' AS kind FROM private_dataset WHERE ${due}
      ORDER BY next_scan,id LIMIT 1`,[now])
    if(!next)return
    const table=next.kind==='dataset'?'private_dataset':'private_skill'
    const {rows:[row]}=await db.query(`UPDATE ${table} SET scan='checking',lease=$2,next_scan=$3
      WHERE id=$4 AND ${due} RETURNING *`,[now,lease,now+retry,String(next.id)])
    if(row)return {table,row}
  })
  if(!job)return false
  const {row,table}=job
  const id=String(row.id)
  let scan='error',engine=''
  try {
    const dataset=table==='private_dataset'
    const files=new Map<string,Buffer>()
    if(dataset){
      requireThat(digest(JSON.parse(String(row.archive)))===row.source_digest,'请重新核对数据原件')
      files.set('dataset.json',Buffer.from(String(row.archive)))
    } else {
      const manifest=JSON.parse(String(row.manifest))
      requireThat(digest(manifest)===row.manifest_digest && digest(row.archive)===manifest.package_digest,'请重新核对原件')
      files.set('SKILL.md',Buffer.from(String(row.archive)))
      files.set('manifest.json',Buffer.from(String(row.manifest)))
    }
    const result=await inspect({digest:String(dataset?row.source_digest:row.manifest_digest),
      files:[...files.keys()].map(path=>({path})),read:path=>files.get(path)!},dataset?datasetPolicy:INITIAL_POLICY,policy)
    const results=await Promise.all([...files.values()].map(file=>scanner(file)))
    if(results.every(r=>r && ['clean','infected'].includes(r.status) && typeof r.engine==='string' && r.engine.trim().length>0)){
      engine=results.map(r=>r.engine).join(';')
      if(results.some(r=>r.status==='infected') || result.decision==='block')scan='infected'
      else if(result.decision==='allow')scan='clean'
    }
  } catch { /* 不向日志返回原件、凭据或扫描服务错误内容。 */ }
  const at=clock()
  const proof=report({...row,engine,scanned_at:at,scan})
  await transaction(pool,db=>db.query(`UPDATE ${table} SET scan=$1,engine=$2,scanned_at=$3,scan_digest=$4,
    next_scan=$5,lease=NULL WHERE id=$6 AND lease=$7 AND next_scan>$3 AND scan='checking'`,
    [scan,engine,at,proof,at+retry,id,lease]))
  return true
}

export function scanWorker(pool:Pool,socket:string) {
  const scanner=clamav(socket)
  let stopped=false
  let timer:ReturnType<typeof setTimeout>
  async function run() {
    let busy=false
    try {busy=await scanOne(pool,scanner)} catch {console.error('扫描队列中断，将自动重试')}
    if(!stopped)timer=setTimeout(run,busy?50:3000)
  }
  timer=setTimeout(run,0)
  return ()=>{stopped=true;clearTimeout(timer)}
}

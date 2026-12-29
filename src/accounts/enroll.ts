// 仅供独立服务部署时登记已完成身份核验的主体。没有 HTTP 路由，也不向运行角色授予登记权限。
import {readFileSync} from 'node:fs'
import pg from 'pg'
import {digest,requireThat,transaction,type Pool} from '../db.ts'
import {identity} from './authorization.ts'
import {once} from '../operations/receipt.ts'
import {linkInTransaction} from '../rights/administration.ts'
import type {Owner} from './identity.ts'
import type {Trust} from './tickets.ts'
import {localSource,type FrozenSource} from './frozen.ts'
import {registerArchive,type ArchiveApproval} from './archive.ts'

type Principal={subject:string,id:string}
type Approval={issuer:string,confirmed:boolean,evidence_digest:string} & (
  {mode:'administrator-v1',admin:Principal,author?:never,owner?:never} |
  {mode:'author-v1',author:Principal,owner:Owner,admin?:never} |
  {mode?:undefined,admin:Principal,author:Principal,owner:Owner}
)

export function enroll(pool:Pool,issuer:string,approval:Approval):Promise<{linked:boolean,registered:boolean,receipt:string}>
export function enroll(pool:Pool,issuer:string,approval:ArchiveApproval,trust:Trust,snapshot?:FrozenSource):ReturnType<typeof registerArchive>
export async function enroll(pool:Pool,issuer:string,approval:Approval|ArchiveApproval,trust?:Trust,snapshot?:FrozenSource){
  if(approval.mode==='archive-v1'||approval.mode==='archive-receipts-v1'||approval.mode==='archive-frozen-v1')
    return registerArchive(pool,issuer,structuredClone(approval),trust,snapshot)
  const {mode,owner,admin,author,confirmed,evidence_digest}=structuredClone(approval)
  const valid=(p?:Principal)=>typeof p?.subject==='string' && !!p.subject.trim() &&
    p.subject===p.subject.trim() && !/[\x00-\x1f\x7f]/.test(p.subject) && p.subject.length<=512 &&
    identity(issuer,p.subject)===p.id
  const url=new URL(issuer)
  requireThat(confirmed===true && url.protocol==='https:' && !url.username && !url.password && !url.hash && !url.search &&
    issuer===approval.issuer && typeof evidence_digest==='string' && /^[a-f0-9]{64}$/.test(evidence_digest) &&
    (mode===undefined || mode==='administrator-v1' || mode==='author-v1') &&
    (mode==='author-v1' ? admin===undefined : valid(admin)) &&
    (mode==='administrator-v1' ? author===undefined && owner===undefined : valid(author) && owner) &&
    admin?.id!==author?.id,'请核对签发方、独立账号及审批记录')
  return transaction(pool,async db=>{
    if(author && owner) await linkInTransaction(db,owner,author.id,{confirmed,evidence_digest},true)
    const result={linked:!!author,registered:!!admin,receipt:digest({owner,admin:admin?.id,author:author?.id,evidence_digest})}
    if(!admin) return result
    await db.query('INSERT INTO authoring_admin(principal_id,active) VALUES ($1,1) ON CONFLICT DO NOTHING',[admin.id])
    const {rows:[entry]}=await db.query('SELECT active FROM authoring_admin WHERE principal_id=$1 FOR UPDATE',[admin.id])
    requireThat(entry?.active===1,'已撤销的管理员须重新审批，不能由初始化恢复')
    // 先核验当前状态再重放回执，避免撤权后仍返回成功。
    if(mode==='administrator-v1') return once(db,digest(['authoring_admin',admin.id]),mode,result.receipt,async()=>result)
    return result
  })
}

if(import.meta.main){
  const config=JSON.parse(readFileSync(new URL('../../application.json',import.meta.url),'utf8'))
  const {database,host,port}=config.postgres
  const socket=process.env.PGHOST
  const input=JSON.parse(readFileSync(0,'utf8'))
  requireThat(host==='127.0.0.1' && socket?.startsWith('/') && input.database===database &&
    input.port===port && (input.mode==='administrator-v1' || Object.hasOwn(config.trust.issuers,input.owner?.host)),'请核对本机数据库及受信应用')
  const pool=new pg.Pool({host:socket,database,port,max:1,connectionTimeoutMillis:3000,statement_timeout:8000})
  try{
    const original=input.mode==='archive-frozen-v1'?localSource():undefined
    console.log(JSON.stringify(await enroll(pool,config.accounts.issuer,input,config.trust,original)))
  }
  catch{console.error('登记未完成，请核对审批、账号关联及运行环境');process.exitCode=1}
  finally{await pool.end()}
}

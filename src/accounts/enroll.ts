// 仅供独立服务部署时登记已完成身份核验的主体。没有 HTTP 路由，也不向运行角色授予登记权限。
import {readFileSync} from 'node:fs'
import pg from 'pg'
import {digest,requireThat,transaction,type Pool} from '../db.ts'
import {identity} from './authorization.ts'
import {linkInTransaction} from '../rights/administration.ts'
import type {Owner} from './identity.ts'

type Principal={subject:string,id:string}
type Approval={
  issuer:string,admin:Principal,author:Principal,owner:Owner,
  confirmed:boolean,evidence_digest:string
}

export async function enroll(pool:Pool,issuer:string,approval:Approval){
  const {owner,admin,author,confirmed,evidence_digest}=structuredClone(approval)
  const valid=(p:Principal)=>typeof p?.subject==='string' && !!p.subject.trim() &&
    p.subject===p.subject.trim() && identity(issuer,p.subject)===p.id
  requireThat(confirmed===true && issuer.startsWith('https://') && issuer===approval.issuer &&
    valid(admin) && valid(author) && admin.id!==author.id,'请核对签发方、独立账号及审批记录')
  return transaction(pool,async db=>{
    await linkInTransaction(db,owner,author.id,{confirmed,evidence_digest},true)
    await db.query('INSERT INTO authoring_admin(principal_id,active) VALUES ($1,1) ON CONFLICT DO NOTHING',[admin.id])
    const {rows:[entry]}=await db.query('SELECT active FROM authoring_admin WHERE principal_id=$1 FOR SHARE',[admin.id])
    requireThat(entry?.active===1,'已撤销的管理员须重新审批，不能由初始化恢复')
    return {linked:true,registered:true,receipt:digest({owner,admin:admin.id,author:author.id,evidence_digest})}
  })
}

if(import.meta.main){
  const config=JSON.parse(readFileSync(new URL('../../application.json',import.meta.url),'utf8'))
  const {database,host,port}=config.postgres
  const socket=process.env.PGHOST
  const input=JSON.parse(readFileSync(0,'utf8'))
  requireThat(host==='127.0.0.1' && socket?.startsWith('/') && input.database===database &&
    input.port===port && Object.hasOwn(config.trust.issuers,input.owner.host),'请核对本机数据库及受信应用')
  const pool=new pg.Pool({host:socket,database,port,max:1,connectionTimeoutMillis:3000,statement_timeout:8000})
  try{console.log(JSON.stringify(await enroll(pool,config.accounts.issuer,input)))}
  catch{console.error('登记未完成，请核对审批、账号关联及运行环境');process.exitCode=1}
  finally{await pool.end()}
}

import pg from 'pg'

export type Database={host:string,port:number,user:string,database:string,tls:boolean,max:number}

export function openPool(config:Database,password:string|undefined) {
  if (!password?.trim()) throw Error('请提供数据库密码')
  const {host,port,user,database,max,tls}=config
  if (![host,user,database].every(s=>typeof s==='string' && s.trim()) ||
    !Number.isSafeInteger(port) || port<1 || port>65535 || !Number.isSafeInteger(max) || max<1)
    throw Error('请核对数据库连接配置')
  if (tls!==true && (tls!==false || !['127.0.0.1','::1'].includes(host)))
    throw Error('远程数据库必须启用 TLS')
  const pool=new pg.Pool({host,port,user,database,password,max,ssl:tls?{rejectUnauthorized:true}:false,
    application_name:'openskill',connectionTimeoutMillis:3000,idleTimeoutMillis:30000,
    statement_timeout:8000,lock_timeout:4000,idle_in_transaction_session_timeout:10000})
  // pg-pool 借出时移除了空闲监听，每个物理连接只注册一次活动期监听。
  pool.on('connect',client=>client.on('error',()=>console.error('数据库连接异常')))
  pool.on('error',()=>console.error('空闲数据库连接已断开'))
  return pool
}

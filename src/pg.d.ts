// 只声明本服务实际使用的 pg 接口，参数和事务结构沿用本仓已有连接合同。
declare module 'pg' {
  type Client=import('./db.ts').Connection & {
    on(name:'error',listener:(error:Error)=>void):void
  }
  class Pool {
    // 本机登记仅使用受信套接字，按进程身份和本机配置选择角色。
    constructor(options:{host:string,port:number,database:string,max:1,connectionTimeoutMillis:number,statement_timeout:number})
    constructor(options:{
      host:string,port:number,user:string,database:string,password:string,max:number,
      ssl:false|{rejectUnauthorized:true},application_name:string,connectionTimeoutMillis:number,
      idleTimeoutMillis:number,statement_timeout:number,lock_timeout:number,idle_in_transaction_session_timeout:number
    })
    connect():Promise<Client>
    on(event:'connect',listener:(client:Client)=>void):void
    on(event:'error',listener:(error:Error)=>void):void
    end():Promise<void>
  }
  const pg:{Pool:typeof Pool}
  export default pg
}

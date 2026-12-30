import {marketScope,marketPage,filterScript} from './market.ts'
import {readFileSync} from 'node:fs'
import fastify from 'fastify'
import {openPool,type Database} from './postgres.ts'
import type {NativeMerchant} from './commerce/offer.ts'
import {authentication,type Trust} from './accounts/tickets.ts'
import {GuestExpired} from './datasets/guest.ts'
import {AccountRequired} from './accounts/identity.ts'
import {transaction,type Pool,RequestError} from './db.ts'
import {routes,type Router} from './routes.ts'
import {contextHandler,type ReadHook} from './context/service.ts'
import type {TextHost} from './context/text.ts'
import {service} from './service.ts'
import {repositoryRoutes} from './accounts/repositories.ts'
import {workspaceRoutes} from './workspace.ts'
import {authorRoutes,sessionRoutes} from './accounts/authoring.ts'
import {dataLibraryRoutes} from './accounts/data-library.ts'
import {provider,signIn,type Accounts,type Settings} from './accounts/authorization.ts'
import {localModel} from './context/model.ts'
import {localEmbedding,chineseEmbedding} from './context/embedding.ts'
import {monitor,type Options} from './context/operations.ts'
import {clamav,scanWorker} from './registry/scanner.ts'

export {openPool}
export type Config={listen:{host:string,port:number},postgres:Database,trust:Trust,accounts:Settings,clamdSocket:string,
  settlement?:{enabled:boolean,native?:{enabled:boolean},wechat:NativeMerchant}}
type RuntimePool=Pool & {end?:()=>Promise<void>}

export function nativeMerchant(payments:Config['settlement'],trust:Trust){
  if(payments?.native?.enabled!==true)return
  if(payments.enabled!==true || !payments.wechat)throw Error('请核对微信支付回调及商户配置')
  return checkMerchant(payments.wechat,trust)
}

function checkMerchant(merchant:NativeMerchant,trust:Trust){
  if(!trust.confirmationKey || typeof merchant.merchantId!=='string' || !/^\d{1,32}$/.test(merchant.merchantId) ||
    typeof merchant.appId!=='string' || !/^[A-Za-z0-9_-]{1,32}$/.test(merchant.appId))
    throw Error('请配置本人确认公钥和微信支付商户信息')
  return {appId:merchant.appId,merchantId:merchant.merchantId}
}

export function buildApp(pool:RuntimePool,trust:Trust,clock=Date.now,https?:{key:string,cert:string},accounts?:Accounts,merchant?:NativeMerchant,readHook?:ReadHook,textHost?:TextHost,context?:Options) {
  if(merchant)checkMerchant(merchant,trust)
  const auth=authentication(trust,clock)
  const app=fastify({logger:false,bodyLimit:262144,requestTimeout:15000,connectionTimeout:30000,
    keepAliveTimeout:5000,forceCloseConnections:'idle',routerOptions:{maxParamLength:128},
    frameworkErrors(error,_,reply) {
      reply.raw.writeHead(error.code==='FST_ERR_MAX_PARAM_LENGTH'?414:400,{
        'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'
      })
      reply.raw.end(JSON.stringify({message:'请核对请求地址'}))
    },...(https?{https}:{})})
  app.addHook('onClose',async()=>{await pool.end?.()})
  if(context?.alert){
    const monitorState=monitor(context)
    let count=0,errors=0,probing=false
    app.addHook('onSend',async(request,reply,payload)=>{
      if(request.url==='/mcp'){
        count++
        if(reply.statusCode>=400 || typeof payload==='string' && /"isError":true/.test(payload))errors++
      }
      return payload
    })
    {
      const probe=setInterval(async()=>{
        if(probing){monitorState.ready(false);return}
        probing=true
        try{monitorState.ready((await app.inject({method:'GET',url:'/ready'})).statusCode===200)}
        catch{monitorState.ready(false)}
        finally{probing=false}
      },5000)
      const report=setInterval(()=>{monitorState.minute(count,errors);count=0;errors=0},60000)
      app.addHook('preClose',async()=>{clearInterval(probe);clearInterval(report)})
    }
  }
  app.addHook('onRequest',async(request,reply)=>{
    // Keep the transport alive long enough to deliver a terminal 30 s lease result.
    if(request.url==='/mcp')request.raw.socket?.setTimeout?.(35000)
    reply.header('Cache-Control','no-store')
    if ((request.raw.headersDistinct?.authorization?.length??0)>1)
      throw new RequestError('请只提交一张访问票据',401)
    const auth=request.headers.authorization
    if(request.routeOptions.url==='/v1/trials/inspect' || request.routeOptions.url==='/v1/trials/read')return
    if((!auth || /^Guest /i.test(auth)) && (request.routeOptions.url?.startsWith('/v1/')||request.routeOptions.url?.startsWith('/v2/')) &&
      (request.method==='POST' || /^\/v1\/(?:me|admin|bindings)\//.test(request.routeOptions.url)))
      throw new RequestError(signIn,auth?403:401)
  })
  const account=accounts?.config
  const loginUrl=account ? account.audience+'/login':undefined
  function instructions(reason:string,path='') {
    if(!loginUrl)return reason+' 本站尚未开放注册或登录，请联系管理员开通。游客仍可免费查找、下载和安装公开技能。'
    const start=reason+' 登录网址 '+loginUrl+' 。新用户可从受信应用入口授权登录，无需重复注册，也可在本站注册。已有账号请先登录原账号，在账号页关联其他登录方式。'
    const end='请勿在对话中发送验证码、密码或令牌。'
    if(path.startsWith('/v1/admin/owners/') || path.startsWith('/v1/admin/archives/'))
      return start+'请用有代办权限的账号在 SkillPlus 完成多因素验证。'+end
    if(path.startsWith('/v1/admin/'))
      return start+'仅管理员可审核。请返回审核端，用管理员账号完成多因素验证。'+end
    if(path.startsWith('/v1/trials/'))
      return start+'返回原应用重新取得授权。如需购买，请核对数据库和价格后由本人确认。'+end
    if(path.startsWith('/v1/database-offers/'))
      return start+'返回原应用，重新打开报价，核对数据库和费用后由本人确认。'+end
    if(!path.startsWith('/v1/me/') && path!=='/v1/account')
      return start+'返回原应用或 Agent，登录原账号并完成本次授权，再由原应用重新取得访问凭证后重试。'+end
    const action=path.startsWith('/v1/me/dataset')?'登录 OpenSkill 并授权数据库':'登录 OpenSkill'
    return start+'返回 Agent，发送“'+action+'”，在浏览器核对设备码和授权范围，选择本次个人会话后重试。'+end
  }
  const expiredGuide=instructions(new GuestExpired().message,'/v1/trials/read')
  const accountGuide=loginUrl ? instructions('请联系管理员确认当前应用账号与 OpenSkill 的关联。') :
    '本站尚未开放 OpenSkill 注册或登录，请联系管理员开通。登录后请返回原应用，确认当前账号并完成授权后重试。请勿在对话中发送验证码、密码或令牌。'
  app.get('/login',async(_,reply)=>{
    if(!account)return reply.code(503).send({message:'此服务尚未配置账号入口，请联系管理员开通注册和登录。'})
    return reply.header('Referrer-Policy','no-referrer').redirect(account.issuer+'/account/')
  })
  app.get('/v1/account/login',async(_,reply)=>{
    if(!account)return reply.code(503).send({message:'请联系管理员配置 OpenSkill 登录服务。'})
    return {login_url:loginUrl,issuer:account.issuer,client_id:account.agentClients[0]}
  })
  app.setNotFoundHandler(async(_,reply)=>reply.code(404).send({message:'请核对请求地址'}))
  app.setErrorHandler((error:Error & {statusCode?:number},request,reply)=>{
    if (error instanceof GuestExpired)
      return reply.code(403).send({code:error.code,message:expiredGuide,login_url:loginUrl})
    if (error instanceof AccountRequired)
      return reply.code(error.statusCode).send({code:error.code,message:accountGuide,login_url:loginUrl})
    if (error instanceof RequestError) {
      if(error.message===signIn || error.message.includes('请注册或登录 OpenSkill'))
        return reply.code(error.statusCode).send({
          message:instructions(error.message,request.routeOptions.url),
          login_url:loginUrl
        })
      return reply.code(error.statusCode).send({message:error.message})
    }
    const status=error.statusCode??0
    if ([400,413,415].includes(status)) return reply.code(status).send({message:'请核对请求格式及内容大小'})
    return reply.code(503).send({message:'暂未取得结果，请稍后用原操作号重试'})
  })
  app.get('/health',async()=>({ok:true}))
  app.get('/ready',async()=>{
    // 仅解析表列和权限，不读取业务数据。目录、授权、交付、订单和异步任务均须就绪。
    await transaction(pool,async db=>{
      await db.query(`SELECT p.approved_digest,b.frozen,t.expires_at,g.deadline,f.scopes,c.position
      FROM publication p,binding b,database_trial t,guest_execution g,frozen_grant f,resource_cursor c
      WHERE FALSE UNION ALL SELECT dataset_grant.channel,guest_task.owner_digest,NULL,NULL,guest_task.delivery_host,NULL
      FROM principal_link,dataset_grant,skill_version,operation_receipt,guest_task,guest_credential
      WHERE FALSE UNION ALL SELECT NULL,NULL,NULL,NULL,NULL,NULL
      FROM pricing,database_entitlement,database_query,delivery,offer,database_order
      WHERE FALSE UNION ALL SELECT NULL,NULL,NULL,NULL,question_json,NULL
      FROM hosted_dataset,dataset_record,dataset_scope WHERE FALSE
      UNION ALL SELECT scan_digest,review_digest,NULL,NULL,review_admin.principal_id,NULL
      FROM private_skill,publication_review,review_admin,verified_publisher WHERE FALSE
      UNION ALL SELECT scan_digest,review_digest,NULL,NULL,dataset_publisher.author,NULL
      FROM private_dataset,dataset_review,dataset_publisher WHERE FALSE
      UNION ALL SELECT NULL,NULL,NULL,NULL,NULL,NULL FROM repository_profile,repository_gate,
      repository_member,repository_reader,repository_window WHERE FALSE`)
      for(const table of ['context_object','context_policy','context_plan','context_lease','context_event','context_guard','context_meter','context_inspection','context_projection'])
        await db.query(`EXPLAIN INSERT INTO ${table} SELECT * FROM ${table} WHERE FALSE`)
      await db.query('EXPLAIN UPDATE context_policy SET permissions=permissions,state=state WHERE FALSE')
      await db.query(`EXPLAIN INSERT INTO dataset_head(owner_id,database_id,private_id)
        SELECT owner_id,database_id,private_id FROM dataset_head WHERE FALSE
        ON CONFLICT(owner_id,database_id) DO UPDATE SET private_id=excluded.private_id`)
      await db.query('EXPLAIN SELECT principal_id FROM authoring_admin WHERE active=1 FOR SHARE')
      await db.query('EXPLAIN SELECT grant_id,historical_owner,database_id,owner_id,approval FROM dataset_archive_grant WHERE active=1 FOR SHARE')
      await db.query('EXPLAIN INSERT INTO delegated_action SELECT * FROM delegated_action WHERE FALSE AND archive_grant IS NULL')
      await db.query('EXPLAIN INSERT INTO dataset_append_part SELECT * FROM dataset_append_part WHERE FALSE')
      await db.query('EXPLAIN DELETE FROM dataset_append_part WHERE FALSE')
      await db.query('EXPLAIN INSERT INTO dataset_append_receipt SELECT * FROM dataset_append_receipt WHERE FALSE')
      // 核对上传、领取和结果回写。扫描领取返回整行，因此也要检查所有列的读权。
      for(const [table,columns] of [
        ['private_skill','id,owner_id,skill_id,version,manifest,manifest_digest,archive,client,scan,next_scan'],
        ['private_dataset','id,owner_id,database_id,data_version,source_digest,archive,scan,next_scan'],
      ]){
        await db.query(`EXPLAIN INSERT INTO ${table}(${columns}) SELECT ${columns} FROM ${table} WHERE FALSE
          ON CONFLICT(id) DO UPDATE SET scan=excluded.scan,lease=excluded.lease,next_scan=excluded.next_scan,
          engine=excluded.engine,scanned_at=excluded.scanned_at,scan_digest=excluded.scan_digest RETURNING *`)
      }
      // 旧库可能已补列但未同步接口授权。空集核对领取凭证所需的读与行锁权限。
      await db.query(`SELECT l.host,l.subject,l.owner_version,l.principal_id,l.active,
        p.channel,p.app,p.purpose,p.skill_id,p.version,p.approved_digest,v.*,t.*,
        x.task_id,x.manifest_digest,x.deadline,x.attempt_digest,x.expires_at,
        x.receipt_digest,x.artifact_digest,x.source_digest,x.completed_at
        FROM principal_link l,publication p,skill_version v,guest_task t,guest_execution x
        WHERE FALSE FOR SHARE`)
      // EXPLAIN 只规划，不执行写入。另以空集限定受理、同号重放、取消和续领的列范围。
      await db.query(`EXPLAIN INSERT INTO guest_task
        (task_id,session_digest,operation,request_digest,skill_id,version,capability,input_ref,state,owner_digest,delivery_host)
        SELECT task_id,session_digest,operation,request_digest,skill_id,version,capability,input_ref,state,owner_digest,delivery_host
        FROM guest_task WHERE FALSE ON CONFLICT(session_digest,operation)
        DO UPDATE SET operation=excluded.operation,state=excluded.state`)
      await db.query(`EXPLAIN INSERT INTO guest_execution(task_id,manifest_digest,accepted_at,deadline)
        SELECT task_id,manifest_digest,accepted_at,deadline FROM guest_execution WHERE FALSE`)
      await db.query('EXPLAIN INSERT INTO guest_credential SELECT * FROM guest_credential WHERE FALSE')
      await db.query('EXPLAIN DELETE FROM guest_credential WHERE FALSE')
      // 目录读通后还要确认试用计时、交付、计次及报价权限。仅解析空集，不执行写入。
      await db.query(`SELECT p.skill_id,p.database_id,p.publisher,p.revision,p.amount,p.currency,p.units,
        p.duration_ms,p.author_amount,e.*,e.source_id,e.scope_id,e.state,e.expires_at,e.remaining,
        q.query_id,q.scope_id,q.binding_id,q.operation,q.query_digest,o.*,t.*,d.*
        FROM pricing p,database_entitlement e,database_query q,offer o,database_trial t,delivery d
        WHERE FALSE FOR SHARE`)
      await db.query(`EXPLAIN INSERT INTO database_trial(scope_id,principal_id,skill_id,database_id)
        SELECT scope_id,principal_id,skill_id,database_id FROM database_trial WHERE FALSE
        ON CONFLICT(scope_id) DO UPDATE SET first_delivery=excluded.first_delivery,
          started_at=excluded.started_at,expires_at=excluded.expires_at`)
      await db.query(`EXPLAIN INSERT INTO database_query(query_id,scope_id,binding_id,operation,query_digest)
        SELECT query_id,scope_id,binding_id,operation,query_digest FROM database_query WHERE FALSE`)
      await db.query(`EXPLAIN INSERT INTO delivery(delivery_id,scope_id,query_id,page,fragment_digest,sent_at,deadline,source_id,reserved)
        SELECT delivery_id,scope_id,query_id,page,fragment_digest,sent_at,deadline,source_id,reserved FROM delivery WHERE FALSE
        ON CONFLICT(delivery_id) DO UPDATE SET closed_at=excluded.closed_at,deadline=excluded.deadline,
          reserved=excluded.reserved,source_id=excluded.source_id,obtained_at=excluded.obtained_at,consumed=excluded.consumed`)
      await db.query('EXPLAIN UPDATE database_entitlement SET remaining=remaining WHERE FALSE')
      await db.query(`EXPLAIN INSERT INTO resource_usage_v1(delivery_id,actor_hash,database_hash,source_digest,uid_hash,bytes,obtained)
        VALUES ('','','','','',1,0) ON CONFLICT DO NOTHING`)
      await db.query(`EXPLAIN INSERT INTO resource_cursor(cursor_id,query_key,position)
        SELECT cursor_id,query_key,position FROM resource_cursor WHERE FALSE
        ON CONFLICT(query_key,position) DO UPDATE SET position=excluded.position`)
      await db.query(`EXPLAIN INSERT INTO offer(intent,scope_id,plan,expires_at)
        SELECT intent,scope_id,plan,expires_at FROM offer WHERE FALSE`)
      if(merchant)await db.query(`EXPLAIN INSERT INTO native_charge(order_id,merchant_id,app_id,expires_at,next_attempt)
        SELECT order_id,merchant_id,app_id,expires_at,0 FROM native_charge WHERE FALSE RETURNING state,code_url`)
      await db.query(`EXPLAIN INSERT INTO database_order(order_id,intent,scope_id,state)
        SELECT order_id,intent,scope_id,state FROM database_order WHERE FALSE
        ON CONFLICT(order_id) DO UPDATE SET state=excluded.state`)
    })
    return {ok:true}
  })
  const api=service(pool,clock,undefined,merchant)
  app.get('/market.js',async(_,reply)=>reply.type('text/javascript; charset=utf-8').send(filterScript))
  app.get('/guide',async(_,reply)=>reply.redirect('/#guide'))
  app.get('/',async(request,reply)=>{
    const {cursor}=request.query as {cursor?:string}
    reply.type('text/html; charset=utf-8').header('Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'")
    try {
      const page=await api.catalog({...marketScope,cursor})
      return marketPage(page,!!cursor,!!account)
    } catch(error) {
      const invalid=error instanceof RequestError && error.statusCode===400
      return reply.code(invalid?400:503).send(marketPage(null,false,!!account,invalid))
    }
  })
  routes(app as unknown as Router,api,auth,instructions(signIn),accountGuide,expiredGuide,
    contextHandler(pool,accounts,clock,readHook,textHost,context))
  repositoryRoutes(app as unknown as Router,pool,accounts,clock)
  workspaceRoutes(app as unknown as Router,pool,auth,clock)
  sessionRoutes(app as unknown as Router,pool,auth,clock)
  authorRoutes(app as unknown as Router,pool,accounts,clock,context)
  // 保留整卷题号、材料和独立详解。大请求只允许题库保存和逐条审核决定。
  app.addHook('onRoute',route=>{
    if(route.method==='POST' && ['/v1/me/datasets','/v1/admin/owners/:owner/datasets'].includes(route.url))route.bodyLimit=2*1024*1024
    if(route.method==='POST' && route.url==='/v1/admin/dataset-reviews/:id/decision')route.bodyLimit=32*1024*1024
  })
  dataLibraryRoutes(app as unknown as Router,pool,accounts,clock,trust,context)
  return app
}

async function start() {
  const config:Config=JSON.parse(readFileSync(new URL('../application.json',import.meta.url),'utf8'))
  const {host,port}=config.listen
  if (!['127.0.0.1','::1'].includes(host) || !Number.isSafeInteger(port) || port<1 || port>65535)
    throw Error('请使用回环地址并通过本机 HTTPS 网关提供服务')
  const pool=openPool(config.postgres,process.env.OPENSKILL_DB_PASSWORD)
  try {
    const accounts=config.accounts.issuer ? provider(config.accounts,process.env.OPENSKILL_INTROSPECTION_SECRET):undefined
    const merchant=nativeMerchant(config.settlement,config.trust)
    const file=process.env.OPENSKILL_CONTEXT_CONFIG
    const local=file?JSON.parse(readFileSync(file,'utf8')):{}
    const host=local.model?await localModel(local.model):undefined
    const embedder=local.embedding?await (local.embedding.encoder==='bert'?
      chineseEmbedding(local.embedding):localEmbedding(local.embedding)):undefined
    const app=buildApp(pool,config.trust,Date.now,undefined,accounts,merchant,undefined,host,{
      tenants:local.tenants,limits:local.limits,scanner:clamav(config.clamdSocket),embedder,
      alert:event=>console.error(JSON.stringify(event))
    })
    const stop=scanWorker(pool,config.clamdSocket)
    app.addHook('preClose',async()=>{stop()})
    try {await app.listen({host,port})} catch (error) {stop();throw error}
    let closing=false
    const close=async()=>{
      if (closing) return
      closing=true
      try {await app.close()} catch {process.exitCode=1}
    }
    process.once('SIGINT',close)
    process.once('SIGTERM',close)
  } catch (error) {
    await pool.end()
    throw error
  }
}

if (import.meta.main) start().catch(()=>{
  console.error('OpenSkill 启动失败，请核对监听地址、数据库密码与验签公钥')
  process.exitCode=1
})

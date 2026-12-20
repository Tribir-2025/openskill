import {createPrivateKey,createPublicKey,randomBytes,sign} from 'node:crypto'
import {digest,requireThat} from '../db.ts'
import {paymentFact,wechatVerifier,type Merchant,type SignedNotice} from './wechat.ts'

export type NativeSettings={serial:string,publicKeyId:string,notifyUrl:string}
export type QueryResult={state:'paid',notice:SignedNotice}|{state:'closed'|'waiting'|'review'}
export type NativePort={
  create(order:string,amount:number,expires:number):Promise<string>
  query(order:string):Promise<QueryResult>
}

function code(order:string){
  requireThat(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(order),'请核对原始数据库订单')
  return order.replaceAll('-','')
}

export function validLink(value:unknown):value is string {
  return typeof value==='string' && value.length<=512 &&
    /^weixin:\/\/(?:wxpay|pay\.weixin\.qq\.com)\/bizpayurl(?:\/up)?\?pr=[A-Za-z0-9._~%+-]+(?:&[A-Za-z0-9_]+=[A-Za-z0-9._~%+-]+)*$/.test(value)
}

async function readBytes(response:Response){
  const reader=response.body?.getReader()
  requireThat(reader,'请核对微信支付响应')
  const chunks:Buffer[]=[]
  let size=0
  try {
    while(true){
      const {done,value}=await reader.read()
      if(done)break
      size+=value.byteLength
      requireThat(size<=256*1024,'请核对微信支付响应大小')
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
  } finally {await reader.cancel().catch(()=>{})}
}

// 只从结算进程调用。商户私钥签请求，微信支付公钥验原始响应。网络异常交由原单查账处理。
export function wechatNative(merchant:Merchant,settings:NativeSettings,secret:string|undefined,
    clock=Date.now,send:typeof fetch=fetch):NativePort {
  const {serial,notifyUrl,publicKeyId}=settings
  const {merchantId,appId}=merchant
  const check=wechatVerifier(merchant,clock)
  requireThat(typeof publicKeyId==='string' && Object.hasOwn(merchant.publicKeys,publicKeyId),
    '请指定当前启用且已核对的微信支付公钥编号')
  requireThat(typeof secret==='string' && secret.trim() && typeof serial==='string' && /^[a-fA-F0-9]{1,64}$/.test(serial),
    '请核对商户 API 证书序列号与私钥')
  const key=createPrivateKey(secret)
  requireThat(key.asymmetricKeyType==='rsa' && key.asymmetricKeyDetails?.modulusLength===2048 &&
    !Object.values(merchant.publicKeys).some(pem=>createPublicKey(key).equals(createPublicKey(pem))),
    '请配置独立的商户 API 证书私钥')
  const notify=new URL(notifyUrl)
  requireThat(notify.protocol==='https:' && notifyUrl===notify.origin+'/v1/notifications/wechatpay',
    '请配置完整的微信支付 HTTPS 回调地址')

  async function request(method:'GET'|'POST',path:string,data?:unknown){
    const timestamp=String(Math.floor(clock()/1000))
    const nonce=randomBytes(16).toString('hex')
    const body=data===undefined?'':JSON.stringify(data)
    const bytes=Buffer.from([method,path,timestamp,nonce,body,''].join('\n'))
    const signature=sign('RSA-SHA256',bytes,key).toString('base64')
    const authorization=`WECHATPAY2-SHA256-RSA2048 mchid="${merchantId}",nonce_str="${nonce}",timestamp="${timestamp}",serial_no="${serial}",signature="${signature}"`
    const res=await send('https://api.mch.weixin.qq.com'+path,{
      method,redirect:'error',signal:AbortSignal.timeout(5000),
      headers:{authorization,'Wechatpay-Serial':publicKeyId,accept:'application/json','content-type':'application/json','user-agent':'OpenSkill/1'},
      body:method==='POST'?body:undefined
    })
    const raw=await readBytes(res)
    const signed=check(Object.fromEntries(res.headers),raw)
    requireThat(res.status===200,'请按原订单号核对微信支付结果')
    return {result:JSON.parse(signed.body),signed}
  }
  return {
    async create(order,amount,expires){
      requireThat(Number.isSafeInteger(amount) && amount>0 && amount<=2147483647,'请核对数据库订单金额')
      requireThat(Number.isSafeInteger(expires) && expires-clock()>=90000,'请核对支付结束时间')
      const {result}=await request('POST','/v3/pay/transactions/native',{
        appid:appId,mchid:merchantId,description:'OpenSkill 数据库访问权',out_trade_no:code(order),
        time_expire:new Date(expires).toISOString().slice(0,19)+'+00:00',
        notify_url:notifyUrl,amount:{total:amount,currency:'CNY'}
      })
      requireThat(validLink(result.code_url),'请核对微信支付返回的扫码链接')
      return result.code_url
    },
    async query(order){
      const out=code(order)
      const {result,signed}=await request('GET','/v3/pay/transactions/out-trade-no/'+out+'?mchid='+merchantId)
      requireThat(result.appid===appId && result.mchid===merchantId && result.out_trade_no===out,
        '请核对查单结果的应用、商户及订单号')
      if(result.trade_state==='SUCCESS'){
        const fact=paymentFact(result,merchantId,appId)
        // 查单正文包含付款人资料。仅保留验签头、原始正文摘要和入账必要字段。
        const {body,...headers}=signed
        const evidence=JSON.stringify({...headers,body_digest:digest(body)})
        return {state:'paid',notice:{id:'query:'+digest([fact.channel,order,fact.transaction_id]),fact,evidence}}
      }
      if(['NOTPAY','USERPAYING'].includes(result.trade_state))return {state:'waiting'}
      if(result.trade_state==='CLOSED')return {state:'closed'}
      return {state:'review'}
    }
  }
}

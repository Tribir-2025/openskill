import {createDecipheriv,createPublicKey,verify} from 'node:crypto'
import {requireThat} from '../db.ts'

export type Merchant={appId:string,merchantId:string,publicKeys:Record<string,string>}
type Base={order_id:string,transaction_id:string,channel:string,amount:number}
export type Fact=Base & ({kind:'payment',currency:'CNY'} |
  {kind:'refund',refund_id:string,correction_id:string,total:number,state:'pending'|'failed'|'refunded'})
export type SignedNotice={id:string,fact:Fact,evidence:string}

function check(ok:unknown):asserts ok {
  requireThat(ok,'请核对微信支付通知及商户配置',400)
}

function base64(value:unknown){
  check(typeof value==='string' && value)
  const bytes=Buffer.from(value,'base64')
  check(bytes.toString('base64')===value)
  return bytes
}

function id(value:unknown,size:number):value is string {
  return typeof value==='string' && value.length<=size && /^[A-Za-z0-9_*-]+$/.test(value)
}

function money(value:unknown):value is number {
  return typeof value==='number' && Number.isSafeInteger(value) && value>0 && value<=2147483647
}

// 直连商户、公钥模式。公钥按 ID 固定，不从回调指定的地址下载。
export function wechatVerifier(config:Merchant,clock=Date.now) {
  const {appId,merchantId,publicKeys}=config
  check(id(appId,32) && id(merchantId,32) && /^\d+$/.test(merchantId))
  const keys=new Map(Object.entries(publicKeys).map(([serial,pem])=>{
    check(/^PUB_KEY_ID_\d+$/.test(serial) && pem.startsWith('-----BEGIN PUBLIC KEY-----'))
    const pub=createPublicKey(pem)
    check(pub.asymmetricKeyType==='rsa' && pub.asymmetricKeyDetails?.modulusLength===2048)
    return [serial,pub] as const
  }))
  check(keys.size>0)
  return (headers:Record<string,string|string[]|undefined>,raw:Buffer)=>{
    const serial=headers['wechatpay-serial'],nonce=headers['wechatpay-nonce']
    const ts=headers['wechatpay-timestamp'],signature=headers['wechatpay-signature']
    const type=headers['wechatpay-signature-type']
    check(type===undefined || type==='WECHATPAY2-SHA256-RSA2048')
    check(typeof serial==='string' && typeof nonce==='string' && /^[!-~]{1,64}$/.test(nonce) && !nonce.includes(','))
    const pub=keys.get(serial)
    check(pub && typeof ts==='string' && /^\d{10}$/.test(ts) && Math.abs(clock()-Number(ts)*1000)<=300000)
    // 保留传输字节和末尾换行，禁止先解析再序列化。
    check(verify('RSA-SHA256',Buffer.concat([Buffer.from(ts+'\n'+nonce+'\n'),raw,Buffer.from('\n')]),pub,base64(signature)))
    const body=new TextDecoder('utf-8',{fatal:true}).decode(raw)
    return {serial,ts,nonce,signature,body}
  }
}

function orderId(code:unknown){
  check(typeof code==='string' && /^[a-f0-9]{32}$/.test(code))
  return [code.slice(0,8),code.slice(8,12),code.slice(12,16),code.slice(16,20),code.slice(20)].join('-')
}

// 回调和主动查单共用同一笔实收的业务字段，重放时不依赖报文的签名、时间或付款人详情。
export function paymentFact(data:{appid?:string,mchid?:string,transaction_id?:string,out_trade_no?:string,
    trade_state?:string,amount?:{total?:number,currency?:string}},merchantId:string,appId:string):Fact{
  check(data.appid===appId && data.mchid===merchantId && data.trade_state==='SUCCESS' &&
    data.amount?.currency==='CNY' && money(data.amount.total) && id(data.transaction_id,32))
  return {kind:'payment',channel:'wechatpay:'+merchantId,order_id:orderId(data.out_trade_no),
    transaction_id:data.transaction_id,amount:data.amount.total,currency:'CNY'}
}

export function wechat(config:Merchant,secret:string|undefined,clock=Date.now) {
  const {appId,merchantId}=config
  check(typeof secret==='string' && /^[!-~]{32}$/.test(secret))
  const key=Buffer.from(secret)
  const validate=wechatVerifier(config,clock)
  return (headers:Record<string,string|string[]|undefined>,raw:Buffer):SignedNotice=>{
    const signed=validate(headers,raw)
    const {body}=signed
    const {id:notice,event_type,resource_type,resource:r}=JSON.parse(body)
    check(id(notice,64) && resource_type==='encrypt-resource' && r?.algorithm==='AEAD_AES_256_GCM')
    const aad=r.associated_data===undefined?'':r.associated_data
    check(typeof aad==='string' && typeof r.nonce==='string' && Buffer.byteLength(r.nonce)===12)
    const bytes=base64(r.ciphertext)
    check(bytes.length>16)
    const decrypt=createDecipheriv('aes-256-gcm',key,r.nonce,{authTagLength:16})
    decrypt.setAAD(Buffer.from(aad))
    decrypt.setAuthTag(bytes.subarray(-16))
    const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat([decrypt.update(bytes.subarray(0,-16)),decrypt.final()])))
    const evidence=JSON.stringify(signed)
    if(event_type==='TRANSACTION.SUCCESS'){
      check(r.original_type==='transaction')
      return {id:notice,evidence,fact:paymentFact(data,merchantId,appId)}
    }
    check(data.mchid===merchantId && id(data.transaction_id,32) && money(data.amount?.total))
    const base={channel:'wechatpay:'+merchantId,order_id:orderId(data.out_trade_no),transaction_id:data.transaction_id}
    const total=data.amount.total
    const status=data.refund_status
    check(r.original_type==='refund' && ['SUCCESS','CLOSED','ABNORMAL'].includes(status) && event_type==='REFUND.'+status)
    check(id(data.refund_id,32) && id(data.out_refund_no,64) && money(data.amount.refund) && data.amount.refund<=total)
    return {id:notice,evidence,fact:{...base,kind:'refund',refund_id:data.refund_id,correction_id:data.out_refund_no,
      amount:data.amount.refund,total,state:status==='SUCCESS'?'refunded':status==='CLOSED'?'failed':'pending'}}
  }
}

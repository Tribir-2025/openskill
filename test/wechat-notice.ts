import {createCipheriv,generateKeyPairSync,randomBytes,randomUUID,sign} from 'node:crypto'

const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048})
const config={appId:'wx1234',merchantId:'1900000001',publicKeys:{
  PUB_KEY_ID_101:publicKey.export({type:'spki',format:'pem'}).toString()
}}
const key=randomBytes(16).toString('hex')
const now=1700000000000
const order=randomUUID()
const base={mchid:config.merchantId,out_trade_no:order.replaceAll('-',''),transaction_id:'4200000123'}
const paid={...base,appid:config.appId,trade_state:'SUCCESS',amount:{total:1000,currency:'CNY',payer_total:800},
  payer:{openid:'不写进核账字段'}}
const refund={...base,refund_status:'SUCCESS',out_refund_no:'part-1',refund_id:'50123',amount:{total:1000,refund:300}}

function fixture(data:unknown,event='TRANSACTION.SUCCESS',timestamp=now,secret=key,notice=randomUUID()) {
  const nonce=randomBytes(6).toString('hex')
  const encrypt=createCipheriv('aes-256-gcm',Buffer.from(secret),nonce)
  const original_type=event.startsWith('REFUND.')?'refund':'transaction'
  encrypt.setAAD(Buffer.from(original_type))
  const ciphertext=Buffer.concat([encrypt.update(JSON.stringify(data)),encrypt.final(),encrypt.getAuthTag()]).toString('base64')
  const raw=Buffer.from(JSON.stringify({id:notice,event_type:event,resource_type:'encrypt-resource',
    resource:{algorithm:'AEAD_AES_256_GCM',nonce,associated_data:original_type,original_type,ciphertext}},null,2))
  const ts=String(timestamp/1000)
  const signature=sign('RSA-SHA256',Buffer.concat([Buffer.from(ts+'\nnotify\n'),raw,Buffer.from('\n')]),privateKey)
  const headers={'wechatpay-signature':signature.toString('base64'),'wechatpay-nonce':'notify',
    'wechatpay-serial':'PUB_KEY_ID_101','wechatpay-timestamp':ts}
  return {headers,raw}
}

export function signedReply(payload:unknown,at=now,status=200){
  const body=JSON.stringify(payload)
  const timestamp=String(Math.floor(at/1000))
  const signed=sign('RSA-SHA256',Buffer.from(timestamp+'\nresponse\n'+body+'\n'),privateKey)
  return new Response(body,{status,headers:{'wechatpay-signature':signed.toString('base64'),
    'wechatpay-timestamp':timestamp,'wechatpay-nonce':'response','wechatpay-serial':'PUB_KEY_ID_101'}})
}

export {config,key,now,order,paid,refund,fixture}

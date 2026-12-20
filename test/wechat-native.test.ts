import {test} from 'node:test'
import assert from 'node:assert/strict'
import {generateKeyPairSync,verify} from 'node:crypto'
import {wechatNative} from '../src/commerce/wechat-native.ts'
import {wechat} from '../src/commerce/wechat.ts'
import {config,key,now,order,paid,fixture,signedReply} from './wechat-notice.ts'

const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048})
const secret=privateKey.export({type:'pkcs8',format:'pem'}).toString()
const settings={serial:'AB9831',publicKeyId:'PUB_KEY_ID_101',notifyUrl:'https://store.example/v1/notifications/wechatpay'}
const code='weixin://wxpay/bizpayurl?pr=abc123'
const expires=now+600000

test('直连商户按原订单号签名下单和查单，查回结果与同笔回调一致',async()=>{
  const nonces=new Set()
  const gateway=wechatNative(config,settings,secret,()=>now,async(url,init)=>{
    const path=String(url).slice('https://api.mch.weixin.qq.com'.length)
    assert.equal(String(url),'https://api.mch.weixin.qq.com'+path)
    const auth=new Headers(init?.headers).get('authorization')!
    assert.ok(auth.startsWith('WECHATPAY2-SHA256-RSA2048 '))
    const fields=Object.fromEntries([...auth.matchAll(/(\w+)="([^"]+)"/g)].map(([,k,v])=>[k,v]))
    assert.equal(fields.mchid,config.merchantId)
    assert.equal(fields.serial_no,settings.serial)
    assert.equal(new Headers(init?.headers).get('Wechatpay-Serial'),'PUB_KEY_ID_101')
    assert.equal(Number(fields.timestamp)*1000,now)
    assert.ok(!nonces.has(fields.nonce_str))
    nonces.add(fields.nonce_str)
    const signed=[init?.method,path,fields.timestamp,fields.nonce_str,init?.body??'',''].join('\n')
    assert.ok(verify('RSA-SHA256',Buffer.from(signed),publicKey,Buffer.from(fields.signature,'base64')))
    assert.equal(init?.redirect,'error')
    if(init?.method==='POST'){
      assert.equal(path,'/v3/pay/transactions/native')
      const input=JSON.parse(String(init.body))
      assert.equal(input.mchid,config.merchantId)
      assert.equal(input.appid,config.appId)
      assert.equal(input.notify_url,settings.notifyUrl)
      assert.equal(input.out_trade_no,paid.out_trade_no)
      assert.equal(Date.parse(input.time_expire),expires)
      assert.deepEqual(input.amount,{total:1000,currency:'CNY'})
      return signedReply({code_url:code})
    }
    assert.equal(path,'/v3/pay/transactions/out-trade-no/'+paid.out_trade_no+'?mchid='+config.merchantId)
    return signedReply(paid)
  })
  assert.equal(await gateway.create(order,1000,expires),code)
  const result=await gateway.query(order)
  assert.equal(result.state,'paid')
  if(result.state!=='paid')throw Error()
  const notify=fixture(paid)
  assert.deepEqual(result.notice.fact,wechat(config,key,()=>now)(notify.headers,notify.raw).fact)
  assert.doesNotMatch(JSON.stringify(result),/openid|不写进核账字段/)
  assert.equal(nonces.size,2)
})

test('拒绝异常签名、错误交易主体、订单号、无效链接和跨域跳转',async()=>{
  const provider=(send:typeof fetch)=>wechatNative(config,settings,secret,()=>now,send)
  for(const change of [{appid:'other'},{mchid:'9999'},{out_trade_no:'a'.repeat(32)},
    {transaction_id:''},{amount:{total:1.2,currency:'CNY'}},{amount:{total:1,currency:'USD'}}])
    await assert.rejects(provider(async()=>signedReply({...paid,...change})).query(order))
  for(const reply of [
    ()=>new Response(JSON.stringify(paid)),
    ()=>signedReply(paid,now-301000),
    ()=>new Response('{}',{headers:signedReply(paid).headers}),
    ()=>signedReply({code_url:'https://other.example'}),
    ()=>signedReply({code_url:'weixin://wxpay@other.example/bizpayurl?pr=1'}),
    ()=>signedReply({code_url:code},now,500),
    ()=>signedReply({code_url:code,extra:'x'.repeat(300000)})
  ])await assert.rejects(provider(async()=>reply()).create(order,1000,expires))
  assert.throws(()=>wechatNative(config,{...settings,notifyUrl:'http://store.example/callback'},secret))
  assert.throws(()=>wechatNative(config,settings,undefined))
  assert.throws(()=>wechatNative(config,{...settings,publicKeyId:'PUB_KEY_ID_102'},secret))
  const local=provider(async()=>{throw Error('不应外呼')})
  await assert.rejects(local.create(order,0,expires),/金额/)
  await assert.rejects(local.create(order,1000,now),/时间/)
  await assert.rejects(local.query('not-an-order'),/订单/)
})

test('未付款和关闭不产生实收，退款中或未能确认的状态须核对',async()=>{
  for(const [trade_state,state] of [['NOTPAY','waiting'],['USERPAYING','waiting'],['CLOSED','closed'],['REFUND','review']]){
    const gateway=wechatNative(config,settings,secret,()=>now,async()=>signedReply({...paid,trade_state}))
    assert.deepEqual(await gateway.query(order),{state})
  }
})

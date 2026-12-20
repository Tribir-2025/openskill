import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomBytes} from 'node:crypto'
import {wechat} from '../src/commerce/wechat.ts'
import {config,key,now,order,paid,refund,fixture} from './wechat-notice.ts'

const base={transaction_id:paid.transaction_id}
const decode=wechat(config,key,()=>now)

test('用原始字节验签，按订单总分值核账，重签或换通知号不改变实收标识',()=>{
  const {raw,headers}=fixture(paid)
  const first=decode(headers,raw)
  const retry=fixture(paid)
  const again=decode(retry.headers,retry.raw)
  assert.notEqual(first.id,again.id)
  assert.deepEqual(first.fact,again.fact)
  assert.equal(first.fact.order_id,order)
  assert.equal(first.fact.amount,1000)
  assert.equal(first.fact.transaction_id,base.transaction_id)
  assert.equal(first.fact.kind,'payment')
  assert.doesNotMatch(JSON.stringify(first),/不写进核账字段/)
  for(const h of [{'wechatpay-signature':'WECHATPAY/SIGNTEST/abc'},{'wechatpay-timestamp':'1700000001'},
    {'wechatpay-nonce':'other'},{'wechatpay-serial':'PUB_KEY_ID_102'},
    {'wechatpay-signature-type':'unexpected'},{'wechatpay-nonce':['notify','another']}]){
    assert.throws(()=>decode({...headers,...h},raw))
  }
  assert.throws(()=>decode(headers,Buffer.from(JSON.stringify(JSON.parse(raw.toString())))))
})

test('收款拒绝异商户、异应用、非成功、错误金额币种、过期签名和错误解密密钥',()=>{
  for(const extra of [{mchid:'9999'},{appid:'another'},{trade_state:'CLOSED'},{out_trade_no:'other'},
    {transaction_id:''},{amount:{total:1.1,currency:'CNY'}},{amount:{total:1,currency:'USD'}}]) {
    const msg=fixture({...paid,...extra})
    assert.throws(()=>decode(msg.headers,msg.raw))
  }
  for(const msg of [fixture(paid,'TRANSACTION.SUCCESS',now-301000),fixture(paid,'TRANSACTION.SUCCESS',now+301000),
    fixture(paid,'TRANSACTION.SUCCESS',now,randomBytes(16).toString('hex')),fixture(paid,'REFUND.SUCCESS')]){
    assert.throws(()=>decode(msg.headers,msg.raw))
  }
  assert.throws(()=>wechat(config,'short'))
  assert.throws(()=>wechat({...config,publicKeys:{}},key))
})

test('退款绑定原交易和商户退款单，退款异常仍待核对',()=>{
  for(const [status,state] of [['SUCCESS','refunded'],['ABNORMAL','pending'],['CLOSED','failed']]){
    const msg=fixture({...refund,refund_status:status},'REFUND.'+status)
    const {fact}=decode(msg.headers,msg.raw)
    assert.deepEqual(fact,{kind:'refund',channel:'wechatpay:'+config.merchantId,order_id:order,
      transaction_id:base.transaction_id,correction_id:'part-1',refund_id:'50123',amount:300,total:1000,state})
  }
  for(const data of [{...refund,refund_status:'CLOSED'},{...refund,amount:{total:100,refund:200}},
    {...refund,mchid:'99999'},{...refund,refund_id:''}]){
    const msg=fixture(data,'REFUND.SUCCESS')
    assert.throws(()=>decode(msg.headers,msg.raw))
  }
})

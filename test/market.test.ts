import {test} from 'node:test'
import assert from 'node:assert/strict'
import {database} from './database.ts'
import {sample} from './standalone.ts'
import {service} from './approved.ts'
import {digest} from '../src/db.ts'
import {buildApp} from '../src/server.ts'

test('市场只呈现正式网页学习渠道，下载复核版本，撤回后立即消失',async t=>{
  const {pool,sqlite}=database()
  const app=buildApp(pool,{issuers:{}})
  t.after(async()=>{await app.close();sqlite.close()})
  const api=service(pool)
  const scope={channel:'public',purpose:'learn',app:'web'}
  const archive=sample('math')
  const manifest={skill_id:'math',version:'1',name:'分数练习',publisher:'teacher',category:'business',
    sources:[],dependencies:[],capabilities:[],datasets:[],package_digest:digest(archive)}
  const approval={...scope,manifest_digest:digest(manifest),rank:1,reviewed:true,permitted:true}
  await api.publish({...approval,app:'miniprogram'},manifest,archive)
  const first=await app.inject('/?app=miniprogram')
  assert.equal(first.statusCode,200)
  assert.match(first.body,/暂无公开技能/)
  assert.doesNotMatch(first.body,/分数练习/)
  await api.publish(approval,manifest,archive)
  const home=await app.inject('/')
  assert.match(home.headers['content-type'] as string,/text\/html/)
  assert.equal(home.headers['cache-control'],'no-store')
  assert.match(home.body,/分数练习/)
  assert.match(home.body,/需上传材料/)
  assert.doesNotMatch(home.body,/先找公分母|teacher/)
  const download=home.body.match(/href="(\/v1\/skills\/math\/1\/package\?[^"]+)"/)![1].replaceAll('&amp;','&')
  assert.equal((await app.inject(download)).body,archive)
  sqlite.exec("DELETE FROM publication WHERE app='web'")
  assert.doesNotMatch((await app.inject('/')).body,/分数练习/)
  assert.equal((await app.inject(download)).statusCode,404)
  assert.equal((await app.inject('/?cursor=invalid')).statusCode,400)
})

test('市场读取失败时提示重试，不能假装空目录',async t=>{
  const app=buildApp({connect:async()=>{throw Error('private-db')}},{issuers:{}})
  t.after(()=>app.close())
  const page=await app.inject('/')
  assert.equal(page.statusCode,503)
  assert.match(page.body,/重新加载/)
  assert.doesNotMatch(page.body,/private-db|暂无公开技能/)
})

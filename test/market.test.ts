import {channel} from '../src/integration.ts'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {database} from './database.ts'
import {sample} from './standalone.ts'
import {service} from './approved.ts'
import {digest} from '../src/db.ts'
import {buildApp} from '../src/server.ts'
import {marketPage} from '../src/market.ts'

test('首页与翻页错误页在服务端输出网站备案号并链接工信部',async t=>{
  t.mock.property(process,'env',{...process.env,OPENSKILL_ICP_NUMBER:'  京ICP备00000000号-1  '})
  const {pool,sqlite}=database()
  const app=buildApp(pool,{issuers:{}})
  t.after(async()=>{await app.close();sqlite.close()})
  for(const [url,status] of [['/',200],['/?cursor=invalid',400]] as const){
    const page=await app.inject(url)
    assert.equal(page.statusCode,status)
    const footer=page.body.match(/<footer>[\s\S]*?<\/footer>/)?.[0]??''
    assert.match(footer,/<a href="https:\/\/beian\.miit\.gov\.cn\/"[^>]*>京ICP备00000000号-1<\/a>/)
  }
})

test('备案号留空时省略链接，配置只作为文本显示',t=>{
  t.mock.property(process,'env',{...process.env,OPENSKILL_ICP_NUMBER:'  '})
  assert.doesNotMatch(marketPage(null,false,false),/beian\.miit\.gov\.cn/)
  process.env.OPENSKILL_ICP_NUMBER='<b>示例</b>'
  const page=marketPage(null,false,false)
  assert.match(page,/&lt;b&gt;示例&lt;\/b&gt;/)
  assert.doesNotMatch(page,/<b>示例<\/b>/)
})

test('目录按本页计数，保留翻页和登录入口，卡片只展示公开摘要',()=>{
  const item={skill_id:'demo.notes',name:'笔记 & <练习>',version:'1',category:'tool',
    material_requirement:'optional',datasets:[{database_id:'sample-data',data_version:'1'}],
    publisher:'sample-author',sources:[],dependencies:[],capabilities:[],
    package_digest:'a'.repeat(64),manifest_digest:'b'.repeat(64)}
  const page=marketPage({items:[item],next_cursor:'next-page'},true,true)
  assert.match(page,/<a href="\/login">登录/)
  assert.match(page,/href="\/\?cursor=next-page"/)
  assert.match(page,/返回首页/)
  assert.match(page,/id="total">1</)
  assert.match(page,/aria-label="搜索本页技能"/)
  assert.match(page,/<article [^>]*data-kind="tool"/)
  assert.match(page,/笔记 &amp; &lt;练习&gt;/)
  assert.match(page,/可补充材料/)
  assert.match(page,/关联 1 个数据库/)
  assert.doesNotMatch(page,/sample-data|sample-author|<练习>/)
})

test('空目录不显示搜索和视图控件，仍可继续翻页或查看指南',()=>{
  const page=marketPage({items:[],next_cursor:'next-page'},false,false)
  assert.match(page,/本页暂无公开技能/)
  assert.match(page,/href="\/\?cursor=next-page"/)
  assert.match(page,/href="#guide"/)
  assert.doesNotMatch(page,/<a href="\/login"|<form|<button data-view|返回首页/)
})

test('市场只呈现正式网页学习渠道，下载复核版本，撤回后立即消失',async t=>{
  const {pool,sqlite}=database()
  const app=buildApp(pool,{issuers:{}})
  t.after(async()=>{await app.close();sqlite.close()})
  const api=service(pool)
  const scope={channel,purpose:'learn',app:'web'}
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

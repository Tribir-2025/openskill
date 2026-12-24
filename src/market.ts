import {readFileSync} from 'node:fs'
import {channel} from './integration.ts'
import type {service} from './service.ts'

type Page=Awaited<ReturnType<ReturnType<typeof service>['catalog']>>
export const marketScope={app:'web',channel,purpose:'learn'} as const
const escape=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;')
  .replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;")

const style=readFileSync(new URL('./market.css',import.meta.url),'utf8')
const artwork=readFileSync(new URL('./market.svg',import.meta.url),'utf8')
export const filterScript=readFileSync(new URL('./market.js',import.meta.url),'utf8')

const paths={
  search:'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  list:'M3 5h2m4 0h12M3 12h2m4 0h12M3 19h2m4 0h12',
  moon:'M21 13A9 9 0 1 1 11 3a8 8 0 0 0 10 10Z',
  sun:'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5',
  external:'M6 18 18 6M6 6h12v12',
  down:'M12 4v16m-6-6 6 6 6-6',
  download:'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  course:'M2 5q5-2 10 1 5-3 10-1v14q-5-2-10 1-5-3-10-1ZM12 6v14',
  tool:'M4 3h6v7H3V4q0-1 1-1ZM17.5 2l4.5 4.5-4.5 4.5L13 6.5ZM3 14h7v7H3zM14 14h7v7h-7z',
  material:'M5 3h9l5 5v13H5zM14 3v6h5M9 12h6m-6 4h4',
  database:'M3 6a9 3.5 0 1 0 18 0 9 3.5 0 1 0-18 0M3 6v12a9 3.5 0 0 0 18 0V6M3 12a9 3.5 0 0 0 18 0',
  shield:'M12 2l8 3v7q0 6-8 10-8-4-8-10V5zM8 12l3 3 5-6',
  guide:'M2 9l10-5 10 5-10 5ZM6 11v6q6 5 12 0v-6M22 9v7',
  alert:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 7v6m0 4v.1'
}
const icon=(name:keyof typeof paths)=>
  `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`

// 只渲染公开目录投影。下载仍走原接口，避免缓存已撤回的技能或向访客交付题库。
function card(item:Page['items'][number]) {
  const query=new URLSearchParams({...marketScope,package_digest:item.package_digest})
  const id=encodeURIComponent(item.skill_id),version=encodeURIComponent(item.version)
  const requirement=item.material_requirement==='none'?'无需上传材料':
    item.material_requirement==='optional'?'可补充材料':'需上传材料'
  const kind=item.category==='tool'?'tool':'course'
  return `<article class="panel" data-kind="${kind}">
    <div class="identity">
      <span class="tile">${icon(kind)}</span>
      <div><h3>${escape(item.name)}</h3><code>${escape(item.skill_id)}</code></div>
      <span class="kind">${kind==='tool'?'工具':'课程'}</span>
    </div>
    <div class="details">
      <span>${icon('material')}${requirement}</span>
      <span>${icon('database')}${item.datasets.length?'关联 '+item.datasets.length+' 个数据库':'无关联数据库'}</span>
    </div>
    <div class="bottom">
      <span>v${escape(item.version)}</span>
      <a href="/v1/skills/${id}/${version}/package?${escape(query.toString())}" download="SKILL.md" aria-label="下载${escape(item.name)}的技能包">${icon('download')}下载 SKILL.md</a>
    </div>
  </article>`
}

const search=`<div id="controls" hidden>
  <form role="search">
    ${icon('search')}<input type="search" aria-label="搜索本页技能" placeholder="搜索本页技能名称或标识" autocomplete="off" aria-keyshortcuts="/">
    <kbd>/</kbd><button class="primary" type="submit">搜索</button>
  </form>
  <div class="filters" role="group" aria-label="按类别筛选本页技能">
    <button data-kind="all" aria-pressed="true">全部</button>
    <button data-kind="course" aria-pressed="false">${icon('course')}课程</button>
    <button data-kind="tool" aria-pressed="false">${icon('tool')}工具</button>
  </div>
</div>`

function directory(page:Page|null,more:boolean,invalid:boolean){
  if(!page)return `<div class="panel notice" role="alert">${icon('alert')}
    <h3>${invalid?'翻页地址已失效':'暂时无法读取技能目录'}</h3>
    <a href="/">重新加载首页</a></div>`
  if(!page.items.length)return `<div class="panel notice">${icon('course')}
    <h3>${more||page.next_cursor?'本页暂无公开技能':'暂无公开技能'}</h3>
    <p>课程和工具通过审核并公开发布后，会在这里展示。</p></div>`
  return `<div id="results">${page.items.map(card).join('')}</div>
    <div class="panel notice" id="empty" hidden>${icon('search')}
      <h3>本页没有匹配的技能</h3><p>试试其他关键词，或更换技能类别。</p>
      <button id="reset">清除筛选</button>
    </div>`
}

export function marketPage(page:Page|null,more:boolean,login:boolean,invalid=false){
  const icpNumber=process.env.OPENSKILL_ICP_NUMBER?.trim()
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenSkill · 技能市场</title>
<style>${style}</style><script defer src="/market.js"></script></head>
<body>
<a class="skip" href="#directory">跳至技能目录</a>
<header><div class="wrap top">
  <a class="brand" href="/">
    <svg width="35" height="35" viewBox="0 0 36 36" fill="currentColor" aria-hidden="true">
      <path d="M2 7q9-1 15 5v20Q11 26 2 27Zm32 0q-9-1-15 5v20q6-6 15-5Z"/>
      <path d="M7 2q8 0 11 6 3-6 11-6l-1 3q-6 0-10 5Q14 5 8 5Z" opacity=".65"/>
    </svg>OpenSkill</a>
  <nav aria-label="主导航"><a href="/" aria-current="page">技能市场</a><a href="#guide">使用指南</a></nav>
  <div class="actions">
    <button id="theme" hidden aria-label="切换深色模式">${icon('moon')}${icon('sun')}</button>
    ${login?'<a href="/login">登录</a>':''}
    <a class="primary" href="https://github.com/Tribir-2025/openskill/releases/latest">获取 SkillPlus ${icon('external')}</a>
  </div>
</div></header>
<main>
  <div class="hero"><div class="wrap intro">
    <div class="copy">
      <h1>发现实用的<span>学习技能</span></h1>
      <p>选择课程或工具，下载技能包，和 AI 助手一起练习。</p>
      ${page?.items.length?search:`<a class="primary" href="#guide">查看使用指南 ${icon('down')}</a>`}
    </div>
    ${artwork}
  </div></div>
  <div class="wrap layout">
    <section id="directory" aria-labelledby="heading" tabindex="-1">
      <div class="toolbar">
        <h2 id="heading">公开技能</h2>
        ${page?`<span id="count" role="status" aria-atomic="true"><span class="sr">本页技能数</span><span id="total">${page.items.length}</span></span>`:''}
        ${page?.items.length?`<div class="views" role="group" aria-label="显示方式" hidden>
          <button data-view="grid" aria-pressed="true" aria-label="网格视图" title="网格视图">${icon('grid')}</button>
          <button data-view="list" aria-pressed="false" aria-label="列表视图" title="列表视图">${icon('list')}</button>
        </div>`:''}
      </div>
      ${directory(page,more,invalid)}
      ${page&&(more||page.next_cursor)?`<nav class="pager" aria-label="目录翻页">
        ${more?'<a href="/">返回首页</a>':''}
        ${page.next_cursor?'<a href="/?cursor='+encodeURIComponent(page.next_cursor)+'">下一页 →</a>':''}
      </nav>`:''}
    </section>
    <aside class="panel" id="guide" tabindex="-1">
      <h2>${icon('guide')}使用指南</h2>
      <ol>
        <li><strong>选择技能</strong><p>查看课程或工具的材料要求，确认是否需要关联数据库。</p></li>
        <li><strong>下载技能包</strong><p>下载 SKILL.md，核对内容后，用支持 Skill 的 AI 助手打开。</p></li>
        <li><strong>开始练习</strong><p>按说明准备材料。未补充材料时，练习范围限于已有内容。</p></li>
      </ol>
      <p class="note">${icon('shield')}技能包不含受限题库。使用原题前，请在原应用核对课程与题库授权。</p>
    </aside>
  </div>
</main>
<footer><div class="wrap">OpenSkill · 技能市场
  <a href="/v1/catalog?app=web&amp;channel=${encodeURIComponent(marketScope.channel)}&amp;purpose=learn">查看公开目录 JSON ${icon('external')}</a>
</div>
${icpNumber?`<div class="filing"><a href="https://beian.miit.gov.cn/" target="_blank" rel="noopener noreferrer">${escape(icpNumber)}</a></div>`:''}
</footer>
</body></html>`
}

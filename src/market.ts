import {channel} from './integration.ts'
import type {service} from './service.ts'

type Page=Awaited<ReturnType<ReturnType<typeof service>['catalog']>>
export const marketScope={app:'web',channel,purpose:'learn'} as const
const escape=(value:string)=>value.replaceAll('&','&amp;').replaceAll('<','&lt;')
  .replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'","&#39;")

// 只渲染公开目录投影。下载仍走原接口，避免缓存已撤回的技能或向访客交付题库。
function card(item:Page['items'][number]) {
  const query=new URLSearchParams({...marketScope,package_digest:item.package_digest})
  const id=encodeURIComponent(item.skill_id),version=encodeURIComponent(item.version)
  const requirement=item.material_requirement==='none'?'无需上传材料':
    item.material_requirement==='optional'?'可补充材料':'需上传材料'
  return `<article>
    <div class="meta"><span>${item.category==='tool'?'工具':'课程'}</span>v${escape(item.version)}</div>
    <h3>${escape(item.name)}</h3><code>${escape(item.skill_id)}</code>
    <p>${requirement} · ${item.datasets.length?'关联 '+item.datasets.length+' 个需授权的数据库':'无关联数据库'}</p>
    <a href="/v1/skills/${id}/${version}/package?${escape(query.toString())}" download="SKILL.md" aria-label="下载${escape(item.name)}的技能包">下载 SKILL.md ↓</a>
  </article>`
}

export const filterScript=`const input=document.querySelector('input[type=search]')
if(input){
  const cards=Array.from(document.querySelectorAll('article'))
  function filter(){
    const q=input.value.trim().toLowerCase()
    for(const el of cards)el.hidden=!el.querySelector('h3').textContent.toLowerCase().includes(q)
      && !el.querySelector('code').textContent.toLowerCase().includes(q)
    document.getElementById('empty').hidden=cards.some(el=>!el.hidden)
  }
  input.hidden=false
  input.addEventListener('input',filter)
  window.addEventListener('pageshow',filter)
  filter()
}`

export function marketPage(page:Page|null,more:boolean,login:boolean,invalid=false){
  const content=!page ? `<div class="notice" role="alert"><h3>${invalid?'翻页地址已失效':'暂时无法读取技能目录'}</h3>
    <a href="/">重新加载首页</a></div>` : page.items.length ?
    `<section>${page.items.map(card).join('')}</section><p id="empty" hidden>本页没有匹配的技能，请换个关键词。</p>` :
    `<div class="notice"><h3>${more||page.next_cursor?'本页暂无公开技能':'暂无公开技能'}</h3>
    <p>课程和工具通过审核并公开发布后，会在这里展示。</p></div>`
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenSkill · 技能市场</title>
<style>
:root{color-scheme:light dark;--bg:#f7f8f6;--paper:#fff;--ink:#172c29;--muted:#546661;--line:#d7e1dd;--accent:#156551;--tint:#e4f2e9}
@media(prefers-color-scheme:dark){:root{--bg:#1b1d20;--paper:#23262a;--ink:#ebf0ee;--muted:#adbcb8;--line:#394544;--accent:#8adbbc;--tint:#203d34}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:1rem/1.6 system-ui,sans-serif;overflow-wrap:anywhere}
header,main,footer{width:min(1100px,90%);margin:auto}
header,nav,.meta,.heading,footer{display:flex;align-items:center;flex-wrap:wrap;gap:1rem}
header,.heading,footer{justify-content:space-between}header,footer{padding:1.25rem 0}
header{border-bottom:1px solid var(--line)}a{color:var(--accent);text-underline-offset:.3em}
a:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
nav a{padding:.45rem 0}header a{text-decoration:none}a:hover{text-decoration:underline}
.brand{display:flex;align-items:center;gap:.55rem;font-size:1.3rem;letter-spacing:-.04em;color:var(--ink);font-weight:750}
svg{color:var(--accent)}.intro{margin:clamp(2rem,6vw,5rem) 0 2rem}
h1,h2,h3,p{margin:0}h1{font-size:clamp(2rem,4vw,3.5rem);letter-spacing:-.04em;line-height:1.25;margin:.6rem 0}
p,code,footer,.meta{color:var(--muted)}.label{font:600 .78rem monospace;letter-spacing:.14em;color:var(--accent)}
.heading{margin:2.5rem 0 1.2rem}input{width:min(100%,22rem);min-width:0;border:1px solid var(--line);border-radius:.6rem;background:var(--paper);color:inherit;padding:.7rem 1rem;font:inherit}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,19rem),1fr));gap:1rem}
article,.notice,aside{background:var(--paper);border:1px solid var(--line);border-radius:1rem;padding:clamp(1rem,3vw,1.75rem)}
article:not([hidden]){display:flex;flex-direction:column;align-items:flex-start;min-width:0}
.meta{font-size:.87rem;gap:.65rem;margin-bottom:1.1rem}
.meta span{background:var(--tint);color:var(--accent);padding:.2em .75em;border-radius:.5em}
h3{font-size:1.25rem}code{font-size:.9rem}article p{margin:.9rem 0 1.5rem}article a{margin-top:auto}
.notice{text-align:center;padding:3rem 1rem}.notice h3,aside h2{margin-bottom:.6rem}
aside{margin:2.4rem 0;background:var(--tint);border:0}main nav{margin-top:1rem}
footer{border-top:1px solid var(--line);font-size:.9rem}
</style><script defer src="/market.js"></script></head>
<body><header><a class="brand" href="/">
<svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true"><path d="M2 5q8-2 13 4v20Q9 23 2 25Zm28 0q-8-2-13 4v20q6-6 13-4Z" fill="currentColor"/><path d="M8 1q6 0 8 5 2-5 8-5-6 3-8 10Q14 4 8 1" fill="currentColor"/></svg>OpenSkill</a>
<nav aria-label="主导航"><a href="#guide">使用指南</a>${login?'<a href="/login">登录</a>':''}</nav></header>
<main><div class="intro"><div class="label">OPENSKILL / 学习</div><h1>技能市场</h1>
<p>浏览公开课程与工具，选择适合自己的练习方式。</p></div>
<div class="heading"><h2>公开技能</h2>${page?.items.length?'<input hidden type="search" aria-label="搜索本页技能" placeholder="搜索本页名称或技能标识">':''}</div>
${content}
<nav aria-label="目录翻页">${page&&more?'<a href="/">返回首页</a>':''}
${page?.next_cursor?'<a href="/?cursor='+encodeURIComponent(page.next_cursor)+'">下一页 →</a>':''}</nav>
<aside id="guide"><h2>使用指南</h2>
<p>下载技能包后，在支持 Skill 的工具中打开 SKILL.md，按说明准备材料。未提供补充材料时，练习会受已有内容限制。</p>
<p>技能包不包含受限题库。使用原题练习前，请在原应用核对课程与题库授权。</p></aside></main>
<footer>OpenSkill<a href="/v1/catalog?app=web&amp;channel=${encodeURIComponent(marketScope.channel)}&amp;purpose=learn">查看公开目录 JSON</a></footer>
</body></html>`
}

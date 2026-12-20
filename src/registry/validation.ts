import {containsSecret} from './checks.ts'
import {digest,requireThat} from '../db.ts'
import type {Manifest} from './version.ts'
import blocked from '../../catalog/reserved.json' with {type:'json'}
import {publishers} from '../integration.ts'
import inventory from '../../catalog/candidates.json' with {type:'json'}

// 本期只接收可独立下载的单文件文本。内容授权、人物隐私及学科审核仍由发布方负责。
// 课程可同时引用多个独立数据库，正文仍限 8 KiB，给宿主的 64 KiB 响应预留摘要空间。
export const manifestBytes=60*1024
const sections = ['材料来源','步骤','可选数据库','输出','示例','失败与恢复']

export function validatePackage(text:string) {
  requireThat(typeof text==='string' && text.isWellFormed() && Buffer.byteLength(text)<=8192 &&
    !/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(text),
    '请使用不超过 8 KB 的单文件 UTF-8 文本')
  const header = /^---\nname: ([a-z0-9]+(?:-[a-z0-9]+)*)\ndescription: ([^\n]+)\n---\n+\# ([^\n]+)\n/.exec(text)
  requireThat(header && header[1].length<=64 && header[2].trim() && header[2].length<=1024 &&
    !/[:#<>{}\[\]]/.test(header[2]) && header[3].trim(),'请核对技能名称、触发说明和标题')
  const parts = text.slice(header[0].length).trim().split(/^## /m)
  requireThat(parts.length===sections.length+1 && !parts[0] && sections.every((name,i)=>{
    const body=parts[i+1]
    return body.startsWith(name+'\n') && body.slice(name.length).trim()
  }), '请写明材料来源、操作步骤、可选数据库、输出、示例和恢复办法')
  const source = parts[1].slice(sections[0].length).trim()
  const material = source.startsWith('必须提供') ? 'required' : source.startsWith('可选上传') ? 'optional'
    : source.startsWith('无需上传') ? 'none' : undefined
  requireThat(material,'请说明材料是否必需以及缺源时的处理办法')
  requireThat(!/(?:\]\s*\(|^\s*\[[^\]]+\]:|https?:\/\/|file:|\/api\/internal|[A-Z]:\\|<\s*\/?\w+|~~~|teacher_id|owner_user_id|\.\.[/\\]|localhost|SkillBridge|skill\.json|BEGIN [\w ]*PRIVATE KEY|(?:password|api[_-]?key|token|secret|密码)\s*[:=]|购买技能|付费激活|补差价)/im.test(text),
    '请移除内部引用、外部附件、敏感信息和技能付费门槛')
  const name=header[1]
  const body_digest=digest(text.slice(text.indexOf('\n---\n',4)+5).trim())
  return {name,description:header[2],material,body_digest}
}

export function validatePublic(text:string,manifest:Manifest) {
  const segment=(value:string)=>typeof value==='string' && /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/.test(value)
  const label=(value:string)=>typeof value==='string' && value.length>0 && value.length<=512 &&
    value.trim()===value && value.isWellFormed() && !/[\u0000-\u001f\u007f]/.test(value)
  requireThat(segment(manifest.skill_id) && segment(manifest.version) &&
    label(manifest.name) && label(manifest.publisher) &&
    [manifest.sources,manifest.dependencies,manifest.capabilities].every(list=>
      Array.isArray(list) && list.every(label)) &&
    Array.isArray(manifest.datasets) && manifest.datasets.every(d=>d && label(d.database_id) && label(d.data_version)) &&
    Buffer.byteLength(JSON.stringify(manifest))<=manifestBytes,'请核对目录标识、版本、材料和字段长度')
  requireThat(!containsSecret([text,manifest]),'请移除凭据后再提交')
  const item=validatePackage(text)
  const {skill_id,version,category,publisher,material_requirement='required',package_digest}=manifest
  requireThat(['business','tool'].includes(category) && item.material===material_requirement &&
    item.name===skill_id.split('.').at(-1),'请核对入口、分类和材料要求')
  requireThat(![digest(skill_id),package_digest,item.body_digest].some(value=>blocked.includes(value)),
    '此版本未获准公开，请联系发布方核对授权')
  const candidate=inventory.find(entry=>entry.catalog_id===skill_id)
  const reserved=inventory.filter(entry=>entry.implementation_id===skill_id ||
    entry.package_digest===package_digest || entry.body_digest===item.body_digest)
  if (candidate || reserved.length || /^(official|utility)\./.test(skill_id)) {
    // 数据修订也必须在目录逐个登记，原教学包与旧版本保持可核验。
    const declared=candidate?.data_versions?.includes(version) && manifest.datasets.length>0
    requireThat(candidate && candidate.scope==='public' && (version===candidate.version || declared) &&
      category===candidate.category && publisher===publishers[skill_id] && manifest.name===candidate.name &&
      material_requirement===candidate.material_requirement && package_digest===candidate.package_digest &&
      item.body_digest===candidate.body_digest && reserved.every(row=>row.catalog_id===skill_id),
      '请核对目录登记的作者、渠道资格、版本和批准内容')
  }
}

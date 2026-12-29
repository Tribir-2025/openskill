// 只在独立部署端登记时读取先前签收的压缩原件。申请不能指定读取路径或信任摘要。
import {createHash} from 'node:crypto'
import {fstatSync,readFileSync} from 'node:fs'
import {gunzipSync} from 'node:zlib'
import {digest,requireThat} from '../db.ts'
import {label} from '../datasets/hosting.ts'

export type FrozenBatch={listing:string,bank:string,version:string,manifest:string,uids_digest:string}
export type FrozenSource={bytes:Buffer,sha256:string,host:string,channel:string}
type Ref={id:string,version:string,hash:string}
type Listing={id:string,state:string,entry:{banks:Ref[],author:string,review:string}}
type Course={listing:string,author_digest:string,review_digest:string,body:string,body_digest:string}
type Bank={id:string,version:string,questions:{question_uid:string,bank_id:string,bank_version_id:string,manifest_hash:string}[]}
type Grant={id:string,bank:string,bank_version:string,manifest:string,consumer_type:string,consumer:string,status:string,
  actions:{publish:boolean,recall:boolean},limits:{internal_only:boolean},scope:unknown}
type Snapshot={checksum:string,catalog:Listing[],review:{courses:Course[],banks:Bank[],issues:{bank:string,version:string}[]},grants:Grant[]}
const bad='请核对独立签收记录、原课程审批和完整题库许可'
const hash=(s:unknown)=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s)

export function localSource():FrozenSource{
  // 原文件和先前签收的信任记录分开提供，均由部署方在本机只读打开。
  const read=(fd:number,max:number)=>{
    const stat=fstatSync(fd)
    requireThat(stat.isFile()&&stat.size>0&&stat.size<=max,bad)
    const data=readFileSync(fd)
    requireThat(data.length===stat.size,bad)
    return data
  }
  const {host,channel,sha256}=JSON.parse(read(4,4096).toString('utf8'))
  return {host,channel,sha256,bytes:read(3,32*1024*1024)}
}

function unique<T>(items:T[],match:(item:T)=>boolean){
  const found=items.filter(match)
  requireThat(found.length===1,bad)
  return found[0]
}

// 早期逐题凭据仅保存批号、审核摘要与有序授权。作者必须从同一份固定快照的双重登记复核。
export function frozenBatches(source:FrozenSource,rows:FrozenBatch[],author:string,host:string,channel:string){
  requireThat(source&&source.host===host&&source.channel===channel&&hash(source.sha256)&&
    createHash('sha256').update(source.bytes).digest('hex')===source.sha256,bad)
  const data:Snapshot=JSON.parse(gunzipSync(source.bytes,{maxOutputLength:128*1024*1024}).toString('utf8'))
  requireThat(hash(data.checksum)&&[data.catalog,data.review?.courses,data.review?.banks,data.review?.issues,data.grants].every(Array.isArray),bad)
  const batches=new Map<string,string>(),seen=new Set<string>()
  for(const item of rows){
    requireThat(item&&Object.keys(item).sort().join(',')==='bank,listing,manifest,uids_digest,version'&&
      [item.bank,item.version,item.listing].every(label)&&hash(item.manifest)&&hash(item.uids_digest),bad)
    const {bank,version,listing,manifest}=item
    const entry=unique(data.catalog,d=>d.id===listing)
    const course=unique(data.review.courses,c=>c.listing===listing)
    requireThat(entry.state==='review'&&entry.entry.author===author&&course.author_digest===author&&
      hash(course.review_digest)&&entry.entry.review===course.review_digest&&
      typeof course.body==='string'&&course.body.length>0&&digest(course.body)===course.body_digest,bad)
    // 原权属摘要没有单独包含作者或课程号。反查完整目录与审核簿，任一侧重用同一审核摘要均拒绝。
    requireThat(unique(data.catalog,d=>d.entry.review===course.review_digest)===entry&&
      unique(data.review.courses,c=>c.review_digest===course.review_digest)===course,bad)
    const ref=unique(entry.entry.banks,b=>b.id===bank&&b.version===version)
    const original=unique(data.review.banks,b=>b.id===bank&&b.version===version)
    requireThat(ref.hash===manifest&&!data.review.issues.some(issue=>issue.version===version&&(!label(issue.bank)||issue.bank===bank))&&
      Array.isArray(original.questions)&&original.questions.length>0,bad)
    const uids=original.questions.map(q=>{
      requireThat(label(q.question_uid)&&!seen.has(q.question_uid)&&q.bank_id===bank&&q.bank_version_id===version&&q.manifest_hash===manifest,bad)
      seen.add(q.question_uid)
      return q.question_uid
    })
    requireThat(digest(uids.sort())===item.uids_digest,bad)
    const permits=data.grants.filter(p=>p.bank===bank&&p.bank_version===version&&p.manifest===manifest&&p.consumer_type==='skill_draft')
    requireThat(permits.length>0&&new Set(permits.map(p=>p.id)).size===permits.length&&permits.every(p=>
      label(p.id)&&hash(p.consumer)&&p.status==='active'&&p.actions?.publish===true&&p.actions.recall===true&&
      p.limits?.internal_only===true&&p.scope&&typeof p.scope==='object'&&!Array.isArray(p.scope)&&Object.keys(p.scope).length===0),bad)
    const key=digest([data.checksum,course.review_digest,permits])
    requireThat(!batches.has(key),bad)
    batches.set(key,item.uids_digest)
  }
  return batches
}

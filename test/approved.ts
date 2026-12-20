import {randomUUID} from 'node:crypto'
import {service as runtime} from '../src/service.ts'
import {transaction,digest,requireThat} from '../src/db.ts'
import {proof,release} from '../src/channel/publication.ts'
import {report} from '../src/registry/scanner.ts'
import type {Scope,Manifest} from '../src/registry/version.ts'

// 历史测试只需要已审核的合成样本，生产服务不提供布尔值发布入口。
type Approval=Scope & {manifest_digest:string,reviewed:boolean,permitted:boolean,rank:number}
export function service(...args:Parameters<typeof runtime>) {
  const api=runtime(...args)
  type TestSession=Parameters<typeof api.submit>[0]|string
  async function member(session:TestSession) {
    if(typeof session!=='string')return session
    await transaction(args[0],db=>db.query("INSERT INTO principal_link VALUES('test','member',1,'test-member',1) ON CONFLICT DO NOTHING"))
    return {owner:{host:'test',subject:'member',owner_version:1},session}
  }
  return {...api,
    submit:async(s:TestSession,input:Parameters<typeof api.submit>[1],until?:number)=>api.submit(await member(s),input,until),
    renew:async(s:TestSession,input:string,until?:number)=>api.renew(await member(s),input,until),
    status:async(s:TestSession,input:Parameters<typeof api.status>[1],until?:number)=>api.status(await member(s),input,until),
    cancel:async(s:TestSession,input:Parameters<typeof api.cancel>[1],until?:number)=>api.cancel(await member(s),input,until),
    publish(approval:Approval,manifest:Manifest,archive:string) {
    const input=structuredClone({approval,manifest})
    return transaction(args[0],async db=>{
      const {approval:a,manifest:m}=input
      requireThat(a.reviewed && a.permitted && a.manifest_digest===digest(m) && digest(archive)===m.package_digest,'请核对审核内容')
      const id=randomUUID()
      const row={id:randomUUID(),owner_id:m.publisher,manifest_digest:a.manifest_digest,archive,
        engine:'test',scanned_at:1,scan:'clean'}
      const scan_digest=report(row)
      await db.query(`INSERT INTO private_skill
        (id,owner_id,skill_id,version,manifest,manifest_digest,archive,client,scan,next_scan,engine,scanned_at,scan_digest)
        VALUES($1,$2,$3,$4,$5,$6,$7,'test','clean',0,'test',1,$8)
        ON CONFLICT(owner_id,skill_id,version) DO NOTHING`,
        [row.id,m.publisher,m.skill_id,m.version,JSON.stringify(m),a.manifest_digest,archive,scan_digest])
      const {rows:[saved]}=await db.query('SELECT * FROM private_skill WHERE owner_id=$1 AND skill_id=$2 AND version=$3 FOR SHARE',
        [m.publisher,m.skill_id,m.version])
      requireThat(saved.manifest_digest===a.manifest_digest,'同一版本的审核内容不可替换',409)
      await db.query(`INSERT INTO publication_review VALUES($1,$2,$3,$4,$5,$6,'test',1,'approved','test-admin','合成凭证',1)`,
        [id,String(saved.id),a.channel,a.app,a.purpose,proof(saved,a,id)])
      return release(db,id,a.rank)
    })
  }}
}

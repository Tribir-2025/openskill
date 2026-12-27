import {test} from 'node:test'
import assert from 'node:assert/strict'
import {database} from './database.ts'
import {enroll} from '../src/accounts/enroll.ts'
import {identity} from '../src/accounts/authorization.ts'
import {digest} from '../src/db.ts'

test('受信部署核验两个不同主体，重复登记不改绑，不恢复撤销的管理员',async()=>{
  const {pool,sqlite}=database()
  try{
    const issuer='https://identity.example'
    const principal=(subject:string)=>({subject,id:identity(issuer,subject)})
    const input={issuer,confirmed:true,evidence_digest:digest('approval'),admin:principal('agent'),
      author:principal('writer'),owner:{host:'app',subject:'example',owner_version:1}}
    for(const change of [{issuer:'https://other.example'},{confirmed:false},{evidence_digest:''},
      {admin:input.author},{author:{...input.author,subject:'changed'}}])
      await assert.rejects(enroll(pool,issuer,{...input,...change}))
    const first=await enroll(pool,issuer,input)
    assert.deepEqual(await enroll(pool,issuer,input),first)
    await assert.rejects(enroll(pool,issuer,{...input,author:principal('other')}))
    sqlite.exec('UPDATE authoring_admin SET active=0')
    await assert.rejects(enroll(pool,issuer,{...input,owner:{...input.owner,subject:'another'}}))
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM principal_link').get()?.n,1)
    assert.equal(sqlite.prepare('SELECT active FROM authoring_admin').get()?.active,0)
  }finally{sqlite.close()}
})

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

test('独立登记管理员无需作者，审批摘要绑定回执且不会自动恢复撤权',async()=>{
  const {pool,sqlite}=database()
  try{
    const issuer='https://identity.example'
    const admin={subject:'operator',id:identity(issuer,'operator')}
    const input={mode:'administrator-v1' as const,issuer,confirmed:true,evidence_digest:digest('approval'),admin}
    const [one,two]=await Promise.all([enroll(pool,issuer,input),enroll(pool,issuer,input)])
    assert.deepEqual(one,two)
    assert.equal(one.registered,true)
    assert.equal(one.linked,false)
    assert.match(one.receipt,/^[a-f0-9]{64}$/)
    assert.equal(sqlite.prepare('SELECT principal_id FROM authoring_admin').get()?.principal_id,admin.id)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM principal_link').get()?.n,0)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM operation_receipt').get()?.n,1)
    await assert.rejects(enroll(pool,issuer,{...input,evidence_digest:digest('different approval')}))
    sqlite.exec('UPDATE authoring_admin SET active=0')
    await assert.rejects(enroll(pool,issuer,input))
    assert.equal(sqlite.prepare('SELECT active FROM authoring_admin').get()?.active,0)
  }finally{sqlite.close()}
})

test('单独关联已认证的作者不注册管理员，不允许改绑、代次回退或混入额外身份',async()=>{
  const {pool,sqlite}=database()
  try{
    const issuer='https://identity.example'
    const principal=(subject:string)=>({subject,id:identity(issuer,subject)})
    const input={mode:'author-v1' as const,issuer,confirmed:true,evidence_digest:digest('approved link'),
      author:principal('federated-user'),owner:{host:'app',subject:'example',owner_version:2}}
    const linked=await enroll(pool,issuer,input)
    assert.equal(linked.linked,true)
    assert.equal(linked.registered,false)
    assert.deepEqual(await enroll(pool,issuer,input),linked)
    assert.equal(sqlite.prepare('SELECT principal_id FROM principal_link').get()?.principal_id,input.author.id)
    for(const change of [{author:principal('other')},{owner:{...input.owner,owner_version:1}},
      {admin:principal('operator')},{author:{...input.author,subject:'mismatch'}}]){
      await assert.rejects(enroll(pool,issuer,{...input,...change}))
    }
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM authoring_admin').get()?.n,0)
    assert.equal(sqlite.prepare('SELECT owner_version FROM principal_link').get()?.owner_version,2)
  }finally{sqlite.close()}
})

test('登记拒绝非预期模式、失配的签发方、未核实账号及缺失证据，不产生副作用',async()=>{
  const {pool,sqlite}=database()
  try{
    const issuer='https://identity.example'
    const admin={subject:'operator',id:identity(issuer,'operator')}
    const input={mode:'administrator-v1',issuer,confirmed:true,evidence_digest:digest('receipt'),admin}
    for(const change of [{mode:'typo'},{mode:undefined},{issuer:'https://another.example'},
      {admin:{...admin,subject:'other'}},{evidence_digest:'bad'},{confirmed:false},
      {owner:{host:'app',subject:'example',owner_version:0}},{author:admin}]){
      await assert.rejects(enroll(pool,issuer,{...input,...change} as Parameters<typeof enroll>[2]))
    }
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM authoring_admin').get()?.n,0)
    assert.equal(sqlite.prepare('SELECT COUNT(*) n FROM operation_receipt').get()?.n,0)
  }finally{sqlite.close()}
})

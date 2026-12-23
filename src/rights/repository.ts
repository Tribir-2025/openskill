import {digest,requireThat,type Connection} from '../db.ts'

// 定价、章节许可及团队关系相互独立。只在明确选择七天模式的库上核验额外期限。
export async function repositoryWindow(db:Connection,principal:string,skill:string,database:string){
  const {rows:[profile]}=await db.query('SELECT owner_id,visibility FROM repository_profile WHERE skill_id=$1 AND published=1 FOR SHARE',[skill])
  if(!profile)return null
  if(profile.owner_id===principal)return null
  const {rows:[gate]}=await db.query('SELECT mode FROM repository_gate WHERE skill_id=$1 AND database_id=$2 FOR SHARE',[skill,database])
  if(profile.visibility==='public' && (!gate||gate.mode==='open'))return null
  const {rows:[member]}=await db.query(`SELECT active FROM repository_member
    WHERE owner_id=$1 AND skill_id=$2 AND principal_id=$3 AND active=1 FOR SHARE`,[String(profile.owner_id),skill,principal])
  if(member)return null
  requireThat(profile.visibility==='public','请核对仓库和访问权限',404)
  const {rows:[reader]}=await db.query(`SELECT active FROM repository_reader
    WHERE skill_id=$1 AND database_id=$2 AND principal_id=$3 AND active=1 FOR SHARE`,[skill,database,principal])
  if(reader)return null
  const scope=digest([principal,skill,database])
  const {rows:[window]}=await db.query('SELECT expires_at FROM repository_window WHERE scope_id=$1',[scope])
  return {scope,expires:window?Number(window.expires_at):null}
}

export async function requireMember(db:Connection,skill:string,principal:string){
  const {rows:[profile]}=await db.query('SELECT owner_id,visibility FROM repository_profile WHERE skill_id=$1 AND published=1 FOR SHARE',[skill])
  if(!profile || profile.visibility==='public'||profile.owner_id===principal)return
  const {rows}=await db.query(`SELECT active FROM repository_member WHERE owner_id=$1 AND skill_id=$2 AND principal_id=$3 AND active=1 FOR SHARE`,
    [String(profile.owner_id),skill,principal])
  requireThat(rows.length,'请核对仓库和访问权限',404)
}

import assert from 'node:assert/strict'

// PG16 gives a non-superuser creator ADMIN membership even with no self-grant.
// Disposable clusters can instead provision fresh independent logins before running tests.
const prefix=process.env.OPENSKILL_TEST_ROLE_PREFIX
export function fixtureRole(fallback:string,suffix:string){
  if(!prefix)return fallback
  assert.equal(process.env.PGDATABASE,'openskill_test')
  assert.ok(process.env.PGHOST?.startsWith('/') && /^fixture_[a-f0-9]{16}$/.test(prefix))
  return prefix+'_'+suffix
}
export const direct=(role:string)=>!!prefix && role.startsWith(prefix+'_')
export const loginArgs=(role:string)=>direct(role)?['-U',role]:[]
export function newRole(role:string){
  if(!direct(role))return 'CREATE ROLE '+role+' NOLOGIN;'
  return `DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles r WHERE rolname='${role}' AND rolcanlogin AND NOT
      (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid))
    THEN RAISE EXCEPTION '需要独立的一次性测试登录角色'; END IF;
  END $$;`
}

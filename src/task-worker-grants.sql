-- PostgreSQL 16。建表账号完成 runtime-grants.sql 后，以 psql 传入 os_schema 和独立 os_worker。
-- 只给受信执行进程使用，沿用接口角色的任务迁移触发器和版本行锁列，不创建账号。
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path TO :"os_schema",pg_temp;

SELECT EXISTS (
  SELECT FROM pg_catalog.pg_roles r
  WHERE r.rolname=:'os_worker' AND r.rolname<>current_user
    AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
    AND current_schema()=:'os_schema'
    AND NOT has_database_privilege(r.oid,current_database(),'CREATE')
    AND NOT has_schema_privilege(r.oid,current_schema(),'CREATE,USAGE WITH GRANT OPTION')
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_class c
      WHERE c.relnamespace=current_schema()::regnamespace AND c.relowner=r.oid)
    AND EXISTS (SELECT FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid=to_regclass('guest_task') AND t.tgname='check_task_transition'
        AND t.tgenabled IN ('O','A') AND t.tgfoid=to_regprocedure('check_runtime_transition()'))
) AS role_ok \gset
\if :role_ok
\else
  DO $$ BEGIN RAISE EXCEPTION '请先完成接口角色授权，再指定无成员、无继承、无建表权的独立执行角色'; END $$;
\endif

-- 对照 tasks/delivery.ts 的 joined 和 checkVersion。两处整行读取仍逐列列出，后续加列需重新审查。
CREATE TEMP TABLE os_worker_access (relation name PRIMARY KEY, readable text NOT NULL, writable text)
  ON COMMIT DROP;
INSERT INTO pg_temp.os_worker_access VALUES
  ('guest_task','task_id,session_digest,operation,request_digest,skill_id,version,capability,input_ref,state,result_ref,owner_digest,delivery_host',
    'state,result_ref'),
  ('guest_execution','task_id,manifest_digest,accepted_at,deadline,attempt_digest,expires_at,receipt_digest,artifact_digest,source_digest,completed_at',
    'attempt_digest,expires_at,receipt_digest,artifact_digest,source_digest,completed_at'),
  ('repository_profile','skill_id,published,visibility',NULL),
  ('skill_version','skill_id,version,manifest,manifest_digest,archive,isolated,lock_hint','lock_hint');

-- 不叠加接口账号、旧授权或 PUBLIC 带来的多余权限。不授予整表权限，也不允许转授。
SELECT NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
  LEFT JOIN pg_temp.os_worker_access w ON w.relation=c.relname
  WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind IN ('r','p','v','m','f')
    AND (has_table_privilege(:'os_worker',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_column_privilege(:'os_worker',c.oid,a.attnum,'INSERT,REFERENCES,SELECT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
      OR (has_column_privilege(:'os_worker',c.oid,a.attnum,'SELECT')
          AND a.attname::text <> ALL(string_to_array(coalesce(w.readable,''),',')))
      OR (has_column_privilege(:'os_worker',c.oid,a.attnum,'UPDATE')
          AND a.attname::text <> ALL(string_to_array(coalesce(w.writable,''),','))))
) AS grants_ok \gset
\if :grants_ok
\else
  DO $$ BEGIN RAISE EXCEPTION '执行角色有多余权限，请核对原授权或改用新的专用角色'; END $$;
\endif

GRANT USAGE ON SCHEMA :"os_schema" TO :"os_worker";
SELECT format('GRANT SELECT (%s)%s ON %I.%I TO %I',
  readable,CASE WHEN writable IS NULL THEN '' ELSE format(', UPDATE (%s)',writable) END,current_schema(),relation,:'os_worker')
FROM pg_temp.os_worker_access \gexec
COMMIT;

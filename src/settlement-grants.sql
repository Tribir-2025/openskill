-- PostgreSQL 16。建表账号完成 runtime-grants.sql 后，以 psql 传入 os_schema 和独立 os_settlement。
-- 只给受信结算进程使用，沿用接口角色的订单迁移触发器和报价行锁列，不创建账号。
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path TO :"os_schema",pg_temp;

SELECT EXISTS (
  SELECT FROM pg_catalog.pg_roles r
  WHERE r.rolname=:'os_settlement' AND r.rolname<>current_user
    AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid OR m.roleid=r.oid)
    AND current_schema()=:'os_schema'
    AND NOT has_database_privilege(r.oid,current_database(),'CREATE')
    AND NOT has_schema_privilege(r.oid,current_schema(),'CREATE,USAGE WITH GRANT OPTION')
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_class c
      WHERE c.relnamespace=current_schema()::regnamespace AND c.relowner=r.oid)
    AND EXISTS (SELECT FROM pg_catalog.pg_trigger t
      WHERE t.tgrelid=to_regclass('database_order') AND t.tgname='check_order_transition'
        AND t.tgenabled IN ('O','A') AND t.tgfoid=to_regprocedure('check_runtime_transition()'))
) AS role_ok \gset
\if :role_ok
\else
  DO $$ BEGIN RAISE EXCEPTION '请先完成接口角色授权，再指定无成员、无继承、无建表权的独立结算角色'; END $$;
\endif

-- 结算不读用户身份、技能或数据正文，不改报价、试用时间及剩余次数。
-- 订单触发器以 payment 的整表 INSERT 区别入账方与普通 HTTP 账号。
CREATE TEMP TABLE os_settlement_access (relation name PRIMARY KEY, readable text, ins text, upd text)
  ON COMMIT DROP;
INSERT INTO pg_temp.os_settlement_access VALUES
  ('settlement_notice','channel,notice_id,transaction_id,kind,fact,fact_digest,received_at,next_attempt,state,attempts',
    'channel,notice_id,transaction_id,kind,fact,fact_digest,evidence,received_at,next_attempt','state,attempts,next_attempt'),
  ('native_charge','order_id,merchant_id,app_id,expires_at,next_attempt,attempts,state,lease,code_url',
    NULL,'next_attempt,attempts,state,lease,code_url'),
  ('database_trial','scope_id',NULL,'lock_hint'),
  ('database_order','order_id,intent,scope_id,state',NULL,'state'),
  ('offer','intent,plan',NULL,'lock_hint'),
  ('payment','channel,transaction_id,order_id,amount,currency,evidence_digest,result,lock_hint','*','lock_hint'),
  ('correction','channel,transaction_id,correction_id,amount,state','channel,transaction_id,correction_id,amount,state','state'),
  ('database_entitlement','source_id','source_id,scope_id,state,remaining,expires_at','state'),
  ('allocation','order_id,entry_id,publisher,amount,settled,lock_hint','order_id,entry_id,publisher,amount','lock_hint'),
  ('commerce_event',NULL,'event_id,kind,order_id',NULL);

SELECT NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
  LEFT JOIN pg_temp.os_settlement_access w ON w.relation=c.relname
  WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind IN ('r','p','v','m','f')
    AND (has_table_privilege(:'os_settlement',c.oid,'SELECT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_column_privilege(:'os_settlement',c.oid,a.attnum,
          'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
      OR (has_column_privilege(:'os_settlement',c.oid,a.attnum,'SELECT')
          AND a.attname::text <> ALL(string_to_array(coalesce(w.readable,''),',')))
      OR (has_column_privilege(:'os_settlement',c.oid,a.attnum,'INSERT') AND w.ins IS DISTINCT FROM '*'
          AND a.attname::text <> ALL(string_to_array(coalesce(w.ins,''),',')))
      OR (has_column_privilege(:'os_settlement',c.oid,a.attnum,'UPDATE')
          AND a.attname::text <> ALL(string_to_array(coalesce(w.upd,''),','))))
) AS grants_ok \gset
\if :grants_ok
\else
  DO $$ BEGIN RAISE EXCEPTION '结算角色有多余权限，请核对原授权或改用新的专用角色'; END $$;
\endif

-- 只锁定原行，不允许为行锁而重写实收、分摊和试用事实。
ALTER TABLE database_trial ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE payment ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE allocation ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
GRANT USAGE ON SCHEMA :"os_schema" TO :"os_settlement";
SELECT format('GRANT %s%s ON %I.%I TO %I', verb,
  CASE WHEN cols='*' THEN '' ELSE '('||cols||')' END, current_schema(),relation,:'os_settlement')
FROM pg_temp.os_settlement_access
CROSS JOIN LATERAL (VALUES ('SELECT',readable),('INSERT',ins),('UPDATE',upd)) AS rights(verb,cols)
WHERE cols IS NOT NULL \gexec
COMMIT;

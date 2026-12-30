-- 仅用于独立数据库的 HTTP、MCP 和扫描进程。用 psql 传入已创建的专用角色与可信模式。
-- 运行者为建表所有者。禁止使用超级用户、建表角色或其他角色的成员承接应用请求。
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL search_path TO :"os_schema",pg_temp;
SELECT EXISTS (
  SELECT FROM pg_catalog.pg_roles r
  WHERE r.rolname = :'os_runtime' AND r.rolname <> current_user
    AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)
    AND current_schema() = :'os_schema'
    AND NOT has_schema_privilege(r.oid,current_schema(),'CREATE')
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_class c
      WHERE c.relnamespace=current_schema()::regnamespace AND c.relowner=r.oid)
) AS role_ok \gset
\if :role_ok
\else
  DO $$ BEGIN RAISE EXCEPTION '请指定无继承、无建表权的独立运行角色和正确的模式'; END $$;
\endif

-- 每张表的插入和更新授权只有一份清单，既核对旧权限，也用于新授权。
-- 空值表示禁止，星号表示整表，其余为限定列。表名与列名均为此脚本内部常量。
CREATE TEMP TABLE os_write_access (
  relation name PRIMARY KEY, ins text, upd text
) ON COMMIT DROP;
INSERT INTO pg_temp.os_write_access VALUES
  ('context_object','*',NULL),
  ('context_policy','*','state,permissions'),
  ('context_inspection','*','state,proof,search_index'),
  ('context_projection','*','permitted'),
  ('context_guard','*','reason'),
  ('context_meter','*','finished,units,state'),
  ('context_plan','*',NULL),
  ('context_lease','*',NULL),
  ('context_event','*',NULL),
  ('repository_profile','*','visibility,published,revision'),
  ('repository_member','*','active'),
  ('repository_gate','*','mode'),
  ('repository_reader','*','active'),
  ('repository_window','*',NULL),
  ('principal_link',NULL,'lock_hint'),
  ('dataset_grant',NULL,'lock_hint'),
  ('dataset_scope',NULL,'lock_hint'),
  ('frozen_grant','*','lock_hint'),
  ('skill_publisher','*','lock_hint'),
  ('skill_version','skill_id,version,manifest,manifest_digest,archive','lock_hint'),
  ('hosted_dataset','database_id,data_version,author,source_digest,record_count','lock_hint'),
  ('dataset_record','*','lock_hint'),
  ('pricing',NULL,'lock_hint'),
  ('database_query','*','lock_hint'),
  ('offer','*','lock_hint'),
  ('guest_execution','task_id,manifest_digest,accepted_at,deadline','lock_hint'),
  ('verified_publisher',NULL,'lock_hint'),
  ('review_admin',NULL,'lock_hint'),
  ('authoring_admin',NULL,'lock_hint'),
  ('dataset_archive_grant',NULL,'lock_hint'),
  ('delegated_action','*',NULL),
  ('private_skill','id,owner_id,skill_id,version,manifest,manifest_digest,archive,client,scan,next_scan',
    'scan,lease,next_scan,engine,scanned_at,scan_digest'),
  ('private_dataset','id,owner_id,database_id,data_version,source_digest,archive,scan,next_scan',
    'scan,lease,next_scan,engine,scanned_at,scan_digest'),
  ('dataset_head','*','private_id'),
  ('dataset_append_part','*',NULL),
  ('dataset_append_receipt','*',NULL),
  ('publication_review','id,private_id,channel,app,purpose,review_digest,submitted_by,submitted_at,state',
    'state,reviewer,reason,decided_at'),
  ('dataset_review','id,private_id,review_digest,submitted_by,submitted_at,state',
    'state,reviewer,reason,decided_at,quality_digest'),
  ('dataset_publisher','*',NULL),
  ('publication','*','version,approved_digest,position'),
  ('first_publication','*',NULL),
  ('binding','*',NULL),
  ('operation_receipt','*',NULL),
  ('database_trial','scope_id,principal_id,skill_id,database_id','first_delivery,started_at,expires_at'),
  ('database_entitlement',NULL,'remaining'),
  ('delivery','*','closed_at,deadline,reserved,source_id,obtained_at,consumed'),
  ('resource_cursor','*','position'),
  ('resource_usage_v1','*',NULL),
  ('database_order','*','state'),
  ('native_charge','order_id,merchant_id,app_id,expires_at,next_attempt',NULL),
  ('guest_task','task_id,session_digest,operation,request_digest,skill_id,version,capability,input_ref,state,owner_digest,delivery_host',
    'operation,state'),
  ('guest_credential','*',NULL);

-- 只有显式执行隔离扩展迁移后，这些附加关系才存在。仅核对其已有权限。
INSERT INTO pg_temp.os_write_access
SELECT ext.* FROM (VALUES
  ('synthetic_document_v1','*','epoch,kb,knowledge,body_sha'),
  ('synthetic_history_v1','*',NULL),('synthetic_reader_v1','*',NULL),('synthetic_change_v1','*',NULL),
  ('artifact_object_v1','*','engine,scanned'),('artifact_head_v1','*','sha,epoch,withdrawn'),
  ('artifact_acl_v1','*',NULL),('artifact_event_v1','*',NULL),('artifact_ticket_v1','*',NULL)
) AS ext(relation,ins,upd)
WHERE to_regclass(format('%I.%I',current_schema(),ext.relation)) IS NOT NULL;

-- 发现越权整笔退出，不替换旧权限。列检查同时覆盖表级、列级及 PUBLIC 授权。
SELECT NOT EXISTS (
  SELECT FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
  LEFT JOIN pg_temp.os_write_access w ON w.relation=c.relname
  WHERE c.relnamespace=current_schema()::regnamespace AND c.relkind='r'
    AND (has_table_privilege(:'os_runtime',c.oid,'TRUNCATE,TRIGGER')
      OR (c.relname NOT IN ('guest_credential','dataset_append_part','synthetic_reader_v1','artifact_acl_v1','artifact_ticket_v1') AND has_table_privilege(:'os_runtime',c.oid,'DELETE'))
      OR (has_column_privilege(:'os_runtime',c.oid,a.attnum,'INSERT')
          AND w.ins IS DISTINCT FROM '*' AND a.attname::text <> ALL(string_to_array(coalesce(w.ins,''),',')))
      OR (has_column_privilege(:'os_runtime',c.oid,a.attnum,'UPDATE')
          AND a.attname::text <> ALL(string_to_array(coalesce(w.upd,''),','))))
) AS grants_ok \gset
\if :grants_ok
\else
  DO $$ BEGIN RAISE EXCEPTION '授权前请核对并移除运行角色的多余权限，或改用全新专用角色'; END $$;
\endif

ALTER TABLE delegated_action ADD COLUMN IF NOT EXISTS archive_grant TEXT REFERENCES dataset_archive_grant(grant_id);
-- PostgreSQL 行锁要求至少能更新一列。沿用审核登记表的做法，专用列只能保持为零。
ALTER TABLE principal_link ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE dataset_grant ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE dataset_scope ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE frozen_grant ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE skill_version ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE skill_publisher ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE hosted_dataset ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE dataset_record ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE pricing ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE database_query ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE offer ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);
ALTER TABLE guest_execution ADD COLUMN IF NOT EXISTS lock_hint integer NOT NULL DEFAULT 0 CHECK(lock_hint=0);

GRANT USAGE ON SCHEMA :"os_schema" TO :"os_runtime";
GRANT SELECT ON context_inspection,context_projection,context_guard,context_meter,context_object,context_policy,context_plan,context_lease,context_event,
  principal_link,dataset_grant,dataset_scope,frozen_grant,binding,operation_receipt,
  repository_profile,repository_member,repository_reader,repository_gate,repository_window,
  skill_publisher,skill_version,publication,verified_publisher,review_admin,authoring_admin,dataset_archive_grant,delegated_action,private_skill,publication_review,
  dataset_publisher,hosted_dataset,dataset_record,private_dataset,dataset_review,
  dataset_head,dataset_append_part,dataset_append_receipt,
  database_trial,database_query,pricing,database_entitlement,delivery,resource_cursor,offer,database_order,
  guest_task,guest_execution,guest_credential TO :"os_runtime";
GRANT SELECT(order_id,merchant_id,app_id,expires_at,state,code_url) ON native_charge TO :"os_runtime";
GRANT SELECT(skill_id) ON first_publication TO :"os_runtime";
GRANT DELETE ON guest_credential,dataset_append_part TO :"os_runtime";
SELECT format('GRANT %s%s ON %I.%I TO %I', verb,
  CASE WHEN cols='*' THEN '' ELSE '('||cols||')' END, current_schema(),relation,:'os_runtime')
FROM pg_temp.os_write_access
CROSS JOIN LATERAL (VALUES ('INSERT',ins),('UPDATE',upd)) AS rights(verb,cols)
WHERE cols IS NOT NULL AND relation !~ '^(synthetic_|artifact_)' \gexec

-- 接口可创建待处理记录、同值重试和取消。仅执行方可写任务结果，仅入账方可确认到账。
CREATE OR REPLACE FUNCTION check_runtime_transition() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME='guest_task' THEN
    IF has_column_privilege(TG_RELID,'result_ref','UPDATE') THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' AND NEW.operation IS DISTINCT FROM OLD.operation THEN
      RAISE EXCEPTION '运行角色不能改变原操作号';
    END IF;
  ELSIF has_table_privilege(format('%I.payment',TG_TABLE_SCHEMA),'INSERT') THEN
    RETURN NEW;
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.state='pending' THEN RETURN NEW; END IF;
  ELSIF NEW.state=OLD.state OR (NEW.state='cancelled' AND
    (OLD.state='pending' OR (TG_TABLE_NAME='guest_task' AND OLD.state='running'))) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION '运行角色只能发起、重试或取消在途操作';
END $$;
CREATE OR REPLACE TRIGGER check_task_transition BEFORE INSERT OR UPDATE ON guest_task
  FOR EACH ROW EXECUTE FUNCTION check_runtime_transition();
CREATE OR REPLACE TRIGGER check_order_transition BEFORE INSERT OR UPDATE ON database_order
  FOR EACH ROW EXECUTE FUNCTION check_runtime_transition();
COMMIT;

CREATE TABLE IF NOT EXISTS principal_link (
  host TEXT NOT NULL, subject TEXT NOT NULL, owner_version INTEGER NOT NULL,
  principal_id TEXT NOT NULL, active INTEGER NOT NULL, PRIMARY KEY(host,subject)
);
CREATE TABLE IF NOT EXISTS dataset_grant (
  grant_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, host TEXT NOT NULL,
  skill_id TEXT NOT NULL, version TEXT NOT NULL, database_id TEXT NOT NULL,
  data_version TEXT NOT NULL, grant_version INTEGER NOT NULL,
  purpose TEXT NOT NULL, task_id TEXT NOT NULL, action TEXT NOT NULL,
  expires_at BIGINT NOT NULL, revoked_at BIGINT, invite_open INTEGER NOT NULL,
  subject TEXT NOT NULL, owner_version INTEGER NOT NULL, channel TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dataset_grant_discovery ON dataset_grant
  (principal_id,grant_id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS skill_publisher (
  skill_id TEXT PRIMARY KEY, publisher TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS skill_version (
  skill_id TEXT NOT NULL, version TEXT NOT NULL, manifest TEXT NOT NULL,
  manifest_digest TEXT NOT NULL, archive TEXT NOT NULL, isolated INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(skill_id,version)
);
CREATE TABLE IF NOT EXISTS skill_isolation (
  skill_id TEXT NOT NULL, version TEXT NOT NULL, manifest_digest TEXT NOT NULL,
  operator_id TEXT NOT NULL, reason TEXT NOT NULL, isolated_at BIGINT NOT NULL,
  PRIMARY KEY(skill_id,version),
  FOREIGN KEY(skill_id,version) REFERENCES skill_version(skill_id,version)
);
CREATE TABLE IF NOT EXISTS publication (
  channel TEXT NOT NULL, app TEXT NOT NULL, purpose TEXT NOT NULL,
  skill_id TEXT NOT NULL, version TEXT NOT NULL, approved_digest TEXT NOT NULL,
  position INTEGER NOT NULL, PRIMARY KEY(channel,app,purpose,skill_id),
  FOREIGN KEY(skill_id,version) REFERENCES skill_version(skill_id,version)
);
CREATE INDEX IF NOT EXISTS publication_page ON publication(channel,app,purpose,position,skill_id);
CREATE TABLE IF NOT EXISTS first_publication (
  channel TEXT NOT NULL, skill_id TEXT NOT NULL, version TEXT NOT NULL,
  PRIMARY KEY(channel,skill_id)
);
CREATE TABLE IF NOT EXISTS operation_receipt (
  source TEXT NOT NULL, operation TEXT NOT NULL, request_digest TEXT NOT NULL, response TEXT NOT NULL,
  PRIMARY KEY(source,operation)
);
CREATE TABLE IF NOT EXISTS binding (
  binding_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, owner_digest TEXT NOT NULL, frozen TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS guest_task (
  task_id TEXT PRIMARY KEY, session_digest TEXT NOT NULL, operation TEXT NOT NULL, request_digest TEXT NOT NULL,
  skill_id TEXT NOT NULL, version TEXT NOT NULL, capability TEXT NOT NULL, input_ref TEXT NOT NULL,
  state TEXT NOT NULL, result_ref TEXT, owner_digest TEXT, delivery_host TEXT,
  UNIQUE(session_digest,operation), FOREIGN KEY(skill_id,version) REFERENCES skill_version(skill_id,version)
);
CREATE TABLE IF NOT EXISTS guest_execution (
  task_id TEXT PRIMARY KEY REFERENCES guest_task(task_id), manifest_digest TEXT NOT NULL,
  accepted_at BIGINT NOT NULL, deadline BIGINT NOT NULL,
  attempt_digest TEXT, expires_at BIGINT, receipt_digest TEXT,
  artifact_digest TEXT, source_digest TEXT, completed_at BIGINT
);
CREATE INDEX IF NOT EXISTS guest_work_by_owner ON guest_task(owner_digest) WHERE state IN ('pending','running');
CREATE INDEX IF NOT EXISTS guest_work_by_capability ON guest_task(skill_id,capability,state);
CREATE INDEX IF NOT EXISTS guest_work_due ON guest_execution(accepted_at,task_id) WHERE completed_at IS NULL;
CREATE TABLE IF NOT EXISTS guest_credential (
  task_id TEXT NOT NULL REFERENCES guest_task(task_id), token_digest TEXT NOT NULL,
  expires_at BIGINT NOT NULL, PRIMARY KEY(task_id,token_digest)
);
CREATE TABLE IF NOT EXISTS database_trial (
  scope_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, skill_id TEXT NOT NULL, database_id TEXT NOT NULL,
  first_delivery TEXT, started_at BIGINT, expires_at BIGINT, rule_version INTEGER NOT NULL DEFAULT 1,
  UNIQUE(principal_id,skill_id,database_id)
);
CREATE TABLE IF NOT EXISTS pricing (
  skill_id TEXT NOT NULL,database_id TEXT NOT NULL,publisher TEXT NOT NULL,revision TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount>=0),currency TEXT NOT NULL,units INTEGER CHECK(units>0),
  duration_ms BIGINT CHECK(duration_ms>0),author_amount INTEGER NOT NULL CHECK(author_amount BETWEEN 0 AND amount),
  PRIMARY KEY(skill_id,database_id), CHECK((units IS NULL) <> (duration_ms IS NULL))
);
CREATE TABLE IF NOT EXISTS database_entitlement (
  source_id TEXT PRIMARY KEY,scope_id TEXT NOT NULL REFERENCES database_trial(scope_id),
  state TEXT NOT NULL,remaining INTEGER CHECK(remaining>=0),expires_at BIGINT,
  CHECK((remaining IS NULL) <> (expires_at IS NULL))
);
CREATE TABLE IF NOT EXISTS database_query (
  query_id TEXT PRIMARY KEY,scope_id TEXT NOT NULL REFERENCES database_trial(scope_id),
  binding_id TEXT NOT NULL REFERENCES binding(binding_id),operation TEXT NOT NULL,query_digest TEXT NOT NULL,
  UNIQUE(scope_id,binding_id,operation)
);
CREATE TABLE IF NOT EXISTS delivery (
  delivery_id TEXT PRIMARY KEY, scope_id TEXT NOT NULL REFERENCES database_trial(scope_id),
  query_id TEXT NOT NULL REFERENCES database_query(query_id), page TEXT NOT NULL,
  fragment_digest TEXT NOT NULL, sent_at BIGINT NOT NULL, deadline BIGINT NOT NULL,
  closed_at BIGINT, obtained_at BIGINT, source_id TEXT REFERENCES database_entitlement(source_id),
  reserved INTEGER NOT NULL DEFAULT 0, consumed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS delivery_pending ON delivery(scope_id,deadline) WHERE closed_at IS NULL AND obtained_at IS NULL;
CREATE INDEX IF NOT EXISTS delivery_query ON delivery(query_id,page);
CREATE TABLE IF NOT EXISTS offer (
  intent TEXT PRIMARY KEY,scope_id TEXT NOT NULL REFERENCES database_trial(scope_id),
  plan TEXT NOT NULL,expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS database_order (
  order_id TEXT PRIMARY KEY,intent TEXT UNIQUE NOT NULL REFERENCES offer(intent),
  scope_id TEXT NOT NULL REFERENCES database_trial(scope_id),state TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS pending_order_once ON database_order(scope_id) WHERE state='pending';
-- 仅本人确认后写入。首次外呼前转为查单，超时或重启只按原商户订单号核对。
CREATE TABLE IF NOT EXISTS native_charge (
  order_id TEXT PRIMARY KEY REFERENCES database_order(order_id), merchant_id TEXT NOT NULL, app_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL, next_attempt BIGINT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','checking','received','closed','review')),
  lease TEXT, code_url TEXT
);
CREATE INDEX IF NOT EXISTS native_due ON native_charge(merchant_id,app_id,next_attempt,order_id)
  WHERE state IN ('queued','checking');
CREATE TABLE IF NOT EXISTS payment (
  channel TEXT NOT NULL,transaction_id TEXT NOT NULL,order_id TEXT NOT NULL REFERENCES database_order(order_id),
  amount INTEGER NOT NULL CHECK(amount>0),currency TEXT NOT NULL,evidence_digest TEXT NOT NULL,
  result TEXT NOT NULL,PRIMARY KEY(channel,transaction_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_once ON payment(order_id) WHERE result='fulfilled';
CREATE TABLE IF NOT EXISTS correction (
  channel TEXT NOT NULL,transaction_id TEXT NOT NULL,correction_id TEXT NOT NULL,amount INTEGER NOT NULL CHECK(amount>0),
  state TEXT NOT NULL,PRIMARY KEY(channel,transaction_id,correction_id),
  FOREIGN KEY(channel,transaction_id) REFERENCES payment(channel,transaction_id)
);
CREATE TABLE IF NOT EXISTS allocation (
  order_id TEXT NOT NULL REFERENCES database_order(order_id),entry_id TEXT NOT NULL,publisher TEXT NOT NULL,
  amount INTEGER NOT NULL,settled INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(order_id,entry_id)
);
CREATE TABLE IF NOT EXISTS commerce_event (
  event_id TEXT PRIMARY KEY,kind TEXT NOT NULL,order_id TEXT NOT NULL REFERENCES database_order(order_id),delivered_at BIGINT
);

-- 回调签名原文包含渠道密文。核账只需商户订单、交易号、金额和状态，不留解密后的付款人信息。
CREATE TABLE IF NOT EXISTS settlement_notice (
  channel TEXT NOT NULL, notice_id TEXT NOT NULL, fact TEXT NOT NULL, fact_digest TEXT NOT NULL,
  transaction_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('payment','refund')),
  evidence TEXT NOT NULL, received_at BIGINT NOT NULL, next_attempt BIGINT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','done','review')),
  attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(channel,notice_id)
);
CREATE INDEX IF NOT EXISTS settlement_refund ON settlement_notice(channel,transaction_id)
  WHERE kind='refund' AND state IN ('pending','review');
CREATE INDEX IF NOT EXISTS settlement_due ON settlement_notice(next_attempt,received_at) WHERE state='pending';

-- 仅托管经分发审核的正文，答案、解析及原始私有资料不进入这里。
CREATE TABLE IF NOT EXISTS hosted_dataset (
  database_id TEXT NOT NULL, data_version TEXT NOT NULL, author TEXT NOT NULL,
  source_digest TEXT NOT NULL UNIQUE, record_count INTEGER NOT NULL CHECK(record_count>0),
  isolated INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(database_id,data_version)
);
CREATE TABLE IF NOT EXISTS dataset_record (
  source_digest TEXT NOT NULL REFERENCES hosted_dataset(source_digest),
  uid TEXT NOT NULL, scope TEXT NOT NULL, position INTEGER NOT NULL, content TEXT NOT NULL,
  record_digest TEXT NOT NULL, quality_digest TEXT NOT NULL, question_json TEXT, PRIMARY KEY(source_digest,uid), UNIQUE(source_digest,scope,position)
);
CREATE TABLE IF NOT EXISTS dataset_scope (
  grant_id TEXT NOT NULL REFERENCES dataset_grant(grant_id), grant_version INTEGER NOT NULL,
  source_digest TEXT NOT NULL REFERENCES hosted_dataset(source_digest), scope TEXT NOT NULL,
  PRIMARY KEY(grant_id,grant_version,scope)
);
CREATE TABLE IF NOT EXISTS frozen_grant (
  grant_id TEXT NOT NULL REFERENCES dataset_grant(grant_id), grant_version INTEGER NOT NULL,
  source_digest TEXT NOT NULL, scopes TEXT NOT NULL, PRIMARY KEY(grant_id,grant_version)
);
CREATE TABLE IF NOT EXISTS resource_cursor (
  cursor_id TEXT PRIMARY KEY, query_key TEXT NOT NULL, position INTEGER NOT NULL,
  UNIQUE(query_key,position)
);

-- 私库和公开目录分别保存，个人取回不依赖扫描或审核状态。
CREATE TABLE IF NOT EXISTS private_skill (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, skill_id TEXT NOT NULL, version TEXT NOT NULL,
  manifest TEXT NOT NULL, manifest_digest TEXT NOT NULL, archive TEXT NOT NULL, client TEXT NOT NULL,
  scan TEXT NOT NULL CHECK(scan IN ('pending','checking','clean','infected','error')),
  next_scan BIGINT NOT NULL, lease TEXT, engine TEXT, scanned_at BIGINT, scan_digest TEXT,
  UNIQUE(owner_id,skill_id,version)
);
CREATE INDEX IF NOT EXISTS private_skill_scan ON private_skill(next_scan,id)
  WHERE scan IN ('pending','checking','error');
CREATE INDEX IF NOT EXISTS private_skill_owner ON private_skill(owner_id,id);
CREATE TABLE IF NOT EXISTS verified_publisher (
  publisher TEXT PRIMARY KEY, principal_id TEXT NOT NULL, platform INTEGER NOT NULL CHECK(platform IN (0,1)),
  active INTEGER NOT NULL CHECK(active IN (0,1)), lock_hint INTEGER NOT NULL DEFAULT 0 CHECK(lock_hint=0)
);
-- 代办和审核分别登记。代办权限由部署方授予，应用只可追加操作记录。
CREATE TABLE IF NOT EXISTS authoring_admin (
  principal_id TEXT PRIMARY KEY, active INTEGER NOT NULL CHECK(active IN (0,1)),
  lock_hint INTEGER NOT NULL DEFAULT 0 CHECK(lock_hint=0)
);
-- 一个原库只能承接到一个已核实的应用主体。接口只能核对和锁定本机审批。
CREATE TABLE IF NOT EXISTS dataset_archive_grant (
  grant_id TEXT PRIMARY KEY, database_id TEXT NOT NULL UNIQUE,
  historical_owner TEXT NOT NULL, owner_id TEXT NOT NULL, approval TEXT NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)), lock_hint INTEGER NOT NULL DEFAULT 0 CHECK(lock_hint=0)
);
CREATE INDEX IF NOT EXISTS archive_source_owner ON dataset_archive_grant(historical_owner);
CREATE TABLE IF NOT EXISTS delegated_action (
  id TEXT PRIMARY KEY, operator_id TEXT NOT NULL, owner_id TEXT NOT NULL,
  client TEXT NOT NULL, action TEXT NOT NULL, private_id TEXT, acted_at BIGINT NOT NULL,
  archive_grant TEXT REFERENCES dataset_archive_grant(grant_id),
  CHECK(operator_id<>owner_id)
);
CREATE INDEX IF NOT EXISTS delegated_action_review ON delegated_action(private_id,operator_id,action);
CREATE TABLE IF NOT EXISTS review_admin (
  principal_id TEXT PRIMARY KEY, active INTEGER NOT NULL CHECK(active IN (0,1)),
  lock_hint INTEGER NOT NULL DEFAULT 0 CHECK(lock_hint=0)
);
CREATE TABLE IF NOT EXISTS publication_review (
  id TEXT PRIMARY KEY, private_id TEXT NOT NULL REFERENCES private_skill(id),
  channel TEXT NOT NULL, app TEXT NOT NULL, purpose TEXT NOT NULL, review_digest TEXT NOT NULL,
  submitted_by TEXT NOT NULL, submitted_at BIGINT NOT NULL, state TEXT NOT NULL
  CHECK(state IN ('pending','approved','rejected','withdrawn')),
  reviewer TEXT, reason TEXT, decided_at BIGINT
);
CREATE UNIQUE INDEX IF NOT EXISTS review_open ON publication_review(private_id,channel,app,purpose)
  WHERE state='pending';
CREATE INDEX IF NOT EXISTS review_queue ON publication_review(state,id);

-- 当前版本原文只保存在作者私库。审核完成后经既有质量门进入正式托管表。
CREATE TABLE IF NOT EXISTS private_dataset (
  id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, database_id TEXT NOT NULL, data_version TEXT NOT NULL,
  source_digest TEXT NOT NULL, archive TEXT NOT NULL,
  scan TEXT NOT NULL CHECK(scan IN ('pending','checking','clean','infected','error')),
  next_scan BIGINT NOT NULL, lease TEXT, engine TEXT, scanned_at BIGINT, scan_digest TEXT,
  UNIQUE(owner_id,database_id,data_version)
);
CREATE INDEX IF NOT EXISTS private_dataset_scan ON private_dataset(next_scan,id)
  WHERE scan IN ('pending','checking','error');
CREATE INDEX IF NOT EXISTS private_dataset_owner ON private_dataset(owner_id,id);
-- 最新私有版本与公开授权分开。暂存片不进入扫描、审核或供题目录。
CREATE TABLE IF NOT EXISTS dataset_head (
  owner_id TEXT NOT NULL, database_id TEXT NOT NULL, private_id TEXT NOT NULL REFERENCES private_dataset(id),
  PRIMARY KEY(owner_id,database_id)
);
CREATE TABLE IF NOT EXISTS dataset_append_part (
  base_id TEXT NOT NULL REFERENCES private_dataset(id), part_no INTEGER NOT NULL CHECK(part_no BETWEEN 0 AND 191),
  operation TEXT NOT NULL, archive TEXT NOT NULL, PRIMARY KEY(base_id,part_no)
);
CREATE TABLE IF NOT EXISTS dataset_append_receipt (
  operation TEXT PRIMARY KEY, result_id TEXT NOT NULL REFERENCES private_dataset(id)
);
CREATE TABLE IF NOT EXISTS dataset_review (
  id TEXT PRIMARY KEY, private_id TEXT NOT NULL REFERENCES private_dataset(id),
  review_digest TEXT NOT NULL, submitted_by TEXT NOT NULL, submitted_at BIGINT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending','approved','rejected','withdrawn')),
  reviewer TEXT, reason TEXT, decided_at BIGINT, quality_digest TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS dataset_review_open ON dataset_review(private_id)
  WHERE state IN ('pending','approved');
CREATE INDEX IF NOT EXISTS dataset_review_queue ON dataset_review(state,id);
CREATE TABLE IF NOT EXISTS dataset_publisher (
  database_id TEXT PRIMARY KEY, author TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_usage_v1 (
 delivery_id TEXT NOT NULL REFERENCES delivery(delivery_id), actor_hash TEXT NOT NULL, database_hash TEXT NOT NULL,
 source_digest TEXT NOT NULL, uid_hash TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0), obtained BIGINT NOT NULL,
 PRIMARY KEY(delivery_id,uid_hash));
CREATE INDEX IF NOT EXISTS usage_by_scope_v1 ON resource_usage_v1(actor_hash,database_hash,obtained);

-- 未发布的同名私库按所有者隔离。一个技能仅有一位经审核的公开仓库所有者。
CREATE TABLE IF NOT EXISTS repository_profile (
  owner_id TEXT NOT NULL,skill_id TEXT NOT NULL,visibility TEXT NOT NULL DEFAULT 'private'
    CHECK(visibility IN ('private','public')),published INTEGER NOT NULL DEFAULT 0 CHECK(published IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(owner_id,skill_id),CHECK(published=1 OR visibility='private')
);
CREATE UNIQUE INDEX IF NOT EXISTS published_repository ON repository_profile(skill_id) WHERE published=1;
CREATE TABLE IF NOT EXISTS repository_member (
  owner_id TEXT NOT NULL,skill_id TEXT NOT NULL,principal_id TEXT NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)),PRIMARY KEY(owner_id,skill_id,principal_id),
  FOREIGN KEY(owner_id,skill_id) REFERENCES repository_profile(owner_id,skill_id)
);
CREATE INDEX IF NOT EXISTS team_catalog ON repository_member(principal_id,active,owner_id,skill_id);
CREATE TABLE IF NOT EXISTS repository_gate (
  skill_id TEXT NOT NULL,database_id TEXT NOT NULL,mode TEXT NOT NULL CHECK(mode IN ('open','after_7_days')),
  PRIMARY KEY(skill_id,database_id)
);
CREATE TABLE IF NOT EXISTS repository_reader (
  skill_id TEXT NOT NULL,database_id TEXT NOT NULL,principal_id TEXT NOT NULL,active INTEGER NOT NULL CHECK(active IN (0,1)),
  PRIMARY KEY(skill_id,database_id,principal_id),FOREIGN KEY(skill_id,database_id) REFERENCES repository_gate(skill_id,database_id)
);
CREATE TABLE IF NOT EXISTS repository_window (
  scope_id TEXT PRIMARY KEY REFERENCES database_trial(scope_id),started_at BIGINT NOT NULL, expires_at BIGINT NOT NULL,
  CHECK(expires_at-started_at=604800000)
);

-- Immutable content and mutable access state have separate grants.
CREATE TABLE IF NOT EXISTS context_object (
  ref TEXT PRIMARY KEY, owner_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
  version TEXT NOT NULL, goal TEXT NOT NULL, content TEXT NOT NULL, sha TEXT NOT NULL,
  UNIQUE(owner_id,kind,name,version)
);
CREATE TABLE IF NOT EXISTS context_policy (
  ref TEXT PRIMARY KEY REFERENCES context_object(ref),
  state TEXT NOT NULL CHECK(state IN ('bound','unbound','deleted','revoked')),
  permissions TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS context_inspection (
  ref TEXT PRIMARY KEY REFERENCES context_object(ref), state TEXT NOT NULL, proof TEXT NOT NULL,
  concepts TEXT NOT NULL, search_index TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS context_projection (
  scope TEXT PRIMARY KEY, permitted TEXT NOT NULL REFERENCES context_object(ref)
);
CREATE TABLE IF NOT EXISTS context_guard (
  tenant TEXT PRIMARY KEY, reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS context_meter (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL, actor TEXT NOT NULL, fingerprint TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE, category TEXT NOT NULL, started BIGINT NOT NULL, deadline BIGINT NOT NULL,
  finished BIGINT NOT NULL, units BIGINT NOT NULL, reserved BIGINT NOT NULL, bytes BIGINT NOT NULL, state TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS context_usage_window ON context_meter(tenant,finished,units,bytes);
CREATE INDEX IF NOT EXISTS context_tenant_state ON context_meter(tenant,state,units,bytes);
CREATE INDEX IF NOT EXISTS context_usage_active ON context_meter(state,deadline,tenant,units,bytes);
CREATE TABLE IF NOT EXISTS context_plan (
  id TEXT PRIMARY KEY, actor TEXT NOT NULL, spec TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS context_lease (
  id TEXT PRIMARY KEY, actor TEXT NOT NULL, plan TEXT NOT NULL, slot INTEGER NOT NULL,
  deadline BIGINT NOT NULL, receipt TEXT NOT NULL, UNIQUE(plan,slot)
);
CREATE TABLE IF NOT EXISTS context_event (
  id TEXT PRIMARY KEY, actor TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL
);

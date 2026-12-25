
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
-- 只从可验证的公开审批恢复所有者，不能按同名草稿认领。
INSERT INTO repository_profile(owner_id,skill_id,visibility,published,revision)
SELECT MIN(s.owner_id),s.skill_id,'public',1,1
FROM publication p JOIN skill_version v ON v.skill_id=p.skill_id AND v.version=p.version AND v.manifest_digest=p.approved_digest
JOIN private_skill s ON s.skill_id=v.skill_id AND s.version=v.version AND s.manifest_digest=v.manifest_digest
JOIN publication_review a ON a.private_id=s.id AND a.state='approved' AND a.reviewer<>s.owner_id
  AND a.channel=p.channel AND a.app=p.app AND a.purpose=p.purpose
GROUP BY s.skill_id HAVING COUNT(DISTINCT s.owner_id)=1
ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS resource_usage_v1 (
 delivery_id TEXT NOT NULL REFERENCES delivery(delivery_id), actor_hash TEXT NOT NULL, database_hash TEXT NOT NULL,
 source_digest TEXT NOT NULL, uid_hash TEXT NOT NULL, bytes INTEGER NOT NULL CHECK(bytes>0), obtained BIGINT NOT NULL,
 PRIMARY KEY(delivery_id,uid_hash));
CREATE INDEX IF NOT EXISTS usage_by_scope_v1 ON resource_usage_v1(actor_hash,database_hash,obtained);

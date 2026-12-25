CREATE TABLE IF NOT EXISTS artifact_object_v1 (
 author TEXT NOT NULL, doc TEXT NOT NULL, sha TEXT NOT NULL, engine TEXT NOT NULL, scanned BIGINT NOT NULL,
 PRIMARY KEY(author,doc,sha));
CREATE TABLE IF NOT EXISTS artifact_head_v1 (
 doc TEXT PRIMARY KEY, author TEXT NOT NULL, sha TEXT NOT NULL, epoch INTEGER NOT NULL, withdrawn INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS artifact_acl_v1 (
 doc TEXT NOT NULL, reader TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(doc,reader,scope));
CREATE TABLE IF NOT EXISTS artifact_event_v1 (
 author TEXT NOT NULL, operation TEXT NOT NULL, doc TEXT NOT NULL, epoch INTEGER NOT NULL, intent TEXT NOT NULL,
 action TEXT NOT NULL, sha TEXT NOT NULL, changed BIGINT NOT NULL, PRIMARY KEY(author,operation));
CREATE TABLE IF NOT EXISTS artifact_ticket_v1 (
 id TEXT PRIMARY KEY, actor TEXT NOT NULL, doc TEXT NOT NULL, epoch INTEGER NOT NULL, sha TEXT NOT NULL,
 scope TEXT NOT NULL, expires BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS artifact_ticket_expiry ON artifact_ticket_v1(expires);

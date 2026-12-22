BEGIN;
CREATE TABLE IF NOT EXISTS synthetic_document_v1 (
 doc text PRIMARY KEY, author text NOT NULL, body_sha text NOT NULL, kb text NOT NULL, knowledge text NOT NULL,
 epoch integer NOT NULL DEFAULT 1 CHECK (epoch>0), UNIQUE(kb), UNIQUE(knowledge));
CREATE TABLE IF NOT EXISTS synthetic_reader_v1 (
 doc text REFERENCES synthetic_document_v1, reader text, PRIMARY KEY(doc,reader));
CREATE TABLE IF NOT EXISTS synthetic_change_v1 (
 actor text, operation text, doc text REFERENCES synthetic_document_v1, intent text NOT NULL,
 epoch integer NOT NULL, PRIMARY KEY(actor,operation));
GRANT SELECT,INSERT ON synthetic_document_v1,synthetic_change_v1 TO openskill_runtime;
GRANT UPDATE(epoch) ON synthetic_document_v1 TO openskill_runtime;
GRANT SELECT,INSERT,DELETE ON synthetic_reader_v1 TO openskill_runtime;
CREATE TABLE IF NOT EXISTS synthetic_history_v1 (
 doc text NOT NULL, epoch integer NOT NULL, kb text NOT NULL, knowledge text NOT NULL, body_sha text NOT NULL,
 PRIMARY KEY(doc,epoch));
GRANT SELECT,INSERT ON synthetic_history_v1 TO openskill_runtime;
GRANT UPDATE(kb,knowledge,body_sha) ON synthetic_document_v1 TO openskill_runtime;
COMMIT;

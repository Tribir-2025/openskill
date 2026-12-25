BEGIN;
\ir artifact-schema.sql
\ir upgrade-resource-usage.sql
GRANT SELECT,INSERT ON artifact_object_v1,artifact_head_v1,artifact_acl_v1,artifact_event_v1,artifact_ticket_v1,resource_usage_v1 TO openskill_runtime;
GRANT UPDATE(scanned,engine) ON artifact_object_v1 TO openskill_runtime;
GRANT UPDATE(sha,epoch,withdrawn) ON artifact_head_v1 TO openskill_runtime;
GRANT DELETE ON artifact_acl_v1,artifact_ticket_v1 TO openskill_runtime;
COMMIT;

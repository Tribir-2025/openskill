-- 只对已有的 OpenSkill 专用库执行。原记录保持 NULL，原摘要和读库权益不变。
ALTER TABLE dataset_record ADD COLUMN IF NOT EXISTS question_json TEXT;

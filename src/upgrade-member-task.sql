-- 仅供已建表的 OpenSkill 专用库。停用旧工作进程后执行。
-- 旧任务无法由会话摘要还原其登录代次，不填造身份，保留原记录待核对。
ALTER TABLE guest_task ADD COLUMN IF NOT EXISTS owner_digest TEXT;
-- 旧任务没有经过接收方和用途筛选，不由输入引用推测宿主。
ALTER TABLE guest_task ADD COLUMN IF NOT EXISTS delivery_host TEXT;
CREATE INDEX IF NOT EXISTS guest_work_by_owner ON guest_task(owner_digest) WHERE state IN ('pending','running');

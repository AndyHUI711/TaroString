-- v7 -> v8：穿线预约（待穿 / 已完成）
--
-- 做的事：
--   1. string_jobs 加 status：'pending' = 已登记预约、还没穿；'done' = 已完成（旧记录默认 done）
--   2. 预约记录 is_current = 0：还没穿，不是「现在拍上这根」，客户也不能先记使用时长
--   3. 真正穿完后调 complete 接口，把 status 置 done、strung_at 写成实际完成时刻
--
-- 老数据不受影响：没有 status 列时默认值都是 'done'，行为和以前一致。

ALTER TABLE string_jobs ADD COLUMN status TEXT NOT NULL DEFAULT 'done';

-- 旧行全部视为已完成
UPDATE string_jobs SET status = 'done' WHERE status IS NULL OR status = '';

CREATE INDEX IF NOT EXISTS idx_jobs_status ON string_jobs(status);

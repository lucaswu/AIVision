-- v10_task_error_code.sql
-- 任务分批执行与断点续跑：记录失败类别与原始错误详情，供界面展示失败原因。
-- error_message 改为存放面向用户的说明和处理建议，原始错误/推理服务日志移到 error_detail。

ALTER TABLE task ADD COLUMN IF NOT EXISTS error_code VARCHAR(64);    -- 失败类别，如 DISK_FULL、INFERENCE_UNAVAILABLE、FILES_FAILED
ALTER TABLE task ADD COLUMN IF NOT EXISTS error_detail TEXT;         -- 原始错误与推理服务日志

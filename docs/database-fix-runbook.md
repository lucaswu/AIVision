# 数据库现状问题修复 —— 线上操作手册

| 项 | 内容 |
|---|---|
| 适用对象 | 已部署到客户现场、正在运行的 AIVision 环境 |
| 前置文档 | [database-design.md](database-design.md) 第 7 节「现状问题与改进建议」 |
| 目标 | 业务不停机，逐项修复数据库现状问题；每一步都可验证、可回滚 |
| 数据库 | PostgreSQL 14.12（`docker-compose.prod.yml`） |

---

## 0. 总览

### 0.1 问题与步骤对照

| 文档问题 | 处理方式 | 对应步骤 | 需要发版 | 需要停机 |
|---|---|---|---|---|
| 1 init SQL 不完整 / 依赖 ddl-auto | 补全 init SQL，建变更登记表，最后切换为 validate | 1.1、1.3、3.4 | 是 | 否 |
| 2 用户字段无外键 | 不加外键；删除用户改为禁用，修正 `owner_id='admin'` | 3.1 | 是 | 否 |
| 3 thumbnail_task 无外键 | 先加固代码，再清理孤儿数据、在线加外键 | 2.1 | 是 | 否 |
| 4 JSON 用 TEXT | **本次不处理** | — | — | — |
| 5 状态大小写 / 无 CHECK | 改默认值，在线加 CHECK 约束 | 1.2、2.2 | 否 | 否 |
| 6 字段长度不一致 | 实体对齐为 255，数据库不动 | 1.3 | 是 | 否 |
| 7 废弃 weld_id | 分两次发版：先停用，再删列 | 3.3 | 是 | 否 |
| 8 字段语义不符 | 加列注释，不改名 | 1.2 | 否 | 否 |
| 9 重跑覆盖人工修改 | 新增 `source` 列，并修改重跑逻辑 | 3.2 | 是 | 否 |
| — | 补 `updated_at` 触发器（可选） | 2.3 | 否 | 否 |

### 0.2 执行顺序

```
阶段0 备份+体检 ──▶ 阶段1 零影响修复（1次发版） ──▶ 阶段2 在线补约束（低峰执行）
                                                        │
                       阶段3 业务行为修复（逐项发版，需先确认决策）◀──┘
```

阶段 0~2 不改变任何业务行为。阶段 3 的每一项都是独立的发版，可以分别排期。

### 0.3 关于版本管理（与先前方案的调整）

先前方案建议引入 Flyway。考虑到 Flyway 在**应用启动时**执行迁移：一旦某个 DDL 因 `lock_timeout` 失败，应用就起不来，等于造成故障。客户现场不能接受这种风险，因此本手册改为：

- **由运维在低峰时段手工执行**带版本号的 SQL 脚本（`v10` 起，接续已有的 v2~v9）；
- 用一张 `schema_change_log` 表登记已执行的版本，替代人工记录；
- 全部修复完成、表结构稳定后，再评估是否引入 Flyway（届时可直接以最新版本做 baseline）。

---

## 1. 通用规范（每一步都要遵守）

### 规范A 环境变量

不同现场的库名和账号不同，先确认再设置：

```bash
# 标准部署（docker-compose.prod.yml）
export PG_CONTAINER=ai-detection-postgres
export PG_USER=aiuser
export PG_DB=ai_detection

# 火电现场（见 huodian-postgres-migration.md）
# export PG_CONTAINER=ai-detection-postgres   # 迁到98后为 postgres18
# export PG_USER=root
# export PG_DB=hjpp
```

**进入交互式 psql**：

```bash
docker exec -it $PG_CONTAINER psql -U $PG_USER -d $PG_DB
```

**执行脚本文件**（出错立即停止）：

```bash
docker exec -i $PG_CONTAINER psql -U $PG_USER -d $PG_DB -v ON_ERROR_STOP=1 < v10_xxx.sql
```

### 规范B 执行前检查（每次执行 DDL 之前都跑一遍）

```sql
-- 1) 是否有长事务：长事务会让 DDL 拿不到锁
SELECT pid, now() - xact_start AS duration, state, left(query, 80) AS query
FROM pg_stat_activity
WHERE datname = current_database()
  AND xact_start < now() - interval '1 minute'
ORDER BY xact_start;

-- 2) 当前是否有检测任务在跑：尽量避开 PROCESSING 的任务
SELECT task_id, task_name, status, progress, updated_at
FROM task WHERE status = 'PROCESSING';
```

有长事务或正在运行的任务时，等它们结束后再执行。

### 规范C 锁超时保护

所有 DDL 脚本开头都要设置：

```sql
SET lock_timeout = '3s';         -- 3 秒拿不到锁就放弃，不会把应用请求堵在后面
SET statement_timeout = '10min'; -- 防止单条语句失控
```

出现 `canceling statement due to lock timeout` 属于**正常保护**：数据没有任何变化，等一两分钟后重新执行即可。

### 规范D 执行时间窗口

- 选择客户业务低峰时段（例如夜间），并提前与现场确认没有大批量检测任务；
- 每步执行后立即运行该步的「验证」SQL，结果截图存档；
- 每步都在第 9 节的执行记录表中登记。

---

## 2. 阶段 0（步骤 0.A~0.C）：备份与只读体检

> 本阶段只读，不改任何数据，可在任何时间执行。

### 0.A 全量备份

```bash
BACKUP_DIR=/opt/aivision-backup/$(date +%Y%m%d_%H%M)
mkdir -p $BACKUP_DIR
df -h $BACKUP_DIR        # 确认剩余空间大于库大小的 2 倍

# 全量（自定义格式，可选择性恢复）
docker exec $PG_CONTAINER pg_dump -U $PG_USER -d $PG_DB -Fc > $BACKUP_DIR/full.dump
# 仅表结构（用于对比、补全 init SQL）
docker exec $PG_CONTAINER pg_dump -U $PG_USER -d $PG_DB -s > $BACKUP_DIR/schema.sql

ls -lh $BACKUP_DIR       # 确认 full.dump 不是 0 字节
```

**每个阶段开始前都要重新做一次全量备份。**

### 0.B 搭建演练库（强烈建议）

用线上备份恢复出一套临时库。所有脚本先在这里跑通，并记录每一步的耗时：

```bash
docker run -d --name pg-rehearsal -e POSTGRES_PASSWORD=rehearsal -p 25499:5432 postgres:14.12-alpine
sleep 5
docker exec pg-rehearsal createdb -U postgres $PG_DB
docker exec -i pg-rehearsal pg_restore -U postgres -d $PG_DB --no-owner < $BACKUP_DIR/full.dump
```

演练结束后执行 `docker rm -f pg-rehearsal` 删除。

### 0.C 体检 SQL

把输出结果保存下来，后续步骤会用到。

```sql
-- A. 版本与表规模
SELECT version();
SELECT relname AS table_name, n_live_tup AS rows,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC;

-- B. 管理员账号（3.1 要用到真实的管理员 user_id）
SELECT user_id, username, role, status FROM users WHERE role = 'ADMIN';

-- C. 孤儿数据：缩略图任务指向已删除的文件（2.1）
SELECT count(*) AS orphan_thumbnail_tasks
FROM thumbnail_task t
WHERE NOT EXISTS (SELECT 1 FROM file f WHERE f.file_id = t.file_id);

-- D. 用户字段指向不存在的用户（3.1）
SELECT 'project.owner_id' AS col, owner_id AS val, count(*) FROM project p
 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = p.owner_id) GROUP BY owner_id
UNION ALL
SELECT 'task.user_id', user_id, count(*) FROM task t
 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = t.user_id) GROUP BY user_id
UNION ALL
SELECT 'file.user_id', user_id, count(*) FROM file f
 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = f.user_id) GROUP BY user_id
UNION ALL
SELECT 'directory.user_id', user_id, count(*) FROM directory d
 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = d.user_id) GROUP BY user_id
UNION ALL
SELECT 'report.user_id', user_id, count(*) FROM report r
 WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = r.user_id) GROUP BY user_id;

-- E. 状态字段的实际取值（2.2 加 CHECK 之前必须确认）
SELECT 'task.status' AS col, status AS val, count(*) FROM task GROUP BY status
UNION ALL SELECT 'task_file.status', status, count(*) FROM task_file GROUP BY status
UNION ALL SELECT 'task_file.review_status', review_status, count(*) FROM task_file GROUP BY review_status
UNION ALL SELECT 'report.status', status, count(*) FROM report GROUP BY status
UNION ALL SELECT 'users.role', role, count(*) FROM users GROUP BY role
UNION ALL SELECT 'users.status', status, count(*) FROM users GROUP BY status
UNION ALL SELECT 'user_project_permission.permission', permission, count(*) FROM user_project_permission GROUP BY permission
UNION ALL SELECT 'thumbnail_task.status', status, count(*) FROM thumbnail_task GROUP BY status
ORDER BY 1, 2;

-- F. weld_id 是否都已回填到 weld_joint（3.3）
SELECT count(*) AS not_backfilled
FROM task_file tf
WHERE tf.weld_id IS NOT NULL AND tf.weld_id <> ''
  AND NOT EXISTS (SELECT 1 FROM weld_joint wj WHERE wj.task_file_id = tf.task_file_id);

-- G. 现有约束与索引（确认是否已存在，避免重复）
SELECT conrelid::regclass AS table_name, conname, contype
FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2;
SELECT tablename, indexname FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1, 2;

-- H. 关键列是否存在（ddl-auto 补的列，确认线上已有）
SELECT table_name, column_name, data_type, character_maximum_length, is_nullable, column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('users','user_project_permission','project','directory','file','thumbnail_task',
                     'task','task_file','defect_record','weld_joint','report')
ORDER BY table_name, ordinal_position;
```

**判断标准**

| 检查项 | 期望 | 不符合时怎么办 |
|---|---|---|
| B | 至少有 1 个管理员 | 记下要作为默认负责人的 user_id |
| C | 任意数量 | 在 2.1 中清理 |
| D | 只有 `owner_id='admin'`，或少量已删除用户的残留 | 3.1 只修 `admin`；其他残留登记在案，不处理 |
| E | 全是大写的合法枚举值；`review_status` 允许 NULL | 有小写或未知值时，在 2.2 中先修数据；出现未知值先停下来查原因 |
| F | 0 | 不为 0 时，3.3 之前先补跑 v9 的回填部分 |

---

## 3. 阶段 1：零影响修复

### 1.1 建立变更登记表（v10）

```sql
-- v10_schema_change_log.sql
SET lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS schema_change_log (
    version     VARCHAR(20) PRIMARY KEY,
    description TEXT,
    applied_at  TIMESTAMP DEFAULT now(),
    applied_by  TEXT DEFAULT current_user
);

-- 登记历史版本（之前已执行过的 v2~v9 统一记为基线）
INSERT INTO schema_change_log (version, description)
VALUES ('v9', '基线：init_database.sql + v2~v9 已执行')
ON CONFLICT (version) DO NOTHING;

INSERT INTO schema_change_log (version, description)
VALUES ('v10', '建立 schema_change_log 变更登记表')
ON CONFLICT (version) DO NOTHING;
```

- 影响：新建一张空表，与业务无关。`ddl-auto=update` 不会删除实体之外的表。
- 验证：`SELECT * FROM schema_change_log ORDER BY applied_at;`
- 回滚：`DROP TABLE schema_change_log;`

> 之后每个脚本的末尾都要插入一行自己的版本号，开头也可以先查一下自己是否已执行过。

### 1.2 修正默认值并补列注释（v11）

```sql
-- v11_defaults_and_comments.sql
SET lock_timeout = '3s';

-- 问题5：默认值改为大写，与 JPA 写入值一致（只改元数据，毫秒级）
ALTER TABLE task      ALTER COLUMN status SET DEFAULT 'PENDING';
ALTER TABLE task_file ALTER COLUMN status SET DEFAULT 'PENDING';

-- 问题8：字段语义写进数据库注释，不改字段名
COMMENT ON COLUMN task.task_report        IS '推理结果JSON文件的相对路径(result_<taskId>.json)，文件默认保留3天';
COMMENT ON COLUMN task_file.report_path   IS '预留，未使用';
COMMENT ON COLUMN task_file.vision_result IS 'AI原始检测结果JSON：{metadata:{...}, results:[{strName, vvContour}]}';
COMMENT ON COLUMN task_file.manual_result IS '人工修正后的检测结果JSON，结构同vision_result；有值时报告统计以此为准';
COMMENT ON COLUMN task_file.weld_id       IS '已废弃，焊口编号见 weld_joint 表';
COMMENT ON COLUMN project.owner_id        IS '项目负责人user_id；第三方同步创建的项目为默认管理员';
COMMENT ON COLUMN defect_record.geometry  IS '标注区域JSON，如 {"type":"rect","x":..,"y":..,"w":..,"h":..}';

INSERT INTO schema_change_log (version, description)
VALUES ('v11', '状态默认值改大写；补充列注释')
ON CONFLICT (version) DO NOTHING;
```

- 影响：`ALTER ... SET DEFAULT` 需要一瞬间的排它锁，由 `lock_timeout` 兜底。
- 验证：
  ```sql
  SELECT table_name, column_name, column_default FROM information_schema.columns
  WHERE (table_name, column_name) IN (('task','status'),('task_file','status'));
  -- 期望 column_default = 'PENDING'::character varying
  ```
- 回滚：`ALTER TABLE task ALTER COLUMN status SET DEFAULT 'pending';`（task_file 同理）。注释不需要回滚。

### 1.3 代码与文件修改（随下一次常规发版）

只改代码和仓库文件，**不执行任何线上 SQL**。

| 修改 | 文件 | 说明 |
|---|---|---|
| 字段长度对齐 | `model/User.java`、`model/UserProjectPermission.java` | `user_id`、`id` 的 `length = 36` 改为 `255`。`ddl-auto=update` 不会修改已有列的长度，所以对数据库无影响 |
| 补全 init SQL | `deploy/sql/init_database.sql` | 以 0.A 导出的线上 `schema.sql` 为准，补上 `thumbnail_task`、4 张 `training_*` 表、`schema_change_log`，以及 `project.third_party_*`、`file.thumbnail_path / upload_session_id / upload_key`、`directory.sort_order`、`task_file.film_pixel_value / film_resolution / specification / inspection_date / normalized_snr / user_rotation / user_flip`、`idx_task_file_weld_id` 等。只影响**新部署** |
| init SQL 中的触发器 | 同上 | `CREATE TRIGGER` 前加 `DROP TRIGGER IF EXISTS`，使脚本可以重复执行 |

验证：在演练库（0.B）上用新的 init SQL 建一个**空库**，导出它的表结构和线上的 `schema.sql` 做 diff，除数据外应当一致。

```bash
diff <(grep -vE '^--|^$' schema_from_new_init.sql) <(grep -vE '^--|^$' $BACKUP_DIR/schema.sql)
```

---

## 4. 阶段 2：在线补约束

> 开始前：重新做全量备份（0.A）并完成执行前检查（规范B）。每个脚本都先在演练库上跑一遍。

### 2.1 thumbnail_task 补外键（问题3）

#### 第一步：先发版加固代码（必须先于加外键）

加外键后，如果文件被删除，对应的缩略图任务会被级联删除。目前 `drainQueue()` 循环调用同类中的 `processQueuedTask()`，属于类内自调用，`@Transactional` 并不生效，每次 `save` 都是独立事务。如果正在处理的任务对应的文件被删除，任务行会被级联删除，随后 `save(task)` 会变成 INSERT，触发外键冲突，异常会中断本轮队列里剩余的任务。

需要修改 `service/ThumbnailService.java`：

1. `drainQueue()` 中对每个任务单独捕获异常，一个任务失败不影响同批其他任务：
   ```java
   for (ThumbnailTask task : tasks) {
       try {
           processQueuedTask(task.getTaskId());
       } catch (DataIntegrityViolationException e) {
           logger.info("ThumbnailService: 文件已删除，跳过缩略图任务 taskId={}", task.getTaskId());
       } catch (Exception e) {
           logger.warn("ThumbnailService: 处理缩略图任务异常 taskId={}", task.getTaskId(), e);
       }
   }
   ```
2. `enqueueBatch()` 同样捕获 `DataIntegrityViolationException`，避免极端情况下（文件上传后立刻被删除）影响上传接口的返回。

该版本上线并稳定运行后，再执行下面的 SQL。

#### 第二步：清理孤儿数据并加外键（v12）

```sql
-- v12_thumbnail_task_fk.sql
SET lock_timeout = '3s';

-- 1) 备份将被清理的孤儿行
CREATE TABLE IF NOT EXISTS bak_v12_thumbnail_task_orphan AS
SELECT t.* FROM thumbnail_task t
WHERE NOT EXISTS (SELECT 1 FROM file f WHERE f.file_id = t.file_id);

-- 2) 清理孤儿行 + 加外键（NOT VALID：不扫描存量数据，只需一瞬间的锁）
BEGIN;
DELETE FROM thumbnail_task t
WHERE NOT EXISTS (SELECT 1 FROM file f WHERE f.file_id = t.file_id);

ALTER TABLE thumbnail_task
    ADD CONSTRAINT fk_thumbnail_task_file
    FOREIGN KEY (file_id) REFERENCES file(file_id) ON DELETE CASCADE
    NOT VALID;
COMMIT;

-- 3) 校验存量数据（SHARE UPDATE EXCLUSIVE 锁，不阻塞业务读写）
ALTER TABLE thumbnail_task VALIDATE CONSTRAINT fk_thumbnail_task_file;

INSERT INTO schema_change_log (version, description)
VALUES ('v12', 'thumbnail_task.file_id 外键 ON DELETE CASCADE')
ON CONFLICT (version) DO NOTHING;
```

- 如果 `VALIDATE` 报错：说明在第 2 步和第 3 步之间又有文件被删除，产生了新的孤儿行。重新执行一次第 2 步中的 `DELETE`，再执行 `VALIDATE` 即可。
- 验证：
  ```sql
  SELECT conname, convalidated FROM pg_constraint WHERE conname = 'fk_thumbnail_task_file';
  -- 期望 convalidated = true
  ```
- 回滚：
  ```sql
  ALTER TABLE thumbnail_task DROP CONSTRAINT IF EXISTS fk_thumbnail_task_file;
  -- 孤儿行一般不需要恢复；确需恢复时：
  -- INSERT INTO thumbnail_task SELECT * FROM bak_v12_thumbnail_task_orphan ON CONFLICT DO NOTHING;
  ```
- 稳定运行 2 周后，删除备份表 `bak_v12_thumbnail_task_orphan`。

### 2.2 状态字段补 CHECK 约束（问题5，v13）

**前提**：体检 E 的结果中只有大写合法值。如有小写值，先执行修正：

```sql
-- 小写修正：数据量小时直接执行；task_file 超过 10 万行时按批执行（见下方注释）
UPDATE task      SET status = upper(status) WHERE status <> upper(status);
UPDATE task_file SET status = upper(status) WHERE status <> upper(status);
-- 分批写法：
-- UPDATE task_file SET status = upper(status)
--  WHERE task_file_id IN (SELECT task_file_id FROM task_file WHERE status <> upper(status) LIMIT 5000);
-- 重复执行，直到影响 0 行
```

```sql
-- v13_status_check_constraints.sql
SET lock_timeout = '3s';

-- 第一步：NOT VALID 方式添加（每条只锁一瞬间）
ALTER TABLE task ADD CONSTRAINT chk_task_status
    CHECK (status IN ('PENDING','PROCESSING','COMPLETED','FAILED')) NOT VALID;
ALTER TABLE task_file ADD CONSTRAINT chk_task_file_status
    CHECK (status IN ('PENDING','PROCESSING','COMPLETED','FAILED')) NOT VALID;
ALTER TABLE task_file ADD CONSTRAINT chk_task_file_review_status
    CHECK (review_status IN ('PENDING','CONFIRMED')) NOT VALID;
ALTER TABLE report ADD CONSTRAINT chk_report_status
    CHECK (status IN ('PENDING','COMPLETED','ARCHIVED')) NOT VALID;
ALTER TABLE users ADD CONSTRAINT chk_users_role
    CHECK (role IN ('ADMIN','INSPECTOR')) NOT VALID;
ALTER TABLE users ADD CONSTRAINT chk_users_status
    CHECK (status IN ('ACTIVE','DISABLED')) NOT VALID;
ALTER TABLE user_project_permission ADD CONSTRAINT chk_permission_value
    CHECK (permission IN ('READ_ONLY','READ_WRITE')) NOT VALID;
ALTER TABLE thumbnail_task ADD CONSTRAINT chk_thumbnail_task_status
    CHECK (status IN ('PENDING','PROCESSING','DONE','FAILED','ABANDONED')) NOT VALID;

-- 第二步：校验存量数据（不阻塞读写）
ALTER TABLE task                    VALIDATE CONSTRAINT chk_task_status;
ALTER TABLE task_file               VALIDATE CONSTRAINT chk_task_file_status;
ALTER TABLE task_file               VALIDATE CONSTRAINT chk_task_file_review_status;
ALTER TABLE report                  VALIDATE CONSTRAINT chk_report_status;
ALTER TABLE users                   VALIDATE CONSTRAINT chk_users_role;
ALTER TABLE users                   VALIDATE CONSTRAINT chk_users_status;
ALTER TABLE user_project_permission VALIDATE CONSTRAINT chk_permission_value;
ALTER TABLE thumbnail_task          VALIDATE CONSTRAINT chk_thumbnail_task_status;

INSERT INTO schema_change_log (version, description)
VALUES ('v13', '状态/枚举字段 CHECK 约束')
ON CONFLICT (version) DO NOTHING;
```

- 说明：`CHECK (x IN (...))` 允许 NULL，因此 `review_status`、`report.status` 等可空字段的存量 NULL 不受影响。
- 验证：
  ```sql
  SELECT conrelid::regclass, conname, convalidated FROM pg_constraint
  WHERE conname LIKE 'chk_%' ORDER BY 1;   -- 全部 convalidated = true
  ```
- 回滚：`ALTER TABLE <表> DROP CONSTRAINT IF EXISTS <约束名>;`
- ⚠️ **新增的开发约定**：以后在 Java 枚举里加新值时，必须**先**执行脚本放宽对应的 CHECK 约束，**再**发版，否则新值写入时会报错。这条约定要写进开发规范。

### 2.3 补 updated_at 触发器（可选，v14）

JPA 已经会维护这些表的 `updated_at`。只有当需要用 SQL 直接改数据、并希望时间戳自动更新时才执行本步。

```sql
-- v14_updated_at_triggers.sql
SET lock_timeout = '3s';

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['users','user_project_permission','defect_record','weld_joint','thumbnail_task']
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS update_%1$s_updated_at ON %1$I', t);
    EXECUTE format('CREATE TRIGGER update_%1$s_updated_at BEFORE UPDATE ON %1$I
                    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()', t);
  END LOOP;
END $$;

INSERT INTO schema_change_log (version, description)
VALUES ('v14', '补充 updated_at 触发器')
ON CONFLICT (version) DO NOTHING;
```

- 验证：`SELECT tgrelid::regclass, tgname FROM pg_trigger WHERE tgname LIKE 'update_%_updated_at';`
- 回滚：对上面 5 张表分别执行 `DROP TRIGGER IF EXISTS update_<表>_updated_at ON <表>;`

---

## 5. 阶段 3：业务行为修复

> 每一项都是一次独立发版，可以分别排期。**标注「待确认」的地方需要先由产品或项目负责人确认。**

### 3.1 用户相关字段（问题2）

**决定**：不给 `users` 加外键。原因是现在删除用户是物理删除（`UserService` 中的 `deleteById`），加了外键后，名下有项目或任务的用户会删除失败，这属于行为变更。改为从源头上不再产生孤儿数据。

**发版内容**

| 修改 | 位置 | 说明 |
|---|---|---|
| 删除用户改为禁用 | `UserService` 删除用户的方法 | 改为 `status = DISABLED`，同时删除其项目权限；登录时已校验状态。前端「删除」按钮改为「禁用」。**待确认**：是否需要保留真正的删除功能 |
| 同步项目的负责人 | `ProjectSyncService.createNewProject` | 不再硬编码 `"admin"`，改为配置项 `third-party.default-owner-id`，默认值取体检 B 查到的管理员 user_id |

**发版后执行数据修正（v15）**：必须在代码发版**之后**执行，否则同步任务还会继续写入 `admin`。

```sql
-- v15_fix_project_owner.sql
-- 将 :admin_id 替换为体检 B 中确认的管理员 user_id，例如 'admin-001'
SET lock_timeout = '3s';

CREATE TABLE IF NOT EXISTS bak_v15_project_owner AS
SELECT project_id, owner_id FROM project
WHERE owner_id = 'admin'
  AND NOT EXISTS (SELECT 1 FROM users WHERE user_id = 'admin');

UPDATE project SET owner_id = :'admin_id'
WHERE project_id IN (SELECT project_id FROM bak_v15_project_owner);

INSERT INTO schema_change_log (version, description)
VALUES ('v15', 'project.owner_id=admin 修正为真实管理员ID')
ON CONFLICT (version) DO NOTHING;
```

执行命令：

```bash
docker exec -i $PG_CONTAINER psql -U $PG_USER -d $PG_DB -v ON_ERROR_STOP=1 \
  -v admin_id='admin-001' < v15_fix_project_owner.sql
```

- 验证：重新运行体检 D，`project.owner_id = admin` 应该不再出现。
- 回滚：
  ```sql
  UPDATE project p SET owner_id = b.owner_id
  FROM bak_v15_project_owner b WHERE p.project_id = b.project_id;
  ```
- 历史上已被物理删除的用户留下的残留数据：只登记、不处理（不影响功能）。

### 3.2 重跑任务时保留人工修改（问题9）

**现状**：任务重跑时，`TaskProcessService` 对每张底片的 `defect_record`、`weld_joint` 先删后建；审核页保存时，`replaceDefectRecords` / `replaceWeldJoints` 也是整组替换。

**设计**：

- 两张表各新增 `source` 列：`AI` 或 `MANUAL`；
- 审核页保存的记录（整组替换）一律标为 `MANUAL`，表示「已人工确认过这组结果」；
- 任务重跑时，**待确认**的规则（建议方案）：
  - 底片已有 `MANUAL` 记录，或 `review_status = CONFIRMED`：**只更新** `vision_result` 等推理字段，**不重建**缺陷和焊口，避免 AI 结果与人工结果重复叠加；
  - 否则照旧先删后建（只删除 `source = 'AI'` 的记录）。

**数据库变更（v16）**：PG 11 及以上，新增带常量默认值的 NOT NULL 列只改元数据，毫秒级完成，不重写表。

```sql
-- v16_record_source.sql
SET lock_timeout = '3s';

ALTER TABLE defect_record ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'AI';
ALTER TABLE weld_joint    ADD COLUMN IF NOT EXISTS source VARCHAR(10) NOT NULL DEFAULT 'AI';

ALTER TABLE defect_record ADD CONSTRAINT chk_defect_record_source CHECK (source IN ('AI','MANUAL')) NOT VALID;
ALTER TABLE weld_joint    ADD CONSTRAINT chk_weld_joint_source    CHECK (source IN ('AI','MANUAL')) NOT VALID;
ALTER TABLE defect_record VALIDATE CONSTRAINT chk_defect_record_source;
ALTER TABLE weld_joint    VALIDATE CONSTRAINT chk_weld_joint_source;

COMMENT ON COLUMN defect_record.source IS 'AI=推理生成，MANUAL=审核页人工保存';
COMMENT ON COLUMN weld_joint.source    IS 'AI=OCR生成，MANUAL=审核页人工保存';

INSERT INTO schema_change_log (version, description)
VALUES ('v16', 'defect_record/weld_joint 新增 source 来源列')
ON CONFLICT (version) DO NOTHING;
```

**存量数据（待确认）**：历史记录无法区分是 AI 生成还是人工修改的，执行 v16 后全部为 `AI`。如果希望已确认底片的记录受到保护，可以额外执行：

```sql
UPDATE defect_record d SET source = 'MANUAL'
FROM task_file tf
WHERE d.task_file_id = tf.task_file_id AND tf.review_status = 'CONFIRMED' AND d.source = 'AI';
-- weld_joint 同理；数据量大时参照 2.2 中的分批写法执行
```

**发版内容**

| 位置 | 修改 |
|---|---|
| `model/DefectRecord.java`、`model/WeldJoint.java` | 新增 `source` 字段，默认 `"AI"` |
| `DefectRecordService.replaceDefectRecords`、`WeldJointService.replaceWeldJoints` | 保存时设置 `source = "MANUAL"` |
| `TaskProcessService.saveDefectRecordsFromVisionResult`、`saveWeldJointsFromOcrPairs` | 按上面的重跑规则判断；需要删除时改用 `deleteByTaskFileIdAndSource(taskFileId, "AI")` |
| `DefectRecordRepository`、`WeldJointRepository` | 新增 `deleteByTaskFileIdAndSource`、`existsByTaskFileIdAndSource` |

**顺序**：v16 必须**紧挨着**发版前执行。中间间隔越长，被旧代码标成 `AI` 的人工记录就越多。

- 验证：在演练环境中，人工修改一张底片后重跑任务，确认缺陷记录被保留且没有重复。
- 回滚：直接回退代码即可，旧代码会忽略 `source` 列。确需删除该列时：
  ```sql
  ALTER TABLE defect_record DROP COLUMN IF EXISTS source;
  ALTER TABLE weld_joint    DROP COLUMN IF EXISTS source;
  ```

### 3.3 删除废弃字段 weld_id（问题7）：分两次发版

#### 第一次发版：代码停用该字段

1. 体检 F 的结果必须为 0。如果不为 0，先补跑 v9 的回填部分：
   ```sql
   INSERT INTO weld_joint (weld_joint_id, task_file_id, weld_no, sort_order, created_at, updated_at)
   SELECT gen_random_uuid()::text, tf.task_file_id, tf.weld_id, 0, NOW(), NOW()
   FROM task_file tf
   WHERE tf.weld_id IS NOT NULL AND tf.weld_id <> ''
     AND NOT EXISTS (SELECT 1 FROM weld_joint wj WHERE wj.task_file_id = tf.task_file_id);
   ```
2. 修改代码：
   - 从 `model/TaskFile.java` 删除 `weldId` 字段、getter/setter，以及 `@Index(name = "idx_task_file_weld_id")`。不删 `@Index` 的话，`ddl-auto=update` 每次启动都会把索引建回来。已确认除实体自身外没有其他代码读写 `weldId`；前端 `ImageEditorViewer.tsx` 里的 `'weldId'` 只是 OCR 选框的字段名，与该列无关。
   - 从 `deploy/sql/init_database.sql` 中删除 `weld_id` 列的定义，以及 v9 回填块里引用 `tf.weld_id` 的 INSERT。**否则新部署时脚本会因为列不存在而报错。**
3. 发版后，数据库里的列和索引还在，只是不再被读写。回滚只需要回退代码。

#### 第二次发版后约 2 周：删除列（v17）

```sql
-- v17_drop_task_file_weld_id.sql
-- 1) 备份数据
CREATE TABLE IF NOT EXISTS bak_v17_task_file_weld_id AS
SELECT task_file_id, weld_id FROM task_file WHERE weld_id IS NOT NULL AND weld_id <> '';

-- 2) 在线删除索引（不能放在事务里执行）
DROP INDEX CONCURRENTLY IF EXISTS idx_task_file_weld_id;

-- 3) 删除列（只改元数据，需要一瞬间的排它锁）
SET lock_timeout = '3s';
ALTER TABLE task_file DROP COLUMN IF EXISTS weld_id;

INSERT INTO schema_change_log (version, description)
VALUES ('v17', '删除废弃列 task_file.weld_id 及索引')
ON CONFLICT (version) DO NOTHING;
```

> `DROP INDEX CONCURRENTLY` 不能在事务块中执行。用 `psql -f` 执行时不要加 `--single-transaction`。

- 验证：`SELECT column_name FROM information_schema.columns WHERE table_name='task_file' AND column_name='weld_id';` 应返回 0 行。
- 回滚：
  ```sql
  ALTER TABLE task_file ADD COLUMN IF NOT EXISTS weld_id VARCHAR(100);
  UPDATE task_file t SET weld_id = b.weld_id FROM bak_v17_task_file_weld_id b
  WHERE t.task_file_id = b.task_file_id;
  CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_task_file_weld_id ON task_file(weld_id);
  ```

### 3.4 切换为 ddl-auto=validate（问题1收尾）

**前提**：

- 3.1~3.3 都已完成（或明确不做），表结构不再频繁变化；
- 演练库上已验证：用最新的 init SQL 加 v10~v17 建出的空库，应用以 `validate` 模式能正常启动；
- 线上库导出的表结构在演练库上以 `validate` 模式也能正常启动。

**操作**：只改环境变量，不需要重新构建镜像。

```yaml
# docker-compose.prod.yml → api-gateway.environment
- SPRING_JPA_HIBERNATE_DDL_AUTO=validate
```

```bash
docker compose -f docker-compose.prod.yml up -d api-gateway
docker logs -f ai-detection-gateway   # 观察启动日志，确认没有 SchemaManagementException
```

- 回滚：把环境变量改回 `update`，或删除该行（默认就是 `update`），再执行 `up -d api-gateway`。
- 切换后的**开发约定**：实体新增或修改字段时，必须先写好对应的 `vN` 脚本并在线上执行，然后才能发版，否则应用启动会失败。

---

## 6. 本次不处理的问题

**问题4：JSON 字段 TEXT 改 jsonb**。改类型需要重写整张 `task_file` 表，期间长时间锁表；而且目前没有按 JSON 内容查询的需求，收益不足以抵消风险。将来有需求时的在线做法是：

1. 新增 `xxx_jsonb JSONB` 列（只改元数据）；
2. 代码双写；
3. 后台分批回填历史数据；
4. 读取切换到新列；
5. 删除旧列。

---

## 7. 应急处理

| 现象 | 处理 |
|---|---|
| `lock timeout` | 数据没有变化。执行规范B 的检查，找出阻塞的会话，等它结束后重试 |
| `VALIDATE CONSTRAINT` 失败 | 约束仍是 NOT VALID 状态，只约束新数据，不影响业务。按报错修正数据后重新 VALIDATE，或者 DROP 掉该约束 |
| 执行后应用报错 | 立即执行该步的「回滚」SQL；需要时回退到上一个镜像版本 |
| 需要整库恢复（最后手段，需要停机） | `docker compose stop api-gateway` → `docker exec -i $PG_CONTAINER pg_restore -U $PG_USER -d $PG_DB --clean --if-exists < full.dump` → 启动 api-gateway |
| 某个 DDL 卡住很久 | 在另一个会话中执行 `SELECT pg_cancel_backend(<pid>);` 取消它 |

---

## 8. 每次执行的检查清单

- [ ] 已与客户确认执行时间窗口
- [ ] 已完成全量备份，文件大小正常
- [ ] 脚本已在演练库执行通过，并记录了耗时
- [ ] 规范B 执行前检查：无长事务，无 PROCESSING 状态的任务
- [ ] 脚本开头设置了 `lock_timeout`
- [ ] 执行后运行了验证 SQL，结果已存档
- [ ] 已在 `schema_change_log` 中登记
- [ ] 应用日志无异常，抽查了核心功能（上传、建任务、审核、报告）
- [ ] 已填写第 9 节的执行记录

---

## 9. 执行记录

| 版本 | 内容 | 现场 | 执行人 | 执行时间 | 耗时 | 结果 | 备注 |
|---|---|---|---|---|---|---|---|
| 体检 | 备份 + 只读体检 | | | | | | |
| v10 | 变更登记表 | | | | | | |
| v11 | 默认值 + 注释 | | | | | | |
| 发版 | 字段长度 / init SQL | | | | | | |
| 发版 | 缩略图队列加固 | | | | | | |
| v12 | thumbnail_task 外键 | | | | | | |
| v13 | CHECK 约束 | | | | | | |
| v14 | 触发器（可选） | | | | | | |
| 发版+v15 | 用户禁用 / owner 修正 | | | | | | |
| v16+发版 | source 列 / 重跑规则 | | | | | | |
| 发版 | 停用 weld_id | | | | | | |
| v17 | 删除 weld_id | | | | | | |
| 配置 | ddl-auto=validate | | | | | | |

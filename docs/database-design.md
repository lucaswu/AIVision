# AIVision 焊缝缺陷识别推理平台 —— 数据库设计文档

| 项 | 内容 |
|---|---|
| 数据库 | PostgreSQL（库名默认 `ai_detection`，部署时可由 `SPRING_DATASOURCE_URL` 覆盖） |
| 访问层 | Spring Boot `api_gateway` + Spring Data JPA / Hibernate |
| 建表方式 | `deploy/sql/init_database.sql` 初始化 + Hibernate `ddl-auto=update` 按实体自动补列/补表 |
| 增量脚本 | `backEnd/api_gateway/src/main/resources/sql/v2 ~ v9_*.sql` |
| 依据代码版本 | `deploy` 分支 `3de5a1a` |

---

## 1. 概述

平台以「项目 → 目录 → 文件（射线底片）」组织数据，用户选取文件发起**检测任务**，后台调用 AI 推理服务完成缺陷检测、底片方向矫正、焊缝定位与 OCR 识别，结果写回**任务文件**并拆分为**缺陷记录**与**焊口记录**；质检员在审核页人工复核后生成**检测报告**。此外还包含缩略图异步生成队列和模型训练数据管理两块辅助数据。

文件二进制（底片原图、JPEG 预览图）存放在 MinIO 或本地磁盘，**数据库只存路径**；单次任务的完整推理结果 JSON 也落在磁盘（`result_<taskId>.json`），数据库只存相对路径。

### 1.1 表清单

| 模块 | 表名 | 说明 | 建表来源 |
|---|---|---|---|
| 用户权限 | `users` | 系统用户 | init SQL |
| 用户权限 | `user_project_permission` | 用户-项目授权 | init SQL |
| 项目资源 | `project` | 检测项目 | init SQL（第三方同步字段由 JPA 补列） |
| 项目资源 | `directory` | 项目内目录树（最多 5 级） | init SQL |
| 项目资源 | `file` | 上传的底片文件元数据 | init SQL（缩略图/上传幂等字段由 v5、JPA 补列） |
| 项目资源 | `thumbnail_task` | BMP → JPEG 缩略图生成队列 | 仅 JPA |
| 检测任务 | `task` | 检测任务 | init SQL |
| 检测任务 | `task_file` | 任务内的单张底片及其推理/审核结果 | init SQL + v2/v4~v7 + JPA |
| 检测结果 | `defect_record` | 单条缺陷记录 | init SQL（v4） |
| 检测结果 | `weld_joint` | 底片关联的焊口编号 | init SQL（v9） |
| 检测结果 | `report` | 任务检测报告（与任务一对一） | init SQL（v2） |
| 字典 | `defect_type` | 焊缝缺陷类型字典 | init SQL（v3） |
| 训练数据 | `training_data_source` | 训练数据源 | 仅 JPA |
| 训练数据 | `training_dataset` | 训练/测试数据集 | 仅 JPA |
| 训练数据 | `training_dataset_source` | 数据集-数据源关联 | 仅 JPA |
| 训练数据 | `training_job` | 训练作业 | 仅 JPA |

> 「仅 JPA」表示 init SQL 中没有该表，由应用启动时 Hibernate 自动建表，因此**没有数据库级外键、CHECK 约束和 `updated_at` 触发器**。

---

## 2. 实体关系

```mermaid
erDiagram
    users ||--o{ user_project_permission : "授权"
    project ||--o{ user_project_permission : "授权"
    project ||--o{ directory : "包含"
    directory ||--o{ directory : "父子"
    directory ||--o{ file : "包含"
    project ||--o{ file : ""
    file ||--o| thumbnail_task : "缩略图任务"
    project ||--o{ task : "包含"
    task ||--o{ task_file : "包含"
    file ||--o{ task_file : "被检测"
    task ||--|| report : "生成"
    project ||--o{ report : ""
    task_file ||--o{ defect_record : "缺陷"
    task_file ||--o{ weld_joint : "焊口"
    weld_joint |o--o{ defect_record : "归属"
    project ||--o{ training_data_source : ""
    project ||--o{ training_dataset : ""
    training_dataset ||--o{ training_dataset_source : ""
    training_data_source ||--o{ training_dataset_source : ""
    training_dataset ||--o{ training_job : ""
```

### 2.1 外键与级联

| 子表.字段 | 引用 | 删除行为 | 数据库级 |
|---|---|---|---|
| `user_project_permission.user_id` | `users.user_id` | CASCADE | ✔ |
| `user_project_permission.project_id` | `project.project_id` | CASCADE | ✔ |
| `directory.project_id` | `project.project_id` | CASCADE | ✔ |
| `directory.parent_id` | `directory.dir_id` | CASCADE | ✔ |
| `file.project_id` | `project.project_id` | CASCADE | ✔ |
| `file.directory_id` | `directory.dir_id` | CASCADE | ✔ |
| `task.project_id` | `project.project_id` | CASCADE | ✔ |
| `task_file.task_id` | `task.task_id` | CASCADE | ✔ |
| `task_file.file_id` | `file.file_id` | CASCADE | ✔ |
| `report.task_id` | `task.task_id` | CASCADE | ✔ |
| `report.project_id` | `project.project_id` | CASCADE | ✔ |
| `defect_record.task_file_id` | `task_file.task_file_id` | CASCADE | ✔ |
| `defect_record.weld_joint_id` | `weld_joint.weld_joint_id` | SET NULL | ✔ |
| `weld_joint.task_file_id` | `task_file.task_file_id` | CASCADE | ✔ |
| `project.owner_id`、各表 `user_id` | `users.user_id` | — | ✘ 仅逻辑关联 |
| `thumbnail_task.file_id` | `file.file_id` | — | ✘ 仅逻辑关联 |
| `training_*` 各关联字段 | 见第 3.5 节 | 应用层手动删除 | ✘ 仅逻辑关联 |

删除项目时，应用先清理存储中的对象文件，再 `DELETE project`，**依赖数据库 CASCADE** 一次性删除目录、文件、任务、任务文件、缺陷、焊口、报告和权限记录。因此 init SQL 中的外键是业务正确性的一部分，不能省略。

---

## 3. 表结构

约定：

- 所有主键为应用生成的 UUID 字符串（`UUID.randomUUID()`），类型 `VARCHAR`；初始管理员 `admin-001` 例外。
- 枚举字段以**大写字符串**存储（JPA `EnumType.STRING`）。
- `created_at` / `updated_at` 由实体 `@PrePersist/@PreUpdate` 维护；部分表另有数据库触发器兜底（见第 5 节）。
- 多个结果字段是 `TEXT` 存储的 JSON 字符串，未使用 `jsonb`。

### 3.1 用户与权限

#### `users` 用户表

表名用 `users`，因为 `user` 是 PostgreSQL 保留字。

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| user_id | VARCHAR(255) | PK | | 用户 ID（实体声明长度 36） |
| username | VARCHAR(100) | N | | 用户名，唯一 |
| password | VARCHAR(255) | N | | BCrypt 哈希；SSO 自动建的用户存随机串哈希，不可用密码登录 |
| role | VARCHAR(20) | N | | `ADMIN` 管理员 / `INSPECTOR` 质检员 |
| status | VARCHAR(20) | N | `ACTIVE` | `ACTIVE` / `DISABLED` |
| created_at | TIMESTAMP | Y | now | |
| updated_at | TIMESTAMP | Y | now | |

索引：`unique_username(username)`、`idx_users_username`、`idx_users_role`、`idx_users_status`。
初始数据：`admin-001 / Admin`，默认密码 `password`，上线后须修改。

#### `user_project_permission` 用户项目权限表

| 字段 | 类型 | 空 | 说明 |
|---|---|---|---|
| id | VARCHAR(255) | PK | |
| user_id | VARCHAR(255) | N | FK → users |
| project_id | VARCHAR(255) | N | FK → project |
| permission | VARCHAR(20) | N | `READ_ONLY` 只读 / `READ_WRITE` 可编辑 |
| created_at / updated_at | TIMESTAMP | Y | |

约束：`UNIQUE(user_id, project_id)`。索引：`idx_permission_user_id`、`idx_permission_project_id`。
`ADMIN` 角色不依赖此表，可访问全部项目。

### 3.2 项目与文件资源

#### `project` 项目表

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| project_id | VARCHAR(255) | PK | | |
| project_name | VARCHAR(255) | N | | 项目名称 |
| description | TEXT | Y | | |
| owner_id | VARCHAR(255) | N | | 创建人 user_id；第三方同步创建的项目固定为 `admin` |
| status | VARCHAR(20) | N | `ACTIVE` | CHECK：`ACTIVE` / `INACTIVE` / `ARCHIVED` / `DELETED` |
| project_type | VARCHAR(100) | Y | | 项目类型 |
| settings | TEXT | Y | | 项目配置（预留） |
| third_party_id | VARCHAR(255) | Y | | 第三方系统项目 ID |
| third_party_project_code | VARCHAR(255) | Y | | 第三方项目编号（projectNumber） |
| third_party_project_order_number | VARCHAR(255) | Y | | 第三方项目工单号，同步时作为匹配键 |
| created_at / updated_at | TIMESTAMP | Y | now | |

索引：`project_name`、`owner_id`、`status`、`project_type`、`created_at`。

第三方同步（`ProjectSyncJob`）按 `third_party_project_order_number` 匹配：新出现的项目新建，已有的更新，第三方已不存在的项目置为 `DELETED`（软删除）。用户手动删除项目则是物理删除。

#### `directory` 目录表

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| dir_id | VARCHAR(255) | PK | | |
| project_id | VARCHAR(255) | N | | FK → project |
| user_id | VARCHAR(255) | N | | 创建人 |
| parent_id | VARCHAR(255) | Y | | 父目录，NULL 为根目录；FK → directory（自引用） |
| dir_name | VARCHAR(255) | N | | 目录名 |
| dir_path | TEXT | N | | 逻辑全路径 |
| dir_level | INTEGER | N | 1 | 层级，CHECK `dir_level <= 5` |
| sort_order | INTEGER | N | 99 | 同级排序（v7） |
| status | VARCHAR(20) | N | `ACTIVE` | `ACTIVE` / `DELETED` |
| created_at / updated_at | TIMESTAMP | Y | now | |

约束：`UNIQUE(project_id, parent_id, dir_name, user_id)`。
索引：`project_id`、`user_id`、`(project_id, user_id)`、`parent_id`、`dir_level`、`dir_path`、`status`、`created_at`。

删除目录时，目录下的文件被物理删除，目录本身置为 `DELETED`（软删除）。新建同名目录前，会先物理清掉同位置已软删除的同名记录，以免违反唯一约束。

#### `file` 文件表

| 字段 | 类型 | 空 | 说明 |
|---|---|---|---|
| file_id | VARCHAR(255) | PK | |
| project_id | VARCHAR(255) | N | FK → project |
| user_id | VARCHAR(255) | N | 上传人 |
| directory_id | VARCHAR(255) | N | FK → directory |
| original_name | VARCHAR(255) | N | 原始文件名 |
| stored_name | VARCHAR(255) | N | 存储文件名 |
| file_path | VARCHAR(500) | N | 存储路径（MinIO 对象键或本地相对路径） |
| file_size | BIGINT | N | 字节数 |
| mime_type | VARCHAR(100) | Y | |
| file_extension | VARCHAR(10) | Y | 扩展名，如 `bmp` |
| thumbnail_path | VARCHAR(500) | Y | JPEG 预览图路径，NULL 表示未生成或生成中（v5） |
| upload_session_id | VARCHAR(100) | Y | 前端一次上传操作的会话 ID |
| upload_key | VARCHAR(128) | Y | 单文件幂等键，同一会话内重试保持不变 |
| created_at / updated_at | TIMESTAMP | Y | |

索引：`project_id`、`user_id`、`directory_id`、`(project_id, user_id)`、`file_extension`、`original_name`、`created_at`，以及 `idx_file_upload_idem(project_id, directory_id, upload_session_id, upload_key)`。最后一个索引支撑上传超时后的幂等重试查询（v8）。

#### `thumbnail_task` 缩略图任务表

为 BMP 等大图异步生成 JPEG 预览图的持久化队列，支持失败重试。

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| task_id | VARCHAR(255) | PK | | |
| file_id | VARCHAR(255) | N | | 对应文件，唯一（一文件一任务） |
| status | VARCHAR(20) | N | `PENDING` | `PENDING` / `PROCESSING` / `DONE` / `FAILED` / `ABANDONED` |
| attempt_count | INTEGER | N | 0 | 已尝试次数 |
| next_run_at | TIMESTAMP | Y | | 下次可执行时间（退避重试） |
| last_error | TEXT | Y | | 最近一次失败原因 |
| created_at / updated_at | TIMESTAMP | Y | | |

索引：`idx_thumbnail_task_poll(status, next_run_at)`，供调度器轮询待执行任务。

### 3.3 检测任务

#### `task` 检测任务表

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| task_id | VARCHAR(255) | PK | | |
| project_id | VARCHAR(255) | N | | FK → project |
| user_id | VARCHAR(255) | N | | 创建人 |
| task_name | VARCHAR(255) | N | | |
| description | TEXT | Y | | |
| algorithm_type | VARCHAR(50) | N | `object-detection` | 算法类型 |
| status | VARCHAR(20) | N | `PENDING` | `PENDING` / `PROCESSING` / `COMPLETED` / `FAILED` |
| total_files | INTEGER | N | 0 | 文件总数 |
| processed_files | INTEGER | N | 0 | 已处理数 |
| success_files | INTEGER | N | 0 | 成功数 |
| failed_files | INTEGER | N | 0 | 失败数 |
| progress | INTEGER | N | 0 | 进度 0–100，= processed / total × 100，由实体自动计算 |
| parallel_count | INTEGER | N | 10 | 并行度 |
| error_message | TEXT | Y | | 面向用户的失败说明和处理建议 |
| error_code | VARCHAR(64) | Y | | 失败类别：DISK_FULL / INFERENCE_UNAVAILABLE / MODEL_NOT_READY / INFERENCE_RESTARTED / GPU_OOM / SOURCE_FILE_MISSING / STORAGE_ERROR / TIMEOUT / INTERRUPTED / FILES_FAILED / NO_FILES / UNKNOWN |
| error_detail | TEXT | Y | | 原始错误与推理服务日志（截断保留最后 60000 字符） |
| is_archived | BOOLEAN | N | false | 是否归档 |
| task_report | TEXT | Y | | **实际存放推理结果 JSON 文件的相对路径**（`result_<taskId>.json`），读取时从磁盘加载 |
| end_time | TIMESTAMP | Y | | 结束时间 |
| created_at / updated_at | TIMESTAMP | Y | now | |

索引：`(project_id, user_id)`、`status`、`algorithm_type`、`created_at`、`updated_at`。

结果 JSON 文件默认只保留 3 天（`storage.local.result-cleanup.retention-days`），过期后 `task_report` 指向的文件可能已不存在；逐张底片的结果仍保存在 `task_file.vision_result` 中。

#### `task_file` 任务文件表

一行代表任务中的一张底片，汇总这张底片的推理结果、OCR 识别信息、方向矫正和人工审核结果，是平台的核心业务表。

**基础与处理状态**

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| task_file_id | VARCHAR(255) | PK | | |
| task_id | VARCHAR(255) | N | | FK → task |
| file_id | VARCHAR(255) | N | | FK → file |
| logical_file_path | VARCHAR(500) | N | | 逻辑路径，如 `/目录/子目录/001.bmp` |
| minio_file_path | VARCHAR(500) | Y | | 实际存储路径（创建任务时从 file 复制），也是匹配推理结果的键 |
| status | VARCHAR(20) | N | `PENDING` | `PENDING` / `PROCESSING` / `COMPLETED` / `FAILED` |
| error_message | TEXT | Y | | 单文件失败原因 |
| report_path | VARCHAR(500) | Y | | 报告路径（预留） |
| processing_start_time | TIMESTAMP | Y | | |
| processing_end_time | TIMESTAMP | Y | | |
| created_at / updated_at | TIMESTAMP | Y | now | |

**AI 推理结果**

| 字段 | 类型 | 说明 |
|---|---|---|
| vision_result | TEXT(JSON) | AI 原始检测结果，主要结构为 `{metadata:{...}, results:[{strName, vvContour, ...}]}` |
| plate_quality | VARCHAR(50) | 底片质量评级，初值取自 `metadata.suggested_quality_level`，审核时可修改 |
| correction_rotation | INTEGER | AI 判定的旋转角度：0 / 90 / 180 / -90，默认 0 |
| correction_flip | BOOLEAN | AI 判定是否需要水平翻转，默认 false |
| user_rotation | INTEGER | 用户手动设置的绝对旋转角度，NULL 表示未设置（AI 矫正失败时兜底） |
| user_flip | BOOLEAN | 用户手动设置的翻转，NULL 表示未设置 |
| weld_location | TEXT(JSON) | 焊缝定位结果数组，每项含 `class/confidence/bbox/keypoints`（12 个关键点构成椭圆） |
| defect_position | TEXT(JSON) | 缺陷定位原点结果，含 `origin_x/origin_y/positioning_type/origin_text/detections` |

**底片信息（OCR 识别 + 人工修改）**

| 字段 | 类型 | 说明 |
|---|---|---|
| film_number | VARCHAR(100) | 底片号，取 OCR `weld_film_pairs[0].film_no` |
| specification | VARCHAR(100) | 规格，取 OCR `pipe_specs[0].value` |
| sensitivity | VARCHAR(50) | 灵敏度，取 OCR `grade` |
| film_density | VARCHAR(50) | 黑度 |
| normalized_snr | VARCHAR(50) | 归一化信噪比（v6） |
| film_pixel_value | VARCHAR(50) | 底片像素值 |
| film_resolution | VARCHAR(100) | 分辨率 |
| inspection_date | VARCHAR(100) | 检测日期（字符串存储） |
| weld_id | VARCHAR(100) | **已废弃**。焊口编号已迁移到 `weld_joint` 表，列和索引 `idx_task_file_weld_id` 暂时保留 |

**人工审核**

| 字段 | 类型 | 说明 |
|---|---|---|
| review_status | VARCHAR(20) | `PENDING` 待审 / `CONFIRMED` 已确认，默认 `PENDING` |
| manual_result | TEXT(JSON) | 人工修正后的检测结果，结构同 `vision_result`；有值时统计以它为准 |

索引：`task_id`、`file_id`、`status`、`logical_file_path`、`created_at`、`(processing_start_time, processing_end_time)`、`weld_id`。

### 3.4 检测结果

#### `defect_record` 缺陷记录表

一张底片上检出（或人工标注）的一处缺陷。

| 字段 | 类型 | 空 | 说明 |
|---|---|---|---|
| defect_record_id | VARCHAR(255) | PK | |
| task_file_id | VARCHAR(255) | N | FK → task_file，CASCADE |
| weld_joint_id | VARCHAR(255) | Y | 所属焊口，FK → weld_joint，删除焊口时置 NULL（v9） |
| defect_name | VARCHAR(100) | Y | 缺陷名称：按 AI 类别名模糊匹配 `defect_type.name`，匹配不到则保留原名 |
| position | VARCHAR(100) | Y | 位置描述（人工填写） |
| size | VARCHAR(100) | Y | 尺寸（人工填写） |
| grade | VARCHAR(20) | Y | 评级（人工填写） |
| remark | TEXT | Y | 备注 |
| geometry | TEXT(JSON) | Y | 标注区域，如 `{"type":"rect","x":..,"y":..,"w":..,"h":..}` |
| created_at / updated_at | TIMESTAMP | Y | |

索引：`idx_defect_record_task_file_id`、`idx_defect_record_weld_joint_id`。

生成规则：任务执行时先删除该底片的全部旧记录，再按推理结果重建。**重跑任务会覆盖人工修改过的缺陷记录。**

#### `weld_joint` 焊口表（v9）

一张底片可能拍到多个焊口，因此焊口编号单独建表。

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| weld_joint_id | VARCHAR(255) | PK | | |
| task_file_id | VARCHAR(255) | N | | FK → task_file，CASCADE |
| weld_no | VARCHAR(100) | Y | | 焊口编号 |
| sort_order | INT | Y | 0 | 排序，即 OCR 识别顺序 |
| created_at / updated_at | TIMESTAMP | Y | | |

索引：`idx_weld_joint_task_file_id`、`idx_weld_joint_weld_no`。

生成规则：取自 OCR 结果 `weld_film_pairs[*].weld_no`，每次先清空该底片的旧焊口再重建。只识别到 1 个焊口时，该底片的所有缺陷自动挂到这个焊口；识别到多个时，`weld_joint_id` 留空，由人工在审核页指定。

#### `report` 检测报告表

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| report_id | VARCHAR(255) | PK | | |
| task_id | VARCHAR(255) | N | | FK → task，**唯一**（一个任务一份报告） |
| project_id | VARCHAR(255) | N | | FK → project |
| user_id | VARCHAR(255) | N | | |
| report_name | VARCHAR(255) | N | | `检测报告_<任务名>` |
| total_files | INTEGER | Y | 0 | 底片总数 |
| confirmed_files | INTEGER | Y | 0 | 已确认底片数 |
| total_defects | INTEGER | Y | 0 | 缺陷总数（排除 `normal`） |
| severe_defects | INTEGER | Y | 0 | 严重缺陷数：裂纹 / 未熔合 / 未焊透 |
| normal_defects | INTEGER | Y | 0 | 一般缺陷数 |
| status | VARCHAR(20) | Y | `PENDING` | `PENDING` / `COMPLETED` / `ARCHIVED` |
| created_at / updated_at | TIMESTAMP | Y | now | |

索引：`idx_report_project_id`、`idx_report_task_id`。

统计规则：遍历任务的 `task_file`，每张底片优先取 `manual_result`，没有则取 `vision_result`，统计其中的 `results[].strName`。全部底片确认后状态变为 `COMPLETED`；归档后为 `ARCHIVED`，此时禁止修改审核结果。

### 3.5 字典与训练数据

#### `defect_type` 缺陷类型字典

| 字段 | 类型 | 空 | 默认 | 说明 |
|---|---|---|---|---|
| code | VARCHAR(50) | PK | | 类型编码 |
| name | VARCHAR(100) | N | | 显示名称 |
| color | VARCHAR(20) | N | | 前端标注颜色 |
| sort_order | INT | Y | 0 | |
| enabled | BOOLEAN | Y | true | |

预置数据：

| code | name | color |
|---|---|---|
| crack | 裂纹(A) | #ff4d4f |
| lack_fusion | 未熔合(B) | #eb2f96 |
| incomplete_penetration | 未焊透(C) | #a0522d |
| linear_defect | 条形缺陷(D) | #faad14 |
| round_defect | 圆形缺陷(E) | #722ed1 |
| undercut | 咬边(F) | #13c2c2 |
| concave | 内凹(G) | #1890ff |
| other | 其他(H) | #52c41a |

#### 训练数据相关表（仅 JPA 建表，无外键）

**`training_data_source` 训练数据源**

| 字段 | 类型 | 说明 |
|---|---|---|
| source_id | VARCHAR(255) PK | |
| project_id | VARCHAR(255) NOT NULL | 所属项目 |
| name | VARCHAR(255) NOT NULL | 名称 |
| path | VARCHAR(1024) NOT NULL | 数据路径 |
| file_count | INTEGER | 文件数 |
| labeled_count | INTEGER | 已标注数 |
| size_bytes | BIGINT | 总大小 |
| created_at / updated_at | TIMESTAMP | |

**`training_dataset` 数据集**

| 字段 | 类型 | 说明 |
|---|---|---|
| dataset_id | VARCHAR(255) PK | |
| project_id | VARCHAR(255) NOT NULL | |
| name | VARCHAR(255) NOT NULL | |
| dataset_type | VARCHAR(20) NOT NULL | `TRAIN` / `TEST` |
| total_count | INTEGER | 样本总数 |
| created_at / updated_at | TIMESTAMP | |

**`training_dataset_source` 数据集-数据源关联**

| 字段 | 类型 | 说明 |
|---|---|---|
| id | VARCHAR(255) PK | |
| dataset_id | VARCHAR(255) NOT NULL | → training_dataset |
| source_id | VARCHAR(255) NOT NULL | → training_data_source |

**`training_job` 训练作业**

| 字段 | 类型 | 说明 |
|---|---|---|
| job_id | VARCHAR(255) PK | |
| project_id | VARCHAR(255) NOT NULL | |
| dataset_id | VARCHAR(255) NOT NULL | → training_dataset |
| job_name | VARCHAR(255) | |
| status | VARCHAR(20) NOT NULL | `QUEUED` / `RUNNING` / `COMPLETED` / `FAILED` / `CANCELLED` |
| created_at / updated_at | TIMESTAMP | |

删除数据源或数据集时，由应用层先删除 `training_dataset_source` 中的关联行。

---

## 4. 核心业务数据流

```
上传底片 ──▶ file (+ thumbnail_task 生成 JPEG 预览 → file.thumbnail_path)
   │
创建任务 ──▶ task + N × task_file (status=PENDING)
   │
AI 推理 ──▶ task.status=PROCESSING，结果文件路径 → task.task_report
   │        每张底片：task_file.vision_result / plate_quality / correction_* /
   │                  weld_location / defect_position
   │        ├─▶ defect_record（先删后建）
   │        └─▶ OCR：film_number / specification / sensitivity + weld_joint（先删后建）
   │
人工审核 ──▶ task_file.manual_result / review_status=CONFIRMED / 底片信息
   │        defect_record、weld_joint 的增删改
   │
报告统计 ──▶ report（按 task 一对一，重新计算统计数并更新状态）
```

---

## 5. 触发器与时间戳

init SQL 定义了函数 `update_updated_at_column()`，并在以下表上建立 `BEFORE UPDATE` 触发器，自动刷新 `updated_at`：

`project`、`directory`、`file`、`task`、`task_file`、`report`

其余表（`users`、`user_project_permission`、`defect_record`、`weld_joint`、`thumbnail_task`、`training_*`）只靠 JPA 实体的 `@PrePersist/@PreUpdate` 维护时间戳，**直接用 SQL 修改时不会自动更新**。

---

## 6. 表结构变更与部署

| 版本 | 脚本 | 内容 |
|---|---|---|
| v1 | `deploy/sql/init_database.sql` | 基础表、外键、索引、触发器；已合入 v2/v3/v4/v9 及 task_file 的 v5~v7 字段 |
| v2 | `v2_report_management.sql` | `report` 表；task_file 增加审核字段 |
| v3 | `v3_defect_types.sql` | `defect_type` 表及预置数据 |
| v4 | `v4_film_defect_info.sql` | task_file 底片信息字段；`defect_record` 表 |
| v5 | `v5_jpeg_thumbnail.sql` | `file.thumbnail_path` |
| v6 | `v6_normalized_snr.sql` | `task_file.normalized_snr` |
| v7 | `v7_directory_sort_order.sql` | `directory.sort_order` |
| v8 | `v8_upload_thumbnail_indexes.sql` | 上传幂等索引、缩略图轮询索引 |
| v9 | `v9_weld_joint.sql` | `weld_joint` 表、`defect_record.weld_joint_id`，并把 `task_file.weld_id` 回填到 `weld_joint` |
| v10 | `v10_task_error_code.sql` | `task.error_code`、`task.error_detail`：任务失败类别与原始错误详情 |

- **新环境**：执行 init SQL，再启动应用，由 Hibernate 补齐其余表和字段。
- **已有环境升级**：按版本号顺序执行尚未执行的 `vN` 脚本。脚本都使用 `IF NOT EXISTS`，可以重复执行。
- 所有脚本都没有版本登记表（未使用 Flyway/Liquibase），已执行的版本需要人工记录。

---

## 7. 现状问题与改进建议

以下问题都是对照代码确认的，按影响从大到小排列：

1. **建表来源分散，init SQL 不完整**。`thumbnail_task` 和 4 张 `training_*` 表，以及 `project.third_party_*`、`file.upload_*`、`task_file` 的 `film_pixel_value / film_resolution / specification / inspection_date / user_rotation / user_flip` 等字段，只能靠 `ddl-auto=update` 生成，所以没有外键和 CHECK 约束。同时生产环境依赖 `ddl-auto=update` 本身也有风险。建议把这些表和字段补进 init SQL，并引入 Flyway 管理版本，生产环境改为 `ddl-auto=validate`。
2. **用户相关字段没有外键**。`project.owner_id`、`task.user_id`、`file.user_id`、`directory.user_id`、`report.user_id` 都只是逻辑关联。删除用户后，这些数据会指向不存在的用户；第三方同步建的项目 `owner_id='admin'`，也不是任何真实用户的 ID。
3. **`thumbnail_task.file_id` 没有外键**。文件删除后，缩略图任务记录会残留。建议加 `FK → file ON DELETE CASCADE`。
4. **JSON 字段用 `TEXT` 存储**。`vision_result`、`manual_result`、`weld_location`、`defect_position`、`geometry` 无法建 GIN 索引，也无法在 SQL 中查询。如果有按缺陷类型检索的需求，可改为 `jsonb`。
5. **状态字段大小写与默认值不一致**。init SQL 中 `task.status`、`task_file.status` 的默认值是小写 `pending`，实体写入的是大写 `PENDING`。除 `project`、`directory` 外，其他状态字段都没有 CHECK 约束。
6. **字段长度不一致**。实体中 `users.user_id`、`user_project_permission.id/user_id` 声明长度 36，init SQL 中是 255。
7. **废弃字段待清理**。`task_file.weld_id` 及其索引 `idx_task_file_weld_id` 已不再读写，迁移稳定后可删除。
8. **字段语义与名称不符**。`task.task_report` 实际存的是结果文件路径，`task_file.report_path` 未使用；日期、密度、信噪比等字段都用字符串存储。
9. **重跑会覆盖人工修改**。任务重跑时 `defect_record`、`weld_joint` 先删后建，人工修改的结果会丢失。如需保留，可增加「来源（AI/人工）」字段，重跑时只替换 AI 来源的记录。

# 发布注意事项：登录鉴权与项目权限改造

> 适用版本：本次改动之后的网关（api-gateway）和前端（frontend）。网关和前端**必须一起升级**。

## 1. 改了什么

| 项 | 改动前 | 改动后 |
| --- | --- | --- |
| 接口身份识别 | 信任客户端传来的 `user-id` 请求头，可以随意冒充他人（包括管理员） | 登录后由网关签发会话 token，所有 `/api` 请求都要带 `Authorization: Bearer <token>`；`user-id` 请求头被忽略 |
| 报告、缺陷记录、焊口接口 | 不校验归属，知道 ID 就能读写 | 校验所属项目：管理员、项目所有者、被授权用户才能访问 |
| 用户管理接口 | 任何人都能增删改用户、给自己提权 | 仅限管理员；普通用户只能查看自己的信息 |
| 管理员操作他人任务 | 不能操作别人创建的任务 | 可以查看、修改、归档、重启、复制、删除任意任务 |
| 复制任务接口 | 不做任何校验 | 原任务必须属于当前项目，且需要项目编辑权限 |
| SSO 自动创建的用户 | 角色取 JWT 里的 `role`，传 `ADMIN` 就是管理员 | 一律为 INSPECTOR，管理员只能在本系统“用户管理”中指定 |
| Admin 密码 | 每次启动都被重置为 `password` | 只有仍是默认密码时初始化一次，改过的密码不再被覆盖 |
| 未登录访问 | 默认按 `admin-001` 身份返回数据（未登录也能拿到项目列表） | 返回 401，前端跳转登录页 |

权限规则不变：普通用户能看到自己创建的项目，以及管理员在“用户管理”中授权给他的项目（只读或读写）；管理员能看到所有项目。

本次**没有数据库表结构变更**。

## 2. 对外部系统的影响

### 2.1 SSO 对接方：不需要任何改动

对方生成 JWT、签名、跳转 `/sso-login?token=<JWT>` 的方式完全不变。JWT 里的 `role` 字段可以照传，本系统直接忽略。

### 2.2 第三方报告系统：需要配置白名单，否则会全部返回 401

它目前以服务器对服务器的方式、只带 `user-id` 请求头调用接口。发布后需要二选一：

- **配置 IP 白名单（对方不用改代码）**：把对方服务器的出口 IP 写入 `AUTH_LEGACY_TRUSTED_IPS`。白名单只对以下 6 个接口生效，其他接口仍需 token；项目归属照样按 `user-id` 校验：
  - `GET /api/v1/tasks/list`
  - `POST /api/v1/tasks/submit`
  - `GET /api/v1/tasks/{task_id}/status`
  - `GET /api/v1/tasks/{task_id}/report-result`
  - `POST /api/v1/tasks/report-result`
  - `POST /api/v1/files/upload`
- **改用 token（更安全，对方要改代码）**：先调 `POST /api/v1/users/login` 拿到 token，之后每个请求带 `Authorization: Bearer <token>`；token 过期（默认 12 小时）后重新登录。

不接入第三方报告系统时，`AUTH_LEGACY_TRUSTED_IPS` 留空即可（关闭状态，最安全）。

## 3. 新增环境变量

在 `deploy/.env` 中配置。`docker-compose.yml` 和 `docker-compose.prod.yml` 已透传这几项。

| 变量 | 是否必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `AUTH_SESSION_SECRET` | **强烈建议** | 空（每次启动随机生成） | 会话 token 的签名密钥，至少 32 个字符，短于 32 个字符网关会拒绝启动。不配置时每次重启网关所有人都要重新登录。多个网关实例必须配置成同一个值。 |
| `ADMIN_INITIAL_PASSWORD` | 建议 | 空（即 `password`） | Admin 仍是默认密码时，启动时初始化成这个值，只生效一次。 |
| `AUTH_LEGACY_TRUSTED_IPS` | 视情况 | 空（关闭） | 第三方报告系统出口 IP，逗号分隔，见 2.2。 |
| `AUTH_TRUSTED_PROXIES` | 一般不用改 | `172.16.0.0/12,127.0.0.1` | 可信反向代理（IP 或 IPv4 CIDR）。只有请求来自这些地址时才采信 `X-Real-IP`，用于判断白名单。 |
| `AUTH_SESSION_TTL_HOURS` | 否 | `12` | 会话有效期（小时）。 |
| `AUTH_SESSION_COOKIE_NAME` | 否 | `AIV_SESSION` | 会话 Cookie 名。 |

已删除配置：`SSO_JWT_DEFAULT_ROLE`。环境里残留也不影响启动，直接删掉即可。

生成密钥示例：

```bash
openssl rand -base64 48
```

## 4. 发布步骤

1. 在 `deploy/.env` 中加入 `AUTH_SESSION_SECRET`，以及按需加入 `ADMIN_INITIAL_PASSWORD`、`AUTH_LEGACY_TRUSTED_IPS`。
2. 同时更新网关和前端镜像，重启服务。
3. 用 Admin 登录，确认能进入“用户管理”。
4. 如果 Admin 仍在使用 `password`，立即在“用户管理”中修改密码。只要 Admin 还是 `password`，网关启动日志就会打印一条警告。
5. 按第 6 节验证。

## 5. 升级后的现象（属正常）

- **所有已登录用户需要重新登录一次。** 旧版本的 token 不能通过新版本校验，第一次请求会返回 401 并跳转到登录页。SSO 用户从对方系统重新跳转即可。
- **Admin 密码**：
  - 已部署环境（升级前 Admin 已被重置为 `password`）：未配置 `ADMIN_INITIAL_PASSWORD` 时保持 `password`；配置了则改成配置的值。
  - 全新部署：初始化脚本写入的哈希不对应任何可用密码，启动时会初始化为 `ADMIN_INITIAL_PASSWORD`，未配置则为 `password`。
  - 管理员自己改过的密码不会再被覆盖。如果手动改回字面的 `password`，下次启动会被当作默认密码再处理一次。
- **管理员的任务列表**会显示项目下所有人的任务（之前只显示管理员自己创建的）。
- **普通用户直接访问 `/users`** 会被送回项目列表，侧边栏也不再显示“系统管理”。
- **未登录时登录页会出现一次 401 请求**（登录页加载时请求项目列表），前端静默处理，不提示、不跳转。

## 6. 发布后验证清单

| # | 操作 | 预期 |
| --- | --- | --- |
| 1 | `curl http://<域名>/api/v1/projects/list` | 401 |
| 2 | `curl -H "user-id: admin-001" http://<域名>/api/v1/projects/list` | 401（伪造身份无效） |
| 3 | Admin 页面登录 | 成功，能看到所有项目，能进入“用户管理” |
| 4 | 普通用户页面登录，打开自己项目的审图器和报告预览 | 底片图片正常显示 |
| 5 | 普通用户的项目列表 | 只有自己的项目和被授权的项目 |
| 6 | SSO 跳转登录一个新用户（JWT 里 `role` 传 `ADMIN`） | 登录成功，角色为“质检员” |
| 7 | 重启网关后刷新页面 | 配置了 `AUTH_SESSION_SECRET` 时无需重新登录 |
| 8 | 第三方报告系统调用任务列表（如已配置白名单） | 返回 200 |

## 7. 部署相关的安全前提

- **网关端口直接对外暴露时**：`deploy/docker-compose.yml` 把网关映射到了宿主机 9541 端口。认证本身不受影响，但白名单判断依赖来源 IP：只有来自 `AUTH_TRUSTED_PROXIES` 的请求才采信 `X-Real-IP`，其他请求按 TCP 来源地址判断。不要把 `AUTH_TRUSTED_PROXIES` 改成包含外部网段。生产环境建议不对外暴露 9541，只通过 nginx 访问。
- **会话 Cookie**：为 HttpOnly、SameSite=Strict、Path=/api，只用于浏览器加载图片、下载报告这类读请求。写操作必须带 `Authorization` 请求头，只有 Cookie 的写请求返回 401。通过 HTTPS 访问时（`X-Forwarded-Proto: https`）Cookie 会自动带 Secure 标记。
- **图片缓存**：预览接口返回 `Cache-Control: private, max-age=604800`。同一台电脑退出登录后，已看过的图片仍可能从浏览器本地缓存显示（服务端已拒绝）。共用电脑的场景如果介意，可以改成不缓存，代价是图片每次重新加载。

## 8. 回滚

本次没有数据库表结构变更，回滚时把网关和前端镜像一起换回旧版本即可。注意：

- 回滚后旧版本会在每次启动时把 Admin 密码重置为 `password`。
- 回滚后 `user-id` 请求头冒充、未登录访问等问题会重新出现。
- 新增的环境变量旧版本会忽略，不用删除。

## 9. 测试

| 测试 | 命令 |
| --- | --- |
| 后端单元测试 | `cd backEnd/api_gateway && mvn test` |
| 鉴权端到端测试（自动打包、起环境、测完清理） | `e2e/auth_security/run_e2e.sh` |
| 任务流程端到端测试 | `e2e/task_resume/run_e2e.sh` |
| 前端单元测试 | `cd frontEnd && npm test` |
| 前端冒烟测试 | `cd frontEnd && npm run e2e` |

本地用 `test-all.sh` 跑 Python 接口测试时，测试脚本会自动用 Admin 登录（账号可通过 `E2E_ADMIN_USERNAME` / `E2E_ADMIN_PASSWORD` 覆盖，默认 `Admin` / `password`）。如果本地 Admin 密码已改过，需要设置这两个变量。

已知的 2 个后端单元测试失败（`FileServiceTest.testUploadFiles_Success`、`UserServiceTest.testUpdateUserWithPermissions`）在本次改动之前就存在，与本次改动无关。

"""登录鉴权与项目权限端到端测试（由 run_e2e.sh 调用，参数为 phase1 / phase2 / phase3）。

覆盖：
  - 会话 token 认证：无 token、伪造 user-id、篡改/过期/错签名 token、禁用用户、角色实时生效
  - 普通用户只能看到、操作自己的项目；管理员可以看到、操作全部
  - 报告 / 缺陷记录 / 焊口 / 任务 / 文件预览等接口的归属校验
  - 管理员授权（只读）的项目：可读不可写
  - 用户管理接口仅限管理员
  - Cookie 只能用于 GET，写操作必须带 Authorization（防 CSRF）
  - SSO 登录：JWT 中的 role 被忽略，自动创建的用户固定为 INSPECTOR
  - 第三方白名单 IP 只凭 user-id 调用对接接口
  - Admin 默认密码初始化：只初始化一次，改过的密码重启后不被覆盖
"""

import io
import json
import os
import subprocess
import sys
import time

import jwt
import requests
from PIL import Image

BASE = "http://127.0.0.1:19542/api/v1"
FAKE = "http://127.0.0.1:18101"
HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))
SSO_PRIVATE_KEY = os.path.join(REPO, "backEnd/api_gateway/src/main/resources/sso_private_key.pem")
SESSION_SECRET = os.environ["AUTH_E2E_SESSION_SECRET"]
PG = os.environ.get("AUTH_E2E_PG_CONTAINER", "aiv-auth-e2e-pg")
STATE_FILE = os.environ["AUTH_E2E_STATE"]
TRUSTED_IP = "10.9.9.9"

RESULTS = []


# ---------------------------------------------------------------- 工具

def check(cond, msg):
    RESULTS.append((bool(cond), msg))
    print(("  PASS " if cond else "  FAIL ") + msg)
    return cond


def psql(sql):
    out = subprocess.run(["docker", "exec", PG, "psql", "-U", "aiuser", "-d", "ai_detection", "-tAc", sql],
                         capture_output=True, text=True, check=True)
    return out.stdout.strip()


def call(method, path, token=None, project=None, cookie=None, headers=None, **kw):
    h = dict(headers or {})
    if token:
        h["Authorization"] = f"Bearer {token}"
    if project:
        h["project-id"] = project
    cookies = {"AIV_SESSION": cookie} if cookie else None
    return requests.request(method, f"{BASE}{path}", headers=h, cookies=cookies, timeout=30, **kw)


def code(resp):
    """业务码；非 JSON 响应（如文件流）返回 HTTP 状态码"""
    try:
        return resp.json().get("Code", resp.status_code)
    except ValueError:
        return resp.status_code


def data(resp):
    body = resp.json()
    assert body.get("Code") == 200, f"{resp.request.method} {resp.url} -> {resp.status_code} {body}"
    return body.get("Data")


def denied(resp):
    """被拒绝：HTTP 和业务码都不是 200"""
    return resp.status_code != 200 and code(resp) != 200


def login(username, password):
    return requests.post(f"{BASE}/users/login", json={"username": username, "password": password}, timeout=30)


def token_of(username, password):
    return data(login(username, password))["token"]


def png_bytes(seed):
    img = Image.new("L", (32, 32), color=seed % 256)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def bmp_bytes(seed):
    """BMP 才会生成缩略图（PNG 不生成，前端直接回退原图）"""
    img = Image.new("L", (64, 64), color=seed % 256)
    buf = io.BytesIO()
    img.save(buf, format="BMP")
    return buf.getvalue()


def sso_token(username, role=None, key_file=SSO_PRIVATE_KEY, **overrides):
    now = int(time.time())
    claims = {"iss": "external-system", "aud": "ai-vision", "sub": username, "username": username,
              "iat": now, "exp": now + 300, "redirect": "/projects"}
    if role is not None:
        claims["role"] = role
    claims.update(overrides)
    with open(key_file, "rb") as f:
        return jwt.encode(claims, f.read(), algorithm="RS256")


def session_jwt(user_id, secret=SESSION_SECRET, exp_offset=3600, algorithm="HS256"):
    now = int(time.time())
    claims = {"iss": "ai-vision", "aud": "ai-vision-session", "sub": user_id, "iat": now, "exp": now + exp_offset}
    return jwt.encode(claims, secret if algorithm != "none" else None, algorithm=algorithm)


def save_state(state):
    with open(STATE_FILE, "w", encoding="utf-8") as f:
        json.dump(state, f)


def load_state():
    with open(STATE_FILE, encoding="utf-8") as f:
        return json.load(f)


def wait_task(token, pid, tid, timeout=90):
    end = time.time() + timeout
    while time.time() < end:
        for t in data(call("GET", "/tasks/list", token, pid))["Tasks"]:
            if t["Id"] == tid and t["Status"] in ("completed", "failed"):
                return t
        time.sleep(0.5)
    raise AssertionError("task timeout")


# ---------------------------------------------------------------- phase1

def scenario_admin_bootstrap():
    print("\n[1] Admin 默认密码初始化（全新库，未配置 ADMIN_INITIAL_PASSWORD）")
    check(login("Admin", "password").json().get("Code") == 200, "初始化哈希被替换成 password，可登录")
    logs = subprocess.run(["docker", "logs", "aiv-auth-e2e-gw"], capture_output=True, text=True).stdout
    check("初始密码为默认密码 password" in logs, "启动日志提醒修改默认密码")
    return token_of("Admin", "password")


def scenario_unauthenticated(admin_id):
    print("\n[2] 未登录 / 伪造身份一律 401")
    check(call("GET", "/projects/list").status_code == 401, "无 token 访问项目列表 → 401")
    check(call("GET", "/projects/list", headers={"user-id": admin_id}).status_code == 401,
          "只带伪造的 user-id 请求头 → 401")
    check(call("GET", "/users", headers={"user-id": admin_id}).status_code == 401, "伪造 user-id 访问用户管理 → 401")
    check(call("GET", "/projects/list", token="garbage").status_code == 401, "乱写的 token → 401")
    check(call("GET", "/projects/list", token=session_jwt(admin_id, secret="x" * 40)).status_code == 401,
          "用错误密钥签名的 token → 401")
    check(call("GET", "/projects/list", token=session_jwt(admin_id, exp_offset=-120)).status_code == 401,
          "过期 token → 401")
    check(call("GET", "/projects/list", token=session_jwt(admin_id, algorithm="none")).status_code == 401,
          "alg=none 的 token → 401")
    check(call("GET", "/models/status").status_code == 401, "模型状态接口也需要登录")
    check(call("POST", "/ocr/recognize", json={"base64": "x"}).status_code == 401, "OCR 接口也需要登录")
    r = login("Admin", "wrong")
    check(r.status_code == 400, f"密码错误返回 400（登录接口公开）: {r.status_code}")


def scenario_users(admin):
    print("\n[3] 用户管理仅限管理员")
    users = {}
    for name in ("alice", "bob"):
        r = call("POST", "/users", admin, json={"username": name, "password": "Pass#1234", "role": "INSPECTOR",
                                                "projectPermissions": []})
        users[name] = data(r)["userId"]
    check(len(users) == 2, "管理员创建两个质检员 alice、bob")

    alice = token_of("alice", "Pass#1234")
    bob = token_of("bob", "Pass#1234")
    check(call("GET", "/users", alice).status_code == 403, "质检员查看用户列表 → 403")
    r = call("POST", "/users", alice, json={"username": "evil", "password": "x", "role": "ADMIN", "projectPermissions": []})
    check(r.status_code == 403, "质检员创建管理员账号 → 403")
    check(psql("select count(*) from users where username='evil'") == "0", "  且没有创建出账号")
    r = call("PUT", f"/users/{users['alice']}", alice, json={"role": "ADMIN"})
    check(r.status_code == 403, "质检员把自己提升为管理员 → 403")
    check(psql(f"select role from users where user_id='{users['alice']}'") == "INSPECTOR", "  角色未变")
    check(call("DELETE", f"/users/{users['bob']}", alice).status_code == 403, "质检员删除他人账号 → 403")
    check(call("GET", f"/users/{users['alice']}", alice).status_code == 200, "质检员查看自己的用户信息 → 200")
    check(call("GET", f"/users/{users['bob']}", alice).status_code == 403, "质检员查看他人用户信息 → 403")
    check(call("GET", "/users", admin).status_code == 200, "管理员查看用户列表 → 200")
    return users, alice, bob


def scenario_alice_project(alice):
    print("\n[4] alice 创建项目、上传底片、执行检测任务")
    requests.post(f"{FAKE}/control", json={"reset": True}, timeout=5).raise_for_status()
    pid = data(call("POST", "/projects/create", alice, json={"ProjectName": "alice-项目", "Description": "e2e"}))["ProjectId"]
    did = data(call("POST", "/directories/create", alice, pid, json={"Name": "底片"}))["DirId"]
    files = [("File", (f"a{i}.bmp", bmp_bytes(i * 40), "image/bmp")) for i in range(3)]
    up = data(call("POST", "/files/upload", alice, pid, headers={"directory-id": did}, files=files))
    check(len(up["SuccessFiles"]) == 3, "上传 3 张底片")
    tid = data(call("POST", "/tasks/submit", alice, pid,
                    json={"Name": "alice-任务", "AlgorithmType": "object-detection", "DirectoryIds": [did]}))["TaskId"]
    t = wait_task(alice, pid, tid)
    check(t["Status"] == "completed", f"任务完成: {t['Status']} {t.get('ErrorMessage')}")
    tf_ids = psql(f"select task_file_id from task_file where task_id='{tid}' order by created_at").splitlines()
    file_id = psql(f"select file_id from file where project_id='{pid}' limit 1")
    report_id = psql(f"select report_id from report where task_id='{tid}'")
    check(len(tf_ids) == 3 and file_id and report_id, "拿到任务文件、文件、报告 ID")
    # 缩略图由后台定时任务异步生成；未生成时接口返回 404，与无权限无法区分，先等它就绪
    end = time.time() + 60
    while time.time() < end and not psql(f"select coalesce(thumbnail_path,'') from file where file_id='{file_id}'"):
        call("GET", "/files/thumbnail", alice, params={"FileId": file_id, "ProjectId": pid, "UserId": "x"})  # 未就绪时会触发生成
        time.sleep(1)
    check(bool(psql(f"select coalesce(thumbnail_path,'') from file where file_id='{file_id}'")), "缩略图已生成")
    return {"pid": pid, "did": did, "tid": tid, "tf": tf_ids[0], "tfs": tf_ids, "file": file_id, "report": report_id}


def owner_endpoints(p):
    """(说明, method, path, kwargs, 是否写操作) —— 项目内的全部读写接口"""
    pid, tid, tf, fid, rid = p["pid"], p["tid"], p["tf"], p["file"], p["report"]
    return [
        ("项目文件树", "GET", f"/projects/{pid}/files", {"project": pid}, False),
        ("任务列表", "GET", "/tasks/list", {"project": pid}, False),
        ("任务状态", "GET", f"/tasks/{tid}/status", {"project": pid}, False),
        ("任务报告结果", "GET", f"/tasks/{tid}/report-result", {"project": pid}, False),
        ("跨任务报告查询", "POST", "/tasks/report-result", {"json": {"projectIds": [pid]}}, False),
        ("报告列表", "GET", "/reports/list", {"project": pid}, False),
        ("报告详情", "GET", f"/reports/{tid}/detail", {}, False),
        ("报告底片列表", "GET", f"/reports/{tid}/files", {}, False),
        ("报告下载", "GET", f"/reports/{rid}/download", {}, False),
        ("缺陷记录查询", "GET", f"/defect-records/task-file/{tf}", {}, False),
        ("缺陷数量", "GET", f"/defect-records/count/{tf}", {}, False),
        ("焊口查询", "GET", f"/weld-joints/task-file/{tf}", {}, False),
        ("原图预览", "GET", "/files/preview", {"params": {"FileId": fid, "ProjectId": pid, "UserId": "x"}}, False),
        ("缩略图", "GET", "/files/thumbnail", {"params": {"FileId": fid, "ProjectId": pid, "UserId": "x"}}, False),
        ("审核结果", "PUT", f"/reports/files/{tf}/review", {"json": {"ManualResult": "合格"}}, True),
        ("批量确认", "POST", "/reports/files/batch-confirm", {"json": [tf]}, True),
        ("定位信息", "PUT", f"/reports/files/{tf}/location", {"json": {"WeldLocation": None}}, True),
        ("方向矫正", "PUT", f"/reports/files/{tf}/orientation", {"json": {"UserRotation": None, "UserFlip": None}}, True),
        ("焊口替换", "POST", f"/weld-joints/task-file/{tf}/replace", {"json": []}, True),
    ]


def scenario_owner_can_access(alice, p):
    print("\n[5] 项目所有者 alice：全部接口可用")
    lst = data(call("GET", "/projects/list", alice))
    check(any(x["Id"] == p["pid"] for x in lst), "项目列表里有自己的项目")
    for desc, method, path, kw, _ in owner_endpoints(p):
        r = call(method, path, alice, **kw)
        check(r.status_code == 200 and code(r) == 200, f"{desc} → 200 ({r.status_code})")


def scenario_other_user_denied(bob, p):
    print("\n[6] 其他质检员 bob：看不到、也操作不了 alice 的项目")
    pid, tid, tf = p["pid"], p["tid"], p["tf"]
    defects_before = psql(f"select count(*) from defect_record where task_file_id='{tf}'")
    review_before = psql(f"select coalesce(manual_result,'') from task_file where task_file_id='{tf}'")

    lst = data(call("GET", "/projects/list", bob))
    check(all(x["Id"] != pid for x in lst), "项目列表里看不到 alice 的项目")
    for desc, method, path, kw, _ in owner_endpoints(p):
        if desc == "审核结果":
            kw = dict(kw, json={"ManualResult": "bob篡改"})
        r = call(method, path, bob, **kw)
        check(denied(r), f"{desc} → 拒绝 ({r.status_code})")

    extra = [
        ("修改项目", "PUT", f"/projects/{pid}", {"json": {"ProjectName": "bob改名"}}),
        ("删除项目", "DELETE", f"/projects/{pid}", {}),
        ("在项目里建目录", "POST", "/directories/create", {"project": pid, "json": {"Name": "bob目录"}}),
        ("在项目里提交任务", "POST", "/tasks/submit",
         {"project": pid, "json": {"Name": "bob任务", "AlgorithmType": "object-detection", "DirectoryIds": [p["did"]]}}),
        ("复制 alice 的任务", "POST", f"/tasks/{tid}/duplicate", {"project": pid}),
        ("重启 alice 的任务", "POST", f"/tasks/{tid}/restart", {"project": pid}),
        ("归档 alice 的任务", "PUT", f"/tasks/{tid}/archive", {"project": pid, "params": {"archived": "true"}}),
        ("修改 alice 的任务", "PUT", f"/tasks/{tid}",
         {"project": pid, "json": {"name": "bob改", "algorithmType": "object-detection"}}),
        ("删除 alice 的任务", "DELETE", f"/tasks/{tid}", {"project": pid}),
        ("删除 alice 的文件", "DELETE", f"/files/{p['file']}", {"project": pid}),
        ("归档报告", "PUT", f"/reports/{p['report']}/archive", {"params": {"archived": "true"}}),
        ("缺陷记录替换", "POST", f"/defect-records/task-file/{tf}/replace", {"json": []}),
        ("缺陷记录删除", "DELETE", f"/defect-records/task-file/{tf}", {}),
        ("焊口删除", "DELETE", f"/weld-joints/task-file/{tf}", {}),
    ]
    for desc, method, path, kw in extra:
        r = call(method, path, bob, **kw)
        check(denied(r), f"{desc} → 拒绝 ({r.status_code})")

    # 上传接口按批返回：权限不足时 HTTP 200，但全部文件进入失败列表
    r = call("POST", "/files/upload", bob, pid, headers={"directory-id": p["did"]},
             files=[("File", ("b.png", png_bytes(1), "image/png"))])
    up = r.json().get("Data") or {}
    check(denied(r) or (not up.get("SuccessFiles") and up.get("FailedFiles")),
          f"向项目上传文件 → 拒绝 ({r.status_code} {str(up.get('FailedFiles'))[:60]})")

    check(psql(f"select count(*) from project where project_id='{pid}'") == "1", "数据未被破坏：项目仍在")
    check(psql(f"select project_name from project where project_id='{pid}'") == "alice-项目", "  项目名未被修改")
    check(psql(f"select count(*) from defect_record where task_file_id='{tf}'") == defects_before, "  缺陷记录未被删除")
    check(psql(f"select coalesce(manual_result,'') from task_file where task_file_id='{tf}'") == review_before,
          "  审核结果未被篡改")
    check(psql(f"select count(*) from task where project_id='{pid}'") == "1", "  没有被复制/新增任务")
    check(psql(f"select task_name from task where task_id='{tid}'") == "alice-任务", "  任务名未被修改")
    check(psql(f"select coalesce(is_archived,false) from task where task_id='{tid}'") in ("f", "false"), "  任务未被归档")
    check(psql(f"select count(*) from file where project_id='{pid}'") == "3", "  文件未被删除/新增")


def scenario_bob_project_isolation(alice, bob):
    print("\n[7] 反向验证：bob 的项目 alice 也看不到")
    pid = data(call("POST", "/projects/create", bob, json={"ProjectName": "bob-项目", "Description": "e2e"}))["ProjectId"]
    lst = data(call("GET", "/projects/list", alice))
    check(all(x["Id"] != pid for x in lst), "alice 的项目列表里看不到 bob 的项目")
    check(call("GET", f"/projects/{pid}/files", alice).status_code == 403, "alice 访问 bob 项目文件树 → 403")
    check(call("DELETE", f"/projects/{pid}", alice).status_code == 403, "alice 删除 bob 项目 → 403")
    return pid


def scenario_admin_can_access(admin, p, bob_pid):
    print("\n[8] 管理员：可以看到、操作所有项目")
    pid, tid = p["pid"], p["tid"]
    lst = data(call("GET", "/projects/list", admin))
    check({pid, bob_pid} <= {x["Id"] for x in lst}, "项目列表包含 alice 和 bob 的项目")
    for desc, method, path, kw, _ in owner_endpoints(p):
        r = call(method, path, admin, **kw)
        check(r.status_code == 200 and code(r) == 200, f"{desc} → 200 ({r.status_code})")
    tasks_all = data(call("GET", "/tasks/list", admin, pid, params={"scope": "all"}))["Tasks"]
    check(any(t["Id"] == tid for t in tasks_all), "scope=all 能看到 alice 的任务")
    tasks_mine = data(call("GET", "/tasks/list", admin, pid, params={"scope": "mine"}))["Tasks"]
    check(all(t["Id"] != tid for t in tasks_mine), "scope=mine 只含管理员自己的任务")
    check(code(call("GET", f"/tasks/{tid}/failure", admin, pid)) == 200, "查看 alice 任务的失败详情 → 200")
    r = call("PUT", f"/tasks/{tid}/archive", admin, pid, params={"archived": "true"})
    check(code(r) == 200, f"归档 alice 的任务 → 200 ({r.text[:80]})")
    r = call("PUT", f"/tasks/{tid}/archive", admin, pid, params={"archived": "false"})
    check(code(r) == 200, "取消归档 alice 的任务 → 200")
    r = call("PUT", f"/tasks/{tid}", admin, pid, json={"name": "管理员改名", "algorithmType": "object-detection"})
    check(code(r) == 200, f"修改 alice 的任务 → 200 ({r.text[:80]})")
    r = call("POST", f"/tasks/{tid}/duplicate", admin, pid)
    check(code(r) == 200, "复制 alice 的任务 → 200")
    dup = r.json().get("Data")
    r = call("DELETE", f"/tasks/{dup}", admin, pid)
    check(code(r) == 200, "删除复制出的任务 → 200")
    r = call("PUT", f"/projects/{bob_pid}", admin, json={"ProjectName": "bob-项目-admin改"})
    check(code(r) == 200, "修改 bob 的项目 → 200")
    r = call("DELETE", f"/projects/{bob_pid}", admin)
    check(code(r) == 200, "删除 bob 的项目 → 200")


def scenario_read_only_grant(admin, bob, users, p):
    print("\n[9] 管理员把 alice 的项目以只读授权给 bob：可读不可写")
    r = call("PUT", f"/users/{users['bob']}", admin,
             json={"projectPermissions": [{"projectId": p["pid"], "permission": "READ_ONLY"}]})
    check(code(r) == 200, "授权成功")
    tf = p["tf"]
    check(code(call("GET", f"/defect-records/task-file/{tf}", bob)) == 200, "只读：查缺陷记录 → 200")
    check(code(call("GET", "/reports/list", bob, p["pid"])) == 200, "只读：查报告列表 → 200")
    check(call("PUT", f"/reports/files/{tf}/review", bob, json={"ManualResult": "x"}).status_code == 403,
          "只读：提交审核 → 403")
    check(call("POST", f"/weld-joints/task-file/{tf}/replace", bob, json=[]).status_code == 403, "只读：改焊口 → 403")
    check(call("DELETE", f"/projects/{p['pid']}", bob).status_code == 403, "只读：删除项目 → 403")
    r = call("PUT", f"/users/{users['bob']}", admin, json={"projectPermissions": []})
    check(code(r) == 200, "撤销授权")
    check(call("GET", f"/defect-records/task-file/{tf}", bob).status_code == 403, "撤销后立即无法访问 → 403")


def scenario_cookie(alice, p):
    print("\n[10] 会话 Cookie：只能用于 GET，写操作必须带 Authorization")
    r = login("alice", "Pass#1234")
    set_cookie = r.headers.get("Set-Cookie", "")
    check("AIV_SESSION=" in set_cookie, "登录下发会话 Cookie")
    check("HttpOnly" in set_cookie and "SameSite=Strict" in set_cookie and "Path=/api" in set_cookie,
          f"Cookie 属性 HttpOnly / SameSite=Strict / Path=/api: {set_cookie[:160]}")
    cookie = r.cookies.get("AIV_SESSION")
    params = {"FileId": p["file"], "ProjectId": p["pid"], "UserId": "x"}
    check(call("GET", "/files/preview", cookie=cookie, params=params).status_code == 200, "只带 Cookie 预览图片 → 200")
    check(call("GET", f"/reports/{p['report']}/download", cookie=cookie).status_code == 200, "只带 Cookie 下载报告 → 200")
    r = call("PUT", f"/reports/files/{p['tf']}/review", cookie=cookie, json={"ManualResult": "csrf"})
    check(r.status_code == 401, f"只带 Cookie 提交审核 → 401 ({r.status_code})")
    r = call("DELETE", f"/projects/{p['pid']}", cookie=cookie)
    check(r.status_code == 401, "只带 Cookie 删除项目 → 401")
    check(psql(f"select count(*) from project where project_id='{p['pid']}'") == "1", "  项目仍在")
    r = requests.post(f"{BASE}/users/logout", timeout=10)
    check("Max-Age=0" in r.headers.get("Set-Cookie", ""), "退出登录清除 Cookie")


def scenario_live_role_and_status(admin, alice, bob, users):
    print("\n[11] 角色和禁用状态实时生效（无需重新登录）")
    data(call("PUT", f"/users/{users['alice']}", admin, json={"role": "ADMIN"}))
    check(call("GET", "/users", alice).status_code == 200, "alice 提升为管理员后，原 token 立即能访问用户管理")
    data(call("PUT", f"/users/{users['alice']}", admin, json={"role": "INSPECTOR"}))
    check(call("GET", "/users", alice).status_code == 403, "降回质检员后立即失去权限")
    data(call("PUT", f"/users/{users['bob']}", admin, json={"status": "DISABLED"}))
    check(call("GET", "/projects/list", bob).status_code == 401, "bob 被禁用后，原 token 立即失效 → 401")
    check(login("bob", "Pass#1234").status_code == 400, "被禁用的 bob 无法登录")


def scenario_sso(admin, p):
    print("\n[12] SSO 登录：JWT 中的 role 一律忽略")
    r = requests.post(f"{BASE}/users/sso-login-jwt", json={"token": sso_token("sso-zhang", role="ADMIN")}, timeout=30)
    d = data(r)
    check(d["role"] == "INSPECTOR", f"JWT role=ADMIN，自动创建的用户仍是 INSPECTOR: {d['role']}")
    check(psql("select role from users where username='sso-zhang'") == "INSPECTOR", "  数据库中角色为 INSPECTOR")
    check("AIV_SESSION=" in r.headers.get("Set-Cookie", ""), "  SSO 登录同样下发会话 Cookie")
    sso = d["token"]
    check(call("GET", "/projects/list", sso).status_code == 200, "SSO 会话 token 可正常调用接口")
    check(call("GET", "/users", sso).status_code == 403, "SSO 用户访问用户管理 → 403")
    check(call("GET", f"/defect-records/task-file/{p['tf']}", sso).status_code == 403, "SSO 用户访问他人项目 → 403")

    r = requests.post(f"{BASE}/users/sso-login-jwt", json={"token": sso_token("sso-li", role="SUPERUSER")}, timeout=30)
    check(code(r) == 200 and r.json()["Data"]["role"] == "INSPECTOR", "非法 role 不影响登录，仍为 INSPECTOR")
    r = requests.post(f"{BASE}/users/sso-login-jwt", json={"token": sso_token("sso-wang")}, timeout=30)
    check(code(r) == 200 and r.json()["Data"]["role"] == "INSPECTOR", "不带 role 也是 INSPECTOR")

    r = requests.post(f"{BASE}/users/sso-login-jwt", json={"token": sso_token("alice", role="ADMIN")}, timeout=30)
    check(code(r) == 200 and r.json()["Data"]["role"] == "INSPECTOR", "已存在用户以数据库角色为准，JWT 无法提权")

    tampered = sso_token("sso-zhao", role="ADMIN")
    head, payload, sig = tampered.split(".")
    tampered = ".".join([head, payload, sig[:-4] + ("AAAA" if sig[-4:] != "AAAA" else "BBBB")])
    r = requests.post(f"{BASE}/users/sso-login-jwt", json={"token": tampered}, timeout=30)
    check(code(r) != 200, "签名被篡改 → 拒绝")
    r = requests.post(f"{BASE}/users/sso-login-jwt", json={"token": sso_token("sso-zhao", iss="someone-else")}, timeout=30)
    check(code(r) != 200, "签发方不对 → 拒绝")
    expired = sso_token("sso-zhao", exp=int(time.time()) - 600, iat=int(time.time()) - 900)
    check(code(requests.post(f"{BASE}/users/sso-login-jwt", json={"token": expired}, timeout=30)) != 200, "过期 JWT → 拒绝")
    check(call("GET", "/users", admin).status_code == 200, "管理员不受影响")


def scenario_legacy_header(users, p):
    print("\n[13] 第三方白名单 IP 只凭 user-id 调用对接接口")
    pid, tid = p["pid"], p["tid"]
    alice_id = users["alice"]

    def legacy(method, path, ip=TRUSTED_IP, user=alice_id, **kw):
        h = {"X-Real-IP": ip, "user-id": user}
        h.update(kw.pop("headers", {}))
        return call(method, path, headers=h, **kw)

    check(code(legacy("GET", "/tasks/list", project=pid)) == 200, "白名单 IP：任务列表 → 200")
    check(code(legacy("GET", f"/tasks/{tid}/status", project=pid)) == 200, "白名单 IP：任务状态 → 200")
    check(code(legacy("GET", f"/tasks/{tid}/report-result", project=pid)) == 200, "白名单 IP：报告结果 → 200")
    check(code(legacy("POST", "/tasks/report-result", json={"projectIds": [pid]})) == 200, "白名单 IP：跨任务查询 → 200")
    check(legacy("GET", "/projects/list").status_code == 401, "白名单 IP：非对接接口（项目列表）→ 401")
    check(legacy("DELETE", f"/tasks/{tid}", project=pid).status_code == 401, "白名单 IP：非对接接口（删任务）→ 401")
    check(legacy("GET", "/users").status_code == 401, "白名单 IP：用户管理 → 401")
    check(legacy("GET", "/tasks/list", ip="10.9.9.8", project=pid).status_code == 401, "非白名单 IP → 401")
    check(legacy("GET", "/tasks/list", user=users["bob"], project=pid).status_code == 401, "白名单 IP + 已禁用用户 → 401")
    check(legacy("GET", "/tasks/list", user="no-such-user", project=pid).status_code == 401, "白名单 IP + 不存在的用户 → 401")
    sso_id = psql("select user_id from users where username='sso-zhang'")
    check(denied(legacy("GET", f"/tasks/{tid}/report-result", user=sso_id, project=pid)),
          "白名单 IP 仍按 user-id 校验项目归属：他人项目 → 拒绝")


def phase1():
    admin = scenario_admin_bootstrap()
    admin_id = psql("select user_id from users where username='Admin'")
    scenario_unauthenticated(admin_id)
    users, alice, bob = scenario_users(admin)
    p = scenario_alice_project(alice)
    scenario_owner_can_access(alice, p)
    scenario_other_user_denied(bob, p)
    bob_pid = scenario_bob_project_isolation(alice, bob)
    scenario_admin_can_access(admin, p, bob_pid)
    scenario_read_only_grant(admin, bob, users, p)
    scenario_cookie(alice, p)
    scenario_sso(admin, p)
    scenario_live_role_and_status(admin, alice, bob, users)
    scenario_legacy_header(users, p)

    print("\n[14] 管理员修改自己的密码（为重启验证做准备）")
    r = call("PUT", f"/users/{admin_id}", admin, json={"password": "NewPass#2026"})
    check(code(r) == 200, "Admin 修改密码 → 200")
    save_state({"alice_token": alice, "project": p})


# ---------------------------------------------------------------- phase2 / phase3

def phase2():
    print("\n[15] 重启网关后")
    state = load_state()
    check(login("Admin", "password").status_code == 400, "Admin 改过的密码不会被重置回 password")
    check(code(login("Admin", "NewPass#2026")) == 200, "Admin 用新密码可以登录")
    check(call("GET", "/projects/list", state["alice_token"]).status_code == 200,
          "配置了固定的 AUTH_SESSION_SECRET，重启前签发的 token 仍有效")


def phase3():
    print("\n[16] Admin 仍是初始哈希，配置 ADMIN_INITIAL_PASSWORD 启动")
    check(code(login("Admin", "Init#Pass2026")) == 200, "Admin 被初始化为 ADMIN_INITIAL_PASSWORD")
    check(login("Admin", "password").status_code == 400, "此时 password 无法登录")


if __name__ == "__main__":
    {"phase1": phase1, "phase2": phase2, "phase3": phase3}[sys.argv[1]]()
    failed = [m for ok_, m in RESULTS if not ok_]
    print(f"\n== {sys.argv[1]}：{len(RESULTS) - len(failed)}/{len(RESULTS)} 通过")
    for m in failed:
        print("  FAIL", m)
    sys.exit(1 if failed else 0)

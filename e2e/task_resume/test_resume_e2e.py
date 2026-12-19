"""端到端测试：任务分批执行、失败原因、继续执行、服务重启恢复。

环境：隔离 PostgreSQL（旧版表结构，验证升级）+ 新版网关 jar + 可控假推理服务。
运行：bash e2e/task_resume/run_e2e.sh （负责打包网关、起停隔离环境）
"""
import io
import json
import os
import subprocess
import sys
import time

import requests

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
import e2e_auth  # noqa: E402,F401  自动登录并携带会话 token
from PIL import Image

BASE = "http://127.0.0.1:19541/api/v1"
FAKE = "http://127.0.0.1:18100"
USER = "admin-001"
HERE = os.path.dirname(os.path.abspath(__file__))
ENV = os.path.join(HERE, "env.sh")
REPO = os.path.abspath(os.path.join(HERE, "..", ".."))

RESULTS = []


def check(cond, msg):
    RESULTS.append((bool(cond), msg))
    print(("  PASS " if cond else "  FAIL ") + msg)
    return cond


def sh(fn):
    subprocess.run(["bash", "-c", f"source {ENV} && {fn}"], check=True)


def psql(sql):
    out = subprocess.run(["docker", "exec", "aiv-e2e-pg", "psql", "-U", "aiuser", "-d", "ai_detection", "-tAc", sql],
                         capture_output=True, text=True, check=True)
    return out.stdout.strip()


def fake(**cfg):
    requests.post(f"{FAKE}/control", json=cfg, timeout=5).raise_for_status()


def fake_log():
    return requests.get(f"{FAKE}/control/log", timeout=5).json()


def H(project_id=None, **extra):
    h = {"user-id": USER}
    if project_id:
        h["project-id"] = project_id
    h.update(extra)
    return h


def ok(resp):
    body = resp.json()
    assert body.get("Code") == 200, f"{resp.request.method} {resp.url} -> {resp.status_code} {body}"
    return body.get("Data")


def png_bytes(seed):
    img = Image.new("L", (16, 16), color=seed % 256)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def create_project(name):
    return ok(requests.post(f"{BASE}/projects/create", json={"ProjectName": name, "Description": "e2e"},
                            headers=H()))["ProjectId"]


def create_dir(pid, name, parent=None):
    return ok(requests.post(f"{BASE}/directories/create", json={"Name": name, "ParentDirectoryId": parent},
                            headers=H(pid)))["DirId"]


def upload(pid, did, names, seed_base=0):
    for i in range(0, len(names), 10):
        chunk = names[i:i + 10]
        files = [("File", (n, png_bytes(seed_base + i + k), "image/png")) for k, n in enumerate(chunk)]
        data = ok(requests.post(f"{BASE}/files/upload", files=files, headers=H(pid, **{"directory-id": did})))
        assert len(data["SuccessFiles"]) == len(chunk), data


def submit(pid, did, name):
    return ok(requests.post(f"{BASE}/tasks/submit", json={"Name": name, "AlgorithmType": "object-detection",
                                                          "DirectoryIds": [did]}, headers=H(pid)))["TaskId"]


def task_info(pid, tid):
    for t in ok(requests.get(f"{BASE}/tasks/list", headers=H(pid)))["Tasks"]:
        if t["Id"] == tid:
            return t
    raise AssertionError("task not found")


def wait_status(pid, tid, statuses, timeout=90):
    end = time.time() + timeout
    while time.time() < end:
        t = task_info(pid, tid)
        if t["Status"] in statuses:
            return t
        time.sleep(0.5)
    raise AssertionError(f"timeout waiting {statuses}, last={task_info(pid, tid)}")


def failure(pid, tid):
    return ok(requests.get(f"{BASE}/tasks/{tid}/failure", headers=H(pid)))


def resume(pid, tid):
    return requests.post(f"{BASE}/tasks/{tid}/resume", headers=H(pid))


def stored_name(pid, did, original):
    """上传后文件以 UUID 名落盘，假推理服务只看得到存储名"""
    return psql(f"select stored_name from file where project_id='{pid}' and directory_id='{did}' "
                f"and original_name='{original}' limit 1")


def file_status_counts(tid):
    rows = psql(f"select status, count(*) from task_file where task_id='{tid}' group by status order by status")
    return dict(r.split("|") for r in rows.splitlines() if r) if rows else {}


def submitted_paths(since_index=0):
    paths = []
    for s in fake_log()["submits"][since_index:]:
        paths.extend(s["file_paths"])
    return paths


def scenario_schema_upgrade():
    print("\n[0] 旧表结构升级：网关启动后自动补齐新字段")
    cols = psql("select column_name from information_schema.columns where table_name='task' "
                "and column_name in ('error_code','error_detail') order by 1")
    check(cols.splitlines() == ["error_code", "error_detail"], f"task 表新增列存在: {cols.splitlines()}")
    sql = open(os.path.join(REPO, "backEnd/api_gateway/src/main/resources/sql/v10_task_error_code.sql"), encoding="utf-8").read()
    for _ in range(2):
        r = subprocess.run(["docker", "exec", "-i", "aiv-e2e-pg", "psql", "-v", "ON_ERROR_STOP=1", "-U", "aiuser",
                            "-d", "ai_detection"], input=sql, capture_output=True, text=True)
        check(r.returncode == 0, "v10 迁移脚本可重复执行（幂等）")


def scenario_batches(pid, did):
    print("\n[1] 正常执行：120 张分 3 批，全部完成并生成报告")
    fake(reset=True)
    tid = submit(pid, did, "批量正常")
    t = wait_status(pid, tid, {"completed", "failed"})
    log = fake_log()["submits"]
    check(t["Status"] == "completed", f"任务完成 status={t['Status']} err={t.get('ErrorMessage')}")
    check([len(s["file_paths"]) for s in log] == [50, 50, 20], f"批次大小 {[len(s['file_paths']) for s in log]}")
    check(len({s['task_id'] for s in log}) == 3, "每批推理任务号唯一")
    check(t["Progress"] == 100 and t["SuccessFiles"] == 120, f"进度 {t['Progress']} 成功 {t['SuccessFiles']}")
    check(psql(f"select count(*) from report where task_id='{tid}'") == "1", "生成了报告")
    check(set(fake_log()["deletes"]) >= {s["task_id"] for s in log}, "每批结束释放推理服务任务记录")
    check(int(psql(f"select count(*) from defect_record dr join task_file tf on dr.task_file_id=tf.task_file_id "
                   f"where tf.task_id='{tid}'")) == 120, "缺陷记录逐张落库")
    return tid


def scenario_midway_disk_full_then_resume(pid, did):
    print("\n[2] 第 2 批磁盘满中断 → 已完成 50 张保留 → 继续执行只跑剩余 70 张")
    fake(reset=True, fail_on_submit_call=2, fail_message="OSError: [Errno 28] No space left on device")
    tid = submit(pid, did, "中途磁盘满")
    t = wait_status(pid, tid, {"failed", "completed"})
    check(t["Status"] == "failed", "任务失败")
    check(t.get("ErrorCode") == "DISK_FULL", f"错误类别 DISK_FULL: {t.get('ErrorCode')}")
    check("磁盘空间不足" in (t.get("ErrorMessage") or ""), f"提示文案: {t.get('ErrorMessage')}")
    check(t["SuccessFiles"] == 50, f"已完成 50 张: {t['SuccessFiles']}")
    check(len(fake_log()["submits"]) == 2, "失败后未继续提交第 3 批")
    check(file_status_counts(tid) == {"COMPLETED": "50", "PENDING": "70"}, f"底片状态 {file_status_counts(tid)}")
    f = failure(pid, tid)
    check(f["CompletedFiles"] == 50 and f["PendingFiles"] == 70 and f["FailedFiles"] == 0, f"失败详情计数 {f['CompletedFiles']}/{f['PendingFiles']}/{f['FailedFiles']}")
    check("Errno 28" in (f.get("ErrorDetail") or ""), "原始错误保留在详情中")
    check(psql(f"select count(*) from report where task_id='{tid}'") == "0", "失败任务不生成报告")
    first_batch = set(fake_log()["submits"][0]["file_paths"])
    # 已完成的底片审核状态应在继续执行后保留
    psql(f"update task_file set review_status='CONFIRMED' where task_id='{tid}' and status='COMPLETED'")

    fake(fail_on_submit_call=None)
    before = len(fake_log()["submits"])
    r = resume(pid, tid)
    check(r.json().get("Code") == 200, f"继续执行接口成功 {r.text[:120]}")
    t = wait_status(pid, tid, {"completed", "failed"})
    resumed = submitted_paths(before)
    check(t["Status"] == "completed", f"继续执行后完成: {t['Status']} {t.get('ErrorMessage')}")
    check(len(resumed) == 70, f"继续执行只提交剩余 70 张: {len(resumed)}")
    check(not (set(resumed) & first_batch), "已完成的底片没有被重新推理")
    check(t["Progress"] == 100 and t["SuccessFiles"] == 120 and t["FailedFiles"] == 0, "计数正确")
    check(t.get("ErrorCode") in (None, "") and t.get("ErrorMessage") in (None, ""), "完成后清除失败信息")
    check(psql(f"select count(*) from task_file where task_id='{tid}' and review_status='CONFIRMED'") == "50",
          "已完成底片的审核状态保留")
    check(psql(f"select count(*) from report where task_id='{tid}'") == "1", "完成后生成报告")
    r = resume(pid, tid)
    check(r.status_code == 409 and "无需" in r.json().get("Message", ""), f"已完成任务不能继续执行: {r.status_code}")


def scenario_single_file_error(pid, did):
    print("\n[3] 单张底片失败 → 任务失败不生成报告 → 修复后继续执行只重试该张")
    bad = stored_name(pid, did, "img_007.png")
    check(bool(bad), f"找到 img_007.png 的存储名 {bad}")
    fake(reset=True, file_errors={bad: "ValueError: 无法解码底片"})
    tid = submit(pid, did, "单张失败")
    t = wait_status(pid, tid, {"failed", "completed"})
    check(t["Status"] == "failed" and t.get("ErrorCode") == "FILES_FAILED", f"FILES_FAILED: {t.get('ErrorCode')}")
    check(t["FailedFiles"] == 1 and t["SuccessFiles"] == 119, f"失败 {t['FailedFiles']} 成功 {t['SuccessFiles']}")
    check(len(fake_log()["submits"]) == 3, "单张失败不影响其余批次继续处理")
    f = failure(pid, tid)
    check(len(f["FailedFileList"]) == 1 and f["FailedFileList"][0]["FileName"] == "img_007.png", "失败清单定位到底片")
    check(f["FailedFileList"][0]["ErrorMessage"] == "ValueError: 无法解码底片", "失败原因透传")
    check(psql(f"select count(*) from report where task_id='{tid}'") == "0", "有失败底片时不生成报告")
    check(psql(f"select count(*) from task_file where task_id='{tid}' and status='FAILED' and vision_result is null") == "1",
          "失败底片没有被补成空结果")

    fake(file_errors={})
    before = len(fake_log()["submits"])
    resume(pid, tid)
    t = wait_status(pid, tid, {"completed", "failed"})
    resumed = submitted_paths(before)
    check(t["Status"] == "completed", "重试后完成")
    check(len(resumed) == 1 and resumed[0].endswith(bad), f"只重试失败的那张: {resumed}")


def scenario_missing_result(pid, did):
    print("\n[4] 推理服务漏返回某张结果 → 记为失败而非“无缺陷”")
    fake(reset=True, omit_files=[stored_name(pid, did, "img_010.png")])
    tid = submit(pid, did, "漏返回")
    t = wait_status(pid, tid, {"failed", "completed"})
    f = failure(pid, tid)
    check(t["Status"] == "failed" and f["FailedFiles"] == 1, "缺失结果的底片记为失败")
    check(f["FailedFileList"][0]["ErrorMessage"] == "推理服务未返回该底片的结果", f"原因: {f['FailedFileList'][0]['ErrorMessage']}")


def scenario_inference_down(pid, did):
    print("\n[5] 推理服务不可用 → INFERENCE_UNAVAILABLE → 恢复后继续执行")
    sh("stop_fake")
    tid = submit(pid, did, "推理服务宕机")
    t = wait_status(pid, tid, {"failed", "completed"})
    check(t["Status"] == "failed" and t.get("ErrorCode") == "INFERENCE_UNAVAILABLE", f"类别: {t.get('ErrorCode')} {t.get('ErrorMessage')}")
    check(file_status_counts(tid) == {"PENDING": "120"}, f"底片全部保持待处理 {file_status_counts(tid)}")
    sh("start_fake")
    fake(reset=True)
    resume(pid, tid)
    t = wait_status(pid, tid, {"completed", "failed"})
    check(t["Status"] == "completed", "推理服务恢复后继续执行完成")


def scenario_wait_for_inference_ready(pid, did):
    print("\n[5b] 推理服务预热中/重启中提交：网关等待就绪后自动提交，无需人工继续执行")
    fake(reset=True, not_ready_submits=2)
    tid = submit(pid, did, "模型预热中")
    t = wait_status(pid, tid, {"completed", "failed"})
    check(t["Status"] == "completed", f"503 RUNTIME_NOT_READY 两次后自动提交成功: {t['Status']} {t.get('ErrorMessage')}")
    check(fake_log()["rejected"] == 2, f"预热期间的提交被拒 {fake_log()['rejected']} 次后重试")

    # 推理服务进程不在（连接被拒），几秒后起来：任务应自动接上
    sh("stop_fake")
    tid = submit(pid, did, "推理服务重启中")
    time.sleep(4)
    check(task_info(pid, tid)["Status"] in ("pending", "processing"), "等待期间任务仍在进行中，未被判失败")
    sh("start_fake")
    fake(reset=True)
    t = wait_status(pid, tid, {"completed", "failed"})
    check(t["Status"] == "completed", f"推理服务起来后自动完成: {t['Status']} {t.get('ErrorMessage')}")

    # 超过等待上限仍未就绪：判为模型未就绪
    fake(reset=True, not_ready_submits=1000)
    tid = submit(pid, did, "模型一直未就绪")
    t = wait_status(pid, tid, {"completed", "failed"})
    check(t["Status"] == "failed" and t.get("ErrorCode") == "MODEL_NOT_READY", f"等待超时判 MODEL_NOT_READY: {t.get('ErrorCode')}")
    fake(reset=True)


def scenario_inference_restarted(pid, did):
    print("\n[6] 推理服务执行中重启（任务丢失 404）→ INFERENCE_RESTARTED")
    fake(reset=True, forget_on_call=2, batch_seconds=1.0)
    tid = submit(pid, did, "推理服务重启")
    t = wait_status(pid, tid, {"failed", "completed"})
    check(t.get("ErrorCode") == "INFERENCE_RESTARTED", f"类别: {t.get('ErrorCode')}")
    check(t["SuccessFiles"] == 50, f"第 1 批保留: {t['SuccessFiles']}")
    fake(forget_on_call=None, batch_seconds=0.6)
    resume(pid, tid)
    t = wait_status(pid, tid, {"completed", "failed"})
    check(t["Status"] == "completed", "继续执行完成")


def scenario_gateway_restart(pid, did):
    print("\n[7] 网关在执行中被强制重启 → 标记 INTERRUPTED → 继续执行接上")
    fake(reset=True, batch_seconds=6)
    tid = submit(pid, did, "网关重启")
    # 等第 1 批完成、第 2 批进行中
    end = time.time() + 60
    while time.time() < end and task_info(pid, tid)["SuccessFiles"] < 50:
        time.sleep(0.3)
    time.sleep(1.5)
    subprocess.run(["docker", "kill", "aiv-e2e-gw"], capture_output=True)
    check(file_status_counts(tid).get("PROCESSING") == "50", f"杀进程时第 2 批处于处理中 {file_status_counts(tid)}")
    subprocess.run(["docker", "start", "aiv-e2e-gw"], capture_output=True, check=True)
    sh("wait_gw")
    t = task_info(pid, tid)
    check(t["Status"] == "failed" and t.get("ErrorCode") == "INTERRUPTED", f"启动恢复为 INTERRUPTED: {t['Status']} {t.get('ErrorCode')}")
    check("50/120" in (t.get("ErrorMessage") or ""), f"提示已完成张数: {t.get('ErrorMessage')}")
    check(file_status_counts(tid) == {"COMPLETED": "50", "PENDING": "70"}, f"处理中底片退回待处理 {file_status_counts(tid)}")
    fake(batch_seconds=0.6)
    before = len(fake_log()["submits"])
    resume(pid, tid)
    t = wait_status(pid, tid, {"completed", "failed"})
    check(t["Status"] == "completed" and len(submitted_paths(before)) == 70, "继续执行只跑剩余 70 张并完成")


def scenario_duplicate_names(pid):
    print("\n[8] 不同目录下同名底片：结果不串")
    root = create_dir(pid, "同名测试")
    a = create_dir(pid, "A", root)
    b = create_dir(pid, "B", root)
    names = [f"same_{i}.png" for i in range(3)]
    upload(pid, a, names, 10)
    upload(pid, b, names, 50)
    fake(reset=True)
    tid = submit(pid, root, "同名底片")
    t = wait_status(pid, tid, {"completed", "failed"})
    check(t["Status"] == "completed", f"完成 {t.get('ErrorMessage')}")
    data = ok(requests.get(f"{BASE}/tasks/{tid}/status", headers=H(pid)))
    paths = [json.loads(f["VisionResult"])["metadata"]["image_path"] for f in data["SelectedFiles"]]
    check(len(paths) == 6 and len(set(paths)) == 6, f"6 张底片各自对应自己的结果: {len(set(paths))} 个不同路径")


def scenario_guards(pid, did):
    print("\n[9] 状态保护：执行中不能重新执行/继续执行，不能重复启动")
    fake(reset=True, batch_seconds=3)
    tid = submit(pid, did, "状态保护")
    wait_status(pid, tid, {"processing"})
    r1 = requests.post(f"{BASE}/tasks/{tid}/restart", headers=H(pid))
    r2 = resume(pid, tid)
    check(r1.status_code == 409, f"执行中重新执行被拒 {r1.status_code}")
    check(r2.status_code == 409, f"执行中继续执行被拒 {r2.status_code}")
    fake(batch_seconds=0.6)
    t = wait_status(pid, tid, {"completed", "failed"}, timeout=120)
    check(t["Status"] == "completed", "任务不受影响正常完成")
    check(len(fake_log()["submits"]) == 3, f"没有被重复启动: 提交 {len(fake_log()['submits'])} 批")
    r3 = requests.post(f"{BASE}/tasks/{tid}/restart", headers=H(pid))
    check(r3.json().get("Code") == 200, "已完成任务可以重新执行（全量）")
    t = wait_status(pid, tid, {"completed", "failed"})
    check(t["Status"] == "completed" and len(fake_log()["submits"]) == 6, "重新执行是全量重跑 120 张")


def main():
    sh("start_fake")
    scenario_schema_upgrade()
    pid = create_project(f"E2E_Resume_{int(time.time())}")
    did = create_dir(pid, "批量底片")
    upload(pid, did, [f"img_{i:03d}.png" for i in range(120)])
    print(f"项目 {pid}，已上传 120 张")

    for fn in (scenario_batches, scenario_midway_disk_full_then_resume, scenario_single_file_error,
               scenario_missing_result, scenario_inference_down, scenario_wait_for_inference_ready,
               scenario_inference_restarted,
               scenario_gateway_restart, scenario_guards):
        try:
            fn(pid, did)
        except Exception as e:  # 记录并继续跑其他场景
            check(False, f"{fn.__name__} 异常: {e}")
    try:
        scenario_duplicate_names(pid)
    except Exception as e:
        check(False, f"scenario_duplicate_names 异常: {e}")

    passed = sum(1 for ok_, _ in RESULTS if ok_)
    print(f"\n==== 端到端检查 {passed}/{len(RESULTS)} 通过 ====")
    for ok_, msg in RESULTS:
        if not ok_:
            print("  未通过:", msg)
    sys.exit(0 if passed == len(RESULTS) else 1)


if __name__ == "__main__":
    main()

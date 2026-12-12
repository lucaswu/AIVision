"""可控的假推理服务：实现网关用到的 /inference/* 接口，并可通过 /control 注入各种故障。"""
import json
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOCK = threading.Lock()
STATE = {
    "tasks": {},
    "submits": [],
    "deletes": [],
    "submit_count": 0,
    "cfg": {},
}

DEFAULT_CFG = {
    "batch_seconds": 0.6,
    "fail_on_submit_call": None,   # 第 N 次提交（从 1 计）返回 failed 状态
    "fail_message": "OSError: [Errno 28] No space left on device",
    "forget_on_call": None,        # 第 N 次提交后状态接口返回 404（模拟推理服务重启）
    "file_errors": {},             # 文件名 -> 错误信息
    "omit_files": [],              # 这些文件不返回结果
    "not_ready_submits": 0,        # 接下来 N 次提交返回 503 RUNTIME_NOT_READY（模拟模型预热中）
}
STATE["cfg"] = dict(DEFAULT_CFG)


def basename(p):
    return p.replace("\\", "/").rsplit("/", 1)[-1]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def do_POST(self):
        if self.path == "/control":
            body = self._body()
            with LOCK:
                if body.pop("reset", False):
                    STATE["cfg"] = dict(DEFAULT_CFG)
                    STATE["submits"].clear()
                    STATE["deletes"].clear()
                    STATE["submit_count"] = 0
                    STATE["rejected"] = 0
                STATE["cfg"].update(body)
            return self._send(200, {"ok": True, "cfg": STATE["cfg"]})
        if self.path == "/inference/submit":
            body = self._body()
            with LOCK:
                if STATE["cfg"]["not_ready_submits"] > 0:
                    STATE["cfg"]["not_ready_submits"] -= 1
                    STATE["rejected"] = STATE.get("rejected", 0) + 1
                    return self._send(503, {"detail": "RUNTIME_NOT_READY: no active, prewarmed runtime set"})
                STATE["submit_count"] += 1
                n = STATE["submit_count"]
                cfg = dict(STATE["cfg"])
                STATE["submits"].append({"task_id": body["task_id"], "file_paths": body["file_paths"], "n": n})
                STATE["tasks"][body["task_id"]] = {
                    "paths": body["file_paths"], "start": time.time(), "n": n,
                    "fail": cfg["fail_on_submit_call"] == n, "forget": cfg["forget_on_call"] == n,
                    "cfg": cfg,
                }
            return self._send(200, {"task_id": body["task_id"], "status": "accepted", "message": "ok"})
        return self._send(404, {"detail": "not found"})

    def do_GET(self):
        if self.path == "/health":
            return self._send(200, {"status": "healthy"})
        if self.path == "/models":
            return self._send(200, {"runtime_state": "active"})
        if self.path == "/control/log":
            with LOCK:
                return self._send(200, {"submits": STATE["submits"], "deletes": STATE["deletes"],
                                        "rejected": STATE.get("rejected", 0)})
        parts = self.path.strip("/").split("/")
        if len(parts) == 3 and parts[0] == "inference":
            task_id, action = parts[1], parts[2]
            with LOCK:
                t = STATE["tasks"].get(task_id)
            if t is None or (t["forget"] and time.time() - t["start"] > 0.3):
                return self._send(404, {"detail": f"Task {task_id} not found"})
            total = len(t["paths"])
            elapsed = time.time() - t["start"]
            done = elapsed >= t["cfg"]["batch_seconds"]
            if action == "status":
                if not done:
                    prog = int(total * elapsed / t["cfg"]["batch_seconds"])
                    return self._send(200, {"task_id": task_id, "status": "processing", "progress": prog,
                                            "total": total, "stage": "running", "current_file": None})
                if t["fail"]:
                    return self._send(200, {"task_id": task_id, "status": "failed", "progress": 0, "total": total,
                                            "error_message": t["cfg"]["fail_message"]})
                return self._send(200, {"task_id": task_id, "status": "completed", "progress": total, "total": total})
            if action == "result":
                results = []
                for p in t["paths"]:
                    name = basename(p)
                    if name in t["cfg"]["omit_files"]:
                        continue
                    abs_path = "/app/data/files/" + p.lstrip("/")
                    if name in t["cfg"]["file_errors"]:
                        results.append({"image_path": abs_path, "error": t["cfg"]["file_errors"][name]})
                    else:
                        results.append({"mode": "det", "image_path": abs_path, "width": 100, "height": 80,
                                        "rois": [{"detections": [{"class_name": "porosity", "confidence": 0.9,
                                                                  "bbox": [1, 2, 11, 12]}]}]})
                return self._send(200, {"mode": "det", "results": results})
        return self._send(404, {"detail": "not found"})

    def do_DELETE(self):
        parts = self.path.strip("/").split("/")
        if len(parts) == 2 and parts[0] == "inference":
            with LOCK:
                STATE["deletes"].append(parts[1])
                STATE["tasks"].pop(parts[1], None)
            return self._send(200, {"message": "cleaned"})
        return self._send(404, {"detail": "not found"})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 18100
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()

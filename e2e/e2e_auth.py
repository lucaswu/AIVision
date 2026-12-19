"""E2E 测试用的登录辅助：导入即生效。

后端现在只认会话 token（Authorization: Bearer），不再信任 user-id 请求头。
这里给 requests 打补丁：请求 /api/v1/ 下的接口且没带 Authorization 时，
先以管理员身份登录同一个服务地址拿到 token，再自动带上。

管理员账号可用环境变量覆盖：E2E_ADMIN_USERNAME / E2E_ADMIN_PASSWORD。
"""

import os
from urllib.parse import urlsplit

import requests
from requests.sessions import Session

ADMIN_USERNAME = os.environ.get("E2E_ADMIN_USERNAME", "Admin")
ADMIN_PASSWORD = os.environ.get("E2E_ADMIN_PASSWORD", "password")

_PUBLIC_PATHS = ("/api/v1/users/login", "/api/v1/users/sso-login-jwt", "/api/v1/users/logout")
_tokens = {}
_original_request = Session.request


def _origin(url):
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc}"


def admin_token(base_url):
    """以管理员身份登录 base_url 所在服务，返回会话 token（按服务地址缓存）。"""
    origin = _origin(base_url)
    if origin not in _tokens:
        resp = _original_request(
            requests.Session(), "POST", f"{origin}/api/v1/users/login",
            json={"username": ADMIN_USERNAME, "password": ADMIN_PASSWORD}, timeout=30,
        )
        resp.raise_for_status()
        _tokens[origin] = resp.json()["Data"]["token"]
    return _tokens[origin]


def _patched_request(self, method, url, *args, **kwargs):
    path = urlsplit(url).path
    if "/api/v1/" not in path or path.startswith(_PUBLIC_PATHS):
        return _original_request(self, method, url, *args, **kwargs)
    headers = dict(kwargs.get("headers") or {})
    if any(k.lower() == "authorization" for k in headers):
        return _original_request(self, method, url, *args, **kwargs)

    headers["Authorization"] = f"Bearer {admin_token(url)}"
    kwargs["headers"] = headers
    resp = _original_request(self, method, url, *args, **kwargs)
    if resp.status_code == 401:
        # 网关重启且未配置固定 AUTH_SESSION_SECRET 时旧 token 失效：重新登录后重试一次
        _tokens.pop(_origin(url), None)
        headers["Authorization"] = f"Bearer {admin_token(url)}"
        resp = _original_request(self, method, url, *args, **kwargs)
    return resp


Session.request = _patched_request

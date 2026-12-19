import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("antd", () => ({ message: { error: vi.fn(), success: vi.fn() } }));

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const loadApi = async () => {
  vi.resetModules();
  return import("./api");
};

describe("api 鉴权", () => {
  let replace: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    replace = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, pathname: "/projects", replace },
    });
  });

  it("请求携带 Bearer token，不再发送 user-id 请求头", async () => {
    localStorage.setItem("token", "tok-123");
    localStorage.setItem("userId", "u-1");
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ Code: 200, Data: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const { projectAPI } = await loadApi();

    await projectAPI.getProjects();

    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok-123");
    expect(Object.keys(headers).map((k) => k.toLowerCase())).not.toContain("user-id");
  });

  it("没有 token 时不发送 Authorization", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ Code: 200, Data: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const { projectAPI } = await loadApi();

    await projectAPI.getProjects();

    const headers = fetchMock.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it("收到 401 时清除本地登录态并跳转登录页", async () => {
    localStorage.setItem("token", "expired");
    localStorage.setItem("userId", "u-1");
    localStorage.setItem("role", "ADMIN");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ Code: 401, Message: "登录已过期" }, 401)));
    const { projectAPI } = await loadApi();

    await expect(projectAPI.getProjects()).rejects.toThrow("登录已过期");

    expect(localStorage.getItem("token")).toBeNull();
    expect(localStorage.getItem("role")).toBeNull();
    expect(replace).toHaveBeenCalledWith("/login");
  });

  it("在登录页收到 401 不重复跳转", async () => {
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, pathname: "/login", replace },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse({ Code: 401 }, 401)));
    const { projectAPI } = await loadApi();

    await expect(projectAPI.getProjects()).rejects.toThrow();
    expect(replace).not.toHaveBeenCalled();
  });

  it("管理员查看项目下所有人的任务，普通用户只看自己的", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse({ Code: 200, Data: { Tasks: [] } }));
    vi.stubGlobal("fetch", fetchMock);

    localStorage.setItem("role", "ADMIN");
    let api = await loadApi();
    await api.taskAPI.getTasks("p1");
    expect(fetchMock.mock.calls[0][0]).toContain("/api/v1/tasks/list?scope=all");

    localStorage.setItem("role", "INSPECTOR");
    api = await loadApi();
    await api.taskAPI.getTasks("p1");
    expect(fetchMock.mock.calls[1][0]).toContain("/api/v1/tasks/list?scope=mine");
  });

  it("退出登录调用后端清除 Cookie，clearSession 清空本地登录态", async () => {
    localStorage.setItem("token", "tok");
    localStorage.setItem("userId", "u-1");
    localStorage.setItem("username", "alice");
    localStorage.setItem("role", "INSPECTOR");
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ Code: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const api = await loadApi();

    await api.userAPI.logout();
    expect(fetchMock.mock.calls[0][0]).toBe("/api/v1/users/logout");
    expect(fetchMock.mock.calls[0][1].method).toBe("POST");

    api.clearSession();
    expect(["token", "userId", "username", "role"].map((k) => localStorage.getItem(k))).toEqual([null, null, null, null]);
  });
});

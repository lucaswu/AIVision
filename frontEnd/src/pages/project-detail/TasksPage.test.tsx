import React from "react";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import TasksPage from "./TasksPage";
import type { Task, TaskFailure } from "../../utils/data";

const { taskApiMocks, navigateMock } = vi.hoisted(() => ({
  taskApiMocks: {
    getTasks: vi.fn(),
    restartTask: vi.fn(),
    resumeTask: vi.fn(),
    getTaskFailure: vi.fn(),
    deleteTask: vi.fn(),
    createTask: vi.fn(),
  },
  navigateMock: vi.fn(),
}));

vi.mock("react-router-dom", async () => {
  const actual = await vi.importActual<typeof import("react-router-dom")>("react-router-dom");
  return { ...actual, useNavigate: () => navigateMock };
});

vi.mock("../../utils/api", () => ({
  taskAPI: taskApiMocks,
  fileAPI: { getFiles: vi.fn() },
}));

const baseTask: Task = {
  Id: "t-failed",
  Name: "检测任务_345260",
  ProjectId: "p1",
  UserId: "u1",
  AlgorithmType: "object-detection",
  Status: "failed",
  Progress: 60,
  FileCount: 1000,
  ProcessedFiles: 600,
  SuccessFiles: 600,
  FailedFiles: 0,
  CreateTime: "2026-12-11 14:29:16",
  UpdatedAt: "2026-12-11 15:00:00",
  ErrorCode: "DISK_FULL",
  ErrorMessage: "磁盘空间不足：/app/data/results 所在磁盘剩余 200 MB",
};

const failure: TaskFailure = {
  TaskId: "t-failed",
  Status: "failed",
  ErrorCode: "DISK_FULL",
  ErrorMessage: "磁盘空间不足：/app/data/results 所在磁盘剩余 200 MB",
  ErrorDetail: "java.io.IOException: No space left on device",
  TotalFiles: 1000,
  CompletedFiles: 600,
  FailedFiles: 1,
  PendingFiles: 399,
  FailedFileList: [
    { TaskFileId: "tf-9", FileName: "bad.dcm", LogicalPath: "/dir/bad.dcm", ErrorMessage: "ValueError: DICOM 解码失败" },
  ],
};

function renderPage(tasks: Task[], permission = "READ_WRITE") {
  taskApiMocks.getTasks.mockResolvedValue({ Code: 200, Data: { Tasks: tasks, TotalCount: tasks.length } });
  return render(<TasksPage projectId="p1" projectName="项目" permission={permission} />);
}

describe("TasksPage 失败任务", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // 全局 restoreMocks 会清掉 setup 里 vi.fn 形式的 matchMedia 实现，这里用普通函数重新提供
    const matchMedia = (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });
    Object.defineProperty(window, "matchMedia", { configurable: true, writable: true, value: matchMedia });
    taskApiMocks.resumeTask.mockResolvedValue({ Code: 200 });
    taskApiMocks.getTaskFailure.mockResolvedValue({ Code: 200, Data: failure });
  });

  it("失败任务显示失败类别和完成张数", async () => {
    renderPage([baseTask]);

    expect(await screen.findByText("磁盘空间不足")).toBeInTheDocument();
    expect(screen.getByText(/已完成 600\/1000 张/)).toBeInTheDocument();
  });

  it("执行中按已处理张数显示，与百分比同一口径", async () => {
    renderPage([
      {
        ...baseTask, Id: "t-run", Name: "运行中任务", Status: "processing", Progress: 23,
        FileCount: 13, ProcessedFiles: 3, SuccessFiles: 0, ErrorCode: undefined, ErrorMessage: undefined,
      },
    ]);

    expect(await screen.findByText("已处理 3/13 张")).toBeInTheDocument();
    expect(screen.getByText("23%")).toBeInTheDocument();
    expect(screen.queryByText(/已完成 0\/13 张/)).not.toBeInTheDocument();
  });

  it("点击继续执行，确认后只调用 resume 接口", async () => {
    const user = userEvent.setup();
    renderPage([baseTask]);

    await user.click(await screen.findByRole("button", { name: "play-circle" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/将跳过已完成的/)).toBeInTheDocument();
    expect(within(dialog).getByText("400")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "继续执行" }));

    await waitFor(() => expect(taskApiMocks.resumeTask).toHaveBeenCalledWith("t-failed", "p1"));
    expect(taskApiMocks.restartTask).not.toHaveBeenCalled();
  });

  it("点击失败状态打开详情，展示失败底片原因与原始错误", async () => {
    const user = userEvent.setup();
    renderPage([baseTask]);

    await user.click(await screen.findByText("磁盘空间不足"));

    await waitFor(() => expect(taskApiMocks.getTaskFailure).toHaveBeenCalledWith("t-failed", "p1"));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("ValueError: DICOM 解码失败")).toBeInTheDocument();
    expect(within(dialog).getByText(/只处理失败和待处理的 400 张/)).toBeInTheDocument();
    expect(within(dialog).getByText("原始错误信息（供技术人员排查）")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: /继续执行/ }));
    await waitFor(() => expect(taskApiMocks.resumeTask).toHaveBeenCalledWith("t-failed", "p1"));
  });

  it("只读用户看不到继续执行", async () => {
    renderPage([baseTask], "READ_ONLY");

    await screen.findByText("磁盘空间不足");
    expect(screen.queryByRole("button", { name: "play-circle" })).not.toBeInTheDocument();
  });

  it("执行中和排队中的任务不显示继续执行和重新执行", async () => {
    renderPage([
      { ...baseTask, Id: "t-run", Name: "运行中任务", Status: "processing", ErrorCode: undefined, ErrorMessage: undefined },
      { ...baseTask, Id: "t-pend", Name: "排队任务", Status: "pending", ErrorCode: undefined, ErrorMessage: undefined },
    ]);

    await screen.findByText("运行中任务");
    expect(screen.queryByRole("button", { name: "play-circle" })).not.toBeInTheDocument();
    // 唯一的 reload 按钮是任务列表标题栏的刷新按钮
    expect(screen.getAllByRole("button", { name: "reload" })).toHaveLength(1);
  });
});

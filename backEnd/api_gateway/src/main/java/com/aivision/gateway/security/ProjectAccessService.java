package com.aivision.gateway.security;

import com.aivision.gateway.model.Project;
import com.aivision.gateway.model.Report;
import com.aivision.gateway.model.Task;
import com.aivision.gateway.model.TaskFile;
import com.aivision.gateway.model.UserProjectPermission;
import com.aivision.gateway.repository.ProjectRepository;
import com.aivision.gateway.repository.ReportRepository;
import com.aivision.gateway.repository.TaskFileRepository;
import com.aivision.gateway.repository.TaskRepository;
import com.aivision.gateway.repository.UserProjectPermissionRepository;
import org.springframework.stereotype.Service;

import java.util.Collection;
import java.util.Optional;

/**
 * 统一的项目访问校验，用于报告、缺陷记录、焊口这类按 taskId / taskFileId / reportId 访问的接口。
 *
 * <p>规则与 ProjectService 等原有校验一致：
 * <ul>
 *   <li>读：管理员、项目所有者、被管理员授权（READ_ONLY / READ_WRITE）的用户；</li>
 *   <li>写：管理员、项目所有者、被授权 READ_WRITE 的用户。</li>
 * </ul>
 * 当前用户取自 {@link AuthContext}，不信任客户端传来的任何用户 ID。
 */
@Service
public class ProjectAccessService {

    private final ProjectRepository projectRepository;
    private final UserProjectPermissionRepository permissionRepository;
    private final TaskRepository taskRepository;
    private final TaskFileRepository taskFileRepository;
    private final ReportRepository reportRepository;

    public ProjectAccessService(ProjectRepository projectRepository,
                                UserProjectPermissionRepository permissionRepository,
                                TaskRepository taskRepository,
                                TaskFileRepository taskFileRepository,
                                ReportRepository reportRepository) {
        this.projectRepository = projectRepository;
        this.permissionRepository = permissionRepository;
        this.taskRepository = taskRepository;
        this.taskFileRepository = taskFileRepository;
        this.reportRepository = reportRepository;
    }

    // ---------- 按项目 ----------

    public void checkProjectRead(String projectId) {
        check(projectId, false);
    }

    public void checkProjectWrite(String projectId) {
        check(projectId, true);
    }

    // ---------- 按任务 ----------

    public void checkTaskRead(String taskId) {
        check(loadTask(taskId).getProjectId(), false);
    }

    public void checkTaskWrite(String taskId) {
        check(loadTask(taskId).getProjectId(), true);
    }

    // ---------- 按任务文件（底片） ----------

    public void checkTaskFileRead(String taskFileId) {
        check(projectIdOfTaskFile(taskFileId), false);
    }

    public void checkTaskFileWrite(String taskFileId) {
        check(projectIdOfTaskFile(taskFileId), true);
    }

    public void checkTaskFilesWrite(Collection<String> taskFileIds) {
        if (taskFileIds == null) {
            return;
        }
        for (String taskFileId : taskFileIds) {
            checkTaskFileWrite(taskFileId);
        }
    }

    // ---------- 按报告 ----------

    public void checkReportRead(String reportId) {
        check(loadReport(reportId).getProjectId(), false);
    }

    public void checkReportWrite(String reportId) {
        check(loadReport(reportId).getProjectId(), true);
    }

    // ---------- 内部实现 ----------

    private void check(String projectId, boolean write) {
        AuthUser user = AuthContext.require();
        if (projectId == null || projectId.trim().isEmpty()) {
            throw new ResourceNotFoundException("项目不存在");
        }
        Project project = projectRepository.findById(projectId)
                .orElseThrow(() -> new ResourceNotFoundException("项目不存在: " + projectId));

        if (user.isAdmin() || user.getUserId().equals(project.getOwnerId())) {
            return;
        }

        Optional<UserProjectPermission> permission =
                permissionRepository.findByUserIdAndProjectId(user.getUserId(), projectId);
        if (permission.isPresent()
                && (!write || permission.get().getPermission() == UserProjectPermission.Permission.READ_WRITE)) {
            return;
        }
        throw new ForbiddenException(write ? "无权限操作该项目" : "无权限访问该项目");
    }

    private Task loadTask(String taskId) {
        if (taskId == null || taskId.trim().isEmpty()) {
            throw new ResourceNotFoundException("任务不存在");
        }
        return taskRepository.findById(taskId)
                .orElseThrow(() -> new ResourceNotFoundException("任务不存在: " + taskId));
    }

    private String projectIdOfTaskFile(String taskFileId) {
        if (taskFileId == null || taskFileId.trim().isEmpty()) {
            throw new ResourceNotFoundException("文件不存在");
        }
        TaskFile taskFile = taskFileRepository.findById(taskFileId)
                .orElseThrow(() -> new ResourceNotFoundException("文件不存在: " + taskFileId));
        return loadTask(taskFile.getTaskId()).getProjectId();
    }

    private Report loadReport(String reportId) {
        if (reportId == null || reportId.trim().isEmpty()) {
            throw new ResourceNotFoundException("报告不存在");
        }
        return reportRepository.findById(reportId)
                .orElseThrow(() -> new ResourceNotFoundException("报告不存在: " + reportId));
    }
}

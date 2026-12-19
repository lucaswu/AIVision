package com.aivision.gateway.security;

import com.aivision.gateway.model.Project;
import com.aivision.gateway.model.Task;
import com.aivision.gateway.model.TaskFile;
import com.aivision.gateway.model.User;
import com.aivision.gateway.model.UserProjectPermission;
import com.aivision.gateway.repository.ProjectRepository;
import com.aivision.gateway.repository.ReportRepository;
import com.aivision.gateway.repository.TaskFileRepository;
import com.aivision.gateway.repository.TaskRepository;
import com.aivision.gateway.repository.UserProjectPermissionRepository;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.web.context.request.RequestContextHolder;
import org.springframework.web.context.request.ServletRequestAttributes;

import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class ProjectAccessServiceTest {

    private ProjectRepository projectRepository;
    private UserProjectPermissionRepository permissionRepository;
    private TaskRepository taskRepository;
    private TaskFileRepository taskFileRepository;
    private ProjectAccessService service;

    @BeforeEach
    void setUp() {
        projectRepository = mock(ProjectRepository.class);
        permissionRepository = mock(UserProjectPermissionRepository.class);
        taskRepository = mock(TaskRepository.class);
        taskFileRepository = mock(TaskFileRepository.class);
        service = new ProjectAccessService(projectRepository, permissionRepository,
                taskRepository, taskFileRepository, mock(ReportRepository.class));

        when(projectRepository.findById("p-owner")).thenReturn(Optional.of(new Project("p-owner", "A", "owner")));
        when(permissionRepository.findByUserIdAndProjectId(anyString(), anyString())).thenReturn(Optional.empty());

        Task task = new Task();
        task.setTaskId("t1");
        task.setProjectId("p-owner");
        when(taskRepository.findById("t1")).thenReturn(Optional.of(task));
        TaskFile taskFile = new TaskFile();
        taskFile.setTaskFileId("tf1");
        taskFile.setTaskId("t1");
        when(taskFileRepository.findById("tf1")).thenReturn(Optional.of(taskFile));
    }

    @AfterEach
    void tearDown() {
        RequestContextHolder.resetRequestAttributes();
    }

    @Test
    void ownerCanReadAndWrite() {
        login("owner", User.Role.INSPECTOR);
        assertDoesNotThrow(() -> service.checkTaskFileWrite("tf1"));
        assertDoesNotThrow(() -> service.checkTaskRead("t1"));
    }

    @Test
    void otherInspectorIsForbidden() {
        login("someone-else", User.Role.INSPECTOR);
        assertThrows(ForbiddenException.class, () -> service.checkTaskFileRead("tf1"));
        assertThrows(ForbiddenException.class, () -> service.checkTaskFilesWrite(List.of("tf1")));
        assertThrows(ForbiddenException.class, () -> service.checkProjectRead("p-owner"));
    }

    @Test
    void adminCanAccessAnyProject() {
        login("root", User.Role.ADMIN);
        assertDoesNotThrow(() -> service.checkTaskFileWrite("tf1"));
        assertDoesNotThrow(() -> service.checkProjectWrite("p-owner"));
    }

    @Test
    void readOnlyGrantCannotWrite() {
        login("viewer", User.Role.INSPECTOR);
        UserProjectPermission perm = new UserProjectPermission("x", "viewer", "p-owner", UserProjectPermission.Permission.READ_ONLY);
        when(permissionRepository.findByUserIdAndProjectId("viewer", "p-owner")).thenReturn(Optional.of(perm));

        assertDoesNotThrow(() -> service.checkTaskFileRead("tf1"));
        assertThrows(ForbiddenException.class, () -> service.checkTaskFileWrite("tf1"));
    }

    @Test
    void unknownTaskFileIsNotFound() {
        login("owner", User.Role.INSPECTOR);
        when(taskFileRepository.findById("missing")).thenReturn(Optional.empty());
        assertThrows(ResourceNotFoundException.class, () -> service.checkTaskFileRead("missing"));
    }

    private static void login(String userId, User.Role role) {
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.setAttribute(AuthContext.REQUEST_ATTRIBUTE, new AuthUser(userId, userId, role));
        RequestContextHolder.setRequestAttributes(new ServletRequestAttributes(request));
    }
}

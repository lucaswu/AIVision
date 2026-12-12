package com.aivision.gateway.service;

import com.aivision.gateway.model.Task;
import com.aivision.gateway.model.TaskFile;
import com.aivision.gateway.repository.FileRepository;
import com.aivision.gateway.repository.TaskFileRepository;
import com.aivision.gateway.repository.TaskRepository;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.mockito.junit.jupiter.MockitoSettings;
import org.mockito.quality.Strictness;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

/**
 * 继续执行（只重置未完成底片、防重复启动）与启动恢复（中断任务标记为可继续）。
 */
@ExtendWith(MockitoExtension.class)
@MockitoSettings(strictness = Strictness.LENIENT)
class TaskResumeAndRecoveryTest {

    @Mock
    private TaskRepository taskRepository;

    @Mock
    private TaskFileRepository taskFileRepository;

    @Mock
    private FileRepository fileRepository;

    @Mock
    private TaskProcessService taskProcessService;

    @InjectMocks
    private TaskService taskService;

    @InjectMocks
    private TaskRecoveryService taskRecoveryService;

    private Task task(String id, Task.Status status) {
        Task task = new Task();
        task.setTaskId(id);
        task.setProjectId("p1");
        task.setUserId("u1");
        task.setStatus(status);
        task.setIsArchived(false);
        task.setErrorCode(TaskErrorClassifier.DISK_FULL);
        task.setErrorMessage("磁盘空间不足");
        return task;
    }

    private TaskFile file(String id, TaskFile.Status status) {
        TaskFile tf = new TaskFile();
        tf.setTaskFileId(id);
        tf.setTaskId("t1");
        tf.setFileId("f-" + id);
        tf.setStatus(status);
        tf.setErrorMessage(status == TaskFile.Status.FAILED ? "坏图" : null);
        tf.setReviewStatus(TaskFile.ReviewStatus.CONFIRMED);
        return tf;
    }

    @Test
    void resume_ShouldResetOnlyUnfinishedFilesAndKeepReviewState() {
        Task t = task("t1", Task.Status.FAILED);
        t.setProgress(38);
        t.setProcessedFiles(2);
        when(taskRepository.findById("t1")).thenReturn(Optional.of(t));
        when(taskRepository.transitionStatus(eq("t1"), anyCollection(), eq(Task.Status.PENDING), any())).thenReturn(1);
        TaskFile done = file("a", TaskFile.Status.COMPLETED);
        TaskFile failed = file("b", TaskFile.Status.FAILED);
        TaskFile pending = file("c", TaskFile.Status.PENDING);
        when(taskFileRepository.findByTaskIdOrderByCreatedAtAsc("t1")).thenReturn(new ArrayList<>(List.of(done, failed, pending)));

        taskService.resumeTask("t1", "p1", "u1");

        assertEquals(TaskFile.Status.COMPLETED, done.getStatus());
        assertEquals(TaskFile.ReviewStatus.CONFIRMED, done.getReviewStatus(), "已完成底片的审核状态不能被清掉");
        assertEquals(TaskFile.Status.PENDING, failed.getStatus());
        assertNull(failed.getErrorMessage());
        assertEquals(TaskFile.Status.PENDING, pending.getStatus());
        assertEquals(Task.Status.PENDING, t.getStatus());
        assertNull(t.getErrorCode());
        assertNull(t.getErrorMessage());
        assertEquals(1, t.getSuccessFiles());
        assertEquals(0, t.getFailedFiles());
        assertEquals(1, t.getProcessedFiles());
        assertEquals(33, t.getProgress(), "继续执行从已完成 1/3 起步，不沿用中断前的旧进度");
    }

    @Test
    void resume_WhenAlreadyRunning_ShouldBeRejected() {
        Task t = task("t1", Task.Status.PROCESSING);
        when(taskRepository.findById("t1")).thenReturn(Optional.of(t));
        when(taskRepository.transitionStatus(eq("t1"), anyCollection(), eq(Task.Status.PENDING), any())).thenReturn(0);

        IllegalStateException ex = assertThrows(IllegalStateException.class,
            () -> taskService.resumeTask("t1", "p1", "u1"));
        assertTrue(ex.getMessage().contains("正在执行"));
        verify(taskFileRepository, never()).saveAll(anyList());
    }

    @Test
    void restart_WhenRunning_ShouldBeRejected() {
        Task t = task("t1", Task.Status.PROCESSING);
        when(taskRepository.findById("t1")).thenReturn(Optional.of(t));
        when(taskRepository.transitionStatus(eq("t1"), anyCollection(), eq(Task.Status.PENDING), any())).thenReturn(0);

        assertThrows(IllegalStateException.class, () -> taskService.restartTask("t1", "p1", "u1"));
    }

    @Test
    void recovery_ShouldMarkInterruptedTaskFailedAndRevertProcessingFiles() {
        Task t = task("t1", Task.Status.PROCESSING);
        t.setErrorCode(null);
        t.setProgress(80);
        TaskFile done = file("a", TaskFile.Status.COMPLETED);
        TaskFile running = file("b", TaskFile.Status.PROCESSING);
        TaskFile pending = file("c", TaskFile.Status.PENDING);
        when(taskRepository.findPendingAndProcessingTasks()).thenReturn(List.of(t));
        when(taskFileRepository.findByTaskIdOrderByCreatedAtAsc("t1")).thenReturn(List.of(done, running, pending));

        taskRecoveryService.recoverInterruptedTasks();

        assertEquals(Task.Status.FAILED, t.getStatus());
        assertEquals(TaskErrorClassifier.INTERRUPTED, t.getErrorCode());
        assertTrue(t.getErrorMessage().contains("1/3"));
        assertEquals(TaskFile.Status.PENDING, running.getStatus());
        assertEquals(TaskFile.Status.COMPLETED, done.getStatus());
        assertEquals(33, t.getProgress());
        assertEquals(1, t.getProcessedFiles());
        verify(taskRepository).save(t);
    }
}

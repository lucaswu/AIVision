package com.aivision.gateway.service;

import com.aivision.gateway.model.Task;
import com.aivision.gateway.model.TaskFile;
import com.aivision.gateway.repository.TaskFileRepository;
import com.aivision.gateway.repository.TaskRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.SmartInitializingSingleton;
import org.springframework.stereotype.Service;

import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;

/**
 * 网关启动时恢复被中断的任务。
 *
 * 任务在网关进程内的线程池里执行，进程重启后排队中/执行中的任务都不会再被处理，
 * 数据库里却仍停留在 PENDING/PROCESSING，界面会一直显示“进行中”。
 * 这里把它们标记为失败并说明原因，正在处理的底片退回待处理，用户点击“继续执行”即可接着跑。
 * 不自动续跑：中断原因（如磁盘满）未排除时自动重跑只会再次失败。
 *
 * 必须在 Web 服务开始接收请求之前执行：若放在 ApplicationReadyEvent，启动后有一小段时间
 * 已能提交新任务，新任务会被误判为“中断”。SmartInitializingSingleton 在所有单例（含 JPA 仓库）
 * 就绪后、内嵌 Web 服务器启动前回调，正好满足要求。
 */
@Service
public class TaskRecoveryService implements SmartInitializingSingleton {

    private static final Logger logger = LoggerFactory.getLogger(TaskRecoveryService.class);

    @Autowired
    private TaskRepository taskRepository;

    @Autowired
    private TaskFileRepository taskFileRepository;

    @Override
    public void afterSingletonsInstantiated() {
        recoverInterruptedTasks();
    }

    public void recoverInterruptedTasks() {
        List<Task> interrupted;
        try {
            interrupted = taskRepository.findPendingAndProcessingTasks();
        } catch (Exception e) {
            logger.error("查询中断任务失败，跳过恢复", e);
            return;
        }
        for (Task task : interrupted) {
            try {
                recover(task);
            } catch (Exception e) {
                logger.error("恢复中断任务失败: taskId={}", task.getTaskId(), e);
            }
        }
        if (!interrupted.isEmpty()) {
            logger.info("已将 {} 个因服务重启中断的任务标记为失败，可在界面点击“继续执行”", interrupted.size());
        }
    }

    void recover(Task task) {
        List<TaskFile> files = taskFileRepository.findByTaskIdOrderByCreatedAtAsc(task.getTaskId());
        List<TaskFile> reverted = new ArrayList<>();
        int completed = 0;
        int failed = 0;
        for (TaskFile tf : files) {
            if (tf.getStatus() == TaskFile.Status.PROCESSING) {
                tf.setStatus(TaskFile.Status.PENDING);
                tf.setProcessingStartTime(null);
                tf.setProcessingEndTime(null);
                reverted.add(tf);
            } else if (tf.getStatus() == TaskFile.Status.COMPLETED) {
                completed++;
            } else if (tf.getStatus() == TaskFile.Status.FAILED) {
                failed++;
            }
        }
        if (!reverted.isEmpty()) {
            taskFileRepository.saveAll(reverted);
        }

        task.setStatus(Task.Status.FAILED);
        task.setErrorCode(TaskErrorClassifier.INTERRUPTED);
        task.setErrorMessage("服务重启导致任务中断（已完成 " + completed + "/" + files.size() + " 张）。"
            + "请点击“继续执行”处理剩余底片，已完成的底片会自动跳过。");
        task.setErrorDetail(null);
        TaskProcessService.resetCountersToActual(task, files);
        task.setEndTime(LocalDateTime.now());
        task.setUpdatedAt(LocalDateTime.now());
        taskRepository.save(task);
        logger.warn("任务因服务重启中断，已标记为失败: taskId={}, completed={}/{}",
            task.getTaskId(), completed, files.size());
    }
}

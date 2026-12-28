package com.aivision.gateway.service;

import com.aivision.gateway.model.DefectRecord;
import com.aivision.gateway.model.DefectType;
import com.aivision.gateway.model.Task;
import com.aivision.gateway.model.TaskFile;
import com.aivision.gateway.repository.DefectRecordRepository;
import com.aivision.gateway.repository.DefectTypeRepository;
import com.aivision.gateway.repository.FileRepository;
import com.aivision.gateway.repository.TaskFileRepository;
import com.aivision.gateway.repository.TaskRepository;
import com.aivision.gateway.service.storage.StorageStrategy;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.api.io.TempDir;
import org.mockito.InjectMocks;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.mockito.junit.jupiter.MockitoSettings;
import org.mockito.quality.Strictness;
import org.springframework.test.util.ReflectionTestUtils;
import org.springframework.web.client.ResourceAccessException;

import java.io.ByteArrayInputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

@ExtendWith(MockitoExtension.class)
@MockitoSettings(strictness = Strictness.LENIENT)
public class TaskProcessServiceTest {

    private static final String OK_RESULT = "{\"metadata\":{},\"results\":[]}";

    @Mock
    private TaskRepository taskRepository;

    @Mock
    private TaskFileRepository taskFileRepository;

    @Mock
    private AiServiceClient aiServiceClient;

    @Mock
    private StorageStrategy storageStrategy;

    @Mock
    private ReportService reportService;

    @Mock
    private DefectRecordRepository defectRecordRepository;

    @Mock
    private DefectTypeRepository defectTypeRepository;

    @Mock
    private FileRepository fileRepository;

    @InjectMocks
    private TaskProcessService taskProcessService;

    @TempDir
    Path tempDir;

    private final ObjectMapper objectMapper = new ObjectMapper();

    @BeforeEach
    void setUp() {
        ReflectionTestUtils.setField(taskProcessService, "resultBaseDir", tempDir.toString());
        ReflectionTestUtils.setField(taskProcessService, "inferenceInputBaseDir", tempDir.resolve("files").toString());
        ReflectionTestUtils.setField(taskProcessService, "storageType", "local");
        ReflectionTestUtils.setField(taskProcessService, "batchSize", 50);
        // 测试环境磁盘大小不定，默认关闭预检；预检用例单独打开
        ReflectionTestUtils.setField(taskProcessService, "minFreeDiskMb", -1L);
        when(storageStrategy.exists(anyString())).thenReturn(true);
        when(storageStrategy.download(anyString())).thenAnswer(inv -> new ByteArrayInputStream("image".getBytes()));
    }

    private Task givenTask(String taskId, List<TaskFile> files) {
        Task task = new Task();
        task.setTaskId(taskId);
        task.setTaskName("Test Task");
        task.setStatus(Task.Status.PENDING);
        when(taskRepository.findById(taskId)).thenReturn(Optional.of(task));
        when(taskFileRepository.findByTaskIdOrderByCreatedAtAsc(taskId)).thenReturn(files);
        return task;
    }

    private List<TaskFile> files(String taskId, int count) {
        List<TaskFile> list = new ArrayList<>();
        for (int i = 0; i < count; i++) {
            list.add(createTaskFile(taskId, "tf-" + i, "/test/img_" + i + ".jpg"));
        }
        return list;
    }

    /** 模拟推理服务：本批每张都成功 */
    private static AiServiceClient.BatchInferenceResult allOk(List<String> paths) {
        AiServiceClient.BatchInferenceResult r = new AiServiceClient.BatchInferenceResult();
        for (String p : paths) {
            r.getResults().put(p, OK_RESULT);
        }
        return r;
    }

    @SuppressWarnings("unchecked")
    private static List<String> pathsOf(org.mockito.invocation.InvocationOnMock inv) {
        return (List<String>) inv.getArgument(0);
    }

    @Test
    void processTaskAsync_ShouldSplitIntoBatchesAndComplete() throws Exception {
        String taskId = "task-123";
        List<TaskFile> taskFiles = files(taskId, 120);
        Task task = givenTask(taskId, taskFiles);

        List<String> inferenceIds = new ArrayList<>();
        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any())).thenAnswer(inv -> {
            inferenceIds.add(inv.getArgument(1));
            return allOk(pathsOf(inv));
        });

        taskProcessService.processTaskAsync(taskId);

        assertEquals(List.of(taskId + "-b1", taskId + "-b2", taskId + "-b3"), inferenceIds, "120 张按每批 50 分 3 批，批次号唯一");
        assertEquals(Task.Status.COMPLETED, task.getStatus());
        assertEquals(100, task.getProgress());
        assertEquals(120, task.getSuccessFiles());
        assertTrue(taskFiles.stream().allMatch(tf -> tf.getStatus() == TaskFile.Status.COMPLETED));
        verify(reportService).generateReportForTask(taskId);

        JsonNode rootNode = objectMapper.readTree(Files.readString(tempDir.resolve("result_" + taskId + ".json")));
        assertTrue(rootNode.isArray());
        assertEquals(120, rootNode.size());
        assertEquals("file-tf-0", rootNode.get(0).get("fileId").asText());
    }

    @Test
    void processTaskAsync_FailureMidway_ShouldKeepFinishedBatchesAndStop() {
        String taskId = "task-midway";
        List<TaskFile> taskFiles = files(taskId, 120);
        Task task = givenTask(taskId, taskFiles);

        AtomicInteger calls = new AtomicInteger();
        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any())).thenAnswer(inv -> {
            if (calls.incrementAndGet() == 2) {
                // 推理服务先回报了本批 40 张的进度，随后中断：这 40 张并未落库
                java.util.function.Consumer<Integer> progress = inv.getArgument(2);
                progress.accept(40);
                throw new RuntimeException("调用推理服务失败",
                    new ResourceAccessException("I/O error on POST request: Connection refused"));
            }
            return allOk(pathsOf(inv));
        });

        taskProcessService.processTaskAsync(taskId);

        assertEquals(2, calls.get(), "第 2 批失败后不再提交第 3 批");
        assertEquals(Task.Status.FAILED, task.getStatus());
        assertEquals(TaskErrorClassifier.INFERENCE_UNAVAILABLE, task.getErrorCode());
        assertNotNull(task.getErrorMessage());
        assertTrue(taskFiles.subList(0, 50).stream().allMatch(tf -> tf.getStatus() == TaskFile.Status.COMPLETED),
            "第 1 批结果已落库");
        assertTrue(taskFiles.subList(50, 120).stream().allMatch(tf -> tf.getStatus() == TaskFile.Status.PENDING),
            "失败批次退回待处理，未执行批次保持待处理");
        assertEquals(50, task.getSuccessFiles());
        assertEquals(50, task.getProcessedFiles(), "中断批次实时回报的进度不能算作已处理");
        assertEquals(41, task.getProgress(), "失败后进度 = 已完成 50 / 总数 120");
        verify(reportService, never()).generateReportForTask(anyString());
    }

    @Test
    void processTaskAsync_ProgressShouldMatchProcessedFilesWhileRunning() {
        // 现场问题：0/13 张已处理时进度显示 12%（推理阶段保底值），与张数对不上
        String taskId = "task-progress";
        List<TaskFile> taskFiles = files(taskId, 13);
        Task task = givenTask(taskId, taskFiles);
        ReflectionTestUtils.setField(taskProcessService, "batchSize", 5);

        List<String> observed = new ArrayList<>();
        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any())).thenAnswer(inv -> {
            java.util.function.Consumer<Integer> progress = inv.getArgument(2);
            List<String> paths = pathsOf(inv);
            observed.add(task.getProcessedFiles() + "->" + task.getProgress());
            for (int i = 1; i <= paths.size(); i++) {
                progress.accept(i);
                observed.add(task.getProcessedFiles() + "->" + task.getProgress());
            }
            return allOk(paths);
        });

        taskProcessService.processTaskAsync(taskId);

        assertEquals("0->0", observed.get(0), "未处理任何底片时进度为 0%");
        for (String o : observed) {
            String[] p = o.split("->");
            int processed = Integer.parseInt(p[0]);
            assertEquals(Math.min(99, processed * 100 / 13), Integer.parseInt(p[1]), "执行中进度 = 已处理/总数: " + o);
        }
        assertTrue(observed.contains("5->38"), "第 1 批完成后 5/13 = 38%");
        assertTrue(observed.contains("13->99"), "推理全部完成但未收尾时停在 99%");
        assertEquals(100, task.getProgress());
        assertEquals(Task.Status.COMPLETED, task.getStatus());
    }

    @Test
    void mapProcessedFilesToProgress_ShouldBeProportional() {
        assertEquals(0, TaskProcessService.mapProcessedFilesToProgress(0, 13));
        assertEquals(7, TaskProcessService.mapProcessedFilesToProgress(1, 13));
        assertEquals(76, TaskProcessService.mapProcessedFilesToProgress(10, 13));
        assertEquals(99, TaskProcessService.mapProcessedFilesToProgress(13, 13));
        assertEquals(0, TaskProcessService.mapProcessedFilesToProgress(5, 0));
    }

    @Test
    void processTaskAsync_FailureInOnlyBatch_ShouldResetProgressToZeroCompleted() {
        // 现场复现：13 张一批，推理服务进度报到 4 张后重启，进度条曾停在 38% 而实际已完成 0 张
        String taskId = "task-single-batch";
        List<TaskFile> taskFiles = files(taskId, 13);
        Task task = givenTask(taskId, taskFiles);
        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any())).thenAnswer(inv -> {
            java.util.function.Consumer<Integer> progress = inv.getArgument(2);
            progress.accept(4);
            throw new RuntimeException("调用推理服务失败: 502 Bad Gateway");
        });

        taskProcessService.processTaskAsync(taskId);

        assertEquals(Task.Status.FAILED, task.getStatus());
        assertEquals(0, task.getProgress());
        assertEquals(0, task.getProcessedFiles());
        assertEquals(0, task.getSuccessFiles());
        assertTrue(taskFiles.stream().allMatch(tf -> tf.getStatus() == TaskFile.Status.PENDING));
    }

    @Test
    void processTaskAsync_Resume_ShouldOnlySubmitUnfinishedFiles() {
        String taskId = "task-resume";
        List<TaskFile> taskFiles = files(taskId, 80);
        for (int i = 0; i < 60; i++) {
            taskFiles.get(i).setStatus(TaskFile.Status.COMPLETED);
        }
        Task task = givenTask(taskId, taskFiles);

        List<String> submitted = new ArrayList<>();
        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any())).thenAnswer(inv -> {
            submitted.addAll(pathsOf(inv));
            return allOk(pathsOf(inv));
        });

        taskProcessService.processTaskAsync(taskId);

        assertEquals(20, submitted.size(), "只处理剩余 20 张");
        assertEquals("/test/img_60.jpg", submitted.get(0));
        assertEquals(Task.Status.COMPLETED, task.getStatus());
        assertEquals(80, task.getSuccessFiles());
    }

    @Test
    void processTaskAsync_SingleFileFailure_ShouldFailTaskWithoutReport() {
        String taskId = "task-file-fail";
        List<TaskFile> taskFiles = files(taskId, 3);
        Task task = givenTask(taskId, taskFiles);

        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any())).thenAnswer(inv -> {
            AiServiceClient.BatchInferenceResult r = allOk(pathsOf(inv));
            r.getResults().remove("/test/img_1.jpg");
            r.getErrors().put("/test/img_1.jpg", "ValueError: DICOM 解码失败");
            return r;
        });

        taskProcessService.processTaskAsync(taskId);

        assertEquals(TaskFile.Status.COMPLETED, taskFiles.get(0).getStatus());
        assertEquals(TaskFile.Status.FAILED, taskFiles.get(1).getStatus());
        assertEquals("ValueError: DICOM 解码失败", taskFiles.get(1).getErrorMessage());
        assertNull(taskFiles.get(1).getVisionResult(), "失败底片不能带空结果");
        assertEquals(Task.Status.FAILED, task.getStatus());
        assertEquals(TaskErrorClassifier.FILES_FAILED, task.getErrorCode());
        assertTrue(task.getErrorMessage().startsWith("1 张底片处理失败"));
        assertEquals(1, task.getFailedFiles());
        verify(reportService, never()).generateReportForTask(anyString());
    }

    @Test
    void processTaskAsync_WholeBatchFailsWithDiskFull_ShouldStopWithDiskFullCode() {
        String taskId = "task-batch-diskfull";
        List<TaskFile> taskFiles = files(taskId, 60);
        Task task = givenTask(taskId, taskFiles);

        AtomicInteger calls = new AtomicInteger();
        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any())).thenAnswer(inv -> {
            calls.incrementAndGet();
            AiServiceClient.BatchInferenceResult r = new AiServiceClient.BatchInferenceResult();
            for (String p : pathsOf(inv)) {
                r.getErrors().put(p, "OSError: [Errno 28] No space left on device");
            }
            return r;
        });

        taskProcessService.processTaskAsync(taskId);

        assertEquals(1, calls.get(), "整批失败说明是环境问题，不再继续空跑后续批次");
        assertEquals(Task.Status.FAILED, task.getStatus());
        assertEquals(TaskErrorClassifier.DISK_FULL, task.getErrorCode());
        assertTrue(taskFiles.subList(50, 60).stream().allMatch(tf -> tf.getStatus() == TaskFile.Status.PENDING));
    }

    @Test
    void processTaskAsync_DiskPreflightFails_ShouldNotCallInference() {
        String taskId = "task-preflight";
        List<TaskFile> taskFiles = files(taskId, 5);
        Task task = givenTask(taskId, taskFiles);
        // 要求的保留空间远超任何真实磁盘
        ReflectionTestUtils.setField(taskProcessService, "minFreeDiskMb", Long.MAX_VALUE / (1024L * 1024L * 4));

        taskProcessService.processTaskAsync(taskId);

        verify(aiServiceClient, never()).runBatchInference(anyList(), anyString(), any(), any(), any());
        assertEquals(Task.Status.FAILED, task.getStatus());
        assertEquals(TaskErrorClassifier.DISK_FULL, task.getErrorCode());
        assertTrue(task.getErrorMessage().contains("磁盘空间不足"));
        assertTrue(taskFiles.stream().allMatch(tf -> tf.getStatus() == TaskFile.Status.PENDING));
    }

    @Test
    void processTaskAsync_ShouldHandleEmptyFileList() {
        String taskId = "task-empty";
        Task task = givenTask(taskId, new ArrayList<>());

        taskProcessService.processTaskAsync(taskId);

        assertEquals(Task.Status.FAILED, task.getStatus());
        assertEquals("任务文件列表为空", task.getErrorMessage());
        assertEquals(TaskErrorClassifier.NO_FILES, task.getErrorCode());
    }

    @Test
    void processTaskAsync_ShouldCleanStagedFilesAfterMinioTaskCompletes() throws Exception {
        String taskId = "task-minio-clean";
        ReflectionTestUtils.setField(taskProcessService, "storageType", "minio");
        Path batchResultDir = tempDir.resolve(taskId + "-b1");
        Files.createDirectories(batchResultDir.resolve("prepared_inputs"));
        Files.writeString(batchResultDir.resolve("inference_results.json"), "{}");

        TaskFile taskFile = createTaskFile(taskId, "tf-1", "/project/user/image.jpg");
        Task task = givenTask(taskId, List.of(taskFile));
        when(taskFileRepository.countByMinioFilePathAndStatusExcludingTask(
            anyString(), eq(TaskFile.Status.PROCESSING), eq(taskId))).thenReturn(0L);
        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any()))
            .thenAnswer(inv -> allOk(pathsOf(inv)));

        taskProcessService.processTaskAsync(taskId);

        assertEquals(Task.Status.COMPLETED, task.getStatus());
        assertFalse(Files.exists(tempDir.resolve("files/project/user/image.jpg")));
        assertFalse(Files.exists(batchResultDir));
        assertTrue(Files.exists(tempDir.resolve("result_" + taskId + ".json")));
    }

    @Test
    void processTaskAsync_ShouldCleanStagedFilesAfterMinioTaskFails() throws Exception {
        String taskId = "task-minio-fail-clean";
        ReflectionTestUtils.setField(taskProcessService, "storageType", "minio");
        Path batchResultDir = tempDir.resolve(taskId + "-b1");
        Files.createDirectories(batchResultDir);
        Files.writeString(batchResultDir.resolve("progress.json"), "{}");

        TaskFile taskFile = createTaskFile(taskId, "tf-1", "/project/user/fail.jpg");
        Task task = givenTask(taskId, List.of(taskFile));
        when(taskFileRepository.countByMinioFilePathAndStatusExcludingTask(
            anyString(), eq(TaskFile.Status.PROCESSING), eq(taskId))).thenReturn(0L);
        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any()))
            .thenThrow(new RuntimeException("AI unavailable"));

        taskProcessService.processTaskAsync(taskId);

        assertEquals(Task.Status.FAILED, task.getStatus());
        assertEquals(TaskErrorClassifier.UNKNOWN, task.getErrorCode());
        assertTrue(task.getErrorMessage().contains("AI unavailable"));
        assertEquals(TaskFile.Status.PENDING, taskFile.getStatus());
        assertFalse(Files.exists(tempDir.resolve("files/project/user/fail.jpg")));
        assertFalse(Files.exists(batchResultDir));
    }

    @Test
    void processTaskAsync_ShouldKeepFilesWhenStorageTypeIsLocal() throws Exception {
        String taskId = "task-local-keep";
        TaskFile taskFile = createTaskFile(taskId, "tf-1", "/project/user/local.jpg");
        Task task = givenTask(taskId, List.of(taskFile));
        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any()))
            .thenAnswer(inv -> allOk(pathsOf(inv)));

        taskProcessService.processTaskAsync(taskId);

        assertEquals(Task.Status.COMPLETED, task.getStatus());
        assertTrue(Files.exists(tempDir.resolve("files/project/user/local.jpg")));
        verify(taskFileRepository, never()).countByMinioFilePathAndStatusExcludingTask(anyString(), any(), anyString());
    }

    @Test
    void classifier_ShouldRecognizeCommonCauses() {
        assertEquals(TaskErrorClassifier.DISK_FULL, TaskErrorClassifier.classify(
            new RuntimeException("推理任务失败: OSError: [Errno 28] No space left on device")).getCode());
        assertEquals(TaskErrorClassifier.GPU_OOM, TaskErrorClassifier.classify(
            new RuntimeException("推理任务失败: OutOfMemoryError: CUDA out of memory. Tried to allocate")).getCode());
        assertEquals(TaskErrorClassifier.MODEL_NOT_READY, TaskErrorClassifier.classify(
            new RuntimeException("提交推理任务失败: 503 : [RUNTIME_NOT_READY: no active set]")).getCode());
        assertEquals(TaskErrorClassifier.SOURCE_FILE_MISSING, TaskErrorClassifier.classify(
            new RuntimeException("准备推理输入文件失败: /a.jpg, 存储中不存在待推理文件: /a.jpg")).getCode());
        assertEquals(TaskErrorClassifier.TIMEOUT, TaskErrorClassifier.classify(
            new RuntimeException("调用推理服务失败", new RuntimeException("推理任务超时: 1440分钟"))).getCode());
        assertEquals(TaskErrorClassifier.INFERENCE_UNAVAILABLE, TaskErrorClassifier.classify(
            new ResourceAccessException("I/O error on GET request: Connection refused")).getCode());
        TaskErrorClassifier.Failure explicit = TaskErrorClassifier.classify(new RuntimeException("wrap",
            new TaskProcessingException(TaskErrorClassifier.INFERENCE_RESTARTED, "推理服务重启")));
        assertEquals(TaskErrorClassifier.INFERENCE_RESTARTED, explicit.getCode());
        assertEquals("推理服务重启", explicit.getMessage());
        assertTrue(Set.of(TaskErrorClassifier.UNKNOWN).contains(
            TaskErrorClassifier.classify(new RuntimeException("something odd")).getCode()));
    }

    private TaskFile createTaskFile(String taskId, String taskFileId, String path) {
        TaskFile taskFile = new TaskFile();
        taskFile.setTaskFileId(taskFileId);
        taskFile.setTaskId(taskId);
        taskFile.setFileId("file-" + taskFileId);
        taskFile.setLogicalFilePath(path);
        taskFile.setMinioFilePath(path);
        taskFile.setStatus(TaskFile.Status.PENDING);
        return taskFile;
    }

    @Test
    @SuppressWarnings("unchecked")
    void processTaskAsync_ShouldSaveReviewedDefectNameAndStandardSize() throws Exception {
        String taskId = "task-standard-size";
        TaskFile taskFile = createTaskFile(taskId, "tf-1", "/project/user/a.dcm");
        givenTask(taskId, List.of(taskFile));

        when(defectTypeRepository.findByNameContaining("圆形缺陷"))
            .thenReturn(Optional.of(new DefectType("round_defect", "圆形缺陷(E)", "#722ed1", 5)));
        when(defectTypeRepository.findByNameContaining("条形缺陷"))
            .thenReturn(Optional.of(new DefectType("linear_defect", "条形缺陷(D)", "#faad14", 4)));
        when(defectTypeRepository.findByNameContaining("裂纹"))
            .thenReturn(Optional.of(new DefectType("crack", "裂纹(A)", "#ff4d4f", 1)));

        when(defectTypeRepository.findByNameContaining("未熔合"))
            .thenReturn(Optional.of(new DefectType("lack_fusion", "未熔合(B)", "#eb2f96", 2)));

        String transformedVisionResult = "{"
            + "\"metadata\":{\"suggested_quality_level\":\"III\"},"
            + "\"results\":["
            // 未传 size 时应触发长宽比复核：100x20 圆形 -> 条形缺陷, 100.00px
            + "{\"strName\":\"圆形缺陷\",\"vvContour\":[[0,0],[100,0],[100,20],[0,20]]},"
            // 未传 size 时应触发长宽比复核：40x20 夹渣 -> 圆形缺陷, 未定标不换算点数，输出 40.00px
            + "{\"strName\":\"夹渣\",\"vvContour\":[[0,0],[40,0],[40,20],[0,20]]},"
            // 裂纹按对角线 sqrt(30^2+40^2)=50.00px
            + "{\"strName\":\"裂纹\",\"vvContour\":[[0,0],[30,0],[30,40],[0,40]]},"
            // 已有 Python 预计算 size 时直接透传
            + "{\"strName\":\"圆形缺陷\",\"size\":\"60.00px\",\"vvContour\":[[0,0],[60,0],[60,60],[0,60]]},"
            // 斜 45 度的细长轮廓：水平外接框近似正方形，按最小外接矩形应为条形，并保留轮廓
            + "{\"strName\":\"夹渣\",\"vvContour\":[[7,0],[77,70],[70,77],[0,7]]},"
            + "{\"strName\":\"未熔合\",\"vvContour\":[[0,0],[50,0],[50,10],[0,10]]}"
            + "]}";

        when(aiServiceClient.runBatchInference(anyList(), anyString(), any(), any(), any())).thenAnswer(inv -> {
            AiServiceClient.BatchInferenceResult r = new AiServiceClient.BatchInferenceResult();
            r.getResults().put("/project/user/a.dcm", transformedVisionResult);
            return r;
        });

        List<DefectRecord> savedRecords = new ArrayList<>();
        when(defectRecordRepository.saveAll(anyList())).thenAnswer(inv -> {
            List<DefectRecord> arg = (List<DefectRecord>) inv.getArgument(0);
            savedRecords.addAll(arg);
            return arg;
        });

        taskProcessService.processTaskAsync(taskId);

        assertEquals(6, savedRecords.size());
        assertEquals("条形缺陷(D)", savedRecords.get(0).getDefectName());
        assertEquals("100.00px", savedRecords.get(0).getSize());

        assertEquals("圆形缺陷(E)", savedRecords.get(1).getDefectName());
        assertEquals("40.00px", savedRecords.get(1).getSize());

        assertEquals("裂纹(A)", savedRecords.get(2).getDefectName());
        assertEquals("50.00px", savedRecords.get(2).getSize());

        assertEquals("圆形缺陷(E)", savedRecords.get(3).getDefectName());
        assertEquals("60.00px", savedRecords.get(3).getSize());

        assertEquals("条形缺陷(D)", savedRecords.get(4).getDefectName());
        assertTrue(savedRecords.get(4).getGeometry().contains("\"polygon\""));
        assertEquals(List.of(0.0, 0.0, 77.0, 77.0),
            TaskService.geometryToBBox(savedRecords.get(4).getGeometry()));
        assertTrue(savedRecords.get(0).getGeometry().contains("\"rect\""));

        // 只有裂纹、未熔合自动判Ⅳ级，其余留空待人工评定；不再按缺陷数量写底片等级
        assertNull(savedRecords.get(0).getGrade());
        assertNull(savedRecords.get(1).getGrade());
        assertEquals("四级", savedRecords.get(2).getGrade());
        assertNull(savedRecords.get(4).getGrade());
        assertEquals("四级", savedRecords.get(5).getGrade());
        assertNull(taskFile.getPlateQuality());
    }
}

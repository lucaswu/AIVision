package com.aivision.gateway.service;

import com.aivision.gateway.model.DefectRecord;
import com.aivision.gateway.model.DefectType;
import com.aivision.gateway.model.Task;
import com.aivision.gateway.model.TaskFile;
import com.aivision.gateway.model.WeldJoint;
import com.aivision.gateway.repository.DefectRecordRepository;
import com.aivision.gateway.repository.DefectTypeRepository;
import com.aivision.gateway.repository.FileRepository;
import com.aivision.gateway.repository.TaskFileRepository;
import com.aivision.gateway.repository.TaskRepository;
import com.aivision.gateway.repository.WeldJointRepository;
import com.aivision.gateway.service.storage.StorageStrategy;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Async;
import org.springframework.stereotype.Service;

import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.time.LocalDateTime;
import java.util.*;
import java.util.stream.Collectors;

@Service
public class TaskProcessService {
    
    private static final Logger logger = LoggerFactory.getLogger(TaskProcessService.class);
    private static final int DEFAULT_BATCH_SIZE = 50;
    private final ObjectMapper objectMapper = new ObjectMapper();
    
    @Autowired
    private TaskRepository taskRepository;
    
    @Autowired
    private TaskFileRepository taskFileRepository;
    
    @Autowired
    private DefectRecordRepository defectRecordRepository;

    @Autowired
    private WeldJointRepository weldJointRepository;
    
    @Autowired
    private DefectTypeRepository defectTypeRepository;
    
    @Autowired
    private ReportService reportService;
    
    @Autowired
    private AiServiceClient aiServiceClient;

    @Autowired
    private StorageStrategy storageStrategy;

    @Autowired
    private FileRepository fileRepository;

    /** 每批推理的底片数。批越小，中断时损失越少、磁盘峰值占用越低 */
    @Value("${ai-services.vision-ai.batch-size:50}")
    private int batchSize = DEFAULT_BATCH_SIZE;

    /** 每批开始前要求的最小剩余磁盘空间（MB），设为负数可关闭预检 */
    @Value("${ai-services.vision-ai.min-free-disk-mb:1024}")
    private long minFreeDiskMb = 1024;

    @Value("${storage.local.result-dir:/app/data/results}")
    private String resultBaseDir;

    @Value("${storage.external-base-dir:/app/data/files}")
    private String inferenceInputBaseDir;

    @Value("${storage.type:local}")
    private String storageType;
    
    /**
     * 异步处理任务：按批推理，每批结果立即落库。
     *
     * 只处理未完成（非 COMPLETED）的底片，因此同一入口同时承担“首次执行”和“继续执行”。
     * 任务级故障（推理服务不可用、磁盘满、超时等）会立即停止，已落库的批次保持完成，
     * 其余底片保持待处理，用户排除故障后点击“继续执行”即可接着跑。
     * 任意一张底片失败，任务最终都标记为失败且不生成报告。
     */
    @Async("aiTaskExecutor")
    public void processTaskAsync(String taskId) {
        logger.info("开始处理任务 (分批推理): taskId={}, batchSize={}", taskId, effectiveBatchSize());

        Task task = taskRepository.findById(taskId).orElse(null);
        if (task == null) {
            logger.error("任务不存在，无法处理: taskId={}", taskId);
            return;
        }

        List<TaskFile> allTaskFiles = taskFileRepository.findByTaskIdOrderByCreatedAtAsc(taskId);
        if (allTaskFiles.isEmpty()) {
            failTask(taskId, new TaskErrorClassifier.Failure(TaskErrorClassifier.NO_FILES, "任务文件列表为空", null));
            return;
        }

        List<TaskFile> pendingFiles = allTaskFiles.stream()
            .filter(tf -> tf.getStatus() != TaskFile.Status.COMPLETED)
            .collect(Collectors.toList());
        int totalFiles = allTaskFiles.size();

        task.setStatus(Task.Status.PROCESSING);
        task.setErrorCode(null);
        task.setErrorMessage(null);
        task.setErrorDetail(null);
        task.setEndTime(null);
        applyCounters(task, allTaskFiles);
        task.setUpdatedAt(LocalDateTime.now());
        taskRepository.save(task);

        int batchSize = effectiveBatchSize();
        int batchCount = (pendingFiles.size() + batchSize - 1) / batchSize;
        logger.info("任务待处理底片: taskId={}, pending={}, total={}, batches={}",
            taskId, pendingFiles.size(), totalFiles, batchCount);

        for (int b = 0; b < batchCount; b++) {
            List<TaskFile> batch = pendingFiles.subList(b * batchSize, Math.min((b + 1) * batchSize, pendingFiles.size()));
            String inferenceTaskId = taskId + "-b" + (b + 1);
            List<String> stagedRelativePaths = new ArrayList<>();
            try {
                processBatch(taskId, allTaskFiles, batch, inferenceTaskId, b + 1, batchCount, stagedRelativePaths);
            } catch (Exception e) {
                logger.error("任务处理中断: taskId={}, batch={}/{}, error={}", taskId, b + 1, batchCount, e.getMessage(), e);
                revertUnfinishedFiles(batch);
                failTask(taskId, TaskErrorClassifier.classify(e));
                return;
            } finally {
                cleanupStagedInferenceFiles(taskId, stagedRelativePaths);
                cleanupTaskInferenceResultDirectory(inferenceTaskId);
            }
        }

        finishTask(taskId, allTaskFiles);
    }

    private int effectiveBatchSize() {
        return batchSize > 0 ? batchSize : DEFAULT_BATCH_SIZE;
    }

    /**
     * 处理一批底片：磁盘预检 → 暂存 → 推理 → 逐张落库。
     * 整批全部失败时视为环境问题（而非个别底片损坏），抛出异常让任务停止，避免继续空跑剩余批次。
     */
    private void processBatch(String taskId, List<TaskFile> allTaskFiles, List<TaskFile> batch,
                              String inferenceTaskId, int batchNo, int batchCount,
                              List<String> stagedRelativePaths) {
        logger.info("开始处理批次: taskId={}, batch={}/{}, files={}", taskId, batchNo, batchCount, batch.size());

        ensureDiskSpace(batch);

        LocalDateTime startTime = LocalDateTime.now();
        for (TaskFile tf : batch) {
            tf.setStatus(TaskFile.Status.PROCESSING);
            tf.setErrorMessage(null);
            tf.setProcessingStartTime(startTime);
            tf.setProcessingEndTime(null);
        }
        taskFileRepository.saveAll(batch);

        stageFilesForInference(taskId, batch, stagedRelativePaths);

        int doneBeforeBatch = countFinished(allTaskFiles);
        List<String> paths = batch.stream().map(TaskFile::getMinioFilePath).collect(Collectors.toList());

        AiServiceClient.BatchInferenceResult batchResult = aiServiceClient.runBatchInference(paths, inferenceTaskId,
            processedInBatch -> updateProgress(taskId, doneBeforeBatch + processedInBatch, allTaskFiles.size()),
            errorLogs -> appendErrorDetail(taskId, errorLogs),
            null);

        int successCount = 0;
        String firstError = null;
        for (TaskFile tf : batch) {
            String path = tf.getMinioFilePath();
            String visionResult = batchResult.getResults().get(path);
            if (visionResult != null) {
                applySuccessResult(tf, visionResult);
                successCount++;
            } else {
                String error = batchResult.getErrors().getOrDefault(path, AiServiceClient.MISSING_RESULT_ERROR);
                applyFailedResult(tf, error);
                if (firstError == null) {
                    firstError = error;
                }
            }
        }
        taskFileRepository.saveAll(batch);

        Task task = taskRepository.findById(taskId).orElse(null);
        if (task != null) {
            applyCounters(task, allTaskFiles);
            task.setUpdatedAt(LocalDateTime.now());
            taskRepository.save(task);
        }
        logger.info("批次完成: taskId={}, batch={}/{}, success={}, failed={}",
            taskId, batchNo, batchCount, successCount, batch.size() - successCount);

        if (successCount == 0 && firstError != null) {
            String code = TaskErrorClassifier.classifyText(firstError);
            if (TaskErrorClassifier.UNKNOWN.equals(code)) {
                throw new TaskProcessingException(TaskErrorClassifier.UNKNOWN,
                    "第 " + batchNo + " 批的 " + batch.size() + " 张底片全部处理失败，已停止任务，可能是推理环境异常。首个错误："
                        + abbreviate(firstError) + "。" + TaskErrorClassifier.RESUME_HINT);
            }
            throw new TaskProcessingException(code, TaskErrorClassifier.userMessageFor(code,
                new RuntimeException(firstError)) + "（第 " + batchNo + " 批底片全部失败，首个错误：" + abbreviate(firstError) + "）");
        }
    }

    /** 推理成功：解析评级、矫正、焊缝位置、黑度、缺陷记录、OCR 并标记完成 */
    private void applySuccessResult(TaskFile tf, String res) {
        tf.setVisionResult(res);
        try {
            JsonNode root = objectMapper.readTree(res);
            // 底片等级需按 NB/T 47013.2 结合壁厚、材质等评定，推理结果不足以给出；重跑时清掉旧值
            tf.setPlateQuality(null);
            // 解析矫正信息（由 AiServiceClient.transformToAIVisionFormat() 嵌入到 metadata）
            JsonNode corrMeta = root.path("metadata");
            if (!corrMeta.isMissingNode()) {
                tf.setCorrectionRotation(corrMeta.path("correction_rotation").asInt(0));
                tf.setCorrectionFlip(corrMeta.path("correction_flip").asBoolean(false));
                // 解析焊缝位置检测结果（B 路径）
                JsonNode weldLocNode = corrMeta.path("weld_location");
                if (!weldLocNode.isMissingNode() && weldLocNode.isArray()) {
                    tf.setWeldLocation(weldLocNode.toString());
                }
                // 解析缺陷位置检测2结果（D 路径，含 origin_text、detections 完整数据）
                JsonNode defectPosNode = corrMeta.path("defect_position");
                if (!defectPosNode.isMissingNode() && defectPosNode.isObject()) {
                    tf.setDefectPosition(defectPosNode.toString());
                }
                // 解析灰度密度值（底片黑度），任务执行时始终用最新计算结果覆盖
                String grayscaleDensity = corrMeta.path("grayscale_density").asText(null);
                if (grayscaleDensity != null && !grayscaleDensity.isBlank()) {
                    tf.setFilmDensity(grayscaleDensity);
                }
                // 解析负片采样区灰度区间（底片像素值），任务执行时始终用最新计算结果覆盖
                String grayscalePixelValue = corrMeta.path("grayscale_pixel_value").asText(null);
                if (grayscalePixelValue != null && !grayscalePixelValue.isBlank()) {
                    tf.setFilmPixelValue(grayscalePixelValue);
                }
            }
        } catch (Exception e) {
            logger.warn("解析建议评级失败: taskFileId={}, error={}", tf.getTaskFileId(), e.getMessage());
        }

        try {
            saveDefectRecordsFromVisionResult(tf.getTaskFileId(), res);
        } catch (Exception e) {
            logger.warn("保存缺陷记录失败: taskFileId={}, error={}", tf.getTaskFileId(), e.getMessage());
        }

        // 从 Vision AI 结果顶层 ocr 节点提取 IQI 数据
        try {
            JsonNode ocrNode = objectMapper.readTree(res).path("ocr");
            if (!ocrNode.isMissingNode() && !ocrNode.isNull()) {
                parseOcrResultAndUpdateTaskFile(tf, objectMapper.writeValueAsString(ocrNode));
            }
        } catch (Exception e) {
            logger.warn("解析OCR结果失败: taskFileId={}, error={}", tf.getTaskFileId(), e.getMessage());
        }

        tf.setStatus(TaskFile.Status.COMPLETED);
        tf.setErrorMessage(null);
        tf.setProcessingEndTime(LocalDateTime.now());
    }

    /** 推理失败：记录原因，并清掉旧的缺陷/焊口记录，避免残留上一轮结果被当成本次结论 */
    private void applyFailedResult(TaskFile tf, String error) {
        tf.setVisionResult(null);
        tf.setStatus(TaskFile.Status.FAILED);
        tf.setErrorMessage(error);
        tf.setProcessingEndTime(LocalDateTime.now());
        try {
            defectRecordRepository.deleteByTaskFileId(tf.getTaskFileId());
            weldJointRepository.deleteByTaskFileId(tf.getTaskFileId());
        } catch (Exception e) {
            logger.warn("清理失败底片的旧记录出错: taskFileId={}, error={}", tf.getTaskFileId(), e.getMessage());
        }
    }

    /** 所有批次跑完：有失败底片则任务失败（不生成报告），否则写结果文件、完成任务并生成报告 */
    private void finishTask(String taskId, List<TaskFile> allTaskFiles) {
        List<TaskFile> failed = allTaskFiles.stream()
            .filter(tf -> tf.getStatus() != TaskFile.Status.COMPLETED)
            .collect(Collectors.toList());

        if (!failed.isEmpty()) {
            StringBuilder detail = new StringBuilder();
            for (TaskFile tf : failed.subList(0, Math.min(50, failed.size()))) {
                detail.append(tf.getLogicalFilePath()).append(": ").append(tf.getErrorMessage()).append('\n');
            }
            String message = failed.size() + " 张底片处理失败，任务未生成报告。请在失败详情中查看每张底片的原因，处理后点击“继续执行”重试失败的底片。";
            failTask(taskId, new TaskErrorClassifier.Failure(TaskErrorClassifier.FILES_FAILED, message, detail.toString()));
            return;
        }

        try {
            String resultRelativePath = writeResultJson(taskId, allTaskFiles);
            Task finalTask = taskRepository.findById(taskId).orElseThrow(() -> new RuntimeException("任务不存在: " + taskId));
            applyCounters(finalTask, allTaskFiles);
            finalTask.setProgress(100);
            finalTask.setTaskReport(resultRelativePath);
            finalTask.setStatus(Task.Status.COMPLETED);
            finalTask.setErrorCode(null);
            finalTask.setErrorMessage(null);
            finalTask.setEndTime(LocalDateTime.now());
            finalTask.setUpdatedAt(LocalDateTime.now());
            taskRepository.save(finalTask);
        } catch (Exception e) {
            logger.error("任务收尾失败: taskId={}", taskId, e);
            failTask(taskId, TaskErrorClassifier.classify(e));
            return;
        }

        try {
            reportService.generateReportForTask(taskId);
        } catch (Exception e) {
            logger.error("生成报告失败: taskId={}, error={}", taskId, e.getMessage());
        }
        logger.info("任务处理完成: taskId={}, files={}", taskId, allTaskFiles.size());
    }

    /** 按全部已完成底片生成结果 JSON（数组），供任务详情接口读取 */
    private String writeResultJson(String taskId, List<TaskFile> allTaskFiles) throws java.io.IOException {
        String resultRelativePath = "result_" + taskId + ".json";
        Path resultFilePath = Paths.get(resultBaseDir, resultRelativePath);
        Files.createDirectories(resultFilePath.getParent());
        try (java.io.BufferedWriter writer = Files.newBufferedWriter(resultFilePath, java.nio.charset.StandardCharsets.UTF_8)) {
            writer.write("[");
            boolean first = true;
            for (TaskFile tf : allTaskFiles) {
                if (tf.getVisionResult() == null) {
                    continue;
                }
                Map<String, Object> resultEntry = new LinkedHashMap<>();
                resultEntry.put("fileId", tf.getFileId());
                resultEntry.put("logicalPath", tf.getLogicalFilePath());
                resultEntry.put("visionResult", objectMapper.readTree(tf.getVisionResult()));
                resultEntry.put("timestamp", LocalDateTime.now().toString());
                if (!first) {
                    writer.write(",");
                }
                writer.write(objectMapper.writeValueAsString(resultEntry));
                first = false;
            }
            writer.write("]");
        }
        return resultRelativePath;
    }

    private static int countFinished(List<TaskFile> files) {
        int count = 0;
        for (TaskFile tf : files) {
            if (tf.getStatus() == TaskFile.Status.COMPLETED || tf.getStatus() == TaskFile.Status.FAILED) {
                count++;
            }
        }
        return count;
    }

    /** 计数以底片实际状态为准，继续执行时进度从已完成数量接着走 */
    private void applyCounters(Task task, List<TaskFile> allTaskFiles) {
        int success = 0;
        int failed = 0;
        for (TaskFile tf : allTaskFiles) {
            if (tf.getStatus() == TaskFile.Status.COMPLETED) {
                success++;
            } else if (tf.getStatus() == TaskFile.Status.FAILED) {
                failed++;
            }
        }
        int processed = success + failed;
        task.setSuccessFiles(success);
        task.setFailedFiles(failed);
        task.setProcessedFiles(processed);
        task.setProgress(mapProcessedFilesToProgress(processed, allTaskFiles.size()));
    }

    /**
     * 任务停下（失败/中断/准备继续执行）时按底片实际状态重置计数和进度。
     * 执行中的进度来自推理服务的实时回报，中断后本批未落库的底片会退回待处理，
     * 若不重置，界面会显示“38%”而实际已完成 0 张。停下时进度 = 已完成张数 / 总张数。
     */
    static void resetCountersToActual(Task task, List<TaskFile> allTaskFiles) {
        int success = 0;
        int failed = 0;
        for (TaskFile tf : allTaskFiles) {
            if (tf.getStatus() == TaskFile.Status.COMPLETED) {
                success++;
            } else if (tf.getStatus() == TaskFile.Status.FAILED) {
                failed++;
            }
        }
        task.setSuccessFiles(success);
        task.setFailedFiles(failed);
        task.setProcessedFiles(success + failed);
        int total = allTaskFiles.size();
        task.setProgress(total == 0 ? 0 : Math.min(99, success * 100 / total));
    }

    private void updateProgress(String taskId, int processedFiles, int totalFiles) {
        try {
            Task currentTask = taskRepository.findById(taskId).orElse(null);
            if (currentTask == null) {
                return;
            }
            int processed = Math.min(processedFiles, totalFiles);
            currentTask.setProcessedFiles(processed);
            currentTask.setProgress(mapProcessedFilesToProgress(processed, totalFiles));
            currentTask.setUpdatedAt(LocalDateTime.now());
            taskRepository.save(currentTask);
        } catch (Exception e) {
            logger.warn("更新进度失败: taskId={}", taskId);
        }
    }

    private void appendErrorDetail(String taskId, List<String> errorLogs) {
        try {
            Task currentTask = taskRepository.findById(taskId).orElse(null);
            if (currentTask == null || errorLogs == null || errorLogs.isEmpty()) {
                return;
            }
            String previous = currentTask.getErrorDetail();
            String appended = (previous == null || previous.isEmpty() ? "" : previous + "\n") + String.join("\n", errorLogs);
            currentTask.setErrorDetail(TaskErrorClassifier.truncateDetail(appended));
            taskRepository.save(currentTask);
        } catch (Exception e) {
            logger.error("保存错误日志失败: taskId={}", taskId);
        }
    }

    /** 中断时把本批尚未出结果的底片退回待处理，继续执行时会重新处理 */
    private void revertUnfinishedFiles(List<TaskFile> batch) {
        try {
            List<TaskFile> reverted = new ArrayList<>();
            for (TaskFile tf : batch) {
                if (tf.getStatus() == TaskFile.Status.PROCESSING) {
                    tf.setStatus(TaskFile.Status.PENDING);
                    tf.setProcessingStartTime(null);
                    tf.setProcessingEndTime(null);
                    reverted.add(tf);
                }
            }
            if (!reverted.isEmpty()) {
                taskFileRepository.saveAll(reverted);
            }
        } catch (Exception e) {
            logger.error("回退未完成底片状态失败", e);
        }
    }

    /**
     * 磁盘空间预检：暂存原图（MinIO 存储时）和推理服务生成的 8bit 预处理图/可视化都要占用空间，
     * 按本批原图大小的倍数估算，空间不足时在写盘前就以明确原因失败。
     */
    private void ensureDiskSpace(List<TaskFile> batch) {
        if (minFreeDiskMb < 0) {
            return;
        }
        long batchBytes = estimateBatchBytes(batch);
        long reserve = minFreeDiskMb * 1024L * 1024L;

        Map<java.nio.file.FileStore, Long> required = new LinkedHashMap<>();
        Map<java.nio.file.FileStore, Path> storePaths = new LinkedHashMap<>();
        if ("minio".equalsIgnoreCase(storageType)) {
            addRequirement(required, storePaths, Paths.get(inferenceInputBaseDir), batchBytes);
        }
        addRequirement(required, storePaths, Paths.get(resultBaseDir), batchBytes * 2);

        for (Map.Entry<java.nio.file.FileStore, Long> entry : required.entrySet()) {
            long usable;
            try {
                usable = entry.getKey().getUsableSpace();
            } catch (Exception e) {
                logger.warn("读取磁盘剩余空间失败，跳过预检: {}", e.getMessage());
                continue;
            }
            long need = entry.getValue() + reserve;
            if (usable < need) {
                Path path = storePaths.get(entry.getKey());
                throw new TaskProcessingException(TaskErrorClassifier.DISK_FULL,
                    "磁盘空间不足：" + path + " 所在磁盘剩余 " + formatBytes(usable) + "，本批 " + batch.size()
                        + " 张底片预计需要 " + formatBytes(need) + "（含 " + formatBytes(reserve) + " 安全余量）。"
                        + "请清理磁盘后点击“继续执行”，已完成的底片会自动跳过。");
            }
        }
    }

    private void addRequirement(Map<java.nio.file.FileStore, Long> required, Map<java.nio.file.FileStore, Path> storePaths,
                                Path dir, long bytes) {
        Path existing = dir.toAbsolutePath().normalize();
        while (existing != null && !Files.exists(existing)) {
            existing = existing.getParent();
        }
        if (existing == null) {
            return;
        }
        try {
            java.nio.file.FileStore store = Files.getFileStore(existing);
            required.merge(store, bytes, Long::sum);
            storePaths.putIfAbsent(store, dir);
        } catch (Exception e) {
            logger.warn("无法识别磁盘，跳过预检: path={}, error={}", dir, e.getMessage());
        }
    }

    private long estimateBatchBytes(List<TaskFile> batch) {
        long total = 0L;
        try {
            List<String> fileIds = batch.stream().map(TaskFile::getFileId).filter(Objects::nonNull).collect(Collectors.toList());
            for (com.aivision.gateway.model.File file : fileRepository.findAllById(fileIds)) {
                if (file.getFileSize() != null) {
                    total += file.getFileSize();
                }
            }
        } catch (Exception e) {
            logger.warn("估算批次文件大小失败: {}", e.getMessage());
        }
        return total;
    }

    static String formatBytes(long bytes) {
        double gb = bytes / (1024.0 * 1024 * 1024);
        if (gb >= 1) {
            return String.format("%.1f GB", gb);
        }
        return String.format("%.0f MB", bytes / (1024.0 * 1024));
    }

    private static String abbreviate(String text) {
        if (text == null) {
            return "";
        }
        String trimmed = text.trim();
        return trimmed.length() > 200 ? trimmed.substring(0, 200) + "…" : trimmed;
    }

    /**
     * 执行中的进度 = 已处理张数 / 总张数，与界面上“已处理 X/Y 张”一致。
     * 不再按推理阶段给保底值（原先一进入推理就显示 12%，与 0 张已处理对不上）。
     * 执行中最高 99%，收尾（写结果、生成报告）完成后才到 100%。
     */
    static int mapProcessedFilesToProgress(int processedFiles, int totalFiles) {
        if (totalFiles <= 0 || processedFiles <= 0) {
            return 0;
        }
        return Math.min(99, processedFiles * 100 / totalFiles);
    }
    
    /**
     * 从视觉推理结果中解析并保存缺陷记录到数据库
     * 
     * 推理结果格式 (inference_results.json per image):
     * {
     *   "mode": "det",
     *   "image_path": "...",
     *   "rois": [{
     *     "roi_index": 0,
     *     "detections": [{
     *       "class_id": 7,
     *       "class_name": "其他",
     *       "confidence": 0.84,
     *       "bbox": [x1, y1, x2, y2]  // 左上右下
     *     }]
     *   }]
     * }
     * 
     * @param taskFileId 任务文件ID
     * @param visionResultJson 推理结果JSON字符串
     */
    private void saveDefectRecordsFromVisionResult(String taskFileId, String visionResultJson) throws Exception {
        JsonNode rootNode = objectMapper.readTree(visionResultJson);

        // 首先删除该 taskFileId 的所有旧记录（支持重新执行任务）
        defectRecordRepository.deleteByTaskFileId(taskFileId);

        List<DefectRecord> defectRecords = new ArrayList<>();

        // 解析 rois 数组
        JsonNode roisNode = rootNode.path("rois");
        if (roisNode.isArray()) {
            for (JsonNode roiNode : roisNode) {
                // 兼容 detections (det模式) 与 defects (seg模式)
                JsonNode detectionsNode = roiNode.has("detections") ? roiNode.path("detections") : roiNode.path("defects");
                if (detectionsNode.isArray()) {
                    for (JsonNode detection : detectionsNode) {
                        String className = detection.path("class_name").asText(null);
                        JsonNode bboxNode = detection.path("bbox");

                        if (className != null && bboxNode.isArray() && bboxNode.size() >= 4) {
                            double[] bounds = extractBboxBounds(bboxNode);
                            String precomputedSize = textOrNull(detection.path("size"));
                            String reviewedName = (precomputedSize != null)
                                ? className
                                : reclassifyRoundOrStripIfNeeded(className, bounds[2], bounds[3], detection.path("polygon"));
                            String matchedDefectName = matchDefectTypeName(reviewedName);
                            String geometryJson = isUsablePolygon(detection.path("polygon"))
                                ? convertContourToGeometry(detection.path("polygon"))
                                : convertBboxToGeometry(bboxNode);

                            if (geometryJson != null) {
                                JsonNode polygonNode = detection.path("polygon");
                                String computedSize = (precomputedSize != null)
                                    ? precomputedSize
                                    : computeStandardSizeFromBboxOrPolygon(reviewedName, bounds[2], bounds[3], polygonNode);

                                DefectRecord record = new DefectRecord();
                                record.setDefectRecordId(UUID.randomUUID().toString());
                                record.setTaskFileId(taskFileId);
                                record.setDefectName(matchedDefectName);
                                record.setGeometry(geometryJson);
                                record.setCreatedAt(LocalDateTime.now());
                                record.setUpdatedAt(LocalDateTime.now());
                                record.setPosition(null);
                                record.setSize(computedSize);
                                record.setGrade(autoGrade(matchedDefectName));
                                record.setRemark(null);

                                defectRecords.add(record);
                            }
                        }
                    }
                }
            }
        }

        // 如果上面的格式解析失败，尝试解析 AIVision 转换后的格式 (results -> strName, vvContour)
        if (defectRecords.isEmpty()) {
            defectRecords = parseInferenceResultFormat(taskFileId, visionResultJson);
        }

        if (!defectRecords.isEmpty()) {
            defectRecordRepository.saveAll(defectRecords);
            logger.info("保存缺陷记录: taskFileId={}, count={}", taskFileId, defectRecords.size());
        }
    }

    /**
     * 解析推理服务返回的原始格式 (mode, rois, detections) 或 AIVision 转换格式 (results)
     */
    private List<DefectRecord> parseInferenceResultFormat(String taskFileId, String visionResultJson) throws Exception {
        List<DefectRecord> records = new ArrayList<>();

        JsonNode rootNode = objectMapper.readTree(visionResultJson);

        // 检查 metadata 和 results 结构 (AIVision 前端格式)
        JsonNode resultsArray = rootNode.path("results");
        if (resultsArray.isArray()) {
            for (JsonNode defectItem : resultsArray) {
                String strName = defectItem.path("strName").asText(null);
                JsonNode vvContour = defectItem.path("vvContour");

                if (strName != null && vvContour.isArray() && vvContour.size() > 0) {
                    double[] bounds = extractContourBounds(vvContour);
                    String precomputedSize = textOrNull(defectItem.path("size"));
                    String reviewedName = (precomputedSize != null)
                        ? strName
                        : reclassifyRoundOrStripIfNeeded(strName, bounds[2], bounds[3], vvContour);
                    String matchedDefectName = matchDefectTypeName(reviewedName);
                    String geometryJson = convertContourToGeometry(vvContour);
                    String computedSize = (precomputedSize != null)
                        ? precomputedSize
                        : computeStandardSizeFromBboxOrPolygon(reviewedName, bounds[2], bounds[3], vvContour);

                    DefectRecord record = new DefectRecord();
                    record.setDefectRecordId(UUID.randomUUID().toString());
                    record.setTaskFileId(taskFileId);
                    record.setDefectName(matchedDefectName);
                    record.setGeometry(geometryJson);
                    record.setSize(computedSize);
                    record.setGrade(autoGrade(matchedDefectName));
                    record.setCreatedAt(LocalDateTime.now());
                    record.setUpdatedAt(LocalDateTime.now());

                    records.add(record);
                }
            }
        }

        return records;
    }

    private static String textOrNull(JsonNode node) {
        if (node == null || node.isMissingNode() || node.isNull()) {
            return null;
        }
        String text = node.asText("").trim();
        return text.isEmpty() ? null : text;
    }

    private static double[] extractBboxBounds(JsonNode bboxNode) {
        double x1 = bboxNode.get(0).asDouble();
        double y1 = bboxNode.get(1).asDouble();
        double x2 = bboxNode.get(2).asDouble();
        double y2 = bboxNode.get(3).asDouble();
        double minX = Math.min(x1, x2);
        double minY = Math.min(y1, y2);
        return new double[]{minX, minY, Math.abs(x2 - x1), Math.abs(y2 - y1)};
    }

    private static double[] extractContourBounds(JsonNode vvContour) {
        double minX = Double.MAX_VALUE;
        double minY = Double.MAX_VALUE;
        double maxX = -Double.MAX_VALUE;
        double maxY = -Double.MAX_VALUE;
        for (JsonNode point : vvContour) {
            if (point.isArray() && point.size() >= 2) {
                double x = point.get(0).asDouble();
                double y = point.get(1).asDouble();
                minX = Math.min(minX, x);
                minY = Math.min(minY, y);
                maxX = Math.max(maxX, x);
                maxY = Math.max(maxY, y);
            }
        }
        if (minX == Double.MAX_VALUE) {
            return new double[]{0, 0, 0, 0};
        }
        return new double[]{minX, minY, Math.max(0.0, maxX - minX), Math.max(0.0, maxY - minY)};
    }

    private static boolean isRoundAlias(String name) {
        if (name == null) return false;
        String lower = name.trim().toLowerCase(Locale.ROOT);
        return lower.contains("圆形缺陷") || lower.contains("气孔")
            || "porosity".equals(lower) || "round_defect".equals(lower) || "e_round_defect".equals(lower);
    }

    private static boolean isStripAlias(String name) {
        if (name == null) return false;
        String lower = name.trim().toLowerCase(Locale.ROOT);
        return lower.contains("条形缺陷") || lower.contains("夹渣")
            || "inclusion".equals(lower) || "slag".equals(lower) || "slag_inclusion".equals(lower)
            || "linear_defect".equals(lower) || "d_linear_defect".equals(lower);
    }

    private static boolean isCrackAlias(String name) {
        if (name == null) return false;
        String lower = name.trim().toLowerCase(Locale.ROOT);
        return lower.contains("裂纹") || "crack".equals(lower) || "a_crack".equals(lower);
    }

    private static boolean isLackOfFusionAlias(String name) {
        if (name == null) return false;
        String lower = name.trim().toLowerCase(Locale.ROOT);
        return lower.contains("未熔合") || "lack_fusion".equals(lower) || "b_unfused".equals(lower);
    }

    /**
     * 仅凭缺陷性质即可判定的等级，取值与审图页等级下拉框一致。
     * NB/T 47013.2-2015 第 6、7 章：Ⅰ~Ⅲ级接头均不允许裂纹、未熔合，故为Ⅳ级；其余缺陷返回 null，由人工评定。
     */
    static String autoGrade(String defectName) {
        return isCrackAlias(defectName) || isLackOfFusionAlias(defectName) ? "四级" : null;
    }

    /** 真实分割轮廓（至少 3 点，且不是由 bbox 转成的水平矩形） */
    private static boolean isUsablePolygon(JsonNode polygonNode) {
        return polygonNode != null && polygonNode.isArray() && polygonNode.size() >= 3
            && !isAxisAlignedRectContour(polygonNode);
    }

    /**
     * 圆形/条形长宽比复核（NB/T 47013.2-2015 3.6/3.7）。有分割轮廓时按最小外接矩形计算，
     * 避免斜向条形缺陷因水平外接框接近正方形而误判为圆形。
     */
    static String reclassifyRoundOrStripIfNeeded(String rawName, double w, double h, JsonNode polygonNode) {
        if (!isRoundAlias(rawName) && !isStripAlias(rawName)) {
            return rawName;
        }
        double major = Math.max(w, h);
        double minor = Math.max(Math.min(w, h), 1.0);
        double[] sides = isUsablePolygon(polygonNode) ? minAreaRectSides(polygonNode) : null;
        if (sides != null) {
            major = sides[0];
            minor = sides[1];
        }
        return (major / minor) <= 3.0 ? "圆形缺陷" : "条形缺陷";
    }

    /**
     * 轮廓最小外接矩形的 {长边, 短边}。轮廓点落在像素中心，两边各补 1px；
     * 算法与推理端 defect_sizing.min_area_rect_sides 一致。
     */
    private static double[] minAreaRectSides(JsonNode polygonNode) {
        List<double[]> hull = convexHull(contourPoints(polygonNode));
        if (hull.size() < 3) {
            return null;
        }
        double[] best = null;
        for (int i = 0; i < hull.size(); i++) {
            double[] p = hull.get(i);
            double[] q = hull.get((i + 1) % hull.size());
            double len = Math.hypot(q[0] - p[0], q[1] - p[1]);
            double ux = (q[0] - p[0]) / len;
            double uy = (q[1] - p[1]) / len;
            double minA = Double.MAX_VALUE, maxA = -Double.MAX_VALUE;
            double minB = Double.MAX_VALUE, maxB = -Double.MAX_VALUE;
            for (double[] v : hull) {
                double a = v[0] * ux + v[1] * uy;
                double b = v[1] * ux - v[0] * uy;
                minA = Math.min(minA, a);
                maxA = Math.max(maxA, a);
                minB = Math.min(minB, b);
                maxB = Math.max(maxB, b);
            }
            double along = maxA - minA;
            double across = maxB - minB;
            if (best == null || along * across < best[0] * best[1]) {
                best = new double[]{along, across};
            }
        }
        return new double[]{Math.max(best[0], best[1]) + 1.0, Math.min(best[0], best[1]) + 1.0};
    }

    private static List<double[]> contourPoints(JsonNode polygonNode) {
        List<double[]> pts = new ArrayList<>();
        for (JsonNode p : polygonNode) {
            if (p.isArray() && p.size() >= 2) {
                pts.add(new double[]{p.get(0).asDouble(), p.get(1).asDouble()});
            }
        }
        return pts;
    }

    private static List<double[]> convexHull(List<double[]> points) {
        List<double[]> pts = new ArrayList<>(points);
        pts.sort((a, b) -> a[0] != b[0] ? Double.compare(a[0], b[0]) : Double.compare(a[1], b[1]));
        List<double[]> hull = new ArrayList<>();
        for (int pass = 0; pass < 2; pass++) {
            int base = hull.size();
            for (double[] p : pts) {
                while (hull.size() >= base + 2) {
                    double[] a = hull.get(hull.size() - 2);
                    double[] b = hull.get(hull.size() - 1);
                    if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) {
                        break;
                    }
                    hull.remove(hull.size() - 1);
                }
                // 跳过重复点，避免出现零长度边
                if (hull.size() > base && Arrays.equals(hull.get(hull.size() - 1), p)) {
                    continue;
                }
                hull.add(p);
            }
            if (!hull.isEmpty()) {
                hull.remove(hull.size() - 1);
            }
            Collections.reverse(pts);
        }
        return hull;
    }

    private static boolean isAxisAlignedRectContour(JsonNode polygonNode) {
        if (polygonNode == null || !polygonNode.isArray() || polygonNode.size() != 4) {
            return false;
        }
        double minX = Double.MAX_VALUE;
        double minY = Double.MAX_VALUE;
        double maxX = -Double.MAX_VALUE;
        double maxY = -Double.MAX_VALUE;
        for (JsonNode p : polygonNode) {
            if (!p.isArray() || p.size() < 2) {
                return false;
            }
            double x = p.get(0).asDouble();
            double y = p.get(1).asDouble();
            minX = Math.min(minX, x);
            minY = Math.min(minY, y);
            maxX = Math.max(maxX, x);
            maxY = Math.max(maxY, y);
        }
        for (JsonNode p : polygonNode) {
            double x = p.get(0).asDouble();
            double y = p.get(1).asDouble();
            boolean onX = Math.abs(x - minX) < 1e-6 || Math.abs(x - maxX) < 1e-6;
            boolean onY = Math.abs(y - minY) < 1e-6 || Math.abs(y - maxY) < 1e-6;
            if (!onX || !onY) {
                return false;
            }
        }
        return true;
    }

    private static double feretDiameterPx(JsonNode polygonNode) {
        if (polygonNode == null || !polygonNode.isArray() || polygonNode.size() < 3) {
            return 0.0;
        }
        if (isAxisAlignedRectContour(polygonNode)) {
            return 0.0;
        }
        List<double[]> pts = contourPoints(polygonNode);
        int n = pts.size();
        if (n < 2) {
            return 0.0;
        }
        int step = n > 200 ? (int) Math.ceil(n / 200.0) : 1;
        double best = 0.0;
        for (int i = 0; i < n; i += step) {
            double[] pi = pts.get(i);
            for (int j = i + step; j < n; j += step) {
                double[] pj = pts.get(j);
                double d = Math.hypot(pi[0] - pj[0], pi[1] - pj[1]);
                if (d > best) {
                    best = d;
                }
            }
        }
        return best;
    }

    static String computeStandardSizeFromBboxOrPolygon(
            String defectName, double w, double h, JsonNode polygonNode) {
        double feret = feretDiameterPx(polygonNode);
        double lenPx;
        if (feret > 0) {
            lenPx = feret;
        } else if (isCrackAlias(defectName)) {
            lenPx = Math.hypot(w, h);
        } else {
            lenPx = Math.max(w, h);
        }
        return String.format(Locale.ROOT, "%.2fpx", lenPx);
    }
    
    /**
     * 从 resultItem 中提取缺陷名称
     */
    private String extractDefectName(JsonNode resultItem) {
        String strName = resultItem.path("strName").asText(null);
        if (strName != null) {
            return matchDefectTypeName(strName);
        }
        return null;
    }
    
    /**
     * 从 resultItem 中提取几何坐标
     */
    private String extractGeometry(JsonNode resultItem) {
        JsonNode vvContour = resultItem.path("vvContour");
        if (vvContour.isArray() && vvContour.size() > 0) {
            return convertContourToGeometry(vvContour);
        }
        return null;
    }
    
    /**
     * 将 vvContour 转换为前端支持的几何坐标 JSON
     * 水平矩形（由 bbox 转来）: {"type": "rect", "x": x1, "y": y1, "w": width, "h": height}
     * 分割轮廓: {"type": "polygon", "points": [{"x": x, "y": y}, ...]}，保留轮廓以便定标后按长径重算尺寸
     */
    private String convertContourToGeometry(JsonNode vvContour) {
        try {
            if (!vvContour.isArray() || vvContour.size() < 2) {
                return null;
            }

            if (isUsablePolygon(vvContour)) {
                List<Map<String, Double>> points = new ArrayList<>();
                for (double[] p : contourPoints(vvContour)) {
                    points.add(Map.of("x", p[0], "y", p[1]));
                }
                if (points.size() >= 3) {
                    return objectMapper.writeValueAsString(Map.of("type", "polygon", "points", points));
                }
            }

            double minX = Double.MAX_VALUE, minY = Double.MAX_VALUE;
            double maxX = Double.MIN_VALUE, maxY = Double.MIN_VALUE;
            
            for (JsonNode point : vvContour) {
                if (point.isArray() && point.size() >= 2) {
                    double x = point.get(0).asDouble();
                    double y = point.get(1).asDouble();
                    minX = Math.min(minX, x);
                    minY = Math.min(minY, y);
                    maxX = Math.max(maxX, x);
                    maxY = Math.max(maxY, y);
                }
            }
            
            // 使用前端支持的 rect 格式: {"type":"rect","x":x,"y":y,"w":width,"h":height}
            Map<String, Object> geometry = new HashMap<>();
            geometry.put("type", "rect");
            geometry.put("x", minX);
            geometry.put("y", minY);
            geometry.put("w", maxX - minX);
            geometry.put("h", maxY - minY);
            
            return objectMapper.writeValueAsString(geometry);
        } catch (Exception e) {
            logger.warn("转换几何坐标失败: {}", e.getMessage());
            return null;
        }
    }
    
    /**
     * 将推理结果 bbox [x1, y1, x2, y2] 转换为前端支持的 rect 格式
     * 输入: [x1, y1, x2, y2] (左上右下)
     * 输出: {"type": "rect", "x": x1, "y": y1, "w": width, "h": height}
     */
    private String convertBboxToGeometry(JsonNode bboxNode) {
        try {
            if (!bboxNode.isArray() || bboxNode.size() < 4) {
                return null;
            }
            
            double x1 = bboxNode.get(0).asDouble();
            double y1 = bboxNode.get(1).asDouble();
            double x2 = bboxNode.get(2).asDouble();
            double y2 = bboxNode.get(3).asDouble();
            
            // 使用前端支持的 rect 格式
            Map<String, Object> geometry = new HashMap<>();
            geometry.put("type", "rect");
            geometry.put("x", x1);
            geometry.put("y", y1);
            geometry.put("w", x2 - x1);
            geometry.put("h", y2 - y1);
            
            return objectMapper.writeValueAsString(geometry);
        } catch (Exception e) {
            logger.warn("转换 bbox 几何坐标失败: {}", e.getMessage());
            return null;
        }
    }
    
    /**
     * 模糊匹配缺陷类型名称
     */
    private String matchDefectTypeName(String className) {
        if (className == null || className.isEmpty()) {
            return className;
        }

        String normalized = className.trim();
        String mappedLookup = normalized;
        if ("气孔".equals(normalized)) {
            mappedLookup = "圆形缺陷";
        } else if ("夹渣".equals(normalized)) {
            mappedLookup = "条形缺陷";
        } else if ("凹坑".equals(normalized)) {
            mappedLookup = "内凹";
        }

        try {
            if (!mappedLookup.equals(normalized)) {
                Optional<DefectType> mappedType = defectTypeRepository.findByNameContaining(mappedLookup);
                if (mappedType.isPresent()) {
                    return mappedType.get().getName();
                }
            }
            // 尝试从数据库模糊匹配
            Optional<DefectType> matchedType = defectTypeRepository.findByNameContaining(normalized);
            if (matchedType.isPresent()) {
                return matchedType.get().getName();
            }
        } catch (Exception e) {
            logger.debug("模糊匹配缺陷类型失败: className={}", className);
        }

        // 如果没找到匹配，返回原名称
        return className;
    }
    
    private void failTask(String taskId, TaskErrorClassifier.Failure failure) {
        try {
            Task task = taskRepository.findById(taskId).orElse(null);
            if (task != null) {
                task.setStatus(Task.Status.FAILED);
                task.setErrorCode(failure.getCode());
                task.setErrorMessage(failure.getMessage());
                String existing = task.getErrorDetail();
                String detail = failure.getDetail();
                if (existing != null && !existing.isEmpty()) {
                    detail = detail == null ? existing : existing + "\n" + detail;
                }
                task.setErrorDetail(TaskErrorClassifier.truncateDetail(detail));
                resetCountersToActual(task, taskFileRepository.findByTaskIdOrderByCreatedAtAsc(taskId));
                task.setEndTime(LocalDateTime.now());
                task.setUpdatedAt(LocalDateTime.now());
                taskRepository.save(task);
            }
            logger.warn("任务失败: taskId={}, code={}, message={}", taskId, failure.getCode(), failure.getMessage());
        } catch (Exception e) {
            logger.error("记录任务失败状态出错: taskId={}", taskId, e);
        }
    }

    private void stageFilesForInference(String taskId, List<TaskFile> taskFiles, List<String> stagedPaths) {
        Path basePath = Paths.get(inferenceInputBaseDir).normalize().toAbsolutePath();

        for (TaskFile taskFile : taskFiles) {
            String relativePath = taskFile.getMinioFilePath();
            if (relativePath == null || relativePath.isBlank()) {
                throw new RuntimeException("任务文件缺少存储路径: taskFileId=" + taskFile.getTaskFileId());
            }

            String normalizedRelativePath = relativePath.startsWith("/")
                    ? relativePath.substring(1)
                    : relativePath;
            Path targetPath = basePath.resolve(normalizedRelativePath).normalize();
            if (!targetPath.startsWith(basePath)) {
                throw new RuntimeException("非法的文件路径: " + relativePath);
            }

            try {
                if (Files.exists(targetPath) && Files.isRegularFile(targetPath) && Files.size(targetPath) > 0) {
                    stagedPaths.add(relativePath);
                    continue;
                }

                if (!storageStrategy.exists(relativePath)) {
                    throw new RuntimeException("存储中不存在待推理文件: " + relativePath);
                }

                Files.createDirectories(targetPath.getParent());
                try (InputStream inputStream = storageStrategy.download(relativePath)) {
                    Files.copy(inputStream, targetPath, StandardCopyOption.REPLACE_EXISTING);
                }
                stagedPaths.add(relativePath);
                logger.info("已准备推理输入文件: taskId={}, path={}", taskId, relativePath);
            } catch (Exception e) {
                throw new RuntimeException("准备推理输入文件失败: " + relativePath + ", " + e.getMessage(), e);
            }
        }

        logger.info("推理输入文件准备完成: taskId={}, count={}, baseDir={}",
                taskId, stagedPaths.size(), basePath);
    }

    private void cleanupStagedInferenceFiles(String taskId, List<String> relativePaths) {
        if (!"minio".equalsIgnoreCase(storageType)) {
            return;
        }
        if (relativePaths == null || relativePaths.isEmpty()) {
            return;
        }

        Path basePath = Paths.get(inferenceInputBaseDir).normalize().toAbsolutePath();
        Set<String> uniquePaths = new LinkedHashSet<>(relativePaths);
        int deletedCount = 0;
        int skippedCount = 0;

        for (String relativePath : uniquePaths) {
            if (relativePath == null || relativePath.isBlank()) {
                skippedCount++;
                continue;
            }

            String normalizedRelativePath = relativePath.startsWith("/")
                    ? relativePath.substring(1)
                    : relativePath;
            Path targetPath = basePath.resolve(normalizedRelativePath).normalize();
            if (!targetPath.startsWith(basePath)) {
                logger.warn("跳过非法推理缓存路径清理: taskId={}, path={}", taskId, relativePath);
                skippedCount++;
                continue;
            }

            if (isStagedFileUsedByOtherProcessingTask(taskId, relativePath)) {
                skippedCount++;
                logger.info("推理缓存仍被其它处理中任务引用，暂不清理: taskId={}, path={}", taskId, relativePath);
                continue;
            }

            try {
                if (Files.deleteIfExists(targetPath)) {
                    deletedCount++;
                    cleanupEmptyParentDirs(basePath, targetPath.getParent());
                    logger.info("已清理 MinIO 推理本地缓存: taskId={}, path={}", taskId, targetPath);
                }
            } catch (Exception e) {
                skippedCount++;
                logger.warn("清理 MinIO 推理本地缓存失败: taskId={}, path={}, error={}",
                    taskId, targetPath, e.getMessage());
            }
        }

        logger.info("MinIO 推理本地缓存清理完成: taskId={}, deleted={}, skipped={}",
            taskId, deletedCount, skippedCount);
    }

    private boolean isStagedFileUsedByOtherProcessingTask(String taskId, String relativePath) {
        try {
            return taskFileRepository.countByMinioFilePathAndStatusExcludingTask(
                relativePath, TaskFile.Status.PROCESSING, taskId) > 0;
        } catch (Exception e) {
            logger.warn("检查推理缓存引用状态失败，为避免误删将保留文件: taskId={}, path={}, error={}",
                taskId, relativePath, e.getMessage());
            return true;
        }
    }

    private void cleanupEmptyParentDirs(Path basePath, Path startDir) {
        Path current = startDir;
        while (current != null && !current.equals(basePath) && current.startsWith(basePath)) {
            try {
                if (!Files.isDirectory(current)) {
                    return;
                }
                try (var children = Files.list(current)) {
                    if (children.findAny().isPresent()) {
                        return;
                    }
                }
                Files.deleteIfExists(current);
                current = current.getParent();
            } catch (Exception e) {
                logger.debug("清理空目录失败: path={}, error={}", current, e.getMessage());
                return;
            }
        }
    }

    private void cleanupTaskInferenceResultDirectory(String taskId) {
        if (taskId == null || taskId.isBlank()) {
            return;
        }

        Path basePath = Paths.get(resultBaseDir).normalize().toAbsolutePath();
        Path taskResultDir = basePath.resolve(taskId).normalize();
        if (!taskResultDir.startsWith(basePath) || taskResultDir.equals(basePath)) {
            logger.warn("跳过非法任务推理结果目录清理: taskId={}, path={}", taskId, taskResultDir);
            return;
        }
        if (!Files.exists(taskResultDir)) {
            return;
        }
        if (!Files.isDirectory(taskResultDir)) {
            logger.warn("任务推理结果路径不是目录，跳过清理: taskId={}, path={}", taskId, taskResultDir);
            return;
        }

        try (var paths = Files.walk(taskResultDir)) {
            List<Path> pathsToDelete = paths
                .sorted(Comparator.reverseOrder())
                .collect(Collectors.toList());
            for (Path path : pathsToDelete) {
                Files.deleteIfExists(path);
            }
            logger.info("任务推理结果目录清理完成: taskId={}, path={}", taskId, taskResultDir);
        } catch (Exception e) {
            logger.warn("任务推理结果目录清理失败: taskId={}, path={}, error={}",
                taskId, taskResultDir, e.getMessage());
        }
    }
    
    /**
     * 从 IQIdet ocr 节点提取底片信息并更新 TaskFile
     *
     * 读取路径：
     *   fields.pipe_specs[0].value          → specification
     *   fields.weld_film_pairs[*].weld_no   → 焊口记录列表（一张底片可能识别出多个焊口）
     *   fields.weld_film_pairs[0].film_no   → filmNumber
     *   grade                               → sensitivity
     */
    private void parseOcrResultAndUpdateTaskFile(TaskFile tf, String ocrResultJson) throws Exception {
        JsonNode rootNode = objectMapper.readTree(ocrResultJson);

        JsonNode fieldsNode = rootNode.path("fields");
        if (!fieldsNode.isMissingNode() && !fieldsNode.isNull()) {
            JsonNode weldFilmPairs = fieldsNode.path("weld_film_pairs");
            if (weldFilmPairs.isArray() && weldFilmPairs.size() > 0) {
                String filmNo = weldFilmPairs.get(0).path("film_no").asText(null);
                if (filmNo != null && !filmNo.isEmpty()) tf.setFilmNumber(filmNo);

                saveWeldJointsFromOcrPairs(tf.getTaskFileId(), weldFilmPairs);
            }

            JsonNode pipeSpecs = fieldsNode.path("pipe_specs");
            if (pipeSpecs.isArray() && pipeSpecs.size() > 0) {
                String specification = pipeSpecs.get(0).path("value").asText(null);
                if (specification != null && !specification.isEmpty()) tf.setSpecification(specification);
            }
        }

        JsonNode gradeNode = rootNode.path("grade");
        if (!gradeNode.isMissingNode() && !gradeNode.isNull()) {
            tf.setSensitivity(gradeNode.asText());
        }

        logger.debug("OCR解析完成: taskFileId={}, filmNumber={}, specification={}, sensitivity={}",
                     tf.getTaskFileId(), tf.getFilmNumber(), tf.getSpecification(), tf.getSensitivity());
    }

    /**
     * 将 OCR 识别到的 weld_film_pairs 数组（一张底片可能拍到多个焊口）
     * 转换为 weld_joint 记录。与缺陷记录一致：先清空该底片旧的自动识别结果再重建，
     * 以支持任务重跑；人工在审核页新增/修改的焊口会在重跑后被覆盖，这与现有
     * 缺陷记录重跑覆盖人工标注的行为保持一致。
     */
    private void saveWeldJointsFromOcrPairs(String taskFileId, JsonNode weldFilmPairs) {
        List<String> weldNos = new ArrayList<>();
        for (JsonNode pair : weldFilmPairs) {
            String weldNo = pair.path("weld_no").asText(null);
            if (weldNo != null && !weldNo.isEmpty()) {
                weldNos.add(weldNo);
            }
        }
        if (weldNos.isEmpty()) {
            return;
        }

        weldJointRepository.deleteByTaskFileId(taskFileId);
        List<WeldJoint> joints = new ArrayList<>();
        for (int i = 0; i < weldNos.size(); i++) {
            joints.add(new WeldJoint(UUID.randomUUID().toString(), taskFileId, weldNos.get(i), i));
        }
        weldJointRepository.saveAll(joints);

        // 只识别到一个焊口时，本底片的缺陷归属没有歧义，自动挂到该焊口；
        // 多个焊口时留空，由人工在审核页指定（缺陷记录在本方法之前已落库）
        if (joints.size() == 1) {
            String weldJointId = joints.get(0).getWeldJointId();
            List<DefectRecord> records = defectRecordRepository.findByTaskFileId(taskFileId);
            for (DefectRecord record : records) {
                record.setWeldJointId(weldJointId);
            }
            defectRecordRepository.saveAll(records);
        }
    }

}

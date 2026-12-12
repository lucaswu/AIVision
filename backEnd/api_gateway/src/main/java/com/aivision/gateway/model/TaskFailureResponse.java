package com.aivision.gateway.model;

import com.fasterxml.jackson.annotation.JsonProperty;
import io.swagger.v3.oas.annotations.media.Schema;

import java.util.ArrayList;
import java.util.List;

/**
 * 任务失败详情：任务级原因 + 各底片的处理情况与失败原因
 */
@Schema(description = "任务失败详情")
public class TaskFailureResponse {

    @JsonProperty("TaskId")
    private String taskId;

    @JsonProperty("Status")
    private String status;

    @JsonProperty("ErrorCode")
    @Schema(description = "失败类别，如 DISK_FULL、INFERENCE_UNAVAILABLE、FILES_FAILED")
    private String errorCode;

    @JsonProperty("ErrorMessage")
    @Schema(description = "面向用户的失败说明和处理建议")
    private String errorMessage;

    @JsonProperty("ErrorDetail")
    @Schema(description = "原始错误与推理服务日志")
    private String errorDetail;

    @JsonProperty("TotalFiles")
    private int totalFiles;

    @JsonProperty("CompletedFiles")
    private int completedFiles;

    @JsonProperty("FailedFiles")
    private int failedFiles;

    @JsonProperty("PendingFiles")
    @Schema(description = "尚未处理的底片数（继续执行时会处理）")
    private int pendingFiles;

    @JsonProperty("FailedFileList")
    private List<FailedFile> failedFileList = new ArrayList<>();

    public static class FailedFile {
        @JsonProperty("TaskFileId")
        private String taskFileId;

        @JsonProperty("FileName")
        private String fileName;

        @JsonProperty("LogicalPath")
        private String logicalPath;

        @JsonProperty("ErrorMessage")
        private String errorMessage;

        public FailedFile() {}

        public FailedFile(String taskFileId, String fileName, String logicalPath, String errorMessage) {
            this.taskFileId = taskFileId;
            this.fileName = fileName;
            this.logicalPath = logicalPath;
            this.errorMessage = errorMessage;
        }

        public String getTaskFileId() { return taskFileId; }
        public String getFileName() { return fileName; }
        public String getLogicalPath() { return logicalPath; }
        public String getErrorMessage() { return errorMessage; }
    }

    public String getTaskId() { return taskId; }
    public void setTaskId(String taskId) { this.taskId = taskId; }

    public String getStatus() { return status; }
    public void setStatus(String status) { this.status = status; }

    public String getErrorCode() { return errorCode; }
    public void setErrorCode(String errorCode) { this.errorCode = errorCode; }

    public String getErrorMessage() { return errorMessage; }
    public void setErrorMessage(String errorMessage) { this.errorMessage = errorMessage; }

    public String getErrorDetail() { return errorDetail; }
    public void setErrorDetail(String errorDetail) { this.errorDetail = errorDetail; }

    public int getTotalFiles() { return totalFiles; }
    public void setTotalFiles(int totalFiles) { this.totalFiles = totalFiles; }

    public int getCompletedFiles() { return completedFiles; }
    public void setCompletedFiles(int completedFiles) { this.completedFiles = completedFiles; }

    public int getFailedFiles() { return failedFiles; }
    public void setFailedFiles(int failedFiles) { this.failedFiles = failedFiles; }

    public int getPendingFiles() { return pendingFiles; }
    public void setPendingFiles(int pendingFiles) { this.pendingFiles = pendingFiles; }

    public List<FailedFile> getFailedFileList() { return failedFileList; }
    public void setFailedFileList(List<FailedFile> failedFileList) { this.failedFileList = failedFileList; }
}

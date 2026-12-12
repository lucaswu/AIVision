package com.aivision.gateway.service;

import org.springframework.web.client.HttpStatusCodeException;
import org.springframework.web.client.ResourceAccessException;

import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.util.ArrayList;
import java.util.IdentityHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * 把任务执行中的异常归类为错误码 + 面向用户的中文说明 + 原始详情。
 *
 * 先认 {@link TaskProcessingException} 自带的错误码；否则沿异常链（含 HTTP 响应体、
 * 推理服务返回的 error_message）做关键字匹配。匹配不到时归为 UNKNOWN 并展示原始摘要。
 */
public final class TaskErrorClassifier {

    public static final String DISK_FULL = "DISK_FULL";
    public static final String INFERENCE_UNAVAILABLE = "INFERENCE_UNAVAILABLE";
    public static final String MODEL_NOT_READY = "MODEL_NOT_READY";
    public static final String INFERENCE_RESTARTED = "INFERENCE_RESTARTED";
    public static final String GPU_OOM = "GPU_OOM";
    public static final String SOURCE_FILE_MISSING = "SOURCE_FILE_MISSING";
    public static final String STORAGE_ERROR = "STORAGE_ERROR";
    public static final String TIMEOUT = "TIMEOUT";
    public static final String INTERRUPTED = "INTERRUPTED";
    public static final String FILES_FAILED = "FILES_FAILED";
    public static final String NO_FILES = "NO_FILES";
    public static final String UNKNOWN = "UNKNOWN";

    static final String RESUME_HINT = "处理后可点击“继续执行”，已完成的底片会自动跳过。";

    private static final int MAX_DETAIL_LENGTH = 60000;
    private static final int MAX_SUMMARY_LENGTH = 300;

    private TaskErrorClassifier() {
    }

    /** 分类结果 */
    public static final class Failure {
        private final String code;
        private final String message;
        private final String detail;

        public Failure(String code, String message, String detail) {
            this.code = code;
            this.message = message;
            this.detail = truncateDetail(detail);
        }

        public String getCode() { return code; }
        public String getMessage() { return message; }
        public String getDetail() { return detail; }
    }

    public static Failure classify(Throwable error) {
        if (error == null) {
            return new Failure(UNKNOWN, "任务执行失败，原因未知。" + RESUME_HINT, null);
        }
        String detail = describeChain(error);

        TaskProcessingException explicit = findExplicit(error);
        if (explicit != null) {
            return new Failure(explicit.getErrorCode(), explicit.getMessage(), detail);
        }

        String code = classifyCode(error, detail);
        return new Failure(code, userMessageFor(code, error), detail);
    }

    /** 对一段错误文本（如推理服务返回的单张底片错误）归类，只返回错误码 */
    public static String classifyText(String text) {
        return classifyByText(text == null ? "" : text);
    }

    public static String userMessageFor(String code, Throwable error) {
        switch (code) {
            case DISK_FULL:
                return "磁盘空间不足，推理暂存文件或结果无法写入。请清理服务器磁盘后点击“继续执行”，已完成的底片会自动跳过。";
            case INFERENCE_UNAVAILABLE:
                return "无法连接推理服务。请检查推理服务（ai-detection-inference）是否正常运行，" + RESUME_HINT;
            case MODEL_NOT_READY:
                return "推理模型未就绪或正在切换模型，等待数分钟后仍不可用。请确认模型已激活、推理服务运行正常后，" + RESUME_HINT;
            case INFERENCE_RESTARTED:
                return "推理服务在执行过程中重启，当前批次结果丢失。" + RESUME_HINT;
            case GPU_OOM:
                return "显卡显存不足，推理无法进行。请关闭占用显存的其他程序后，" + RESUME_HINT;
            case SOURCE_FILE_MISSING:
                return "待检测的原始底片文件不存在（可能已被删除或存储异常）：" + summary(error)
                    + "。请确认文件后重新上传，或从任务中移除该底片。";
            case STORAGE_ERROR:
                return "从文件存储读取底片失败，请检查文件存储服务（MinIO）是否正常。" + RESUME_HINT;
            case TIMEOUT:
                return "推理超时。请检查推理服务是否卡住，" + RESUME_HINT;
            default:
                return "任务执行失败：" + summary(error) + "。" + RESUME_HINT;
        }
    }

    private static TaskProcessingException findExplicit(Throwable error) {
        for (Throwable t : causeChain(error)) {
            if (t instanceof TaskProcessingException) {
                return (TaskProcessingException) t;
            }
        }
        return null;
    }

    private static String classifyCode(Throwable error, String detail) {
        // 文本特征优先：推理服务把底层原因（磁盘满、显存不足等）包在 HTTP/失败状态里返回
        String byText = classifyByText(detail);
        if (!UNKNOWN.equals(byText)) {
            return byText;
        }
        for (Throwable t : causeChain(error)) {
            if (t instanceof ResourceAccessException || t instanceof ConnectException) {
                return INFERENCE_UNAVAILABLE;
            }
            if (t instanceof SocketTimeoutException) {
                return INFERENCE_UNAVAILABLE;
            }
            if (t instanceof HttpStatusCodeException) {
                int status = ((HttpStatusCodeException) t).getRawStatusCode();
                if (status == 502 || status == 503 || status == 504) {
                    return INFERENCE_UNAVAILABLE;
                }
            }
        }
        return UNKNOWN;
    }

    private static String classifyByText(String raw) {
        String text = raw.toLowerCase(Locale.ROOT);
        if (text.contains("no space left on device") || text.contains("errno 28")
                || text.contains("enospc") || text.contains("磁盘空间")
                || text.contains("disk quota exceeded")) {
            return DISK_FULL;
        }
        if (text.contains("cuda out of memory") || text.contains("outofmemoryerror: cuda")
                || text.contains("cudnn_status_alloc_failed") || text.contains("cuda error: out of memory")) {
            return GPU_OOM;
        }
        if (text.contains("model_switch_in_progress") || text.contains("runtime_not_ready")
                || text.contains("runtime_profile_not_provisioned") || text.contains("runtime_profile_required")) {
            return MODEL_NOT_READY;
        }
        if (text.contains("存储中不存在待推理文件")) {
            return SOURCE_FILE_MISSING;
        }
        if (text.contains("推理任务超时")) {
            return TIMEOUT;
        }
        if (text.contains("connection refused") || text.contains("i/o error on")
                || text.contains("connect timed out") || text.contains("unknownhostexception")) {
            return INFERENCE_UNAVAILABLE;
        }
        if (text.contains("minio") || text.contains("准备推理输入文件失败")) {
            return STORAGE_ERROR;
        }
        return UNKNOWN;
    }

    private static List<Throwable> causeChain(Throwable error) {
        List<Throwable> chain = new ArrayList<>();
        Map<Throwable, Boolean> seen = new IdentityHashMap<>();
        Throwable current = error;
        while (current != null && !seen.containsKey(current)) {
            seen.put(current, Boolean.TRUE);
            chain.add(current);
            current = current.getCause();
        }
        return chain;
    }

    private static String describeChain(Throwable error) {
        StringBuilder sb = new StringBuilder();
        for (Throwable t : causeChain(error)) {
            if (sb.length() > 0) {
                sb.append("\nCaused by: ");
            }
            sb.append(t.getClass().getName());
            if (t.getMessage() != null) {
                sb.append(": ").append(t.getMessage());
            }
            if (t instanceof HttpStatusCodeException) {
                String body = ((HttpStatusCodeException) t).getResponseBodyAsString();
                if (body != null && !body.isBlank()) {
                    sb.append("\n响应内容: ").append(body);
                }
            }
        }
        return sb.toString();
    }

    /** 取最内层带消息的异常作为摘要，避免“调用推理服务失败”这类包装语掩盖真实原因 */
    private static String summary(Throwable error) {
        String message = null;
        for (Throwable t : causeChain(error)) {
            if (t.getMessage() != null && !t.getMessage().isBlank()) {
                message = t.getMessage();
            }
        }
        if (message == null) {
            message = error.getClass().getSimpleName();
        }
        message = message.trim();
        return message.length() > MAX_SUMMARY_LENGTH ? message.substring(0, MAX_SUMMARY_LENGTH) + "…" : message;
    }

    static String truncateDetail(String detail) {
        if (detail == null || detail.length() <= MAX_DETAIL_LENGTH) {
            return detail;
        }
        return detail.substring(detail.length() - MAX_DETAIL_LENGTH);
    }
}

package com.aivision.gateway.service;

/**
 * 任务处理过程中已明确原因的失败。携带错误码和面向用户的说明，
 * 由 {@link TaskErrorClassifier} 直接采用，不再做关键字推断。
 */
public class TaskProcessingException extends RuntimeException {

    private final String errorCode;

    public TaskProcessingException(String errorCode, String userMessage) {
        super(userMessage);
        this.errorCode = errorCode;
    }

    public TaskProcessingException(String errorCode, String userMessage, Throwable cause) {
        super(userMessage, cause);
        this.errorCode = errorCode;
    }

    public String getErrorCode() {
        return errorCode;
    }
}

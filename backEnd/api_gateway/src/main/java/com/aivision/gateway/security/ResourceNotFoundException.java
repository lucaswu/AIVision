package com.aivision.gateway.security;

/** 访问校验时发现资源不存在，统一返回 404 */
public class ResourceNotFoundException extends RuntimeException {
    public ResourceNotFoundException(String message) {
        super(message);
    }
}

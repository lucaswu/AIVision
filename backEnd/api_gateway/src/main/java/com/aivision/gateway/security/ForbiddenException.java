package com.aivision.gateway.security;

/** 已登录但无权限，统一返回 403 */
public class ForbiddenException extends RuntimeException {
    public ForbiddenException(String message) {
        super(message);
    }
}

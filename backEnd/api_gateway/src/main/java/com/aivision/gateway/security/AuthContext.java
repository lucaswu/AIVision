package com.aivision.gateway.security;

import org.springframework.web.context.request.RequestAttributes;
import org.springframework.web.context.request.RequestContextHolder;

/**
 * 读取 {@link AuthFilter} 放入请求上下文的当前用户。
 */
public final class AuthContext {

    public static final String REQUEST_ATTRIBUTE = AuthContext.class.getName() + ".USER";

    private AuthContext() {}

    /** 当前请求的用户；不在请求线程里（定时任务、异步线程）时返回 null */
    public static AuthUser current() {
        RequestAttributes attrs = RequestContextHolder.getRequestAttributes();
        if (attrs == null) {
            return null;
        }
        return (AuthUser) attrs.getAttribute(REQUEST_ATTRIBUTE, RequestAttributes.SCOPE_REQUEST);
    }

    public static AuthUser require() {
        AuthUser user = current();
        if (user == null) {
            throw new ForbiddenException("未登录");
        }
        return user;
    }

    public static AuthUser requireAdmin() {
        AuthUser user = require();
        if (!user.isAdmin()) {
            throw new ForbiddenException("仅管理员可执行此操作");
        }
        return user;
    }
}

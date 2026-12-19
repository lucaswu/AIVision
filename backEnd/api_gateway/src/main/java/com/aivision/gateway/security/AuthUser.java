package com.aivision.gateway.security;

import com.aivision.gateway.model.User;

/**
 * 当前请求已认证的用户。角色取自数据库（每个请求都会重新加载），不取自 token。
 */
public final class AuthUser {

    private final String userId;
    private final String username;
    private final User.Role role;

    public AuthUser(String userId, String username, User.Role role) {
        this.userId = userId;
        this.username = username;
        this.role = role;
    }

    public static AuthUser of(User user) {
        return new AuthUser(user.getUserId(), user.getUsername(), user.getRole());
    }

    public String getUserId() { return userId; }
    public String getUsername() { return username; }
    public User.Role getRole() { return role; }

    public boolean isAdmin() {
        return role == User.Role.ADMIN;
    }
}

package com.aivision.gateway.controller;

import com.aivision.gateway.model.*;
import com.aivision.gateway.config.AuthProperties;
import com.aivision.gateway.security.AuthContext;
import com.aivision.gateway.security.AuthUser;
import com.aivision.gateway.security.ForbiddenException;
import com.aivision.gateway.security.SessionTokenService;
import com.aivision.gateway.service.UserService;
import io.swagger.v3.oas.annotations.Operation;
import io.swagger.v3.oas.annotations.tags.Tag;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.data.domain.Page;
import org.springframework.data.domain.PageRequest;
import org.springframework.data.domain.Sort;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseCookie;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import javax.servlet.http.HttpServletRequest;
import javax.validation.Valid;
import java.time.Duration;

@RestController
@RequestMapping("/api/v1/users")
@CrossOrigin(origins = "*")
@Tag(name = "用户管理", description = "用户认证与管理相关接口")
public class UserController {

    @Autowired
    private UserService userService;

    @Autowired
    private SessionTokenService sessionTokenService;

    @Autowired
    private AuthProperties authProperties;

    @PostMapping("/login")
    @Operation(summary = "用户登录")
    public ResponseEntity<ApiResponse<UserLoginResponse>> login(@Valid @RequestBody UserLoginRequest request,
                                                                HttpServletRequest httpRequest) {
        try {
            UserLoginResponse response = userService.login(request);
            return ResponseEntity.ok()
                    .header(HttpHeaders.SET_COOKIE, sessionCookie(response.getToken(), sessionTokenService.ttl(), httpRequest))
                    .body(ApiResponse.success("登录成功", response));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(ApiResponse.error(400, e.getMessage()));
        }
    }

    @PostMapping("/sso-login-jwt")
    @Operation(summary = "SSO JWT单点登录")
    public ResponseEntity<ApiResponse<UserLoginResponse>> ssoJwtLogin(@Valid @RequestBody SsoJwtLoginRequest request,
                                                                      HttpServletRequest httpRequest) {
        try {
            UserLoginResponse response = userService.ssoJwtLogin(request);
            return ResponseEntity.ok()
                    .header(HttpHeaders.SET_COOKIE, sessionCookie(response.getToken(), sessionTokenService.ttl(), httpRequest))
                    .body(ApiResponse.success("SSO登录成功", response));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(ApiResponse.error(400, e.getMessage()));
        }
    }

    @PostMapping("/logout")
    @Operation(summary = "退出登录（清除会话 Cookie）")
    public ResponseEntity<ApiResponse<Void>> logout(HttpServletRequest httpRequest) {
        return ResponseEntity.ok()
                .header(HttpHeaders.SET_COOKIE, sessionCookie("", Duration.ZERO, httpRequest))
                .body(ApiResponse.success("已退出登录", null));
    }

    @PostMapping("/sso/jump")
    @Operation(summary = "跳转到训练平台（签发SSO token）")
    public ResponseEntity<ApiResponse<SsoJumpResponse>> ssoJump(
            @RequestHeader("user-id") String userId,
            @RequestParam(defaultValue = "/projects") String redirect) {
        try {
            SsoJumpResponse response = userService.createTrainingJump(userId, redirect);
            return ResponseEntity.ok(ApiResponse.success("获取跳转地址成功", response));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(ApiResponse.error(400, e.getMessage()));
        }
    }

    @PostMapping
    @Operation(summary = "创建用户")
    public ResponseEntity<ApiResponse<UserResponse>> createUser(@Valid @RequestBody CreateUserRequest request) {
        AuthContext.requireAdmin();
        try {
            UserResponse response = userService.createUser(request);
            return ResponseEntity.ok(ApiResponse.success("创建成功", response));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(ApiResponse.error(400, e.getMessage()));
        }
    }

    @GetMapping
    @Operation(summary = "获取用户列表")
    public ResponseEntity<ApiResponse<Page<UserResponse>>> getUserList(
            @RequestParam(defaultValue = "0") int page,
            @RequestParam(defaultValue = "10") int size) {
        AuthContext.requireAdmin();
        Page<UserResponse> users = userService.getUserList(PageRequest.of(page, size, Sort.by("createdAt").descending()));
        return ResponseEntity.ok(ApiResponse.success("获取成功", users));
    }

    @GetMapping("/{id}")
    @Operation(summary = "获取用户详情")
    public ResponseEntity<ApiResponse<UserResponse>> getUser(@PathVariable String id) {
        AuthUser current = AuthContext.require();
        if (!current.isAdmin() && !current.getUserId().equals(id)) {
            throw new ForbiddenException("只能查看自己的用户信息");
        }
        try {
            UserResponse response = userService.getUserById(id);
            return ResponseEntity.ok(ApiResponse.success("获取成功", response));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(ApiResponse.error(400, e.getMessage()));
        }
    }

    @PutMapping("/{id}")
    @Operation(summary = "更新用户")
    public ResponseEntity<ApiResponse<UserResponse>> updateUser(
            @PathVariable String id,
            @RequestBody UpdateUserRequest request) {
        AuthContext.requireAdmin();
        try {
            UserResponse response = userService.updateUser(id, request);
            return ResponseEntity.ok(ApiResponse.success("更新成功", response));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(ApiResponse.error(400, e.getMessage()));
        }
    }

    @DeleteMapping("/{id}")
    @Operation(summary = "删除用户")
    public ResponseEntity<ApiResponse<Void>> deleteUser(@PathVariable String id) {
        AuthContext.requireAdmin();
        try {
            userService.deleteUser(id);
            return ResponseEntity.ok(ApiResponse.success("删除成功", null));
        } catch (IllegalArgumentException e) {
            return ResponseEntity.badRequest().body(ApiResponse.error(400, e.getMessage()));
        }
    }

    /**
     * HttpOnly 会话 Cookie：只给浏览器里的图片 / DICOM 预览地址（img、fetch GET）使用，
     * 写操作仍必须带 Authorization 请求头（见 AuthFilter）。
     */
    private String sessionCookie(String value, Duration maxAge, HttpServletRequest request) {
        boolean secure = request.isSecure()
                || "https".equalsIgnoreCase(request.getHeader("X-Forwarded-Proto"));
        return ResponseCookie.from(authProperties.getSession().getCookieName(), value)
                .httpOnly(true)
                .secure(secure)
                .sameSite("Strict")
                .path("/api")
                .maxAge(maxAge)
                .build()
                .toString();
    }
}


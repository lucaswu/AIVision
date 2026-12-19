package com.aivision.gateway.security;

import com.aivision.gateway.config.AuthProperties;
import com.aivision.gateway.model.ApiResponse;
import com.aivision.gateway.model.User;
import com.aivision.gateway.repository.UserRepository;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.core.Ordered;
import org.springframework.core.annotation.Order;
import org.springframework.http.MediaType;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import javax.servlet.FilterChain;
import javax.servlet.ServletException;
import javax.servlet.http.Cookie;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletRequestWrapper;
import javax.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Pattern;

/**
 * /api/* 统一身份认证。
 *
 * <ol>
 *   <li>优先读取 {@code Authorization: Bearer <会话token>}；</li>
 *   <li>GET/HEAD 请求也接受 HttpOnly 会话 Cookie（图片、DICOM 预览地址无法自定义请求头）。
 *       写操作只认 Authorization 请求头，Cookie 不能单独发起写操作，以此防 CSRF；</li>
 *   <li>都没有时，只有白名单 IP 调用第三方对接文档中列出的接口，才按 user-id 请求头识别身份。</li>
 * </ol>
 *
 * <p>认证通过后，请求里的 {@code user-id} 请求头和 {@code UserId} 查询参数都会被替换成已认证用户的 ID，
 * 所以各 Controller 原有的 {@code @RequestHeader("user-id")} 读到的一定是真实登录用户，客户端无法冒充他人。
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class AuthFilter extends OncePerRequestFilter {

    private static final Logger logger = LoggerFactory.getLogger(AuthFilter.class);

    static final String USER_ID_HEADER = "user-id";
    static final String USER_ID_PARAM = "UserId";
    private static final String BEARER_PREFIX = "Bearer ";

    /** 不需要登录的接口：METHOD + 空格 + 路径 */
    private static final List<String> PUBLIC_ENDPOINTS = List.of(
            "POST /api/v1/users/login",
            "POST /api/v1/users/sso-login-jwt",
            "POST /api/v1/users/logout"
    );

    /** 第三方报告系统对接接口（report-integration-api.md），白名单 IP 可只凭 user-id 请求头调用 */
    private static final List<Pattern> LEGACY_HEADER_ENDPOINTS = List.of(
            Pattern.compile("^GET /api/v1/tasks/list/?$"),
            Pattern.compile("^POST /api/v1/tasks/submit/?$"),
            Pattern.compile("^GET /api/v1/tasks/[^/]+/status/?$"),
            Pattern.compile("^GET /api/v1/tasks/[^/]+/report-result/?$"),
            Pattern.compile("^POST /api/v1/tasks/report-result/?$"),
            Pattern.compile("^POST /api/v1/files/upload/?$")
    );

    private final SessionTokenService sessionTokenService;
    private final UserRepository userRepository;
    private final AuthProperties authProperties;
    private final ObjectMapper objectMapper = new ObjectMapper();

    public AuthFilter(SessionTokenService sessionTokenService,
                      UserRepository userRepository,
                      AuthProperties authProperties) {
        this.sessionTokenService = sessionTokenService;
        this.userRepository = userRepository;
        this.authProperties = authProperties;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        String path = requestPath(request);
        return !(path.equals("/api") || path.startsWith("/api/"));
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String method = request.getMethod();
        String endpoint = method + " " + requestPath(request);

        if ("OPTIONS".equalsIgnoreCase(method) || isPublic(endpoint)) {
            chain.doFilter(request, response);
            return;
        }

        String authorization = request.getHeader("Authorization");
        boolean hasBearer = authorization != null && authorization.regionMatches(true, 0, BEARER_PREFIX, 0, BEARER_PREFIX.length());

        AuthUser authUser = null;
        if (hasBearer) {
            authUser = loadActiveUser(sessionTokenService.verify(authorization.substring(BEARER_PREFIX.length()).trim()));
            if (authUser == null) {
                writeError(response, HttpServletResponse.SC_UNAUTHORIZED, "登录已过期，请重新登录");
                return;
            }
        } else if (isSafeMethod(method)) {
            authUser = loadActiveUser(sessionTokenService.verify(readCookie(request)));
        }

        if (authUser == null && !hasBearer) {
            authUser = tryLegacyHeader(request, endpoint);
        }

        if (authUser == null) {
            writeError(response, HttpServletResponse.SC_UNAUTHORIZED, "未登录或登录已过期，请重新登录");
            return;
        }

        request.setAttribute(AuthContext.REQUEST_ATTRIBUTE, authUser);
        chain.doFilter(new AuthenticatedRequest(request, authUser.getUserId()), response);
    }

    private AuthUser tryLegacyHeader(HttpServletRequest request, String endpoint) {
        List<String> trustedIps = authProperties.getLegacyHeader().getTrustedIps();
        if (trustedIps == null || trustedIps.isEmpty()) {
            return null;
        }
        if (LEGACY_HEADER_ENDPOINTS.stream().noneMatch(p -> p.matcher(endpoint).matches())) {
            return null;
        }
        String clientIp = clientIp(request, authProperties.getLegacyHeader().getTrustedProxies());
        if (trustedIps.stream().noneMatch(rule -> IpMatcher.matches(rule, clientIp))) {
            return null;
        }
        AuthUser user = loadActiveUser(request.getHeader(USER_ID_HEADER));
        if (user != null) {
            logger.debug("白名单 IP {} 以 user-id={} 调用 {}", clientIp, user.getUserId(), endpoint);
        }
        return user;
    }

    private AuthUser loadActiveUser(String userId) {
        if (userId == null || userId.trim().isEmpty()) {
            return null;
        }
        Optional<User> user = userRepository.findById(userId.trim());
        if (user.isEmpty() || user.get().getStatus() != User.Status.ACTIVE) {
            return null;
        }
        return AuthUser.of(user.get());
    }

    private String readCookie(HttpServletRequest request) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) {
            return null;
        }
        String name = authProperties.getSession().getCookieName();
        for (Cookie cookie : cookies) {
            if (name.equals(cookie.getName())) {
                return cookie.getValue();
            }
        }
        return null;
    }

    /**
     * 来源 IP：直连地址是可信代理（nginx）时取 X-Real-IP（nginx 用 $remote_addr 覆盖，客户端无法伪造），
     * 否则取 TCP 来源地址，绕过 nginx 直连网关端口时伪造的 X-Real-IP 不会被采信。
     */
    static String clientIp(HttpServletRequest request, List<String> trustedProxies) {
        String remote = request.getRemoteAddr();
        String realIp = request.getHeader("X-Real-IP");
        if (realIp != null && !realIp.trim().isEmpty() && trustedProxies != null
                && trustedProxies.stream().anyMatch(rule -> IpMatcher.matches(rule, remote))) {
            return realIp.trim();
        }
        return remote;
    }

    private static boolean isPublic(String endpoint) {
        String normalized = endpoint.endsWith("/") ? endpoint.substring(0, endpoint.length() - 1) : endpoint;
        return PUBLIC_ENDPOINTS.contains(normalized);
    }

    private static boolean isSafeMethod(String method) {
        return "GET".equalsIgnoreCase(method) || "HEAD".equalsIgnoreCase(method);
    }

    /** 容器已解码并规范化的路径（不含 context path），避免 %2F、../ 之类绕过 */
    private static String requestPath(HttpServletRequest request) {
        String servletPath = request.getServletPath();
        String pathInfo = request.getPathInfo();
        String path = (servletPath == null ? "" : servletPath) + (pathInfo == null ? "" : pathInfo);
        return path.isEmpty() ? request.getRequestURI() : path;
    }

    private void writeError(HttpServletResponse response, int status, String message) throws IOException {
        response.setStatus(status);
        response.setContentType(MediaType.APPLICATION_JSON_VALUE);
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.getWriter().write(objectMapper.writeValueAsString(ApiResponse.error(status, message)));
    }

    /** 把 user-id 请求头和 UserId 参数固定为已认证用户 */
    static final class AuthenticatedRequest extends HttpServletRequestWrapper {
        private final String userId;

        AuthenticatedRequest(HttpServletRequest request, String userId) {
            super(request);
            this.userId = userId;
        }

        @Override
        public String getHeader(String name) {
            return USER_ID_HEADER.equalsIgnoreCase(name) ? userId : super.getHeader(name);
        }

        @Override
        public Enumeration<String> getHeaders(String name) {
            return USER_ID_HEADER.equalsIgnoreCase(name)
                    ? Collections.enumeration(List.of(userId))
                    : super.getHeaders(name);
        }

        @Override
        public Enumeration<String> getHeaderNames() {
            List<String> names = new ArrayList<>();
            Enumeration<String> original = super.getHeaderNames();
            while (original != null && original.hasMoreElements()) {
                String name = original.nextElement();
                if (!USER_ID_HEADER.equalsIgnoreCase(name)) {
                    names.add(name);
                }
            }
            names.add(USER_ID_HEADER);
            return Collections.enumeration(names);
        }

        @Override
        public String getParameter(String name) {
            if (USER_ID_PARAM.equals(name)) {
                return userId;
            }
            return super.getParameter(name);
        }

        @Override
        public String[] getParameterValues(String name) {
            if (USER_ID_PARAM.equals(name)) {
                return new String[]{userId};
            }
            return super.getParameterValues(name);
        }

        @Override
        public Map<String, String[]> getParameterMap() {
            Map<String, String[]> copy = new LinkedHashMap<>(super.getParameterMap());
            copy.put(USER_ID_PARAM, new String[]{userId});
            return Collections.unmodifiableMap(copy);
        }
    }
}

package com.aivision.gateway.security;

import com.aivision.gateway.config.AuthProperties;
import com.aivision.gateway.model.User;
import com.aivision.gateway.repository.UserRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import javax.servlet.http.Cookie;
import javax.servlet.http.HttpServletRequest;
import java.util.List;
import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class AuthFilterTest {

    private UserRepository userRepository;
    private AuthProperties authProperties;
    private SessionTokenService sessionTokenService;
    private AuthFilter filter;

    private User inspector;
    private User admin;

    @BeforeEach
    void setUp() {
        userRepository = mock(UserRepository.class);
        authProperties = new AuthProperties();
        sessionTokenService = new SessionTokenService(authProperties);
        sessionTokenService.init();
        filter = new AuthFilter(sessionTokenService, userRepository, authProperties);

        inspector = user("u-inspector", User.Role.INSPECTOR);
        admin = user("u-admin", User.Role.ADMIN);
        when(userRepository.findById(anyString())).thenReturn(Optional.empty());
        when(userRepository.findById("u-inspector")).thenReturn(Optional.of(inspector));
        when(userRepository.findById("u-admin")).thenReturn(Optional.of(admin));
    }

    @Test
    void rejectsRequestWithOnlyUserIdHeader() throws Exception {
        MockHttpServletRequest request = request("GET", "/api/v1/projects/list");
        request.addHeader("user-id", "u-admin");
        MockHttpServletResponse response = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();

        filter.doFilter(request, response, chain);

        assertEquals(401, response.getStatus());
        assertNull(chain.getRequest());
    }

    @Test
    void bearerTokenOverridesForgedUserIdHeaderAndParam() throws Exception {
        MockHttpServletRequest request = request("GET", "/api/v1/files/preview");
        request.addHeader("Authorization", "Bearer " + sessionTokenService.issue(inspector));
        request.addHeader("user-id", "u-admin");
        request.setParameter("UserId", "u-admin");
        MockHttpServletResponse response = new MockHttpServletResponse();
        MockFilterChain chain = new MockFilterChain();

        filter.doFilter(request, response, chain);

        HttpServletRequest passed = (HttpServletRequest) chain.getRequest();
        assertNotNull(passed);
        assertEquals("u-inspector", passed.getHeader("user-id"));
        assertEquals("u-inspector", passed.getParameter("UserId"));
        AuthUser authUser = (AuthUser) passed.getAttribute(AuthContext.REQUEST_ATTRIBUTE);
        assertEquals("u-inspector", authUser.getUserId());
        assertFalse(authUser.isAdmin());
    }

    @Test
    void invalidBearerTokenIsRejected() throws Exception {
        MockHttpServletRequest request = request("GET", "/api/v1/projects/list");
        request.addHeader("Authorization", "Bearer not-a-token");
        MockHttpServletResponse response = new MockHttpServletResponse();

        filter.doFilter(request, response, new MockFilterChain());

        assertEquals(401, response.getStatus());
    }

    @Test
    void disabledUserIsRejectedEvenWithValidToken() throws Exception {
        String token = sessionTokenService.issue(inspector);
        inspector.setStatus(User.Status.DISABLED);
        MockHttpServletRequest request = request("GET", "/api/v1/projects/list");
        request.addHeader("Authorization", "Bearer " + token);
        MockHttpServletResponse response = new MockHttpServletResponse();

        filter.doFilter(request, response, new MockFilterChain());

        assertEquals(401, response.getStatus());
    }

    @Test
    void cookieIsAcceptedForGetButNotForWrites() throws Exception {
        Cookie cookie = new Cookie("AIV_SESSION", sessionTokenService.issue(inspector));

        MockHttpServletRequest get = request("GET", "/api/v1/files/thumbnail");
        get.setCookies(cookie);
        MockFilterChain getChain = new MockFilterChain();
        filter.doFilter(get, new MockHttpServletResponse(), getChain);
        assertNotNull(getChain.getRequest());

        MockHttpServletRequest delete = request("DELETE", "/api/v1/projects/p1");
        delete.setCookies(cookie);
        MockHttpServletResponse deleteResponse = new MockHttpServletResponse();
        MockFilterChain deleteChain = new MockFilterChain();
        filter.doFilter(delete, deleteResponse, deleteChain);
        assertEquals(401, deleteResponse.getStatus());
        assertNull(deleteChain.getRequest());
    }

    @Test
    void loginEndpointsArePublic() throws Exception {
        for (String path : List.of("/api/v1/users/login", "/api/v1/users/sso-login-jwt", "/api/v1/users/logout")) {
            MockFilterChain chain = new MockFilterChain();
            filter.doFilter(request("POST", path), new MockHttpServletResponse(), chain);
            assertNotNull(chain.getRequest(), path);
        }
    }

    @Test
    void nonApiPathsAreNotFiltered() throws Exception {
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(request("GET", "/actuator/health"), new MockHttpServletResponse(), chain);
        assertNotNull(chain.getRequest());
    }

    @Test
    void legacyHeaderWorksOnlyForTrustedIpAndIntegrationEndpoints() throws Exception {
        authProperties.getLegacyHeader().setTrustedIps(List.of("10.0.0.8"));

        // 白名单 IP + 对接接口：放行
        MockHttpServletRequest ok = request("GET", "/api/v1/tasks/t1/report-result");
        ok.setRemoteAddr("172.18.0.5"); // nginx 容器
        ok.addHeader("X-Real-IP", "10.0.0.8");
        ok.addHeader("user-id", "u-inspector");
        MockFilterChain okChain = new MockFilterChain();
        filter.doFilter(ok, new MockHttpServletResponse(), okChain);
        assertNotNull(okChain.getRequest());

        // 白名单 IP + 非对接接口：拒绝
        MockHttpServletRequest notListed = request("DELETE", "/api/v1/projects/p1");
        notListed.addHeader("X-Real-IP", "10.0.0.8");
        notListed.addHeader("user-id", "u-inspector");
        MockHttpServletResponse notListedResponse = new MockHttpServletResponse();
        filter.doFilter(notListed, notListedResponse, new MockFilterChain());
        assertEquals(401, notListedResponse.getStatus());

        // 非白名单 IP：拒绝
        MockHttpServletRequest untrusted = request("GET", "/api/v1/tasks/list");
        untrusted.addHeader("X-Real-IP", "10.0.0.9");
        untrusted.addHeader("user-id", "u-inspector");
        MockHttpServletResponse untrustedResponse = new MockHttpServletResponse();
        filter.doFilter(untrusted, untrustedResponse, new MockFilterChain());
        assertEquals(401, untrustedResponse.getStatus());
    }

    @Test
    void forgedRealIpHeaderIsIgnoredWhenNotFromTrustedProxy() throws Exception {
        authProperties.getLegacyHeader().setTrustedIps(List.of("10.0.0.8"));

        // 绕过 nginx 直连网关：直连地址不是可信代理，X-Real-IP 不被采信
        MockHttpServletRequest forged = request("GET", "/api/v1/tasks/list");
        forged.setRemoteAddr("203.0.113.5");
        forged.addHeader("X-Real-IP", "10.0.0.8");
        forged.addHeader("user-id", "u-admin");
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(forged, response, new MockFilterChain());
        assertEquals(401, response.getStatus());

        // 白名单 IP 直连：按 TCP 来源地址匹配
        MockHttpServletRequest direct = request("GET", "/api/v1/tasks/list");
        direct.setRemoteAddr("10.0.0.8");
        direct.addHeader("user-id", "u-inspector");
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(direct, new MockHttpServletResponse(), chain);
        assertNotNull(chain.getRequest());
    }

    @Test
    void ipMatcherSupportsCidr() {
        assertTrue(IpMatcher.matches("172.16.0.0/12", "172.20.3.4"));
        assertFalse(IpMatcher.matches("172.16.0.0/12", "172.32.0.1"));
        assertTrue(IpMatcher.matches("10.0.0.8", "10.0.0.8"));
        assertFalse(IpMatcher.matches("10.0.0.0/8", "example.com"));
    }

    @Test
    void optionsPreflightPasses() throws Exception {
        MockFilterChain chain = new MockFilterChain();
        filter.doFilter(request("OPTIONS", "/api/v1/projects/list"), new MockHttpServletResponse(), chain);
        assertNotNull(chain.getRequest());
    }

    private static MockHttpServletRequest request(String method, String path) {
        MockHttpServletRequest request = new MockHttpServletRequest(method, path);
        request.setServletPath(path);
        return request;
    }

    private static User user(String id, User.Role role) {
        User user = new User(id, id, "x", role);
        user.setStatus(User.Status.ACTIVE);
        return user;
    }
}

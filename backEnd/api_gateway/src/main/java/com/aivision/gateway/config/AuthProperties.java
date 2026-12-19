package com.aivision.gateway.config;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.stereotype.Component;

import java.util.ArrayList;
import java.util.List;

/**
 * 本系统登录态配置（auth.*）。
 *
 * <p>session：登录成功后由本系统签发的会话 token（HS256 JWT），之后所有 /api 请求都要携带它。
 * <p>legacyHeader：兼容第三方报告系统的服务器对服务器调用，只对白名单 IP 开放、只对接口文档列出的路径生效，
 * 这类请求仍然通过 user-id 请求头说明调用者身份。
 */
@Component
@ConfigurationProperties(prefix = "auth")
public class AuthProperties {

    private Session session = new Session();
    private LegacyHeader legacyHeader = new LegacyHeader();

    public Session getSession() { return session; }
    public void setSession(Session session) { this.session = session; }
    public LegacyHeader getLegacyHeader() { return legacyHeader; }
    public void setLegacyHeader(LegacyHeader legacyHeader) { this.legacyHeader = legacyHeader; }

    public static class Session {
        /** HS256 签名密钥，至少 32 个字符。留空时进程启动随机生成（重启后所有人需重新登录）。 */
        private String secret = "";
        /** 会话有效期（小时） */
        private long ttlHours = 12;
        /** 下发给浏览器的 HttpOnly Cookie 名，供 img/fetch 等无法自定义请求头的图片地址使用 */
        private String cookieName = "AIV_SESSION";

        public String getSecret() { return secret; }
        public void setSecret(String secret) { this.secret = secret; }
        public long getTtlHours() { return ttlHours; }
        public void setTtlHours(long ttlHours) { this.ttlHours = ttlHours; }
        public String getCookieName() { return cookieName; }
        public void setCookieName(String cookieName) { this.cookieName = cookieName; }
    }

    public static class LegacyHeader {
        /** 允许只带 user-id 请求头调用对接接口的来源 IP，留空表示关闭 */
        private List<String> trustedIps = new ArrayList<>();
        /**
         * 可信反向代理（IP 或 IPv4 CIDR）。只有直连地址属于这里时才采信 X-Real-IP，
         * 否则直接用 TCP 来源地址，防止绕过 nginx 直连网关端口时伪造 X-Real-IP。
         */
        private List<String> trustedProxies = new ArrayList<>(List.of("172.16.0.0/12", "127.0.0.1"));

        public List<String> getTrustedIps() { return trustedIps; }
        public void setTrustedIps(List<String> trustedIps) { this.trustedIps = trustedIps; }
        public List<String> getTrustedProxies() { return trustedProxies; }
        public void setTrustedProxies(List<String> trustedProxies) { this.trustedProxies = trustedProxies; }
    }
}

package com.aivision.gateway.security;

import com.aivision.gateway.config.AuthProperties;
import com.aivision.gateway.model.User;
import com.auth0.jwt.JWT;
import com.auth0.jwt.JWTVerifier;
import com.auth0.jwt.algorithms.Algorithm;
import com.auth0.jwt.exceptions.JWTVerificationException;
import com.auth0.jwt.interfaces.DecodedJWT;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.stereotype.Service;

import javax.annotation.PostConstruct;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.Date;
import java.util.UUID;

/**
 * 签发和校验本系统会话 token（HS256 JWT）。
 *
 * <p>和 SSO 入站 JWT（外部系统 RS256 私钥签名）互不相关：外部 JWT 只在 /sso-login-jwt 用一次，
 * 换取这里签发的会话 token。
 */
@Service
public class SessionTokenService {

    private static final Logger logger = LoggerFactory.getLogger(SessionTokenService.class);

    static final String ISSUER = "ai-vision";
    static final String AUDIENCE = "ai-vision-session";
    private static final int MIN_SECRET_LENGTH = 32;

    private final AuthProperties authProperties;
    private Algorithm algorithm;
    private JWTVerifier verifier;

    public SessionTokenService(AuthProperties authProperties) {
        this.authProperties = authProperties;
    }

    @PostConstruct
    public void init() {
        String secret = authProperties.getSession().getSecret();
        if (secret == null || secret.trim().isEmpty()) {
            byte[] random = new byte[48];
            new SecureRandom().nextBytes(random);
            secret = Base64.getEncoder().encodeToString(random);
            logger.warn("未配置 AUTH_SESSION_SECRET，已随机生成会话密钥：服务重启后所有用户需要重新登录");
        } else if (secret.length() < MIN_SECRET_LENGTH) {
            throw new IllegalStateException("AUTH_SESSION_SECRET 长度不能少于 " + MIN_SECRET_LENGTH + " 个字符");
        }
        this.algorithm = Algorithm.HMAC256(secret.getBytes(StandardCharsets.UTF_8));
        this.verifier = JWT.require(algorithm)
                .withIssuer(ISSUER)
                .withAudience(AUDIENCE)
                .acceptLeeway(30)
                .build();
    }

    public String issue(User user) {
        Instant now = Instant.now();
        return JWT.create()
                .withIssuer(ISSUER)
                .withAudience(AUDIENCE)
                .withSubject(user.getUserId())
                .withJWTId(UUID.randomUUID().toString())
                .withIssuedAt(Date.from(now))
                .withExpiresAt(Date.from(now.plus(ttl())))
                .sign(algorithm);
    }

    /**
     * @return token 中的 userId；token 无效或过期时返回 null
     */
    public String verify(String token) {
        if (token == null || token.isEmpty()) {
            return null;
        }
        try {
            DecodedJWT jwt = verifier.verify(token);
            return jwt.getSubject();
        } catch (JWTVerificationException e) {
            return null;
        }
    }

    public Duration ttl() {
        long hours = authProperties.getSession().getTtlHours();
        return Duration.ofHours(hours > 0 ? hours : 12);
    }
}

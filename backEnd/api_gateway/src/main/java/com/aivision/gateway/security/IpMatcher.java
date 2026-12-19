package com.aivision.gateway.security;

import java.net.InetAddress;

/** IP 白名单匹配：支持单个 IP（IPv4/IPv6）和 IPv4 CIDR（如 172.16.0.0/12）。 */
final class IpMatcher {

    private IpMatcher() {}

    static boolean matches(String rule, String ip) {
        if (rule == null || ip == null) {
            return false;
        }
        String r = rule.trim();
        String candidate = ip.trim();
        if (r.isEmpty() || candidate.isEmpty()) {
            return false;
        }
        int slash = r.indexOf('/');
        if (slash < 0) {
            return r.equals(candidate);
        }
        try {
            byte[] network = literalIpv4(r.substring(0, slash));
            byte[] address = literalIpv4(candidate);
            if (network == null || address == null) {
                return false;
            }
            int prefix = Integer.parseInt(r.substring(slash + 1));
            if (prefix < 0 || prefix > 32) {
                return false;
            }
            int mask = prefix == 0 ? 0 : -1 << (32 - prefix);
            return (toInt(network) & mask) == (toInt(address) & mask);
        } catch (NumberFormatException e) {
            return false;
        }
    }

    /** 只解析 IPv4 字面量，不做 DNS 查询 */
    private static byte[] literalIpv4(String value) {
        String v = value.trim();
        if (!v.matches("\\d{1,3}(\\.\\d{1,3}){3}")) {
            return null;
        }
        try {
            byte[] bytes = InetAddress.getByName(v).getAddress();
            return bytes.length == 4 ? bytes : null;
        } catch (Exception e) {
            return null;
        }
    }

    private static int toInt(byte[] b) {
        return ((b[0] & 0xff) << 24) | ((b[1] & 0xff) << 16) | ((b[2] & 0xff) << 8) | (b[3] & 0xff);
    }
}

#!/bin/bash
# 登录鉴权与项目权限端到端测试
# 环境：临时 PostgreSQL（当前建表脚本）+ 新版网关 jar + 假推理服务，端口 15434/18101/19542，与正式服务错开。
# 流程：phase1（全新库）→ 重启网关 → phase2（验证 Admin 密码不被重置、会话跨重启有效）
#      → 把 Admin 还原成初始哈希并带 ADMIN_INITIAL_PASSWORD 重启 → phase3。结束后自动清理容器。
# 依赖：docker、本地镜像 maven:3.9-eclipse-temurin-17 / eclipse-temurin:17-jre-jammy / postgres:14.12-alpine，
#      宿主机 python3 + requests + Pillow + PyJWT[crypto]。
# 可用 E2E_GATEWAY_JAR 指定已打好的网关 jar，跳过打包。
set -u
E="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$E/../.." && pwd)"
WORK="${E2E_WORK_DIR:-/tmp/aivision-auth-e2e}"
JAR="${E2E_GATEWAY_JAR:-$WORK/gw/target/api-gateway-0.0.1-SNAPSHOT.jar}"
PG=aiv-auth-e2e-pg
GW=aiv-auth-e2e-gw
export AUTH_E2E_SESSION_SECRET="auth-e2e-session-secret-0123456789abcdef"
export AUTH_E2E_PG_CONTAINER=$PG
export AUTH_E2E_STATE="$WORK/state.json"
mkdir -p "$WORK/m2" "$WORK/initdb"

cp "$REPO/deploy/sql/init_database.sql" "$WORK/initdb/01_init.sql"

if [ -z "${E2E_GATEWAY_JAR:-}" ]; then
  echo "== 打包网关"
  rsync -a --delete --exclude target "$REPO/backEnd/api_gateway/" "$WORK/gw/"
  [ -f "$WORK/m2/settings.xml" ] || echo '<settings><mirrors><mirror><id>aliyun</id><mirrorOf>*</mirrorOf><url>https://maven.aliyun.com/repository/public</url></mirror></mirrors></settings>' > "$WORK/m2/settings.xml"
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/m2home -v "$WORK/m2:/m2home/.m2" -v "$WORK/gw:/app" -w /app \
    maven:3.9-eclipse-temurin-17 mvn -q -B -s /m2home/.m2/settings.xml -Dmaven.repo.local=/m2home/.m2/repository \
    package -DskipTests > "$WORK/pkg.log" 2>&1 || { echo "打包失败，见 $WORK/pkg.log"; exit 1; }
fi

start_db() {
  docker rm -f $PG >/dev/null 2>&1
  docker run -d --name $PG -p 127.0.0.1:15434:5432 \
    -e POSTGRES_DB=ai_detection -e POSTGRES_USER=aiuser -e POSTGRES_PASSWORD=aipass123 \
    -v "$WORK/initdb:/docker-entrypoint-initdb.d:ro" postgres:14.12-alpine >/dev/null
  for i in $(seq 1 60); do
    docker exec $PG psql -h 127.0.0.1 -U aiuser -d ai_detection -tAc "select 1 from users limit 1" >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "db not ready"; return 1
}

start_fake() {
  pkill -f "fake_inference.py 18101" >/dev/null 2>&1
  nohup python3 "$REPO/e2e/task_resume/fake_inference.py" 18101 > "$WORK/fake.log" 2>&1 &
  for i in $(seq 1 20); do curl -s http://127.0.0.1:18101/health >/dev/null && return 0; sleep 0.3; done
  echo "fake not ready"; return 1
}

# $1: ADMIN_INITIAL_PASSWORD（可为空）
start_gw() {
  docker rm -f $GW >/dev/null 2>&1
  mkdir -p "$WORK/data/files" "$WORK/data/results"
  docker run -d --name $GW --network host -u "$(id -u):$(id -g)" \
    -v "$JAR:/app/app.jar:ro" -v "$WORK/data:/app/data" \
    -e SERVER_PORT=19542 \
    -e SPRING_DATASOURCE_URL=jdbc:postgresql://127.0.0.1:15434/ai_detection \
    -e STORAGE_TYPE=local -e STORAGE_LOCAL_BASE_DIR=/app/data/files -e STORAGE_EXTERNAL_BASE_DIR=/app/data/files \
    -e STORAGE_RESULT_DIR=/app/data/results \
    -e AI_SERVICES_INFERENCE_URL=http://127.0.0.1:18101 -e AI_SERVICES_OCR_INFERENCE_URL=http://127.0.0.1:18101 \
    -e AI_SERVICES_VISION_MIN_FREE_DISK_MB=0 -e AI_SERVICES_VISION_SUBMIT_WAIT_SECONDS=8 \
    -e STORAGE_RESULT_CLEANUP_ENABLED=false \
    -e SSO_JWT_ENABLED=true \
    -e AUTH_SESSION_SECRET="$AUTH_E2E_SESSION_SECRET" \
    -e AUTH_LEGACY_TRUSTED_IPS=10.9.9.9 \
    -e ADMIN_INITIAL_PASSWORD="${1:-}" \
    eclipse-temurin:17-jre-jammy java -Xmx1g -jar /app/app.jar >/dev/null
  for i in $(seq 1 120); do
    curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:19542/actuator/health 2>/dev/null | grep -q 200 && return 0
    sleep 1
  done
  echo "gateway not ready"; docker logs --tail 50 $GW; return 1
}

save_gw_log() { docker logs $GW >> "$WORK/gw.log" 2>&1; }

teardown() {
  pkill -f "fake_inference.py 18101" >/dev/null 2>&1
  docker rm -f $GW $PG >/dev/null 2>&1
  true
}

teardown
rm -rf "$WORK/data" "$WORK/gw.log" "$AUTH_E2E_STATE"
RC=0
start_db && start_fake && start_gw "" || { teardown; exit 1; }

echo "== phase1：全新数据库"
python3 "$E/test_auth_e2e.py" phase1 || RC=1

echo "== phase2：重启网关"
save_gw_log
start_gw "" || { teardown; exit 1; }
python3 "$E/test_auth_e2e.py" phase2 || RC=1

echo "== phase3：Admin 还原为初始哈希，带 ADMIN_INITIAL_PASSWORD 重启"
save_gw_log
docker exec $PG psql -U aiuser -d ai_detection -tAc \
  "update users set password='\$2a\$10\$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy' where username='Admin'" >/dev/null
start_gw "Init#Pass2026" || { teardown; exit 1; }
python3 "$E/test_auth_e2e.py" phase3 || RC=1

save_gw_log
teardown
echo "网关日志: $WORK/gw.log"
exit $RC

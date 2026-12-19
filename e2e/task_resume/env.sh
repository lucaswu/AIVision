#!/bin/bash
# 隔离的端到端测试环境：临时 PostgreSQL + 新版网关 + 假推理服务，端口均与正式服务错开
E="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$E/../.." && pwd)"
# 运行数据（初始化 SQL、上传文件、结果）放在工作目录外，避免污染仓库
WORK="${E2E_WORK_DIR:-/tmp/aivision-task-resume-e2e}"
JAR="${E2E_GATEWAY_JAR:-$WORK/gw/target/api-gateway-0.0.1-SNAPSHOT.jar}"

start_db() {
  docker rm -f aiv-e2e-pg >/dev/null 2>&1
  docker run -d --name aiv-e2e-pg -p 127.0.0.1:15433:5432 \
    -e POSTGRES_DB=ai_detection -e POSTGRES_USER=aiuser -e POSTGRES_PASSWORD=aipass123 \
    -v $WORK/initdb:/docker-entrypoint-initdb.d:ro postgres:14.12-alpine >/dev/null
  for i in $(seq 1 60); do
    # 初始化阶段的临时实例只监听 unix socket，走 TCP 才能确认是初始化完成后的正式实例
    docker exec aiv-e2e-pg psql -h 127.0.0.1 -U aiuser -d ai_detection -tAc "select 1 from users limit 1" >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "db not ready"; return 1
}

start_fake() {
  pkill -f "fake_inference.py 18100" >/dev/null 2>&1
  nohup python3 $E/fake_inference.py 18100 > $WORK/fake.log 2>&1 &
  for i in $(seq 1 20); do curl -s http://127.0.0.1:18100/health >/dev/null && return 0; sleep 0.3; done
  echo "fake not ready"; return 1
}

stop_fake() { pkill -f "fake_inference.py 18100" >/dev/null 2>&1; true; }

start_gw() {
  mkdir -p $WORK/data/files $WORK/data/results
  docker rm -f aiv-e2e-gw >/dev/null 2>&1
  docker run -d --name aiv-e2e-gw --network host -u $(id -u):$(id -g) \
    -v $JAR:/app/app.jar:ro -v $WORK/data:/app/data \
    -e SERVER_PORT=19541 \
    -e ADMIN_INITIAL_PASSWORD=password \
    -e AUTH_SESSION_SECRET=task-resume-e2e-session-secret-0123456789 \
    -e SPRING_DATASOURCE_URL=jdbc:postgresql://127.0.0.1:15433/ai_detection \
    -e STORAGE_TYPE=local -e STORAGE_LOCAL_BASE_DIR=/app/data/files -e STORAGE_EXTERNAL_BASE_DIR=/app/data/files \
    -e STORAGE_RESULT_DIR=/app/data/results \
    -e AI_SERVICES_INFERENCE_URL=http://127.0.0.1:18100 -e AI_SERVICES_OCR_INFERENCE_URL=http://127.0.0.1:18100 \
    -e AI_SERVICES_VISION_BATCH_SIZE=50 -e AI_SERVICES_VISION_MIN_FREE_DISK_MB=0 \
    -e AI_SERVICES_VISION_SUBMIT_WAIT_SECONDS=8 \
    -e STORAGE_RESULT_CLEANUP_ENABLED=false \
    eclipse-temurin:17-jre-jammy java -Xmx1g -jar /app/app.jar >/dev/null
  wait_gw
}

wait_gw() {
  for i in $(seq 1 120); do
    curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:19541/actuator/health 2>/dev/null | grep -q 200 && return 0
    sleep 1
  done
  echo "gateway not ready"; docker logs --tail 50 aiv-e2e-gw; return 1
}

teardown() {
  stop_fake
  docker rm -f aiv-e2e-gw aiv-e2e-pg >/dev/null 2>&1
  true
}

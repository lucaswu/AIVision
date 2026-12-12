#!/bin/bash
# 任务分批执行/继续执行端到端测试
# 环境：临时 PostgreSQL（用改动前的旧表结构初始化，验证升级）+ 新版网关 jar + 可控假推理服务。
# 端口 15433/18100/19541，与正式服务错开；结束后自动清理容器。
# 依赖：docker、本地镜像 maven:3.9-eclipse-temurin-17 / eclipse-temurin:17-jre-jammy / postgres:14.12-alpine，
#      宿主机 python3 + requests + Pillow。
set -u
E="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$E/../.." && pwd)"
WORK="${E2E_WORK_DIR:-/tmp/aivision-task-resume-e2e}"
mkdir -p "$WORK/m2" "$WORK/initdb"

# 用改动前的建表脚本初始化数据库，模拟已有部署升级（可通过 E2E_BASE_REF 指定）
git -C "$REPO" show "${E2E_BASE_REF:-c3e2785}:deploy/sql/init_database.sql" > "$WORK/initdb/01_init.sql"

if [ -z "${E2E_GATEWAY_JAR:-}" ]; then
  echo "== 打包网关"
  rsync -a --delete --exclude target "$REPO/backEnd/api_gateway/" "$WORK/gw/"
  [ -f "$WORK/m2/settings.xml" ] || echo '<settings><mirrors><mirror><id>aliyun</id><mirrorOf>*</mirrorOf><url>https://maven.aliyun.com/repository/public</url></mirror></mirrors></settings>' > "$WORK/m2/settings.xml"
  docker run --rm -u "$(id -u):$(id -g)" -e HOME=/m2home -v "$WORK/m2:/m2home/.m2" -v "$WORK/gw:/app" -w /app \
    maven:3.9-eclipse-temurin-17 mvn -q -B -s /m2home/.m2/settings.xml -Dmaven.repo.local=/m2home/.m2/repository \
    package -DskipTests > "$WORK/pkg.log" 2>&1 || { echo "打包失败，见 $WORK/pkg.log"; exit 1; }
fi

source "$E/env.sh"
teardown
rm -rf "$WORK/data"
start_db && start_gw || { teardown; exit 1; }
echo "== 端到端测试"
python3 "$E/test_resume_e2e.py"; RC=$?
docker logs aiv-e2e-gw > "$WORK/gw.log" 2>&1
teardown
echo "网关日志: $WORK/gw.log"
exit $RC

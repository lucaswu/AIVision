#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# 推理服务起不来时给出可操作的诊断信息，而不是让脚本停在一行 compose 报错上。
# 注意：这里只做检测和提示，不自动打包/签名/激活模型——签名私钥不应该被自动化
# 流程碰，"是否要发布一个模型组合"也必须是人做的决定，不能由 rebuild.sh 替你决定。
diagnose_inference_not_ready() {
  echo
  echo "============================================================"
  echo "ai-detection-inference 没有变成 healthy，服务栈没有完全起来。"
  echo "============================================================"

  local build_flavor
  build_flavor=$(grep -E '^BUILD_FLAVOR=' .env 2>/dev/null | cut -d= -f2)

  if [ "$build_flavor" = "production" ]; then
    local runtime_state
    runtime_state=$(curl -sS --noproxy '*' --max-time 5 "http://127.0.0.1:${AI_PORT}/models" 2>/dev/null \
      | python3 -c "import json,sys; print(json.load(sys.stdin).get('runtime_state',''))" 2>/dev/null)
    if [ "$runtime_state" != "active" ]; then
      echo "生产模式（BUILD_FLAVOR=production）下，推理服务必须先有一个已激活的模型组合才能就绪，"
      echo "而这台机器的 model_store/model_active 卷里目前没有——大概率是全新部署，或者卷被清空了。"
      echo
      echo "需要手动打包签名并激活一次模型（不会自动执行）："
      echo "  1. python3 model/weld/scripts/build_model_bundle.py --help   查看打包/签名用法"
      echo "  2. 装好后调用 /models/install + /models/activate 激活，具体步骤见 docs/release-runbook.md 第 4-5 节"
      echo
    fi
  fi

  echo "也可以先看日志排查其他原因：docker compose logs ai-inference --tail 100"
  echo "============================================================"
}

# api-gateway（uid 999）和 ai-inference（uid 10001）共用 files/results 两个卷，卷根目录必须是 0777。
# 坑：卷为空时，Docker 新建容器会用镜像内同名目录的属主/权限（0755）覆盖卷根目录；而任务跑完
# 会清空 files 卷，--no-deps 滚动更新又不会执行 model-volume-init，之后网关写不进去，所有任务
# 都报“文件存储异常”。放一个占位文件让卷始终非空即可避免。需在 deploy/ 目录下、更新容器之前调用。
protect_shared_volumes() {
  echo "Protecting shared volume permissions..."
  docker compose run --rm --no-deps -T --entrypoint sh model-volume-init \
    -c 'touch /files/.keep /results/.keep && chmod 0777 /files /results'
}

# 以网关自己的身份实际写一次，而不是只看权限位。
verify_shared_volumes() {
  local i
  for i in $(seq 1 15); do
    if docker exec ai-detection-gateway sh -c \
      'for d in /app/data/files /app/data/results; do t="$d/.write-check-$$"; mkdir "$t" && rmdir "$t" || exit 1; done' 2>/dev/null; then
      echo "Shared volumes writable by api-gateway: OK"
      return 0
    fi
    sleep 1
  done
  echo "ERROR: api-gateway 无法写入共享目录 /app/data/files 或 /app/data/results，检测任务会全部失败。"
  echo "请检查 ai-detection-gateway 是否在运行；如果是权限问题，可执行："
  echo "  docker exec -u 0 ai-detection-inference chmod 0777 /app/data/files /app/data/results"
  return 1
}

# 快速探测默认镜像加速源是否可达（避免本机无基础镜像时卡 60s 报 TLS handshake timeout）
mirror_reachable() {
  curl --noproxy '*' -sSI --connect-timeout 4 --max-time 5 "https://docker.m.daocloud.io/v2/" >/dev/null 2>&1
}

# 支持可选服务参数：无参数默认 all；也可传 ./rebuild.sh frontend 或 ./rebuild.sh backend frontend
BUILD_BACKEND=0
BUILD_FRONTEND=0
BUILD_AI=0
BUILD_MODEL_AGENT=0
IS_PARTIAL=0

if [ $# -eq 0 ]; then
  BUILD_BACKEND=1
  BUILD_FRONTEND=1
  BUILD_AI=1
  BUILD_MODEL_AGENT=1
else
  IS_PARTIAL=1
  for arg in "$@"; do
    case "$arg" in
      all)
        BUILD_BACKEND=1
        BUILD_FRONTEND=1
        BUILD_AI=1
        BUILD_MODEL_AGENT=1
        IS_PARTIAL=0
        ;;
      backend|api-gateway|gateway)
        BUILD_BACKEND=1
        ;;
      frontend|web)
        BUILD_FRONTEND=1
        ;;
      ai|ai-inference|inference)
        BUILD_AI=1
        ;;
      model-agent|agent)
        BUILD_MODEL_AGENT=1
        ;;
      -h|--help)
        echo "用法: $0 [all | backend | frontend | ai | model-agent ...]"
        exit 0
        ;;
      *)
        echo "未知参数: $arg（可选: all, backend, frontend, ai, model-agent）"
        exit 1
        ;;
    esac
  done
fi

# 预下载 OCR 模型（如果尚未存在）
# echo "Checking OCR model weights..."
# bash model/weld/scripts/download_ocr_models.sh

if [ "$BUILD_BACKEND" -eq 1 ]; then
  echo "Building backend..."
  docker build --provenance=false --sbom=false -t aivision-backend:latest -f backEnd/api_gateway/Dockerfile .
fi

if [ "$BUILD_FRONTEND" -eq 1 ]; then
  echo "Building frontend..."
  docker build --provenance=false --sbom=false -t aivision-frontend:latest ./frontEnd
fi

if [ "$BUILD_AI" -eq 1 ]; then
  AI_BASE="nvidia/cuda:12.1.1-cudnn8-runtime-ubuntu22.04"
  if [ "$IS_PARTIAL" -eq 0 ] \
     && ! docker image inspect "$AI_BASE" >/dev/null 2>&1 \
     && docker image inspect aivision-ai-inference:latest >/dev/null 2>&1 \
     && ! mirror_reachable; then
    echo "WARNING: 本机未缓存基础镜像 ${AI_BASE} 且镜像源暂不可达，复用现有 aivision-ai-inference:latest 跳过重编。"
  else
    echo "Building AI inference (weld)..."
    # 构建上下文为 model/ 目录，以便同时访问 weld/ 和 OCR/ 子目录
    docker build --provenance=false --sbom=false -t aivision-ai-inference:latest -f model/weld/Dockerfile.ai model/
  fi
fi

if [ "$BUILD_MODEL_AGENT" -eq 1 ]; then
  AGENT_BASE="python:3.10-slim"
  if [ "$IS_PARTIAL" -eq 1 ] \
     && ! docker image inspect "$AGENT_BASE" >/dev/null 2>&1 \
     && docker image inspect python:3.11-slim-bookworm >/dev/null 2>&1; then
    echo "Building model-agent (using local python:3.11-slim-bookworm)..."
    docker build --provenance=false --sbom=false --build-arg BASE_IMAGE=python:3.11-slim-bookworm -t aivision-model-agent:latest -f model/weld/Dockerfile.model-agent model/
  elif [ "$IS_PARTIAL" -eq 0 ] \
     && ! docker image inspect "$AGENT_BASE" >/dev/null 2>&1 \
     && docker image inspect aivision-model-agent:latest >/dev/null 2>&1 \
     && ! mirror_reachable; then
    echo "WARNING: 本机未缓存基础镜像 ${AGENT_BASE} 且镜像源暂不可达，复用现有 aivision-model-agent:latest 跳过重编。"
  else
    echo "Building model-agent..."
    # model-agent 与推理服务分离部署，独占模型库写权限；构建上下文同样是 model/ 目录
    docker build --provenance=false --sbom=false -t aivision-model-agent:latest -f model/weld/Dockerfile.model-agent model/
  fi
fi

AI_PORT="${AI_INFERENCE_PORT:-8100}"

if [ "$IS_PARTIAL" -eq 1 ]; then
  SERVICES=()
  [ "$BUILD_BACKEND" -eq 1 ] && SERVICES+=("api-gateway")
  [ "$BUILD_FRONTEND" -eq 1 ] && SERVICES+=("frontend")
  [ "$BUILD_AI" -eq 1 ] && SERVICES+=("ai-inference")
  [ "$BUILD_MODEL_AGENT" -eq 1 ] && SERVICES+=("model-agent")

  echo "Rolling updating services: ${SERVICES[*]}..."
  cd deploy
  if [ "$BUILD_BACKEND" -eq 1 ] || [ "$BUILD_AI" -eq 1 ]; then
    protect_shared_volumes
  fi
  set +e
  docker compose up -d --no-deps "${SERVICES[@]}"
  UP_STATUS=$?
  set -e
  if [ "$UP_STATUS" -ne 0 ]; then
    echo "滚动更新失败，请检查日志。"
    exit 1
  fi
else
  echo "Restarting services..."

  # 释放推理服务端口（宿主机上可能有裸跑的推理进程）。
  # 注意：这里必须是推理端口而不是 8000 —— 训练平台后端占用宿主机 8000，
  # 误杀它会连带停掉训练平台。
  PORT_PID=$(lsof -ti ":${AI_PORT}" 2>/dev/null || true)
  if [ -n "$PORT_PID" ]; then
    echo "Stopping process on port ${AI_PORT} (PID: $PORT_PID)..."
    kill -9 "$PORT_PID" 2>/dev/null || true
    for i in $(seq 1 10); do
      ss -tlnp | grep -q ":${AI_PORT} " || break
      sleep 1
    done
  fi

  cd deploy
  # 注意: docker compose down 不会删除 named volumes（数据库数据安全）
  # 只有 docker compose down -v 才会删除卷
  docker compose down
  # gateway/frontend 依赖 ai-inference healthy 才会启动；ai-inference 起不来时
  # compose 自己也会返回非零码，这里先不让 set -e 直接掐断脚本，改成走下面的诊断分支。
  set +e
  docker compose up -d
  UP_STATUS=$?
  set -e

  INFERENCE_STATUS=$(docker inspect -f '{{.State.Status}}' ai-detection-inference 2>/dev/null)
  INFERENCE_HEALTH=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' ai-detection-inference 2>/dev/null)

  if [ "$UP_STATUS" -ne 0 ] || [ "$INFERENCE_STATUS" != "running" ] || [ "$INFERENCE_HEALTH" = "unhealthy" ]; then
    diagnose_inference_not_ready
    exit 1
  fi
fi

if [ "$BUILD_BACKEND" -eq 1 ] || [ "$BUILD_AI" -eq 1 ]; then
  verify_shared_volumes
fi

echo "Done!"
echo
echo "Frontend:        http://127.0.0.1:3000"
echo "API Gateway:     http://127.0.0.1:9541"
echo "Swagger:         http://127.0.0.1:9541/swagger-ui.html"
echo "Health check:    http://127.0.0.1:9541/actuator/health"
echo "AI Inference:    http://127.0.0.1:${AI_PORT}"

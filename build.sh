#!/usr/bin/env bash
# ===================================================================
#  SMS Viewer · 镜像构建脚本
#
#  用法:
#    ./build.sh                      # 构建镜像
#    ./build.sh --run                # 构建并启动
#    ./build.sh --run --host         # 用 host 网络启动（连接本机 adb 设备）
# ===================================================================
set -euo pipefail

cd "$(dirname "$0")"

IMAGE_NAME="${IMAGE_NAME:-sms-viewer}"
IMAGE_TAG="${IMAGE_TAG:-latest}"
PORT="${PORT:-3000}"
CONTAINER_NAME="${CONTAINER_NAME:-sms-viewer}"
DATA_DIR="${DATA_DIR:-$(pwd)/data}"
DO_RUN=0
USE_HOST_NET=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --run)       DO_RUN=1; shift ;;
    --host)      USE_HOST_NET=1; shift ;;
    --tag)       IMAGE_TAG="$2"; shift 2 ;;
    --name)      CONTAINER_NAME="$2"; shift 2 ;;
    -h|--help)   sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "未知参数: $1" >&2; exit 1 ;;
  esac
done

echo "==> 构建镜像 ${IMAGE_NAME}:${IMAGE_TAG}"
docker build -t "${IMAGE_NAME}:${IMAGE_TAG}" .

if [[ "$DO_RUN" != "1" ]]; then
  echo "==> 构建完成。用 './build.sh --run' 启动。"
  exit 0
fi

mkdir -p "$DATA_DIR"

echo "==> 停止旧容器（若有）"
docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true

RUN_ARGS=(
  -d
  --name "$CONTAINER_NAME"
  --restart unless-stopped
  -v "${DATA_DIR}:/app/data"
  -p "${PORT}:3000"
)

if [[ "$USE_HOST_NET" == "1" ]]; then
  # host 网络：容器内 adb 可直接连接宿主机上的 adb server / 模拟器
  echo "==> 使用 host 网络"
  RUN_ARGS+=(--network host)
else
  echo "==> 使用 bridge 网络（端口映射 ${PORT}:3000）"
  # 容器内 adb 需要连到宿主机，用 host.docker.internal
  RUN_ARGS+=(--add-host "host.docker.internal:host-gateway")
fi

echo "==> 启动容器"
docker run "${RUN_ARGS[@]}" "${IMAGE_NAME}:${IMAGE_TAG}"

echo ""
echo "==> 启动完成"
echo "    访问地址 : http://127.0.0.1:${PORT}"
echo "    容器名   : ${CONTAINER_NAME}"
echo "    查看日志 : docker logs -f ${CONTAINER_NAME}"
echo "    停止     : docker stop ${CONTAINER_NAME}"

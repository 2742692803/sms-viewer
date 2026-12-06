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

# ---------- 前置检查：Docker 可用性 ----------
if ! command -v docker >/dev/null 2>&1; then
  cat >&2 <<'EOF'
[错误] 未找到 docker 命令。
  请先安装 Docker Engine：
    https://docs.docker.com/engine/install/
EOF
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "[错误] 无法连接 Docker 守护进程。" >&2
  echo "" >&2
  # 常见原因 1：权限不足
  if [ -S /var/run/docker.sock ] && ! docker version --format '{{.Server.Version}}' >/dev/null 2>&1; then
    echo "  原因：当前用户无权访问 Docker socket" >&2
    echo "  socket 权限: $(stat -c '%U:%G (%a)' /var/run/docker.sock 2>/dev/null || echo '未知')" >&2
    echo "  当前用户组: $(id -Gn)" >&2
    echo "" >&2
    echo "  解决办法（择一）：" >&2
    echo "    1) 把当前用户加入 docker 组后重新登录：" >&2
    echo "         sudo usermod -aG docker \$USER && newgrp docker" >&2
    echo "    2) 直接用 sudo 运行本脚本：" >&2
    echo "         sudo ./build.sh --run --host" >&2
    echo "    3) 改用免 Docker 部署（推荐，无需任何权限）：" >&2
    echo "         node server.js" >&2
    echo "         详见 DEPLOY.md 第二节" >&2
  else
    echo "  原因：Docker 守护进程可能未运行，尝试：" >&2
    echo "         sudo systemctl start docker" >&2
  fi
  exit 1
fi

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
# --progress=plain 输出完整构建日志，便于定位失败步骤
if ! docker build --progress=plain -t "${IMAGE_NAME}:${IMAGE_TAG}" . ; then
  echo "" >&2
  echo "==> 构建失败。以上日志中请重点关注：" >&2
  echo "    - [install-adb] 开头的行（adb 安装与自检）" >&2
  echo "    - 'adb 安装诊断' 段落（会列出各路径权限）" >&2
  echo "    - chmod / Operation not permitted 等权限错误" >&2
  exit 1
fi

if [[ "$DO_RUN" != "1" ]]; then
  echo "==> 构建完成。用 './build.sh --run' 启动。"
  exit 0
fi

mkdir -p "$DATA_DIR"
# 容器以 uid 65534 运行，bind mount 的目录需对该 uid 可写
chmod 777 "$DATA_DIR" 2>/dev/null || true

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

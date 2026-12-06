#!/usr/bin/env bash
# ===================================================================
#  SMS Viewer · 容器 adb 问题诊断
#
#  用法: ./diag.sh [容器名]
#  会在容器内检查 adb 的存在性、权限、动态链接与实际执行情况，
#  并与镜像构建产物对照，定位 spawn adb ENOENT 的真正原因。
# ===================================================================
set -uo pipefail

CONTAINER="${1:-sms-viewer}"

if ! command -v docker >/dev/null 2>&1; then
  echo "未找到 docker 命令" >&2; exit 1
fi

if ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
  echo "容器 $CONTAINER 不存在。请确认容器名，或用 './build.sh --name <名字> --run' 指定。" >&2
  exit 1
fi

echo "════════════════════════════════════════════════"
echo " 容器: $CONTAINER"
echo "════════════════════════════════════════════════"

echo ""
echo "【1】容器状态"
docker ps -a --filter "name=^${CONTAINER}$" \
  --format '  状态: {{.Status}}   镜像: {{.Image}}'

echo ""
echo "【2】容器内用户与身份"
docker exec "$CONTAINER" id 2>&1 | sed 's/^/  /' || echo "  (无法执行)"

echo ""
echo "【3】adb 查找"
docker exec "$CONTAINER" sh -c '
  echo "  PATH=$PATH"
  echo "  command -v adb: $(command -v adb 2>/dev/null || echo 未找到)"
  echo ""
  echo "  候选路径检查:"
  for p in /opt/android-platform-tools/bin/adb /usr/local/bin/adb /usr/bin/adb; do
    if [ -e "$p" ]; then
      printf "    %-42s 存在 mode=%s\n" "$p" "$(stat -c %a "$p" 2>/dev/null)"
    else
      printf "    %-42s 不存在\n" "$p"
    fi
  done
' 2>&1

echo ""
echo "【4】/opt/android-platform-tools 目录结构"
docker exec "$CONTAINER" sh -c '
  if [ -d /opt/android-platform-tools ]; then
    ls -la /opt/android-platform-tools 2>&1 | head -12
    echo ""
    echo "  bin/:"
    ls -la /opt/android-platform-tools/bin 2>&1 | head -8
    echo ""
    echo "  lib/:"
    ls -la /opt/android-platform-tools/lib 2>&1 | head -8
  else
    echo "  目录不存在 —— 构建期 install-adb.js 未产出"
  fi
' 2>&1

echo ""
echo "【5】env.sh 内容"
docker exec "$CONTAINER" sh -c '
  if [ -f /opt/android-platform-tools/env.sh ]; then
    cat /opt/android-platform-tools/env.sh
  else
    echo "  env.sh 不存在"
  fi
' 2>&1 | sed 's/^/  /'

echo ""
echo "【6】实际执行 adb version"
docker exec "$CONTAINER" sh -c '
  . /opt/android-platform-tools/env.sh 2>/dev/null || true
  echo "  LD_LIBRARY_PATH=$LD_LIBRARY_PATH"
  echo ""
  adb version 2>&1 | head -5
  echo "  exit=$?"
' 2>&1

echo ""
echo "【7】容器日志（最近 25 行）"
docker logs --tail 25 "$CONTAINER" 2>&1 | sed 's/^/  /'

echo ""
echo "【8】宿主机 adb 对照"
if command -v adb >/dev/null 2>&1; then
  echo "  宿主机 adb: $(command -v adb)"
  adb version 2>&1 | head -2 | sed 's/^/    /'
  echo "  宿主机设备:"
  timeout 10 adb devices 2>&1 | sed 's/^/    /'
fi

echo ""
echo "════════════════════════════════════════════════"
echo " 排查建议"
echo "════════════════════════════════════════════════"
cat <<'EOF'
  · 【6】报 "No such file or directory" 且文件存在
      → 动态链接库缺失，检查 LD_LIBRARY_PATH 是否正确
  · 【6】报 "Permission denied"
      → 目录或文件权限不足，uid 无法进入
  · 【3】adb 未找到 且【4】目录不存在
      → 构建期 install-adb.js 失败，需看构建日志的 [install-adb] 行
  · 【3】adb 未找到 但【4】bin/ 里有 adb
      → PATH 未包含 /opt/android-platform-tools/bin
        （entrypoint 未 source env.sh，或 Dockerfile ENV PATH 被覆盖）

  备选方案：改用宿主机 adb 挂载进容器
    docker run -d --name sms-viewer \
      -v /usr/bin/adb:/usr/local/bin/adb:ro \
      -v /usr/lib/android-sdk:/usr/lib/android-sdk:ro \
      --network host -p 3000:3000 sms-viewer:latest
EOF

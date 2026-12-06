#!/bin/sh
# ===================================================================
#  SMS Viewer · 容器入口脚本
#  等待 adb server 与设备就绪后再启动服务，避免开机时序问题。
# ===================================================================
set -e

# adb 的共享库路径由构建期脚本生成（不同架构 triplet 不同）
if [ -f /opt/android-platform-tools/env.sh ]; then
  . /opt/android-platform-tools/env.sh
fi

echo "[entrypoint] 启动 adb server…"
# 尝试启动本容器的 adb server（host 网络下会连到宿主机已有的 server）
adb start-server >/dev/null 2>&1 || true

WAIT_SECONDS="${ADB_WAIT_SECONDS:-120}"
END=$(( $(date +%s) + WAIT_SECONDS ))
echo "[entrypoint] 等待设备（最多 ${WAIT_SECONDS}s）…"

while [ "$(date +%s)" -lt "$END" ]; do
  # adb devices 输出中含制表符分隔的 device 状态
  if adb devices 2>/dev/null | grep -q "$(printf '\t')device$"; then
    echo "[entrypoint] 设备已就绪，启动服务"
    exec node server.js
  fi
  sleep 3
done

echo "[entrypoint] 等待超时，仍启动服务（可在网页手动连接设备）"
exec node server.js

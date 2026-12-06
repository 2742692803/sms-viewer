#!/system/bin/sh
# ===================================================================
#  SMS Viewer · 开机自启
#  由 KernelSU/Magisk 在 late_start 阶段执行
# ===================================================================
MODDIR=${0%/*}

# 等待系统启动完成（短信 provider 就绪）
while [ "$(getprop sys.boot_completed)" != "1" ]; do
  sleep 2
done
sleep 3

LOG=/data/adb/sms-viewer/boot.log
mkdir -p /data/adb/sms-viewer 2>/dev/null

echo "[$(date '+%Y-%m-%d %H:%M:%S')] 开机启动 SMS Viewer" >> "$LOG" 2>/dev/null

sh "$MODDIR/bin/start.sh" >> "$LOG" 2>&1

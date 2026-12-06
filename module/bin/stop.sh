#!/system/bin/sh
# ===================================================================
#  SMS Viewer · 停止脚本
# ===================================================================
DATA_DIR=/data/adb/sms-viewer
PIDFILE=$DATA_DIR/server.pid

stop_server() {
  if [ -f "$PIDFILE" ]; then
    _old=$(cat "$PIDFILE" 2>/dev/null)
    case "$_old" in
      ''|*[!0-9]*) ;;
      *)
        kill "$_old" 2>/dev/null
        sleep 0.5
        kill -9 "$_old" 2>/dev/null
        ;;
    esac
    rm -f "$PIDFILE"
    echo "[sms-viewer] 已停止"
  else
    echo "[sms-viewer] 未在运行（无 PID 文件）"
  fi
}
stop_server

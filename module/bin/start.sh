#!/system/bin/sh
# ===================================================================
#  SMS Viewer · 服务启动脚本
#  由 service.sh 在开机后调用，也可手动执行。
# ===================================================================
# start.sh 位于模块 bin/ 下，MODDIR 应为模块根目录
_SELFDIR=${0%/*}
case "$_SELFDIR" in
  */bin) MODDIR=${_SELFDIR%/*} ;;
  *)     MODDIR=$_SELFDIR ;;
esac
[ -z "$MODDIR" ] && MODDIR=$_SELFDIR
DATA_DIR=/data/adb/sms-viewer
CONF_FILE=$DATA_DIR/config.conf
PIDFILE=$DATA_DIR/server.pid
LOGFILE=$DATA_DIR/server.log

mkdir -p "$DATA_DIR/sessions" 2>/dev/null
chmod 700 "$DATA_DIR" 2>/dev/null

# 读取配置
PORT=8080
BIND_ALL=1
[ -f "$CONF_FILE" ] && . "$CONF_FILE"
[ -z "$PORT" ] && PORT=8080

# 停止旧实例
stop_server() {
  if [ -f "$PIDFILE" ]; then
    _old=$(cat "$PIDFILE" 2>/dev/null)
    case "$_old" in
      ''|*[!0-9]*) ;;
      *) kill "$_old" 2>/dev/null ;;
    esac
    rm -f "$PIDFILE"
  fi
}

stop_server
sleep 0.3

# 绑定方式：BIND_ALL=1 监听所有网卡，否则仅本机
if [ "$BIND_ALL" = "1" ]; then
  LISTEN_ARG="-p $PORT"
else
  LISTEN_ARG="-s 127.0.0.1 -p $PORT"
fi

# 启动：nc -L 为每个连接 fork 一个 handler
setsid nc -L $LISTEN_ARG sh "$MODDIR/bin/handler.sh" >> "$LOGFILE" 2>&1 < /dev/null &
_NEWPID=$!
echo "$_NEWPID" > "$PIDFILE"
chmod 600 "$PIDFILE" 2>/dev/null

sleep 1.2
if kill -0 "$_NEWPID" 2>/dev/null; then
  # 端口连通性确认：用 ss/netstat 查监听，避免依赖 nc 的参数差异
  _ok=0
  _try=0
  while [ "$_try" -lt 12 ]; do
    if ss -tln 2>/dev/null | grep -q ":$PORT "; then
      _ok=1; break
    fi
    if netstat -tln 2>/dev/null | grep -q ":$PORT "; then
      _ok=1; break
    fi
    _try=$(( _try + 1 ))
    sleep 0.4
  done

  if [ "$_ok" = "1" ]; then
    echo "[sms-viewer] 已启动，PID=$_NEWPID，端口 $PORT（BIND_ALL=$BIND_ALL）"
  else
    echo "[sms-viewer] 进程已起(PID=$_NEWPID)，但未检测到端口 $PORT，请查看 $LOGFILE"
  fi
else
  echo "[sms-viewer] 启动失败，请检查 $LOGFILE"
fi

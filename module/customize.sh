#!/system/bin/sh
# ===================================================================
#  SMS Viewer · KernelSU / Magisk 模块安装脚本
# ===================================================================
SKIPUNZIP=1

ui_print "- 正在安装 SMS Viewer 模块"

# 目标目录
MODPATH_REAL=${MODPATH:-/data/adb/modules/sms_viewer}

ui_print "- 解压模块文件"
unzip -o "$ZIPFILE" -x 'META-INF/*' -d "$MODPATH" >&2

# 设置权限
ui_print "- 设置文件权限"
set_perm_recursive "$MODPATH" 0 0 0755 0644
set_perm "$MODPATH/bin/handler.sh" 0 0 0755
set_perm "$MODPATH/bin/start.sh" 0 0 0755
set_perm "$MODPATH/bin/stop.sh" 0 0 0755
set_perm "$MODPATH/service.sh" 0 0 0755
set_perm "$MODPATH/lib/core.sh" 0 0 0644

# 数据目录
DATA_DIR=/data/adb/sms-viewer
mkdir -p "$DATA_DIR/sessions" 2>/dev/null
chmod 700 "$DATA_DIR" 2>/dev/null
chmod 700 "$DATA_DIR/sessions" 2>/dev/null

# 首次安装生成默认配置
if [ ! -f "$DATA_DIR/config.conf" ]; then
  cat > "$DATA_DIR/config.conf" <<'EOF'
# SMS Viewer 配置
# PORT: 监听端口
PORT=8080
# BIND_ALL: 1=局域网可访问  0=仅本机(127.0.0.1)
BIND_ALL=1
EOF
  chmod 600 "$DATA_DIR/config.conf" 2>/dev/null
  ui_print "- 已生成默认配置：端口 8080，局域网可访问"
fi

ui_print "- 安装完成"
ui_print "- 默认密码 123456，请登录后立即修改"
ui_print "- 访问地址：http://<手机IP>:8080"
ui_print "- 控制脚本：$MODPATH/bin/start.sh / stop.sh"

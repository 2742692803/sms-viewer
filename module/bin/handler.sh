#!/system/bin/sh
# ===================================================================
#  SMS Viewer · HTTP 入口（由 nc -L 针对每个连接调用）
# ===================================================================

_SELFDIR=${0%/*}
case "$_SELFDIR" in
  */bin) MODDIR=${_SELFDIR%/*} ;;
  *)     MODDIR=$_SELFDIR ;;
esac
[ -z "$MODDIR" ] && MODDIR=$_SELFDIR
export MODDIR
. "$MODDIR/lib/core.sh"

mkdir -p "$DATA_DIR/sessions" 2>/dev/null
chmod 700 "$DATA_DIR" 2>/dev/null

load_config
load_auth
init_auth

read_request || exit 0

# ---------------- 静态页面 ----------------
case "$PATH_ONLY" in
  /|/index.html)
    if [ "$METHOD" = "GET" ] || [ "$METHOD" = "HEAD" ]; then
      send_index; exit 0
    fi
    ;;
esac

# ---------------- 未认证状态探测 ----------------
if [ "$PATH_ONLY" = "/api/auth/status" ] && [ "$METHOD" = "GET" ]; then
  if session_valid; then
    reply_json "200 OK" '{"ok":true,"authenticated":true}'
  else
    reply_json "200 OK" '{"ok":true,"authenticated":false}'
  fi
  exit 0
fi

# ---------------- 登录 ----------------
if [ "$PATH_ONLY" = "/api/login" ] && [ "$METHOD" = "POST" ]; then
  _pw=$(json_get "$BODY" "password")
  if [ -z "$_pw" ]; then
    reply_json "400 Bad Request" '{"ok":false,"error":"密码不能为空"}'
    exit 0
  fi

  # 失败计数（按天简单限流，记录在文件）
  _LF="$DATA_DIR/login_fail"
  _now=$(date +%s)
  _cnt=0; _until=0
  if [ -f "$_LF" ]; then
    read _cnt _until < "$_LF" 2>/dev/null
    _cnt=${_cnt:-0}; _until=${_until:-0}
  fi
  if [ "$_until" -gt "$_now" ] 2>/dev/null; then
    _w=$(( (_until - _now) / 1 ))
    reply_json "429 Too Many Requests" "{\"ok\":false,\"error\":\"尝试次数过多，请 ${_w} 秒后再试\"}"
    exit 0
  fi

  if verify_password "$_pw"; then
    rm -f "$_LF"
    _tok=$(new_session)
    hdr "200 OK" "application/json; charset=utf-8"
    printf 'Set-Cookie: sms_session=%s; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200\r\n' "$_tok"
    printf '\r\n{"ok":true}'
    exit 0
  else
    _cnt=$(( _cnt + 1 ))
    if [ "$_cnt" -ge 5 ]; then
      _until=$(( _now + 60 ))
      printf '%s %s\n' 0 "$_until" > "$_LF"
      reply_json "401 Unauthorized" '{"ok":false,"error":"尝试次数过多，已锁定 60 秒"}'
    else
      printf '%s %s\n' "$_cnt" 0 > "$_LF"
      _left=$(( 5 - _cnt ))
      reply_json "401 Unauthorized" "{\"ok\":false,\"error\":\"密码错误，还可尝试 ${_left} 次\"}"
    fi
    exit 0
  fi
fi

# ---------------- 以下接口需登录 ----------------
if ! session_valid; then
  reply_json "401 Unauthorized" '{"ok":false,"error":"未登录或会话已过期"}'
  exit 0
fi

# ---------------- 退出 ----------------
if [ "$PATH_ONLY" = "/api/logout" ] && [ "$METHOD" = "POST" ]; then
  _t=$(get_session_token)
  [ -n "$_t" ] && rm -f "$SESSION_DIR/$_t" 2>/dev/null
  hdr "200 OK" "application/json; charset=utf-8"
  printf 'Set-Cookie: sms_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0\r\n'
  printf '\r\n{"ok":true}'
  exit 0
fi

# ---------------- 修改密码 ----------------
if [ "$PATH_ONLY" = "/api/password" ] && [ "$METHOD" = "POST" ]; then
  _old=$(json_get "$BODY" "oldPassword")
  _new=$(json_get "$BODY" "newPassword")

  if ! verify_password "$_old"; then
    reply_json "400 Bad Request" '{"ok":false,"error":"当前密码不正确"}'
    exit 0
  fi
  if [ "${#_new}" -lt 6 ]; then
    reply_json "400 Bad Request" '{"ok":false,"error":"新密码至少 6 位"}'
    exit 0
  fi
  if [ "$_new" = "$_old" ]; then
    reply_json "400 Bad Request" '{"ok":false,"error":"新密码不能与当前密码相同"}'
    exit 0
  fi

  AUTH_SALT=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
  AUTH_HASH=$(sha256_of "${AUTH_SALT}${_new}")
  AUTH_DEFAULT=0
  save_auth

  # 保留当前会话，注销其它
  _keep=$(get_session_token)
  _tmpd=$(mktemp -d 2>/dev/null || echo "$DATA_DIR/tmp.$$")
  mkdir -p "$_tmpd" 2>/dev/null
  rm -rf "$SESSION_DIR" 2>/dev/null
  mkdir -p "$SESSION_DIR" 2>/dev/null
  if [ -n "$_keep" ]; then
    printf '%s\n' "$(( $(date +%s) + 43200 ))" > "$SESSION_DIR/$_keep" 2>/dev/null
    chmod 600 "$SESSION_DIR/$_keep" 2>/dev/null
  fi
  rm -rf "$_tmpd" 2>/dev/null
  chmod 700 "$SESSION_DIR" 2>/dev/null

  reply_json "200 OK" '{"ok":true}'
  exit 0
fi

# ---------------- 查询短信 ----------------
if [ "$PATH_ONLY" = "/api/sms" ] && [ "$METHOD" = "GET" ]; then
  # 解析查询串
  LIMIT=100; FILTER=all; KEYWORD=""
  _q="$QUERY"
  while [ -n "$_q" ]; do
    _pair=${_q%%&*}
    _k=${_pair%%=*}
    _v=""
    case "$_pair" in *\=*) _v=${_pair#*=} ;; esac
    # URL 解码（仅处理 %XX 与 +）
    _v=$(printf '%b' "$(printf '%s' "$_v" | sed 's/+/ /g; s/%\([0-9A-Fa-f][0-9A-Fa-f]\)/\\x\1/g')")
    case "$_k" in
      limit)   LIMIT="$_v" ;;
      filter)  FILTER="$_v" ;;
      keyword) KEYWORD="$_v" ;;
    esac
    case "$_q" in
      *\&*) _q=${_q#*&} ;;
      *) break ;;
    esac
  done

  case "$LIMIT" in ''|*[!0-9]*) LIMIT=100 ;; esac
  [ "$LIMIT" -lt 1 ] 2>/dev/null && LIMIT=1
  [ "$LIMIT" -gt 2000 ] 2>/dev/null && LIMIT=2000

  WHERE=""
  case "$FILTER" in
    unread) WHERE="read=0" ;;
    inbox)  WHERE="type=1" ;;
  esac

  _raw=$(query_sms "$WHERE")

  # 关键词过滤在 shell 侧做（避免注入设备端 SQL）
  if [ -n "$KEYWORD" ]; then
    _raw=$(printf '%s\n' "$_raw" | grep -F -- "$KEYWORD" 2>/dev/null)
  fi

  _json=$(printf '%s\n' "$_raw" | sms_to_json "$LIMIT")
  [ -z "$_json" ] && _json='[]'

  _cnt=$(printf '%s' "$_json" | awk '{n=gsub(/\{"id"/,"&"); print n}')
  [ -z "$_cnt" ] && _cnt=0

  reply_json "200 OK" "{\"ok\":true,\"count\":${_cnt},\"limit\":${LIMIT},\"device\":\"local\",\"items\":${_json}}"
  exit 0
fi

# ---------------- 设备信息 ----------------
if [ "$PATH_ONLY" = "/api/devices" ] && [ "$METHOD" = "GET" ]; then
  _model=$(getprop ro.product.model 2>/dev/null)
  _rel=$(getprop ro.build.version.release 2>/dev/null)
  _sdk=$(getprop ro.build.version.sdk 2>/dev/null)
  reply_json "200 OK" "{\"ok\":true,\"model\":\"$(json_esc "$_model")\",\"android\":\"$(json_esc "$_rel")\",\"sdk\":\"$(json_esc "$_sdk")\"}"
  exit 0
fi

reply_json "404 Not Found" '{"ok":false,"error":"Not Found"}'
exit 0

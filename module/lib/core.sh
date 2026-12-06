#!/system/bin/sh
# ===================================================================
#  SMS Viewer · 请求处理器
#  由 nc -L 为每个连接 fork 执行一次，标准输入为 HTTP 请求。
#  所有输出直接写入 stdout，由 nc 回传给客户端。
# ===================================================================
LC_ALL=C
export LC_ALL

# MODDIR 由调用方（handler.sh）传入模块根目录；此处仅做兜底
[ -z "$MODDIR" ] && { MODDIR=${0%/*}; MODDIR=${MODDIR%/*}; }
DATA_DIR=/data/adb/sms-viewer
CONF_FILE=$DATA_DIR/config.conf
AUTH_FILE=$DATA_DIR/auth.conf

# ---------- 基础响应工具 ----------
hdr() {
  printf 'HTTP/1.1 %s\r\n' "$1"
  printf 'Content-Type: %s\r\n' "$2"
  printf 'Cache-Control: no-store\r\n'
  printf 'X-Content-Type-Options: nosniff\r\n'
  printf 'Connection: close\r\n'
}

reply_text() {
  hdr "$1" "text/plain; charset=utf-8"
  printf 'Content-Length: %s\r\n\r\n' "$(printf '%s' "$2" | wc -c | tr -d ' ')"
  printf '%s' "$2"
}

reply_json() {
  hdr "$1" "application/json; charset=utf-8"
  printf 'Content-Length: %s\r\n\r\n' "$(printf '%s' "$2" | wc -c | tr -d ' ')"
  printf '%s' "$2"
}

reply_html() {
  hdr "$1" "text/html; charset=utf-8"
  printf '\r\n'
  cat "$2"
}

json_esc() {
  # 将参数转为 JSON 字符串内安全形式
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' \
    -e 's/\t/\\t/g' -e 's/\r/\\r/g' | awk 'BEGIN{ORS=""}{if(NR>1)printf "\\n"; print}'
}

# ---------- 读取请求 ----------
read_request() {
  read -r REQ_LINE || return 1
  REQ_LINE=$(printf '%s' "$REQ_LINE" | tr -d '\r')
  [ -z "$REQ_LINE" ] && return 1

  METHOD=${REQ_LINE%% *}
  _rest=${REQ_LINE#* }
  FULLPATH=${_rest%% *}
  PATH_ONLY=${FULLPATH%%\?*}
  QUERY=""
  case "$FULLPATH" in
    *\?*) QUERY=${FULLPATH#*\?} ;;
  esac

  CONTENT_LENGTH=0
  COOKIE=""
  while read -r line; do
    line=$(printf '%s' "$line" | tr -d '\r')
    [ -z "$line" ] && break
    case "$line" in
      [Cc]ontent-[Ll]ength:*) CONTENT_LENGTH=$(printf '%s' "${line#*:}" | tr -d ' ') ;;
      [Cc]ookie:*)            COOKIE=$(printf '%s' "${line#*:}" | tr -d ' ') ;;
    esac
  done

  BODY=""
  if [ "$METHOD" = "POST" ] && [ "${CONTENT_LENGTH:-0}" -gt 0 ] 2>/dev/null; then
    BODY=$(dd bs=1 count="$CONTENT_LENGTH" 2>/dev/null)
  fi
  return 0
}

# ---------- 配置 ----------
load_config() {
  PORT=8080
  BIND_ALL=1
  [ -f "$CONF_FILE" ] && . "$CONF_FILE"
  [ -z "$PORT" ] && PORT=8080
}

# ---------- 认证 ----------
sha256_of() {
  printf '%s' "$1" | sha256sum | awk '{print $1}'
}

load_auth() {
  AUTH_SALT=""
  AUTH_HASH=""
  AUTH_DEFAULT="0"
  if [ -f "$AUTH_FILE" ]; then
    . "$AUTH_FILE"
  fi
}

save_auth() {
  umask 077
  {
    printf 'AUTH_SALT=%s\n' "$AUTH_SALT"
    printf 'AUTH_HASH=%s\n' "$AUTH_HASH"
    printf 'AUTH_DEFAULT=%s\n' "$AUTH_DEFAULT"
  } > "$AUTH_FILE"
  chmod 600 "$AUTH_FILE" 2>/dev/null
}

init_auth() {
  if [ ! -f "$AUTH_FILE" ]; then
    AUTH_SALT=$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')
    AUTH_HASH=$(sha256_of "${AUTH_SALT}123456")
    AUTH_DEFAULT=1
    save_auth
  fi
}

verify_password() {
  [ -z "$AUTH_SALT" ] && return 1
  _h=$(sha256_of "$AUTH_SALT$1")
  [ "$_h" = "$AUTH_HASH" ]
}

# 会话：token -> 过期时间戳（epoch 秒）
SESSION_DIR=$DATA_DIR/sessions

new_session() {
  _tok=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
  mkdir -p "$SESSION_DIR" 2>/dev/null
  _exp=$(( $(date +%s) + 43200 ))
  printf '%s\n' "$_exp" > "$SESSION_DIR/$_tok" 2>/dev/null
  chmod 600 "$SESSION_DIR/$_tok" 2>/dev/null
  echo "$_tok"
}

get_session_token() {
  _c="$COOKIE"
  while [ -n "$_c" ]; do
    _item=${_c%%;*}
    case "$_item" in
      *sms_session=*) printf '%s' "${_item#*sms_session=}" | tr -d ' ' ; return 0 ;;
    esac
    case "$_c" in
      *\;*) _c=${_c#*;} ;;
      *) break ;;
    esac
  done
  return 1
}

session_valid() {
  _t=$(get_session_token) || return 1
  [ -z "$_t" ] && return 1
  _f="$SESSION_DIR/$_t"
  [ -f "$_f" ] || return 1
  _exp=$(cat "$_f" 2>/dev/null)
  [ -z "$_exp" ] && return 1
  [ "$_exp" -lt "$(date +%s)" ] 2>/dev/null && { rm -f "$_f"; return 1; }
  return 0
}

drop_all_sessions() {
  rm -rf "$SESSION_DIR" 2>/dev/null
  mkdir -p "$SESSION_DIR" 2>/dev/null
}

# ---------- JSON 解析（取单个字符串/数字字段）----------
json_get() {
  # $1=json $2=key
  printf '%s' "$1" | awk -v key="$2" '
  BEGIN{ s=tolower(key); n=length(s); pat="\"" s "\"[ \t]*:[ \t]*\"" }
  {
    line=$0
    while (match(line, /"[A-Za-z_]+"[ \t]*:[ \t]*"/)) {
      k=substr(line,RSTART+1); sub(/".*/,"",k)
      line=substr(line, RSTART+RLENGTH)
      # 截取到下一个未转义引号
      out=""; i=1; ln=length(line)
      while (i<=ln) {
        c=substr(line,i,1)
        if (c=="\\") { out=out substr(line,i,2); i+=2; continue }
        if (c=="\"") { line=substr(line,i+1); break }
        out=out c; i++
      }
      if (tolower(k)==s) { print out; exit }
    }
  }'
}

# ---------- 短信查询 ----------
query_sms() {
  # $1=where 子句（可为空）
  if [ -n "$1" ]; then
    content query --uri content://sms \
      --projection _id:address:body:date:read:type \
      --where "$1" 2>/dev/null
  else
    content query --uri content://sms \
      --projection _id:address:body:date:read:type 2>/dev/null
  fi
}

sms_to_json() {
  # stdin: content query 原始行  $1=limit
  awk -v lim="$1" '
  function esc(s,   o,i,c,n) {
    o=""; n=length(s)
    for (i=1;i<=n;i++) {
      c=substr(s,i,1)
      if (c=="\\") o=o "\\\\"
      else if (c=="\"") o=o "\\\""
      else if (c=="\t") o=o "\\t"
      else o=o c
    }
    return o
  }
  BEGIN{ first=1; cnt=0; printf "[" }
  /^Row:/ {
    if (cnt>=lim) next
    ID="";AD="";BD="";DT="";RD="";TP=""
    L=$0
    sub(/^Row: *[0-9]+ +/,"",L)
    while (L != "") {
      if (!match(L, /(^|, *)[A-Za-z_]+=/)) break
      key=substr(L, RSTART, RLENGTH)
      gsub(/^, */,"",key); sub(/=$/,"",key)
      L=substr(L, RSTART+RLENGTH)
      if (match(L, /, *[A-Za-z_]+=/)) {
        val=substr(L,1,RSTART-1)
        L=substr(L,RSTART); sub(/^, */,"",L)
      } else { val=L; L="" }
      if (key=="_id") ID=val
      else if (key=="address") AD=val
      else if (key=="body") BD=val
      else if (key=="date") DT=val
      else if (key=="read") RD=val
      else if (key=="type") TP=val
    }
    if (!first) printf ","
    first=0
    printf "{\"id\":\"%s\",\"address\":\"%s\",\"body\":\"%s\",\"date\":\"%s\",\"read\":\"%s\",\"type\":\"%s\"}", esc(ID),esc(AD),esc(BD),esc(DT),RD,TP
    cnt++
  }
  END{ printf "]" }
  '
}

# ---------- 页面 ----------
send_index() {
  if [ -f "$MODDIR/web/index.html" ]; then
    reply_html "200 OK" "$MODDIR/web/index.html"
  else
    reply_text "500 Internal Server Error" "页面文件缺失"
  fi
}

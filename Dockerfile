# ===================================================================
#  SMS Viewer · Docker 镜像
#
#  两处关键设计，都是为兼容 DroidSpaces 等 uid 映射受限的环境：
#
#  1) 不使用 apt 安装 adb
#     DroidSpaces 中容器 root 映射到宿主 nobody(65534)，而
#     /var/lib/apt/lists/partial 为 nobody:nogroup 700，
#     apt 既无法创建 partial 也无法获取 lists/lock：
#       E: List directory /var/lib/apt/lists/partial is missing.
#     改为构建期直接从 Debian 仓库取 .deb 并解包（scripts/install-adb.js），
#     只依赖 Node 与 tar。
#
#  2) 不在构建期创建用户
#     useradd 需要写 /etc/passwd 并锁 /etc/.pwd.lock（nobody:nogroup 600），
#     在同样的映射下报：
#       useradd: cannot lock /etc/passwd; try again later.
#     改为直接使用 Debian 基础镜像自带的 nobody 用户（uid 65534），
#     与 DroidSpaces 的映射目标一致，反而最契合。
#
#  时区不装 tzdata —— Node 的 Intl 自带完整时区数据库。
# ===================================================================
FROM node:20-bookworm-slim

LABEL org.opencontainers.image.title="SMS Viewer" \
      org.opencontainers.image.description="Android 短信查看网页服务（局域网/多设备）" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

# ---------- adb 安装（不依赖 apt）----------
#
# 套件必须与基础镜像的 glibc 版本匹配：
#   Debian 13 (trixie) 的 adb 依赖 glibc ≥ 2.38
#   Debian 12 (bookworm) 的 adb 依赖 glibc ≥ 2.34
# node:20-bookworm-slim 的 glibc 为 2.36 → 用 bookworm
# 两者不匹配时，动态链接器因缺少符号会让 spawn('adb') 报 ENOENT。
#
# 下面的写法让镜像自行判断：glibc ≥ 2.38 用 trixie，否则用 bookworm。
COPY scripts/install-adb.js /tmp/install-adb.js
RUN set -eux; \
    GLIBC_MINOR="$(getconf GNU_LIBC_VERSION 2>/dev/null | sed 's/.*\.\([0-9]*\)$/\1/' || echo 0)"; \
    if [ "${GLIBC_MINOR:-0}" -ge 38 ]; then SUITE=trixie; else SUITE=bookworm; fi; \
    echo "glibc minor=${GLIBC_MINOR}, 使用 Debian 套件 ${SUITE}"; \
    node /tmp/install-adb.js \
      --arch "$(dpkg --print-architecture)" \
      --suite "$SUITE" \
      --dest /opt/android-platform-tools; \
    rm -f /tmp/install-adb.js; \
    chmod -R a+rX /opt/android-platform-tools || true
# 上一层的自检若失败，这里保留产物并再次打印诊断，便于排查
RUN set -eux; \
    if [ ! -x /opt/android-platform-tools/bin/adb ]; then \
      echo "=== adb 安装诊断 ==="; \
      ls -la /opt/android-platform-tools 2>/dev/null || echo "  /opt/android-platform-tools 不存在"; \
      ls -la /opt/android-platform-tools/bin 2>/dev/null || echo "  bin 目录不存在"; \
      find /opt/android-platform-tools -maxdepth 3 2>/dev/null | head -40; \
      exit 1; \
    fi; \
    echo "adb 就位: $(ls -l /opt/android-platform-tools/bin/adb)"

# ---------- 时区（Node Intl 内置，无需 tzdata）----------
ENV TZ=Asia/Shanghai

# ---------- 项目代码 ----------
# 权限依赖宿主机源文件：COPY 会保留源文件的权限位。
#   server.js / index.html   需 644（可读）
#   docker-entrypoint.sh     需 755（需可执行）
#   scripts/install-adb.js   需可读
# 这些在宿主机仓库中已设好权限，因此这里不再 chmod ——
# DroidSpaces 下对 COPY 进来的文件执行 chmod 会报
# "Operation not permitted"（文件属主与映射 uid 不匹配）。
COPY server.js index.html docker-entrypoint.sh ./
COPY scripts/install-adb.js scripts/install-adb.js

# ---------- 数据目录 ----------
# 使用基础镜像自带的 nobody 用户，不执行 useradd（避免 /etc 写入失败）。
# 直接用数字 uid:gid，Docker 无需查 /etc/passwd，也不受 nologin shell 影响。
# uid 65534 正是 DroidSpaces 的 uid 映射目标，天然契合。
# chmod 只作用于本层新建的目录（属主即执行进程 uid，可正常修改）。
RUN mkdir -p /app/data \
    && chmod 777 /app/data
USER 65534:65534

ENV PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    ADB_WAIT_SECONDS=120 \
    HOME=/tmp \
    PATH="/opt/android-platform-tools/bin:${PATH}"

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/auth/status',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "server.js"]

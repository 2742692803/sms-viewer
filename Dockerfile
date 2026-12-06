# ===================================================================
#  SMS Viewer · Docker 镜像
#
#  关键设计：不使用 apt 安装 adb。
#
#  原因：部分宿主环境（Android/Termux、只读根文件系统、嵌套容器）
#  会让 apt 无法写入 /var/lib/apt/lists/partial，构建直接失败：
#    E: List directory /var/lib/apt/lists/partial is missing.
#
#  替代方案：构建期用 Node 脚本直接从 Debian 仓库取 .deb 并解包，
#  得到架构原生的 adb 及其全部 .so 依赖。只需 Node 与 tar，
#  不碰 apt，也不依赖 unzip / python3 / dpkg。
#
#  时区同样不装 tzdata —— Node 的 Intl 自带完整时区数据库。
# ===================================================================
FROM node:20-bookworm-slim

LABEL org.opencontainers.image.title="SMS Viewer" \
      org.opencontainers.image.description="Android 短信查看网页服务（局域网/多设备）" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

# ---------- adb 安装（不依赖 apt）----------
COPY scripts/install-adb.js /tmp/install-adb.js
RUN set -eux; \
    node /tmp/install-adb.js \
      --arch "$(dpkg --print-architecture)" \
      --dest /opt/android-platform-tools; \
    rm -f /tmp/install-adb.js

# PATH 由 entrypoint 从 env.sh 加载（LD_LIBRARY_PATH 依架构而定）
ENV PATH="/opt/android-platform-tools/bin:${PATH}"

# ---------- 时区（Node Intl 内置，无需 tzdata）----------
ENV TZ=Asia/Shanghai

# ---------- 项目代码 ----------
COPY server.js index.html docker-entrypoint.sh ./

# ---------- 运行用户 ----------
RUN useradd -m -u 1000 smsviewer \
    && mkdir -p /app/data \
    && chown -R smsviewer:smsviewer /app \
    && chmod 755 /app/docker-entrypoint.sh
USER smsviewer

ENV PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/app/data \
    ADB_WAIT_SECONDS=120

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/auth/status',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "server.js"]

# ===================================================================
#  SMS Viewer · Docker 镜像
#  基于 Node.js 官方 slim 镜像，包含 adb 与项目源码。
# ===================================================================
FROM node:20-bookworm-slim

LABEL org.opencontainers.image.title="SMS Viewer" \
      org.opencontainers.image.description="Android 短信查看网页服务（局域网/多设备）" \
      org.opencontainers.image.licenses="MIT"

# adb + 证书信任
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        adb \
        ca-certificates \
        tzdata \
    && rm -rf /var/lib/apt/lists/*

# 时区（可选，按需修改）
ENV TZ=Asia/Shanghai

# 项目代码（仅运行时必需文件，其余由 .dockerignore 排除）
WORKDIR /app
COPY server.js index.html docker-entrypoint.sh ./

# 运行用户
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

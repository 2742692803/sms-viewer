# 开机自启动

分两层，**两层都要配才算完整**：

| 层级 | 负责什么 | 缺失后果 |
|------|---------|---------|
| ① 宿主机 Docker 守护进程 | 让 Docker 本身开机就绪 | 容器无法随开机启动 |
| ② 容器重启策略 | 让容器在 Docker 就绪后自动拉起 | Docker 起了但容器没起 |

---

## 一、当前配置情况

### ① 宿主机 Docker（已就绪）

```bash
systemctl is-enabled docker     # enabled  ✅
systemctl is-enabled docker.socket # enabled  ✅
```

Docker 守护进程已经配置为开机自启，无需额外操作。

### ② 容器重启策略（已就绪）

`docker-compose.yml` 与 `build.sh` 都设了：

```yaml
restart: unless-stopped
```

---

## 二、`unless-stopped` 的含义与陷阱

这是 Docker 提供的三种策略里最常用的一个：

| 策略 | Docker 启动时 | Docker 守护进程崩溃重启后 | 手动 stop 后 |
|------|--------------|------------------------|------------|
| `no` | 不启动 | 不启动 | 不启动 |
| `always` | **启动** | 启动 | **仍会启动** ❌ |
| `unless-stopped` | **启动** | 启动 | **保持停止** ✅ |

### 陷阱：手动 `docker stop` 后，`always` 会自己复活

```bash
docker stop sms-viewer
docker ps -a          # 显示 Exited
# 等 docker 守护进程重启后……
docker ps             # always 策略下，容器又活了
```

`unless-stopped` 会记住「这是用户主动停的」，重启后不复活。这正是我们需要的。

### 另一个陷阱：容器启动时 Docker 还没 ready

容器启动瞬间如果 adb server 还没起来、设备还没连上，服务会启动失败或查询报错。

**两种解法**（见下文「开机时序问题」）。

---

## 三、开机时序问题（重要）

自启链条上有三个环节，任何一个慢一点都会导致「容器起来了但查不到设备」：

```
系统启动
  └→ docker.service 启动
       └→ 容器被拉起（restart: unless-stopped）
            └→ 容器内 adb 连接设备
                 └→ 设备必须已就绪（adb tcpip 5555 或 USB 已授权）
```

### 问题 1：宿主机 adb server 不是系统服务

这台机器上**没有 `adb.service` 单元**：

```bash
systemctl is-enabled adb     # not-found
ss -tln | grep 5037          # 5037 未监听（平时不常驻）
```

adb server 是**按需启动**的：第一次执行 `adb devices` 才会拉起，用完还可能退出。

**影响**：host 网络模式下，容器内的 adb 客户端连 `127.0.0.1:5037` 时，如果宿主机 adb server 恰好不在，会连接失败。

**解决**：给宿主机加一个常驻的 adb 服务。

```bash
# /etc/systemd/system/adb.service
[Unit]
Description=ADB Server
After=network.target

[Service]
Type=forking
ExecStart=/usr/bin/adb start-server
ExecStop=/usr/bin/adb kill-server
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now adb
```

### 问题 2：模拟器/设备没就绪

模拟器开机自启需要单独配置（各家工具不同）。真机 USB 则需要开机后手动授权。

**解决**：在宿主机加一个等待脚本，确保设备在线后再放行容器。

```bash
# /usr/local/bin/wait-for-device.sh
#!/bin/bash
for i in $(seq 1 60); do
  if adb devices | grep -q "	device$"; then
    echo "设备已就绪"
    exit 0
  fi
  sleep 5
done
echo "等待设备超时"
exit 1
```

---

## 四、完整自启配置（推荐）

### 步骤 1：宿主机 adb 常驻

```bash
sudo tee /etc/systemd/system/adb.service > /dev/null <<'EOF'
[Unit]
Description=ADB Server
After=network.target

[Service]
Type=forking
ExecStart=/usr/bin/adb start-server
ExecStop=/usr/bin/adb kill-server
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now adb
```

### 步骤 2：容器加健康检查 + 自动等待设备

`docker-compose.yml` 里给容器加 `depends_on` 不够（那是 compose 层面的），更可靠的是**在容器启动脚本里等待设备**。

改用 entrypoint 方案：

```yaml
services:
  sms-viewer:
    build: .
    restart: unless-stopped
    network_mode: host
    environment:
      - DATA_DIR=/app/data
      - ADB_WAIT_SECONDS=180
    volumes:
      - ./data:/app/data
    entrypoint: ["/usr/local/bin/entrypoint.sh"]
```

```sh
# docker-entrypoint.sh（放进镜像）
#!/bin/sh
# 等待 adb server 与设备就绪
echo "[entrypoint] 等待 adb server..."
for i in $(seq 1 30); do
  adb start-server >/dev/null 2>&1 && break
  sleep 1
done

WAIT=${ADB_WAIT_SECONDS:-60}
echo "[entrypoint] 等待设备（最多 ${WAIT}s）..."
END=$(( $(date +%s) + WAIT ))
while [ "$(date +%s)" -lt "$END" ]; do
  if adb devices | grep -q "	device$"; then
    echo "[entrypoint] 设备就绪，启动服务"
    exec node server.js
  fi
  sleep 3
done

echo "[entrypoint] 未等到设备，仍启动服务（可在网页手动连接）"
exec node server.js
```

这样即使开机时设备还没连上，服务也会起来，用户可以在网页上手动点「连接」。

### 步骤 3：确认 Compose 也能自启

用 systemd 托管 compose 栈最省心：

```ini
# /etc/systemd/system/sms-viewer.service
[Unit]
Description=SMS Viewer (docker compose)
Requires=docker.service
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemainAfterExit=yes
WorkingDirectory=/opt/sms-viewer
ExecStart=/usr/bin/docker compose up -d --remove-orphans
ExecStop=/usr/bin/docker compose down
TimeoutStartSec=0

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now sms-viewer
```

---

## 五、验证自启是否成功

```bash
# 1. 重启宿主机（或模拟）
sudo reboot

# 2. 开机后检查
docker ps | grep sms-viewer
#    期望：Up X minutes

# 3. 检查容器内 adb
docker exec sms-viewer adb devices
#    期望：设备状态为 device

# 4. 检查服务
curl -s http://127.0.0.1:3000/api/auth/status
#    期望：{"ok":true,"authenticated":false}
```

第 3 步是**最关键的一步**——它直接反映容器能否看到设备。

---

## 六、总结

| 事项 | 状态 | 动作 |
|------|------|------|
| Docker 守护进程自启 | ✅ 已 enabled | 无 |
| 容器重启策略 | ✅ unless-stopped | 无 |
| 宿主机 adb 常驻 | ❌ 无服务单元 | 需新建 `adb.service` |
| 设备就绪时序 | ❌ 未处理 | 需 entrypoint 等待 |
| Compose 栈托管 | ❌ 未配 | 需 systemd unit |

**只做前两项，容器能起来；但设备大概率连不上。** 后三项才是真正让「开机就能用」的关键。

---

## 七、常见问题

**容器起来了但设备列表是空的**

```bash
docker exec sms-viewer adb devices          # 容器内看不到
adb devices                                  # 宿主机能看到？
```

宿主机能看到、容器看不到 → 网络模式问题，检查是否用了 `--network host`，或改用 TCP 直连（网页里填 IP:端口）。

**容器反复重启**

```bash
docker logs --tail 50 sms-viewer
```

通常是 adb 不可用导致服务启动即退出。

**手动 stop 后又自己起来了**

检查重启策略：

```bash
docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' sms-viewer
```

应该是 `unless-stopped`。若是 `always`，改掉：

```bash
docker update --restart unless-stopped sms-viewer
```

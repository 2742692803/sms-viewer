# 部署指南

SMS Viewer 有三种部署方式，按推荐度排列：

| 方式 | 适合 | 难度 | 特点 |
|------|------|------|------|
| **A. Docker Compose** | 长期运行、开机自启 | 低 | 推荐，隔离干净，数据持久化 |
| **B. 裸机 systemd** | 不喜欢 Docker | 低 | 直接跑 Node，资源更省 |
| **C. 临时运行** | 快速试用 | 最低 | 前台跑，Ctrl+C 停 |

---

## 零、先决条件

### 必需

- **Node.js 16+**（推荐 20/22）
- **adb**（Android SDK Platform Tools）

```bash
node --version          # 应输出 v16 以上
adb version             # 应输出 Android Debug Bridge version 1.0.41+
```

### 让 adb 能看到设备

```bash
adb devices
```

期望输出（状态必须是 `device`，不能是 `offline` / `unauthorized`）：

```
List of devices attached
emulator-5554	device
```

---

## 一、方式 A：Docker Compose（推荐）

### 1. 获取代码

```bash
cd /opt
git clone <你的仓库地址> sms-viewer
cd sms-viewer
```

或者直接上传目录。用 zip 下载的话**不要包含这些文件**：

```
.auth.json      # 密码凭证
.devices.json   # 设备清单
```

### 2. 构建并启动

```bash
./build.sh --run --host
```

或手动：

```bash
docker compose up -d --build
```

> `--host` 用 host 网络，容器内 adb 才能直连宿主机的 adb server 与模拟器。
> 详见 [DOCKER.md](DOCKER.md)。

### 3. 验证

```bash
docker ps | grep sms-viewer                    # 容器在跑
docker exec sms-viewer adb devices             # 容器能看到设备吗
curl -s http://127.0.0.1:3000/api/auth/status  # 服务响应
```

期望：

```json
{"ok":true,"authenticated":false}
```

### 4. 访问

浏览器打开 **http://127.0.0.1:3000**

局域网其他设备：`http://<服务器IP>:3000`

### 5. 首次登录

默认密码 **`123456`**，登录后点右上角「🔑 密码」修改。

> 服务端**不会提示**你是否仍在用默认密码（这是有意设计，避免被定向试探）。

### 6. 开机自启

```bash
docker compose up -d          # 已带 restart: unless-stopped
```

要真正做到「开机就能用」，还需处理设备就绪时序，详见 [AUTOSTART.md](AUTOSTART.md)。

---

## 二、方式 B：裸机 + systemd

适合不想装 Docker，或者在 1Panel 这类面板里直接管理。

### 1. 放代码

```bash
sudo mkdir -p /opt/sms-viewer
sudo cp server.js index.html /opt/sms-viewer/
sudo chown -R $USER:$USER /opt/sms-viewer
```

### 2. 创建服务单元

```bash
sudo tee /etc/systemd/system/sms-viewer.service > /dev/null <<'EOF'
[Unit]
Description=SMS Viewer
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/sms-viewer
ExecStart=/usr/bin/node /opt/sms-viewer/server.js
Restart=always
RestartSec=3
Environment=PORT=3000
Environment=HOST=0.0.0.0
Environment=DATA_DIR=/opt/sms-viewer

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now sms-viewer
```

### 3. 验证

```bash
systemctl status sms-viewer
curl -s http://127.0.0.1:3000/api/auth/status
```

### 4. 常用命令

```bash
systemctl restart sms-viewer   # 重启
systemctl stop sms-viewer      # 停止
journalctl -u sms-viewer -f    # 实时日志
```

> 开机自启已由 `systemctl enable` 配置。
> 若要开机就能用，宿主机 adb server 也需常驻，见 [AUTOSTART.md](AUTOSTART.md)。

---

## 三、方式 C：临时运行

```bash
cd sms-viewer
node server.js
```

前台运行，`Ctrl+C` 停止。适合快速验证功能。

---

## 四、连接设备（三种方式）

### 方式 1：USB / 本地模拟器

```bash
adb devices        # 确认状态是 device
```

网页的设备列表会自动显示它，点「使用」即可。

### 方式 2：TCP 远程设备（推荐，手机不用连电脑）

**手机端**（需与服务器同一局域网）：

```bash
adb tcpip 5555
```

**网页端**：在「连接设备」页填

```
IP:   192.168.1.50     ← 手机 IP
端口: 5555             ← 留空也是 5555
```

### 方式 3：模拟器的 TCP 端口

很多模拟器默认就监听 5555，直接填 `127.0.0.1:5555`（或 `host.docker.internal`）即可。

---

## 五、在 1Panel / 宝塔等面板中部署

这类面板本质上就是「跑一个进程 + 反向代理」。

### 1Panel（进程守护）

1. **主机 → 进程守护 → 添加进程**
   - 名称：`sms-viewer`
   - 启动命令：`node /opt/sms-viewer/server.js`
   - 运行目录：`/opt/sms-viewer`
   - 运行用户：`root` 或你的用户

2. **网站 → 反向代理**
   - 目标 URL：`http://127.0.0.1:3000`
   - 缓存：**关闭**（短信要实时）

3. **建议加的安全层**（面板里较难做，建议直接编辑 Nginx conf）：

```nginx
# IP 白名单
allow 192.168.0.0/16;
deny all;

# Basic Auth
auth_basic "SMS Viewer";
auth_basic_user_file /etc/nginx/.htpasswd-sms;
```

### 宝塔（Node 项目 / Supervisor）

- Node 项目管理器 → 添加 Node 项目
- 项目目录 `/opt/sms-viewer`，启动文件 `server.js`，Node 版本 20+
- 或用 Supervisor 管理 `node /opt/sms-viewer/server.js`

---

## 六、配置项

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址。`127.0.0.1` = 仅本机 |
| `DATA_DIR` | 项目目录 | 凭证与设备清单存放位置 |
| `ADB_DEVICE` | 空 | 预置设备，格式 `IP:端口` |
| `ADB_WAIT_SECONDS` | `120` | Docker 内等待设备就绪的秒数 |

示例：

```bash
PORT=8080 HOST=127.0.0.1 node server.js
ADB_DEVICE=192.168.1.50:5555 node server.js
```

---

## 七、数据与备份

需要备份的只有两个文件：

| 文件 | 内容 |
|---|---|
| `.auth.json` | 密码盐与 scrypt 哈希 |
| `.devices.json` | 已保存的设备 IP 清单 |

```bash
tar czf smsviewer-backup.tgz .auth.json .devices.json
```

两者都在 `.gitignore` 里，不会随仓库分发。

**`.auth.json` 里的密码哈希无法反推明文**——忘了密码就删掉它，下次启动会回到 `123456`。

---

## 八、常见问题

### `permission denied while trying to connect to the docker API at unix:///var/run/docker.sock`

当前用户无权访问 Docker socket。这是最常见的 Docker 使用问题。

**诊断**：

```bash
ls -l /var/run/docker.sock        # 属主属组与权限
id                               # 你的组列表
getent group docker              # docker 组是否存在
```

**标准 Docker 的正常状态**应该是：

```
srw-rw---- 1 root docker  /var/run/docker.sock
```

如果显示成 `nobody:nogroup`，说明 socket 属组被改过（或由容器环境挂载而来）。

**解决办法（择一）**：

```bash
# ① 把用户加入 docker 组（推荐，需重新登录生效）
sudo usermod -aG docker $USER
newgrp docker          # 或注销后重新登录
./build.sh --run --host

# ② 直接用 sudo
sudo ./build.sh --run --host

# ③ 改用 sudo chmod 放开权限（安全性较低，不推荐）
sudo chmod 666 /var/run/docker.sock
```

> ⚠️ 加入 `docker` 组等同于授予 root 等价权限（可挂载宿主机任意路径）。
> 仅在可信机器上这样做。

**④ 不想折腾 Docker？直接裸机跑**（零权限要求）：

```bash
node server.js
```

本项目零依赖，不需要 Docker 也能完整运行。参见 [DEPLOY.md 第二节](#二方式-b裸机--systemd)。

### 打开页面提示「查询失败：adb 未找到」

```bash
which adb          # 容器方式：docker exec sms-viewer which adb
adb devices        # 确认有设备
```

### 设备显示 offline

```bash
adb kill-server && adb start-server
adb devices
```

若是真机，需要在手机上重新确认调试授权弹窗。

### 端口被占用

```bash
ss -tlnp | grep 3000
PORT=3001 node server.js
```

### 容器内看不到设备

```bash
docker exec sms-viewer adb devices
```

能看到 → 检查网页连接时填的 IP/端口；看不到 → 改用 `--network host`，见 [DOCKER.md](DOCKER.md)。

### 局域网访问不了

```bash
# 检查防火墙
sudo ufw status
sudo ufw allow 3000/tcp

# 检查监听地址（不应是 127.0.0.1）
ss -tln | grep 3000
```

### 忘记密码

```bash
rm .auth.json && systemctl restart sms-viewer   # 回到 123456
```

---

## 九、安全清单

部署完请逐项确认：

- [ ] 已把默认密码 `123456` 改掉
- [ ] 确认 `HOST` 是否需要对整个局域网开放
- [ ] 若暴露公网：**务必**在前面加 HTTPS + Basic Auth + IP 白名单
- [ ] `.auth.json` 权限为 `600`
- [ ] 未把 `.auth.json` / `.devices.json` 提交到公开仓库
- [ ] 记得这个工具能读全部短信，包括验证码

---

## 十、快速命令速查

```bash
# Docker
./build.sh --run --host          # 构建并启动
docker logs -f sms-viewer        # 看日志
docker restart sms-viewer        # 重启
docker stop sms-viewer           # 停止

# systemd
systemctl status sms-viewer
systemctl restart sms-viewer
journalctl -u sms-viewer -f

# 手动
node server.js
```

---

## 十一、相关文档

- [DOCKER.md](DOCKER.md) — 容器内 adb 连接设备的三种方案
- [AUTOSTART.md](AUTOSTART.md) — 开机自启动完整配置
- [README.md](README.md) — 功能与接口说明

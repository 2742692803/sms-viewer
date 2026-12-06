# SMS Viewer · 短信查看器

一个本地/局域网使用的 Android 短信查看工具。通过 `adb shell content query` 读取设备短信，无需 root，浏览器页面实时展示。支持多设备管理与远程设备（TCP）连接。

## 特点

- **三步流程**：密码登录 → 连接/选择设备 → 查看短信
- **多设备管理**：USB/模拟器与 TCP 远程设备共存，按会话独立切换
- **远程连接**：输入 IP 与端口即可连接手机，端口留空默认 `5555`
- **无需 root**：直接调用 Android `content://sms` 内容提供者
- **局域网可用**：默认监听 `0.0.0.0`
- **密码保护**：默认密码登录，登录后可修改；5 次失败锁定 60 秒
- **零依赖**：仅使用 Node.js 内置模块，无需 `npm install`

## 环境要求

- Node.js 16+
- `adb`（Android SDK Platform Tools）
- 目标设备已开启调试并授权

## 快速开始

```bash
node server.js
```

然后浏览器打开 `http://127.0.0.1:3000`，按页面三步走：

1. **输入密码**（首次为 `123456`）
2. **连接设备**：填写设备 IP 与端口，或从已发现/已保存的列表里选一个
3. **查看短信**

### 手机端准备（远程连接）

```bash
# 手机与电脑同一局域网，先开启 TCP 调试
adb tcpip 5555

# 之后在网页里填手机 IP，端口留空即可（默认 5555）
```

> 部分手机重启后需重新执行 `adb tcpip 5555`。
> 若连接提示「未授权」，请在手机上确认调试授权弹窗。

## 配置项

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址。设为 `127.0.0.1` 则仅本机可访问 |
| `DATA_DIR` | 项目目录 | 凭证与设备清单存放位置，容器化时指向挂载卷 |
| `ADB_DEVICE` | 空 | 预置一个 TCP 设备，格式 `IP:端口` |

示例：

```bash
PORT=8080 HOST=127.0.0.1 node server.js
ADB_DEVICE=192.168.1.50:5555 node server.js
```

## Docker 部署

```bash
./build.sh --run --host      # 构建并启动（host 网络，adb 可直连设备）
```

或使用 Compose：

```bash
docker compose up -d --build
```

镜像基于 `node:20-bookworm-slim`，内置 `adb`，无需额外依赖。

**容器内 adb 连接设备的三种方案**（host 网络 / bridge + IP / 挂载 USB）详见 [DOCKER.md](DOCKER.md)。

### 开机自启动

容器已配置 `restart: unless-stopped`，Docker 守护进程默认开机自启。

但要真正做到「开机就能用」，还需处理设备就绪时序——宿主机 adb server 通常不是常驻服务，模拟器/真机也可能晚于容器启动。
完整方案（宿主机 adb 服务单元、entrypoint 等待设备、systemd 托管 Compose）见 [AUTOSTART.md](AUTOSTART.md)。

## 多设备管理

- **本地设备**（USB / 模拟器）：由 `adb devices` 自动发现，只读展示
- **TCP 设备**：由你在页面添加，保存在 `.devices.json`，重启后自动重连

每个登录会话独立记录「当前选中设备」，多人同时使用互不干扰。

设备操作：

| 操作 | 说明 |
|------|------|
| 使用 | 切换当前会话的设备 |
| 移除 | 仅 TCP 设备可移除，同时断开 adb 连接 |

## 接口

除 `/api/auth/status` 和 `/api/login` 外，所有接口都需要有效会话（Cookie）。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/auth/status` | 探测当前是否已登录 |
| POST | `/api/login` | 登录，body: `{"password": "..."}` |
| POST | `/api/logout` | 退出登录 |
| POST | `/api/password` | 改密码，body: `{"oldPassword":"...","newPassword":"..."}` |
| GET | `/api/devices` | 设备列表（含在线状态与当前选中项） |
| POST | `/api/devices` | 添加/连接 TCP 设备，body: `{"host":"1.2.3.4","port":"5555"}` |
| POST | `/api/devices/select` | 选中设备，body: `{"serial":"..."}` |
| DELETE | `/api/devices` | 移除 TCP 设备，body: `{"serial":"..."}` |
| POST | `/api/devices/rename` | 重命名自定义设备，body: `{"serial":"...","alias":"..."}` |
| GET | `/api/device/info` | 当前设备的型号信息 |
| GET | `/api/sms` | 查询短信，支持 `limit` / `filter` / `keyword` |

`/api/sms` 参数：

- `limit`：返回条数，1–2000，默认 100
- `filter`：`all` / `inbox` / `unread`
- `keyword`：在发件人和正文中做包含匹配

## 安全说明

本项目按「可信局域网内自用」设计：

1. **明文传输**：默认 HTTP，无 TLS。公共网络下请把 `HOST` 设为 `127.0.0.1`
2. **默认密码**：初次为 `123456`，服务端不会提示是否仍为默认，请立即修改
3. **无 IP 限制**：任何能访问端口的人都可进入登录页，建议配合防火墙收窄网段
4. **会话有效期**：12 小时；改密码会使其它设备登录失效
5. **输入校验**：设备 IP 与端口做严格格式校验，拒绝 shell 元字符，避免命令注入

### 敏感文件

| 文件 | 内容 | 是否入库 |
|------|------|----------|
| `.auth.json` | 密码盐与 scrypt 哈希 | 否（已忽略） |
| `.devices.json` | 已保存的设备 IP 清单 | 否（已忽略） |

两者均以 `0600` 权限写入，分发项目时不会带走你的密码和设备地址。

## 目录结构

```
sms-viewer/
├── server.js      # 后端：认证、设备管理、adb 查询
├── index.html     # 前端：登录 / 连接设备 / 短信列表
├── Dockerfile     # 镜像构建
├── docker-compose.yml
├── build.sh       # 构建与启动脚本
├── docker-entrypoint.sh  # 容器入口：等待设备就绪
├── DOCKER.md      # 容器化与 adb 连接详解
├── AUTOSTART.md   # 开机自启动完整方案
├── .gitignore
└── README.md
```

## 已知限制

- 依赖 `adb`，设备掉线时查询会报错（有 25 秒超时保护）
- 短信按设备默认顺序返回（通常时间倒序），未做服务端排序
- 关键词过滤在 Node 侧完成，全量数据先读入内存
- 本地设备（USB/模拟器）不支持重命名，仅 TCP 设备可命名

## 许可

仅供个人学习与自用。

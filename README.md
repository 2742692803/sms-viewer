# SMS Viewer · 短信查看器

一个本地/局域网使用的 Android 短信查看工具。通过 `adb shell content query` 读取设备短信，无需 root，浏览器页面实时展示。

## 特点

- **无需 root**：直接调用 Android `content://sms` 内容提供者
- **局域网可用**：默认监听 `0.0.0.0`，同网段设备可直接访问
- **密码保护**：默认密码登录，登录后可在页面内修改
- **零依赖**：仅使用 Node.js 内置模块，无需 `npm install`
- **隐私优先**：认证凭证本地存储，不向任何外部服务发送数据

## 环境要求

- Node.js 16+
- `adb`（Android SDK Platform Tools），且能正常识别目标设备
- 目标设备已开启 USB 调试并授权

## 快速开始

```bash
# 1. 确认设备在线（状态必须是 device，不能是 offline/unauthorized）
adb devices

# 2. 启动服务
node server.js

# 3. 浏览器访问
#    本机：     http://127.0.0.1:3000
#    局域网：   http://<本机IP>:3000
```

首次启动会自动生成 `.auth.json`（含密码哈希），**默认密码为 `123456`**，请登录后立即修改。

## 配置项

通过环境变量调整：

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址。设为 `127.0.0.1` 则仅本机可访问 |
| `ADB_DEVICE` | 空（默认设备） | 指定设备序列号，如 `emulator-5554` |

示例：

```bash
PORT=8080 HOST=127.0.0.1 ADB_DEVICE=emulator-5554 node server.js
```

## 接口

除 `/api/auth/status` 和 `/api/login` 外，所有接口都需要有效会话（Cookie）。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/auth/status` | 探测当前是否已登录 |
| POST | `/api/login` | 登录，body: `{"password": "..."}` |
| POST | `/api/logout` | 退出登录 |
| POST | `/api/password` | 修改密码，body: `{"oldPassword": "...", "newPassword": "..."}` |
| GET | `/api/sms` | 查询短信，支持 `limit` / `filter` / `keyword` |
| GET | `/api/devices` | 列出 adb 设备 |

`/api/sms` 参数说明：

- `limit`：返回条数，1–2000，默认 100
- `filter`：`all`（全部） / `inbox`（仅收件箱） / `unread`（仅未读）
- `keyword`：在发件人和正文中做包含匹配

## 安全说明

本项目按"可信局域网内自用"设计，请务必了解以下限制：

1. **明文传输**：默认 HTTP，无 TLS。同一网络内可被嗅探，切勿在公共 WiFi 下暴露。
2. **默认密码**：初次启动为 `123456`。服务端不会主动暴露当前是否为默认密码，但弱密码仍可能被撞库，请立即修改。
3. **无 IP 限制**：任何能访问该端口的人都可进入登录页。建议配合防火墙收窄来源网段：

   ```bash
   sudo ufw allow from 192.168.1.0/24 to any port 3000
   ```

4. **会话有效期**：12 小时。修改密码会使其它设备上的登录立即失效。
5. **登录限流**：同一 IP 连续 5 次失败后锁定 60 秒。

### 凭证存储

`.auth.json` 保存 scrypt 加盐哈希（非明文），文件权限 `0600`，已在 `.gitignore` 中排除。请勿手动提交或分享该文件。

## 目录结构

```
sms-viewer/
├── server.js      # 后端：adb 查询、认证、会话管理
├── index.html     # 前端：登录页 / 短信列表 / 改密弹窗
├── .gitignore     # 排除凭证与依赖
└── README.md
```

## 已知限制

- 依赖 `adb` 与设备保持连接，设备掉线时查询会报错（有 25 秒超时保护）
- 短信按设备默认顺序返回（通常是时间倒序），未做服务端排序
- 关键词过滤在 Node 侧完成，全量数据会先读入内存

## 许可

仅供个人学习与自用。

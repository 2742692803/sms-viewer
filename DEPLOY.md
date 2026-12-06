# 部署指南

SMS Viewer 零依赖，无需 `npm install`，直接用 Node 运行即可。

---

## 先选版本

| 版本 | 适合 | 下载 |
|------|------|------|
| **PC 版**（本仓库） | 电脑上跑，用 adb 连手机 | `git clone` 本仓库 |
| **安卓模块版** | 手机上跑，需 root，**不需要电脑** | [**Releases 发布页面**](https://github.com/2742692803/sms-viewer/releases) |

### 安卓模块版安装步骤

1. 在 [Releases 页面](https://github.com/2742692803/sms-viewer/releases) 下载 `sms-viewer-v1.0.0.zip`
2. KernelSU / Magisk 管理器 →「模块」→「从本地安装」→ 选择该 zip
3. 重启手机

重启后服务自动启动，浏览器访问 `http://<手机IP>:8080`，默认密码 `123456`。

核对校验和：

```
sha256: 9a1b6e647fc1916951d95a7c5538d42ef537cefca10fa081210f9e93f8f44739
```

> 下面是 **PC 版**的部署说明。

---

## 零、先决条件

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

若显示 `unauthorized`，说明模拟器/手机上的调试授权弹窗未确认，
或 adb key 已失效，可尝试：

```bash
adb kill-server && adb start-server
adb devices
```

---

## 一、运行

### 方式 A：前台运行（适合试用）

```bash
cd sms-viewer
node server.js
```

看到启动横幅后，浏览器访问 **http://127.0.0.1:3000**。
按 `Ctrl+C` 停止。

### 方式 B：后台运行

```bash
cd sms-viewer
nohup node server.js > server.log 2>&1 &
```

停止：

```bash
pkill -f "node server.js"
```

查看日志：

```bash
tail -f server.log
```

### 指定端口与监听地址

```bash
PORT=8080 node server.js              # 换端口
HOST=127.0.0.1 node server.js         # 仅本机可访问
ADB_DEVICE=192.168.1.50:5555 node server.js   # 预置一个设备
```

---

## 二、连接设备（三种方式）

### 方式 1：USB / 本地模拟器

```bash
adb devices        # 确认状态是 device
```

网页的设备列表会自动显示它，点「使用」即可。

### 方式 2：TCP 远程设备（手机不用连电脑）

**手机端**（需与运行服务的主机同一局域网）：

```bash
adb tcpip 5555
```

**网页端**：在「连接设备」页填

```
IP:   192.168.1.50     ← 手机 IP
端口: 5555             ← 留空也是 5555
```

### 方式 3：模拟器的 TCP 端口

很多模拟器默认就监听 5555，直接填 `127.0.0.1:5555` 即可。

---

## 三、在 1Panel / 宝塔等面板中部署

这类面板本质上就是「跑一个进程 + 反向代理」。

### 1Panel（进程守护）

1. **主机 → 进程守护 → 添加进程**
   - 名称：`sms-viewer`
   - 启动命令：`node /opt/sms-viewer/server.js`
   - 运行目录：`/opt/sms-viewer`
   - 运行用户：你的普通用户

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

## 四、配置项

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址。`127.0.0.1` = 仅本机 |
| `DATA_DIR` | 项目目录 | 凭证与设备清单存放位置 |
| `ADB_DEVICE` | 空 | 预置设备，格式 `IP:端口` |

示例：

```bash
PORT=8080 HOST=127.0.0.1 node server.js
ADB_DEVICE=192.168.1.50:5555 node server.js
```

---

## 五、数据与备份

需要备份的只有两个文件：

| 文件 | 内容 |
|------|------|
| `.auth.json` | 密码盐与 scrypt 哈希 |
| `.devices.json` | 已保存的设备 IP 清单 |

```bash
tar czf smsviewer-backup.tgz .auth.json .devices.json
```

两者都在 `.gitignore` 里，不会随仓库分发。

**`.auth.json` 里的密码哈希无法反推明文**——忘了密码就删掉它，下次启动会回到 `123456`。

---

## 六、常见问题

### 打开页面提示「查询失败：adb 未找到」

```bash
which adb          # adb 是否在 PATH 中
adb devices        # 确认有设备
```

若 adb 不在 PATH，可用 `ADB_PATH` 指定绝对路径：

```bash
ADB_PATH=/usr/lib/android-sdk/platform-tools/adb node server.js
```

### 设备显示 offline 或 unauthorized

```bash
adb kill-server && adb start-server
adb devices
```

真机需在设备上重新确认调试授权弹窗。

### 设备列表为空，但 adb devices 有设备

服务启动时缓存了 adb 的连接。重启服务即可刷新：

```bash
pkill -f "node server.js"; node server.js
```

### 端口被占用

```bash
ss -tlnp | grep 3000
PORT=3001 node server.js
```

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
rm .auth.json && pkill -f "node server.js" && node server.js   # 回到 123456
```

---

## 七、安全清单

部署完请逐项确认：

- [ ] 已把默认密码 `123456` 改掉
- [ ] 确认 `HOST` 是否需要对整个局域网开放
- [ ] 若暴露公网：**务必**在前面加 HTTPS + Basic Auth + IP 白名单
- [ ] `.auth.json` 权限为 `600`
- [ ] 未把 `.auth.json` / `.devices.json` 提交到公开仓库
- [ ] 记得这个工具能读全部短信，包括验证码

---

## 八、快速命令速查

```bash
# 启动 / 停止
node server.js
pkill -f "node server.js"
tail -f server.log

# 设备
adb devices
adb tcpip 5555
adb kill-server && adb start-server
```

---

## 九、相关文档

- [README.md](README.md) — 功能与接口说明

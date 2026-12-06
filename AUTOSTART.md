# 开机自启动

以 systemd 托管服务，配合宿主机 adb 常驻，做到开机即用。

> 本文针对**裸机部署**（`node server.js`）。容器化方案已移除。

---

## 一、需要处理的两件事

服务本身只要 `systemctl enable` 就能开机自启，但「开机就能查到短信」还差一步：

```
系统启动
  └→ sms-viewer.service 启动
       └→ Node 调用 adb 连接设备
            └→ 设备必须已就绪（adb tcpip 5555 或 USB 已授权）
```

**问题**：宿主机上的 adb server 默认**不是常驻服务**，需要手动处理。

---

## 二、检查现状

```bash
# adb server 是否常驻
systemctl is-enabled adb      # 通常输出 not-found
ss -tln | grep 5037           # 平时不监听（按需启动）

# adb 能否看到设备
adb devices                   # 期望状态是 device
```

---

## 三、让宿主机 adb 常驻

adb server 是「第一次执行 adb 命令时才拉起」的按需服务。开机自启场景下，
容器/服务启动时可能正好没有 adb server 在跑。

新建一个 systemd 单元：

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

# 验证
systemctl is-enabled adb      # enabled
systemctl is-active adb       # active
ss -tln | grep 5037           # 5037 LISTEN
```

---

## 四、配置 SMS Viewer 服务

```bash
sudo mkdir -p /opt/sms-viewer
sudo cp server.js index.html /opt/sms-viewer/
sudo chown -R $USER:$USER /opt/sms-viewer
```

创建服务单元：

```bash
sudo tee /etc/systemd/system/sms-viewer.service > /dev/null <<'EOF'
[Unit]
Description=SMS Viewer
After=network.target adb.service
Wants=adb.service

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

> `After=adb.service` + `Wants=adb.service` 保证 adb server 先起来。

---

## 五、等待设备就绪

模拟器与真机通常都**晚于**服务启动。两种处理方式：

### 方式 1：给设备端加开机脚本

真机若已 root（Magisk/KernelSU），加一个开机执行 `adb tcpip 5555` 的脚本，
这样 TCP 调试在开机后就绪。

### 方式 2：页面手动连接

服务起来后，设备可能还没连上。此时在网页「连接设备」页手动填 IP + 端口即可，
连接记录会保存在 `.devices.json`，之后开机自启时服务会自动重连已保存的设备。

---

## 六、验证

```bash
# 重启
sudo reboot

# 开机后依次检查
systemctl status sms-viewer      # active (running)
systemctl is-active adb          # active
adb devices                      # 设备状态 device
curl -s http://127.0.0.1:3000/api/auth/status
# 期望 {"ok":true,"authenticated":false}
```

再打开网页确认能查到短信。

---

## 七、常用命令

```bash
systemctl status sms-viewer        # 状态
systemctl restart sms-viewer       # 重启
systemctl stop sms-viewer          # 停止
systemctl start sms-viewer         # 启动
journalctl -u sms-viewer -f        # 实时日志
journalctl -u sms-viewer --since today   # 今天的日志
```

---

## 八、常见问题

**容器/服务启动了但查不到设备**

```bash
adb devices                      # adb 能看到吗？
systemctl status adb             # adb server 在跑吗？
journalctl -u sms-viewer -n 20   # 服务日志里有报错吗
```

**设备显示 offline**

```bash
adb kill-server && adb start-server
adb devices
```

真机需要重新确认调试授权弹窗。

**adb 提示 no permissions**

跑 adb 的用户与设备授权时用的用户不一致。检查：

```bash
ls -l ~/.android/adbkey
```

若为空，删除设备上的授权记录后重新插拔。

**服务反复重启**

```bash
journalctl -u sms-viewer -n 50
```

常见是端口被占用：

```bash
ss -tlnp | grep 3000
```

改 `Environment=PORT=xxxx` 后 `systemctl restart sms-viewer`。

---

## 九、安全提醒

- 服务默认监听 `0.0.0.0:3000`，**整个局域网可访问**。若不需要远程访问，
  改成 `Environment=HOST=127.0.0.1`
- 默认密码 `123456`，登录后立即修改（服务端不会提示你是否还在用默认密码）
- 用防火墙收窄来源网段：

  ```bash
  sudo ufw allow from 192.168.1.0/24 to any port 3000
  ```

- `.auth.json` 权限应为 `600`：

  ```bash
  ls -l /opt/sms-viewer/.auth.json
  ```

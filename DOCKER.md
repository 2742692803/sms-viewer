# 容器化说明（Docker）

SMS Viewer 可以打包成 Docker 镜像运行。但**容器化有一个绕不开的问题：adb 要怎么找到设备**。

---

## 一、核心问题

adb 的工作方式是：**客户端 → adb server（TCP 5037）→ 设备**。

容器是独立网络命名空间，默认情况下：

- 容器里的 adb 会启动**自己独立的 adb server**，看不到宿主机的设备
- 宿主机的 adb server 监听 `127.0.0.1:5037`，容器也访问不到

所以必须显式配置。共有三种方案。

---

## 二、三种方案

### 方案 A：host 网络（推荐，adb 最省心）

```bash
./build.sh --run --host
# 或
docker compose up -d --build
```

容器直接共享宿主机网络命名空间，于是：

- 容器内的 adb 客户端能连到宿主机的 adb server
- 宿主机的 `adb devices` 结果，容器里也能看到
- 模拟器（监听 `0.0.0.0:5555`）也能直连

**优点**：简单、无需额外配置、设备状态与宿主机一致
**缺点**：端口直接占用宿主机端口，不能用 `-p` 做映射；Compose 里 `network_mode: host` 与 `ports` 互斥

### 方案 B：bridge 网络 + 手动连接 IP:端口

容器内不连宿主机 adb server，而是像连接远程设备一样，直接连模拟器或手机的 TCP 端口。

```bash
./build.sh --run        # 默认 bridge 模式
```

这时在**网页的设备连接页**填写：

```
IP:   127.0.0.1     （bridge 模式下要用 host.docker.internal）
端口: 5555
```

实际填写：

```
host.docker.internal
5555
```

或者先在宿主机执行 `adb tcpip 5555`，再填手机真实 IP。

**注意**：bridge 模式下容器内的 `127.0.0.1` 指向容器自己，不是宿主机。

### 方案 C：挂载宿主机的 adb 授权文件

```bash
docker run -d --name sms-viewer \
  -v ~/.android:/home/smsviewer/.android:ro \
  -v /dev/bus/usb:/dev/bus/usb \
  --device-cgroup-rule 'c 189:* rmw' \
  -p 3000:3000 \
  sms-viewer:latest
```

这方案用于**真机 USB 连接**，需要挂载 USB 设备节点和授权密钥，权限配置较复杂。

---

## 三、方案对比

| | A: host 网络 | B: bridge + IP | C: 挂载 USB |
|---|---|---|---|
| 配置难度 | 低 | 中 | 高 |
| 模拟器 | ✅ 直接可用 | ✅ 填 IP:端口 | — |
| 真机 USB | ❌ | — | ✅ |
| 真机 TCP | ✅ | ✅ | — |
| 端口映射 | ❌ 直接占用 | ✅ `-p` | ✅ `-p` |
| 设备状态一致性 | ✅ 与宿主机同步 | 独立 | 独立 |

**多数场景选 A。**

---

## 四、验证步骤

```bash
# 1. 确认宿主机 adb 能看到设备
adb devices
#    期望：emulator-5554   device

# 2. 构建并启动
./build.sh --run --host

# 3. 确认容器内 adb 也能看到同一个设备
docker exec sms-viewer adb devices
#    期望输出与宿主机一致

# 4. 确认网页服务正常
docker exec sms-viewer node -e "
  require('http').get('http://127.0.0.1:3000/api/auth/status',
    r=>console.log('HTTP',r.statusCode)).on('error',console.error)"

# 5. 浏览器访问
#    http://127.0.0.1:3000
```

---

## 五、持久化

以下两个文件必须持久化，否则重启容器会丢失密码与设备清单：

| 文件 | 内容 |
|---|---|
| `.auth.json` | 密码盐与 scrypt 哈希 |
| `.devices.json` | 已保存的设备 IP 清单 |

通过 `DATA_DIR` 环境变量指定位置，默认 `/app/data`，compose 里已挂载 `./data:/app/data`。

```bash
# 查看
ls -la data/
# 备份
tar czf smsviewer-backup.tgz data/
```

> 这两个文件都在 `.gitignore` 里，不会随仓库分发。

---

## 六、常见问题

**容器内 `adb devices` 是空的**

宿主机的 adb server 监听 `127.0.0.1:5037`，容器访问不到。用方案 A，或在容器内手动连：

```bash
docker exec -it sms-viewer adb connect 192.168.1.100:5555
```

**设备显示 `offline`**

模拟器或手机端的 adb 没响应。宿主机上先确认：

```bash
adb kill-server && adb start-server
adb devices
```

**`cannot connect to daemon`**

宿主机 adb server 没起，或容器用的是自己的 server。执行：

```bash
docker exec sms-viewer adb kill-server
docker exec sms-viewer adb connect host.docker.internal:5037
```

**端口被占用**

```bash
docker run -d -p 3001:3000 sms-viewer:latest
```

**时区不对**

```bash
docker run -d -e TZ=Asia/Shanghai -p 3000:3000 sms-viewer:latest
```

---

## 七、构建期常见问题

### `E: List directory /var/lib/apt/lists/partial is missing`

```
=> ERROR [2/5] RUN apt-get update && apt-get install -y ...
E: List directory /var/lib/apt/lists/partial is missing. - Acquire (1: Operation not permitted)
```

**原因**：构建容器内 apt 无法写入 `/var/lib/apt/lists/partial`。

常见触发环境：

- 宿主机是 **Android / Termux**（rootfs 常为只读或 uid 映射异常）
- 宿主机根文件系统 `ro`（只读挂载）
- Docker **跑在容器里**（嵌套容器），uid 映射导致 root 无法写宿主机 owned 目录
- 宿主机 `/var/lib/apt/lists/partial` 权限为 `700` 且属主与容器内 root 不匹配

#### DroidSpaces 环境的具体成因

DroidSpaces 让完整 Debian 用户空间与 Android 共用内核，容器内 root 会映射到宿主侧的
`nobody`(uid 65534)。而 apt 的工作目录属主与权限是：

```
srwxr-xr-x  nobody nogroup  /var/lib/apt/lists
drwx------  nobody nogroup  /var/lib/apt/lists/partial    ← 700
```

映射后容器内 root 与该目录的属主判定不一致，apt 既无法创建 `partial`，
也无法获取 `lists/lock`：

```
E: 无法打开锁文件 /var/lib/apt/lists/lock - open (13: 权限不够)
E: 无法对目录 /var/lib/apt/lists/ 加锁
```

**这与是否在容器内无关**——在 DroidSpaces 里直接跑 `apt-get update` 同样失败。
因此本项目采用不依赖 apt 的安装方式。

**本项目的解决方案**：**完全不使用 apt**。

`scripts/install-adb.js` 在构建期直接从 Debian 仓库拉取 `.deb` 包并用 Node 解包，
只依赖 Node 与 `tar`：

| 组件 | 来源 |
|------|------|
| `adb` | `pool/main/a/android-platform-tools/adb_*.deb` |
| `android-libbase` `android-liblog` `android-libcutils` `android-libziparchive` `android-libboringssl` | 同源包 |
| `libbrotli1` `liblz4-1` `libzstd1` `libprotobuf32t64` `libusb-1.0-0` | Debian 标准库 |

脚本会：

1. 读 `Packages.gz` 索引取得每个包的准确 `Filename`（不猜路径）
2. 解 ar 归档 → 解 `data.tar.xz`（xz 用系统 `tar`）
3. 合并所有包的 `usr/lib/` 到 `/opt/android-platform-tools/lib/`
4. **解引用符号链接**（Debian 的 `libfoo.so.1` → `libfoo.so.1.1.0`，否则复制后断链）
5. 生成 `env.sh`，写入正确的 `LD_LIBRARY_PATH`

时区同样不装 `tzdata` —— Node 的 `Intl` 自带完整时区数据库。

### 其它构建期错误

**`dpkg --print-architecture` 不可用**

极端精简的基础镜像可能没有 dpkg。改用：

```dockerfile
RUN set -eux; \
    node /tmp/install-adb.js --arch "$(uname -m | sed 's/x86_64/amd64/; s/aarch64/arm64/')" \
      --dest /opt/android-platform-tools
```

**下载超时（网络受限）**

安装脚本内置多个镜像源并自动回退：

```
https://mirrors.tuna.tsinghua.edu.cn/debian/
https://deb.debian.org/debian/
https://mirrors.ustc.edu.cn/debian/
```

若全部失败，可先在宿主机下载好再挂载：

```bash
# 宿主机
mkdir -p ./adb && cd adb
for p in adb_34.0.5-12_amd64.deb; do
  curl -LO "http://deb.debian.org/debian/pool/main/a/android-platform-tools/$p"
done
# 容器构建时改用 COPY
```

---

## 八、安全提醒

- 容器默认监听 `0.0.0.0:3000`，**会暴露到局域网**。生产环境建议：
  - 加 `--network host` 但在宿主机用防火墙限制来源
  - 或前面挂 Nginx 反代，加 Basic Auth 与 IP 白名单
- 默认密码 `123456`，首次登录后立即修改
- 容器内 adb 拥有宿主机的设备访问权限，等同于把 adb 交给了容器
- 不要把镜像推到公开仓库（里面没有密钥，但仍是你的工具）

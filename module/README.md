# SMS Viewer 模块说明

一个在 Android 手机本地运行的短信查看网页服务。基于 root 权限直接查询系统短信数据库，**不依赖 adb，不需要连接电脑**。

## 下载

👉 **[Releases 发布页面下载](https://github.com/2742692803/sms-viewer/releases)**

最新版本：`sms-viewer-v1.0.0.zip`（约 17 KB）

核对校验和：

```
sha256: 9a4e747d86df23847611776c91410e28295175129f7f7e3eb8247cabf123c3d0
```

> 另有 [PC 版](https://github.com/2742692803/sms-viewer)：在电脑上运行，用 adb 连接手机。
> 两者功能一致，按需选择。

## 安装

1. 从发布页面下载 `sms-viewer-v1.0.0.zip`
2. 打开 KernelSU / Magisk 管理器
3. 「模块」→「从本地安装」→ 选择 zip
4. 重启手机

## 使用

重启后服务自动启动，浏览器访问：

```
http://127.0.0.1:8080          # 手机本机
http://<手机局域网IP>:8080      # 同一 WiFi 下的其它设备
```

**默认密码：`123456`**，登录后点右上角「🔑 密码」修改。

## 配置

配置文件：`/data/adb/sms-viewer/config.conf`

```sh
PORT=8080        # 监听端口
BIND_ALL=1       # 1=局域网可访问，0=仅本机
```

修改后需重启服务或重启手机：

```sh
su -c 'sh /data/adb/modules/sms_viewer/bin/stop.sh'
su -c 'sh /data/adb/modules/sms_viewer/bin/start.sh'
```

## 手动控制

```sh
su -c 'sh /data/adb/modules/sms_viewer/bin/start.sh'   # 启动
su -c 'sh /data/adb/modules/sms_viewer/bin/stop.sh'    # 停止
```

## 数据存放

| 路径 | 内容 |
|------|------|
| `/data/adb/sms-viewer/auth.conf` | 密码盐与哈希（600 权限） |
| `/data/adb/sms-viewer/sessions/` | 登录会话（12 小时过期） |
| `/data/adb/sms-viewer/server.log` | 服务日志 |
| `/data/adb/sms-viewer/boot.log` | 开机启动日志 |

卸载模块不会自动删除该目录，如需彻底清除：

```sh
su -c 'rm -rf /data/adb/sms-viewer'
```

## 技术实现

- **HTTP 服务**：`toybox nc -L` 为每个连接 fork 一个 shell 处理器
- **认证**：SHA-256 加盐哈希，Cookie 会话，5 次失败锁 60 秒
- **短信读取**：`content query --uri content://sms`，awk 解析转 JSON
- **零依赖**：只用系统自带的 toybox / awk / sed / sha256sum

## 安全提醒

- 默认 HTTP 明文传输。在公共 WiFi 下请把 `BIND_ALL` 设为 `0`
- 默认密码务必修改，服务端不会提示你是否仍在使用默认密码
- 本模块需要 root，请自行评估风险；只建议在自己的设备上使用

## 已知限制

- `nc` 单进程并发能力弱，高并发请求会排队
- 短信按时间倒序返回，暂无服务端排序选项
- 关键词搜索在 shell 侧过滤，数据量大时略慢

## 卸载

在 KernelSU/Magisk 管理器中移除模块，重启即可。服务进程会在重启时消失。

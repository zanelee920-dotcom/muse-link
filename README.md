# Muse Tailchat

通过 Tailscale 私网与你的 Muse 云电脑实时对话的自托管小工具。

> 个人开源项目，与 Meta 官方无关。Muse 是 Meta 的产品，本项目只是为它做的一个第三方聊天通道。

## 为什么需要中继

Muse 的云电脑在 Tailscale 组网里只能主动发起连接、不能接受入站连接。所以架构是：

```
手机/桌面/Web 客户端 ──► 中继服务 (server/, 端口 8787) ◄── Muse 云电脑主动轮询
                              │
                              └─ 消息持久化队列 (server/data/messages.jsonl)
```

- 中继跑在你自己的一台常开设备上（电脑、云服务器、NAS 都行），只监听 Tailscale 私网
- 客户端把消息发给中继；Muse 云电脑每隔几秒轮询 `/api/inbox` 取走新消息，处理后 POST `/api/reply` 回传
- 中继不在线时消息不会丢，恢复后自动拉取

## 安全模型

- **仅限私网**：服务端校验来源 IP，只允许 loopback 与 Tailscale 网段（`100.64.0.0/10`、`fd7a:115c:a1e0::/48`），其余返回 403
- **Token 鉴权**：首次启动自动生成随机 Token 存入 `server/config.json`，所有 API 需带 `Authorization: Bearer <token>`
- 不要把中继端口暴露到公网

## 快速开始

### 1. 启动中继（Node.js ≥ 18，零依赖）

```bash
cd server
node index.js
# 首次启动会生成 config.json 并打印 Token，记下来
```

Windows 上可双击根目录的 `start-server.cmd`；如需防火墙放行（仅 Tailscale 网段），以管理员运行 `server/setup-firewall.ps1`。

### 2. 连接客户端

- **Web 版**：浏览器打开 `http://<中继的 Tailscale 主机名或 IP>:8787`，在设置里填 Token
- **桌面版**（Electron）：`cd desktop && npm install && npm start`
- **Android 版**（Capacitor）：见 `android/`，`build-apk.ps1` 一键构建 debug APK（需 JDK 17 + Android SDK 34）

客户端设置里的中继地址填你自己的，例如 `http://relay-host:8787`（换成你中继机器的 Tailscale 主机名）或 `http://100.x.x.x:8787`。

### 3. 让 Muse 云电脑接入

在 Muse 里设置一个定时轮询：每 10 秒 GET `<中继>/api/inbox`（带 Token），有新用户消息就处理并 POST `<中继>/api/reply` 回复。接口一览：

| 接口 | 方法 | 说明 |
| --- | --- | --- |
| `/api/health` | GET | 健康检查 |
| `/api/status` | GET | 在线客户端、消息计数、轮询状态 |
| `/api/history` | GET | 历史消息 |
| `/api/inbox` | GET | Muse 拉取待处理消息 |
| `/api/reply` | POST | Muse 回传回复 |
| `/api/messages` | POST | 客户端发送消息 |
| `/ws` | WebSocket | 客户端实时推送 |

## 目录结构

```
server/    Node 中继（零依赖，含手写 WebSocket 实现 ws.js）
web/       Web 客户端（原生 JS，无构建步骤）
desktop/   Electron 桌面端（包装 web/）
android/   Capacitor Android 端（包装 web/）
```

注：仓库未包含 Android 图标 PNG 与 Gradle Wrapper jar（均为二进制文件）。构建 APK 前请用 `@capacitor/assets` 从 `web/icon.svg` 生成图标，并运行 `gradle wrapper` 生成 wrapper，或用 Android Studio 打开 `android/android/` 自动补齐。

## 许可证

MIT，见 [LICENSE](LICENSE)。

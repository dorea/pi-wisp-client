# pi-wisp-client

把当前 pi 会话当作一个 agent 挂到 **wisp-gateway** 上：
微信 / QQ 的消息投递进来 → 注入当前 pi 会话 → 会话跑完把回复发回去，并带进度、缩略、审批、媒体。

## 安装

```bash
# 装（第一次）
pi install git:github.com/dorea/pi-wisp-client@main

# 更新（pi 自己的包更新命令；pi 不会每次启动自动升级已声明的包）
pi update --extensions

# 钉某个版本
pi install git:github.com/dorea/pi-wisp-client@v0.4.0
```

装完 **重启会话**（或在会话里 `/reload`）才会加载新代码。

## 配置

网关连接配置：`~/.wisp-gateway.toml`（0600，含 token，**不要提交到 git**）。

```toml
url = "wss://你的网关/agent"
token = "网关发的 agent token"
agent_id = "本机名"

# 身份粒度：off 全机一个 id；dir 每个目录一个；session 每个会话一个
agent_id_per_session = "session"

# 加载即连（false 时只能手动 /wisp-login）
auto_connect = true

# 让 pi-web 别按空闲回收这个会话（默认 true）
keep_alive = true
```

也可以不手写文件，直接在 pi 里：`/wisp-login <url> <agentId> <token> [session|dir|off]`。
改完配置用 `/wisp-reload` 重新连接。旧的 `~/.wisp-gateway.json` 首次读取时会自动迁移成 TOML。

## 给 GitHub Copilot 配代理（可选）

在**运行 pi 的机器**上创建 `~/.wisp-proxy.toml`，然后完全重启 pi；用 pi-web 时，重启承载会话的进程。使用原来的 `github-copilot` provider 即可，不必切换模型或重新登录。此文件独立于 `~/.wisp-gateway.toml`，`/wisp-login` 不会覆盖它，`/wisp-reload` 也不重载代理。

```toml
[proxies.copilot]
url = "http://USERNAME:PASSWORD@proxy.example.com:3128"
# SOCKS5 可改为：url = "socks5h://USERNAME:PASSWORD@proxy.example.com:1080"
# 或改为引用环境变量：url_env = "WISP_COPILOT_PROXY_URL"（与 url 二选一）

[[rules]]
hosts = ["github.com", "api.github.com", "*.githubcopilot.com"]
proxy = "copilot"
```

- `url` 可直接写地址，无需环境变量。使用 `url_env` 时，让运行 pi 的进程继承对应变量，变量值是完整的代理 URL。不需要认证就省略 `USERNAME:PASSWORD@`；凭证中的 `@` 等特殊字符需要 URL 编码（例如 `%40`）。
- 支持 HTTP / HTTPS CONNECT 和 SOCKS5（`socks5://`、`socks5h://` 都由代理端解析目标域名）。远程代理跨公网时，建议用可信的加密链路，例如 HTTPS 代理或 VPN；普通 HTTP 和 SOCKS5 不加密客户端到代理之间的认证。
- 直接填写 `url` 时密码以明文保存在本机配置中。不要提交这份文件；Unix 上建议 `chmod 600 ~/.wisp-proxy.toml`，Windows 上限制文件仅当前用户可读。
- 整台机器的其他进程不受影响。同一 pi 进程中，经由 Node `fetch`/Undici 的 HTTP 请求按**第一条命中的域名规则**走代理（`*.example.com` 不含 `example.com` 本身）。上面三类域名覆盖普通 Copilot 的设备登录、令牌刷新、模型查询及对话；浏览器打开的授权网页受浏览器自己的网络设置控制。Wisp 网关 WebSocket 和网关媒体下载保持原网络行为。
- 无配置文件或域名未命中，保持原网络行为。已命中的请求遇到代理配置或连接错误时不会回退直连；若整个 TOML 或规则格式无效，代理不会启用，原因见 `/wisp-log`。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `/wisp-login <url> <agentId> <token> [模式]` | 写入配置并连接 |
| `/wisp-config` | 看生效配置（token 打码）+ 实际 agent id |
| `/wisp-status` | 连接状态、队列、当前任务 |
| `/wisp-sessions` | 列出本机 pi 会话（换绑/排查用） |
| `/wisp-log [n]` | 本机客户端日志（为什么掉线、任务收没收到） |
| `/wisp-reload` | 重新读配置并重连 |
| `/wisp-offline` | 主动断开（同时释放 pi-web 存活钉） |
| `/wisp-new` | 在当前工作区新建会话 |

工具（给模型用的）：`send_wechat_text`、`send_file_to_wechat`、`send_image_to_wechat`。

## 身份粒度怎么选

网关对同一个 `agent_id` **只保留一条连接**（后连的顶替前一条，给旧的发 kick），所以：

- `off`：全机共用一个 id，多开必互踢；
- `dir`：`<agentId>-<目录名>`，同目录多开仍互踢；
- `session`：`<agentId>-<目录名>-<会话短id>`，同目录多开各自独立 —— **推荐的默认**。

## 关于「过一阵就掉线」

pi-web 默认 10 分钟空闲就把会话整个关掉（`PI_WEB_IDLE_TIMEOUT_MS`，默认 `600000`），
会话进程一死，扩展和它的 WebSocket 一起消失，网关看到的就是掉线。本扩展默认注册一个
liveness provider（`keep_alive = true`）钉住会话，只有你 `/wisp-offline` 或关掉自动连时才释放。

## 日志

`~/.wisp-client.log`（全机共享，行首带 agent id；超过 512KB 自动截掉前一半）。

## License

MIT

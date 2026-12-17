# qw-gateway（合并版模型代理 + 千问网关）

单进程 Node 服务，监听 `127.0.0.1:8788`，同时承担：

- OpenCode / OpenChamber 的唯一模型入口（原 `muse-proxy`）：`/zen/go/v1/*` 分流与上游透传；
- DeepSeek Flash 的千问账号池反代（`/v1/chat/completions`、`/v1/models`）；
- OpenChamber 插件的管理 API（`/admin/api/*`）与兼容健康检查（`/health`、`/__health`）；
- mihomo / Clash 节点控制（换线、测速、当前节点名）。

不再有独立 Python `muse-proxy`、`3001` 端口和自带页面。

## 路由分工

| 模型 / 请求 | 去向 |
|---|---|
| `deepseek-v4.1-flash` / `deepseek-flash`（后端 `qwenwork`） | `POST /zen/go/v1/chat/completions` → 进程内千问账号池；其它协议返回 400（不做协议翻译） |
| 同上（后端 `opencode`） | 客户端原生协议原样透传直连 `opencode.ai`，用 OpenCode Go 订阅 |
| `muse*` / `beam*` | 经 `MUSE_PROXY_HTTP`（现 `192.168.34.201:7897`）CONNECT 隧道到 `opencode.ai`；403 RegionError 自动换节点重试一次 |
| 其他模型（glm / kimi / qwen / minimax / step / subq 小模型…） | 直连 `opencode.ai`，不经过千问池、不走出口代理 |
| `GET /zen/go/v1/models` 等非 chat 请求 | 直连 `opencode.ai` 透传；响应里隐藏 `qwen3.8-flash` |

DeepSeek Flash 的千问池只接受这两个公开别名；其它模型调 `/v1` 直接 400。

## 主要能力

- **千问账号池**：按剩余积分挑号；401 自动续期，402/429/未发出的 5xx 换号重试，已写回客户端后不重试。
- **大会话缓存失效拦截**：请求前缀指纹与同会话上一轮比对，前缀突变（压缩后除外）判定必然全冷，默认 409 `cache_stale`；`QW_CACHE_GUARD=warn` 只记日志，`off` 关闭。
- **不自动打上游**：余额只在面板手动刷新时查；Go 额度展示已移除。
- **出口节点控制**：读 Clash Verge 控制口拿当前策略组/节点；`换线` 刷新订阅 + 全节点测速并切最快；失败/403 时按候选优先级自动换节点。
- **OpenChamber 面板**：状态区展示节点/按钮/千问账号/切换 opencode；独立管理面板只设置代理出口与控制口、千问 OAuth。数据由插件 host service 经回环访问本服务。
- **无页面、无密码**：`/admin/api/*` 与 `/__*`、`/health` 仅本机回环可访问；`/v1/*` 只认 Bearer key。

## 快速开始

```bash
# 1) 签名组件（不在仓库）：从官方 Linux 包提取 qoder_auth_wasm_bg.wasm 放到项目根
curl -LO https://assets.qwenwork.cn/release/latest/qwenworkcn-linux-amd64.deb
dpkg-deb -x qwenworkcn-linux-amd64.deb unpack
cp unpack/opt/apps/QwenWorkCN/resources/qoder-auth-wasm/qoder_auth_wasm_bg.wasm ./
rm -rf unpack qwenworkcn-linux-amd64.deb

# 2) env：~/.config/qw-gateway/env 设 HOST=127.0.0.1、PORT=8788；
#    ~/.config/muse-proxy/env 设 MUSE_PROXY_HTTP / MUSE_PROXY_CTL
node server.mjs
```

客户端配置（OpenCode / OpenChamber 的 `opencode-go` provider）：

```
Base URL : http://127.0.0.1:8788/zen/go/v1
API Key  : OpenCode 自己的 opencode-go 凭据（透传）
Model    : deepseek-v4.1-flash
```

> ⚠️ 千问官方协议禁止未授权第三方自动化、绕过限流/计费；不要用真实/主力账号验证协议或风控。

## HTTP 接口

| 接口 | 说明 |
|---|---|
| `POST /zen/go/v1/chat/completions` | 主入口：按模型走进程内千问池 / 出口代理 / 直连 |
| `POST /zen/go/v1/responses`、`/messages` | 非 flash 或 flash+opencode 原样透传；flash+qwenwork 返回 400 |
| `GET /zen/go/v1/models` | 直连 opencode.ai，过滤已下线模型 |
| `GET /v1/models`、`POST /v1/chat/completions` | 直连本服务的 OpenAI 兼容入口（只做 flash 千问线或后端 opencode） |
| `GET /health` | `{ok, wasm, accounts, models, backend}` |
| `GET /__health` | 兼容原 muse-proxy 的健康检查（节点、出口口、last_error 等） |
| `POST /__switch` `{node?}` | 切换指定节点 / 按优先级切下一个 |
| `POST /__clash-refresh` | 订阅刷新 + 全节点测速 + 切最快（状态区「换线」） |
| `POST /__clash-delay` `{node?}` | 单节点测速 |
| `GET /admin/api/state` | 账号列表、主力、backend、冷却；`?refresh=1` 触余额刷新 |
| `GET /admin/api/proxy` | 节点 / 代理出口 / 控制口 |
| `POST /admin/api/proxy/action` | `{op:"speedtest"\|"restart"}` 换线测速 / 重新加载代理配置 |
| `POST /admin/api/account/refresh\|primary\|delete` | 单号刷新余额 / 切主力 / 删号 |
| `POST /admin/api/quota/refresh-all` | 刷新全部账号余额 |
| `POST /admin/api/backend/switch` | `{backend:"qwenwork"\|"opencode"}` 切 flash 线路 |
| `POST /admin/api/login/start`、`GET /admin/api/login/poll` | 千问 OAuth 设备授权 |
| `POST /admin/api/secrets/set` | `{k,v}` 只允许 `MUSE_PROXY_HTTP` / `MUSE_PROXY_CTL`，写 env 并立即重新加载 |
| `POST /admin/api/gateway/restart` | systemd 下延迟 1 秒重启自己 |

写管理接口带跨站 Origin 一律 403（CSRF 防护）。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` | `127.0.0.1` | 监听地址（仅回环） |
| `PORT` | `8788` | 监听端口 |
| `MUSE_PROXY_HTTP` | 从 `~/.config/muse-proxy/env` 读 | muse/beam 的 HTTP 代理 `host:port` |
| `MUSE_PROXY_CTL` | 同上 | mihomo/Clash 控制口 `host:port` |
| `MUSE_PROXY_NODES` | 美国01/伦敦01/新加坡专线01/日本高速01 | 自动换节点优先顺序 |
| `MUSE_PROXY_BLOCK_NODES` | 香港/台湾关键词 | muse 禁用节点关键词 |
| `MUSE_PROXY_MODEL_PREFIXES` | `muse,beam` | 走出口代理的模型前缀 |
| `MUSE_PROXY_AUTOSWITCH` | 开 | 连接失败/403 RegionError 自动换节点 |
| `MUSE_PROXY_CONNECT_TIMEOUT` | `8` | 上游/代理建连超时（秒） |
| `MUSE_PROXY_FIRST_TIMEOUT` | `60` | 上游首字节超时（秒） |
| `MUSE_PROXY_IDLE_TIMEOUT` | `180` | 流空闲超时（秒） |
| `QW_MAX_RETRIES` | `2` | 千问池额外重试次数 |
| `QW_HEADER_TIMEOUT_MS` | `45000` | 千问首字节超时 |
| `QW_STREAM_IDLE_MS` | `60000` | 千问流空闲超时 |
| `QW_MODEL_COOLDOWN_MS` | `60000` | 429 冷却（账号 × 模型） |
| `QW_QUOTA_RESERVE` | `5.05` | 预扣线，低于此值不派单 |
| `QW_CACHE_GUARD` | `block` | 缓存失效动作：`block` / `warn` / `off` |
| `QW_CACHE_GUARD_MIN_TOKENS` | `120000` | 缓存拦截门槛 |
| `QW_CACHE_GUARD_WINDOW_MS` | `7200000` | 同会话判定窗口 |
| `QW_BALANCE_REFRESH_MS` | `0`（关闭） | 后台定时修正余额 |
| `QW_DIAG_COOLDOWN_MS` | `60000` | 失败诊断冷却 |
| `OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | 读 opencode-go 凭据 |
| `QWENWORK_WASM_PATH` | 同目录 | 签名组件路径 |
| `QWENWORK_CLIENT_VERSION` | `2.1.0` | 客户端版本伪装 |

`~/.config/muse-proxy/env` 里的 `MUSE_PROXY_HTTP` / `MUSE_PROXY_CTL` 可在 OpenChamber 管理面板里改，写盘后本进程立即重新加载，无需重启。

## 文件边界

```
server.mjs                 HTTP 入口 / 账号池 / 路由 / 管理 API / 本地运维端点
lib/constants.mjs          模型元数据
lib/account.mjs            千问账号/OAuth/续期/额度
lib/chat.mjs               千问协议（签名/聊天）
lib/wasm.mjs               签名组件加载
lib/cooldown.mjs           选号与冷却
lib/cache-guard.mjs        大会话缓存失效拦截
lib/pricing.mjs            价格计算（缓存拦截估算）
lib/clash.mjs              出口节点控制（mihomo/Clash）
lib/proxy-upstream.mjs     上游直连 / CONNECT 隧道转发
lib/proxy-errors.mjs       上游错误翻译
data/state.json            账号与令牌（0600，勿提交）
data/logs.jsonl            调用流水
qoder_auth_wasm_bg.wasm    签名组件（从官方包提取，勿提交）
```

## 安全

- `data/state.json` 权限 **0600**；管理接口与运维端点只允许本机回环（无密码）；`/v1/*` 需 Bearer key。
- 写管理接口带跨站 Origin 一律 403。
- 客户端断开时立即中止上游/客户端请求，避免继续生成扣积分。
- `logs.jsonl` >8MB 自动清空；会话/诊断类内存表每 10 分钟清 6 小时未活动条目。

## 部署注意

1. `qoder_auth_wasm_bg.wasm` 不在仓库，必须从官方安装包提取，落到项目根或 `QWENWORK_WASM_PATH`。
2. 需要 Node ≥18；已不需要 Python（旧的 `~/.local/bin/muse-proxy`、`muse-proxy.service` 可停用/删除）。
3. `~/.config/qw-gateway/env`：`HOST=127.0.0.1`、`PORT=8788`；`~/.config/muse-proxy/env`：出口/控制口。
4. systemd 只保留 `qw-gateway.service`；OpenChamber 插件 service 也从 `~/.config/qw-gateway/env` 读端口。

## License

MIT。协议层来自 [tianyn1990/qwenwork-magpie](https://github.com/tianyn1990/qwenwork-magpie)（MIT），
基于 [jianhx189/qwenwork2api](https://github.com/jianhx189/qwenwork2api)（MIT）改造。

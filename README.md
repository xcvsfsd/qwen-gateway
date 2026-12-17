# QwenWork2API · qw-gateway

把**千问办公**（QwenWork）的办公积分变成标准 **OpenAI 兼容 API** 的本地反代，**只服务 DeepSeek Flash**。
零第三方依赖，纯 Node，`node server.mjs` 即可运行；默认只监听 `127.0.0.1`。

> 3001 不再提供自带页面，只保留 `/v1/*` 与 `/admin/api/*`。管理界面只有 OpenChamber 的
> `openchamber-muse-proxy` 插件面板（经本机回环读 3001）。

## 路由分工

| 模型 | 去向 |
|---|---|
| `deepseek-v4.1-flash` / `deepseek-flash` | OpenCode → 8788 muse-proxy → **3001 qw-gateway** → 千问积分池（或在面板切到 Go 订阅直连 opencode.ai） |
| `muse*` / `beam*` | 8788 muse-proxy → 出口代理 7897 → opencode.ai，不经过 3001 |
| 其他模型（glm/kimi/qwen/minimax/step/subq…） | 8788 muse-proxy → 直连 opencode.ai，不经过 3001 |

网关本身也会拒绝非 flash 模型（`/v1/chat/completions` 回 400），`/v1/models` 只列两个 flash 别名。
`qwen3.8-flash` 已下线，muse-proxy 收到会直接回 400。

## 主要能力

- **账号池**：多千问账号按剩余积分挑；401 自动续期，402/429/未发出的 5xx 换号重试，已向客户端写字节后绝不重试。
- **大会话缓存失效拦截**：拿请求前缀指纹与同会话上一轮比，前缀一变（压缩后除外）就判定必然全冷，默认返回 409 `cache_stale` 并给出预计全价；`QW_CACHE_GUARD=warn` 只记日志，`off` 关闭。
- **不自动打上游**：余额只在面板手动点刷新时查；Go 额度也只在点刷新时拉，缓存过期只回旧值。
- **异常诊断**：请求真失败（402/403 或额度相关报错）时才查一次真实余额，同号每分钟最多一次。
- **托管 muse-proxy**：网关拉起 `~/.local/bin/muse-proxy` 并看门狗重拉（15s），systemd 只保留 `qw-gateway.service` 一个单元；代理输出写 `~/.local/share/muse-proxy.log`。
- **授权**：`POST /admin/api/login/start` 生成设备授权链接，面板每 3 秒轮询 `login/poll`，完成后自动入库。

## 快速开始

```bash
# 1) 签名组件（不在仓库）：从官方 Linux 包提取 qoder_auth_wasm_bg.wasm 放到项目根
curl -LO https://assets.qwenwork.cn/release/latest/qwenworkcn-linux-amd64.deb
dpkg-deb -x qwenworkcn-linux-amd64.deb unpack
cp unpack/opt/apps/QwenWorkCN/resources/qoder-auth-wasm/qoder_auth_wasm_bg.wasm ./
rm -rf unpack qwenworkcn-linux-amd64.deb

# 2) 起服务（环境变量见下表，或 systemd EnvironmentFile 加载 ~/.config/qw-gateway/env）
node server.mjs
```

客户端配置：

```
Base URL : http://127.0.0.1:3001/v1
API Key  : sk-qw-...   # data/state.json 的 keys 中启用项；muse-proxy 专用 key 自动生成/同步
Model    : deepseek-v4.1-flash   # 上游 deepseek-flash（DeepSeek-V4.1-Flash）
```

添加账号：在 OpenChamber「网络代理 → 反代 → 管理 → 千问授权」点「授权登录」完成设备授权；
或直接调 `POST /admin/api/login/start` → 打开返回的 `url` → 轮询 `GET /admin/api/login/poll?flowId=`。

> ⚠️ **封号/锁定风险**：qwenwork 官方协议禁止未授权第三方自动化、绕过限流/计费；新注册免费号在首次
> agent 调用后可能整包积分被 Blocked（开源实测 700→0，无 REST 解冻），社区也报告「账号看着正常、
> 但官方客户端无限排队」。**不要用真实/主力账号验证协议或风控**；免费账号上游约 4 次/分钟限流。

## 管理 API（OpenChamber 面板使用）

| 接口 | 说明 |
|---|---|
| `GET /admin/api/state` | 账号列表（余额/状态）、主力、backend、冷却；`?refresh=1` 才触发余额刷新 |
| `GET /admin/api/go` | OpenCode Go 额度（缓存）；`?force=1` 才真打上游 |
| `GET /admin/api/proxy` | muse-proxy 节点/出口/控制口 |
| `POST /admin/api/proxy/action` | `{op:"speedtest"}` 测速换最快节点 / `{op:"restart"}` 重启代理 |
| `POST /admin/api/account/refresh` | `{id}` 查单个账号余额（打上游） |
| `POST /admin/api/account/primary` | `{id}` 设手动主力（空对象恢复自动顺序，并切回 qwenwork） |
| `POST /admin/api/account/delete` | `{id}` 删除账号 |
| `POST /admin/api/quota/refresh-all` | 并发刷新全部账号余额（打上游） |
| `POST /admin/api/account/pick-richest` | `{fresh:true}` 刷余额后切到折合人民币剩余最多的千问账号 |
| `POST /admin/api/backend/switch` | `{backend:"qwenwork"\|"opencode"}` flash 走千问池或 Go 订阅直连 |
| `POST /admin/api/login/start` / `GET /admin/api/login/poll` | 千问 OAuth 设备授权流程 |
| `POST /admin/api/secrets/set` | `{k,v}` 只允许 `MUSE_PROXY_HTTP` / `MUSE_PROXY_CTL`，写 env 并重启代理 |
| `POST /admin/api/gateway/restart` | systemd 下延迟 1 秒重启自己 |
| `GET /health` | `{ok, wasm, accounts, models}` |

`/admin/api/*` 与 `/health` 仅本机回环可访问（无密码）；写操作带 Origin 且不是本站时返回 403（CSRF 防护）。`/v1/*` 只认各自的 Bearer key。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `HOST` | `0.0.0.0` | 监听地址；本机部署建议 `127.0.0.1` |
| `PORT` | `4021` | 监听端口（本机部署用 `3001`） |
| `QW_MAX_RETRIES` | `2` | 首次之外的额外尝试次数 |
| `QW_HEADER_TIMEOUT_MS` | `45000` | 首字节超时（会真正中断底层请求） |
| `QW_STREAM_IDLE_MS` | `60000` | 流式空闲超时 |
| `QW_MODEL_COOLDOWN_MS` | `60000` | 上游 429 时「该账号 × 该模型」的冷却时长 |
| `QW_QUOTA_RESERVE` | `5.05` | 预扣线：剩余低于此值的账号不派单（`quota_low`） |
| `QW_CACHE_GUARD` | `block` | 缓存失效动作：`block` / `warn` / `off` |
| `QW_CACHE_GUARD_MIN_TOKENS` | `120000` | 缓存拦截门槛（粗估 token） |
| `QW_CACHE_GUARD_WINDOW_MS` | `7200000` | 同一会话连续上下文窗口（默认 2 小时） |
| `QW_OPENCODE_TIMEOUT_MS` | `300000` | opencode 线路总超时 |
| `QW_GO_QUOTA_MS` | `300000` | OpenCode Go 额度缓存时长 |
| `QW_BALANCE_REFRESH_MS` | `0`（关闭） | 后台定时修正余额间隔；默认关闭避免风控 |
| `QW_DIAG_COOLDOWN_MS` | `60000` | 异常诊断冷却 |
| `MUSE_PROXY_BASE` | `http://127.0.0.1:8788` | muse-proxy 地址 |
| `MUSE_PROXY_BIN` | `~/.local/bin/muse-proxy` | 被托管的代理脚本 |
| `MUSE_PROXY_ENV_FILE` | `~/.config/muse-proxy/env` | 代理环境变量文件 |
| `MUSE_PROXY_LOG` | `~/.local/share/muse-proxy.log` | 代理输出日志 |
| `OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | 读 opencode-go 凭据（credential 表，auth.json 回退） |
| `QWENWORK_WASM_PATH` | 同目录 | 签名组件路径 |
| `QWENWORK_CLIENT_VERSION` | `2.1.0` | 伪装用的客户端版本 |

## 请求取消与重试

- **客户端断开就中断上游**：OpenCode 按 Esc/切会话时取消上游请求，避免继续生成扣积分。
- **发出去之后不换号重试**：首字节超时、流中断、总超时都不重发；只有 401/402/429 与尚未发出的 5xx 才重试。
- **同一账号的刷新合流**：并发 401、手动刷新、反代选号只跑一份 `refreshAccount`，避免一次性 refresh token 被并发消费。
- **设备头一致**：`X-QwenWork-Platform/Arch` 跟随该账号自己的设备画像，与 `Cosy-MachineOS` 一致。

## 文件边界

```
server.mjs               HTTP / 账号池 / 重试 / 管理 API（无页面）
lib/                     协议层（账号、签名、聊天转发、指纹、余额、缓存拦截、定价）
data/state.json          账号与令牌（首次运行自动生成，勿提交）
data/logs.jsonl          调用流水
qoder_auth_wasm_bg.wasm  签名组件（从官方包提取，勿提交）
```

## 安全

- `data/state.json` 权限 **0600**（含千问 access/refresh token 与网关 key 明文）。
- 本机部署 `HOST=127.0.0.1`，局域网不可直连 3001；OpenChamber 面板的 service 也走本机回环。
- 写管理 API 带跨站 Origin 一律 403；`/v1/*` 需 Bearer key；管理 API 只在本机回环可用。
- `logs.jsonl` >8MB 自动清空；会话/诊断类内存表每 10 分钟清 6 小时未活动的条目。

## 部署注意

1. **wasm 签名文件不在仓库**：必须从官方千问办公安装包提取 `qoder_auth_wasm_bg.wasm`，落到项目根或用 `QWENWORK_WASM_PATH` 指定。缺它 3001 能起但所有千问请求 503。
2. 需要 Node ≥18 与 Python 3（托管 muse-proxy 时）。
3. 两个 env：`~/.config/qw-gateway/env`（HOST/PORT）、`~/.config/muse-proxy/env`（出口/控制口）。
4. 出口代理是局域网地址（现 `192.168.34.201:7897`），换环境必改；**只有 muse/beam** 需要出口，DeepSeek 线路直连。
5. `muse-proxy.service` 保持 disabled，由网关托管，避免抢 8788。

## License

MIT。

协议层来自 [tianyn1990/qwenwork-magpie](https://github.com/tianyn1990/qwenwork-magpie)（MIT），
基于 [jianhx189/qwenwork2api](https://github.com/jianhx189/qwenwork2api)（MIT）的改造版。

本项目只做账号自助接入，请遵守上游服务条款；签名组件不入库，需从官方安装包自行提取。

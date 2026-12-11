# QwenWork2API

把**千问办公**（QwenWork）的办公积分变成标准的 **OpenAI 兼容 API**，自带实时控制台。
零第三方依赖，一个 `node server.mjs` 就能跑。

> Turn QwenWork office credits into an OpenAI-compatible API with a built-in console.
> Zero dependencies — just `node server.mjs`.

---

## 为什么用它

- **一个 Base URL 打通全部档位**：`/v1/chat/completions` 直接用，Claude Code、Codex、Chatbox、DSH、OpenWebUI 都能接。
- **零依赖**：不用 Node 之外的任何东西，不用 Docker，不用数据库，账号与用量都是本地 JSON。
- **大会话缓存失效拦截**：QW 按积分计费，一次 300K 全冷就要付全价。上游要到流末尾才回传 usage，等知道没命中原钱已经花了，所以网关改为**提前预测**：拿请求前部消息的指纹跟同会话上一轮比，前缀一变就判定必然全冷，直接返回 409 `cache_stale` 并说明预计花费。三个例外放行：新会话首轮、换了模型、**压缩之后**（压缩会写 `session_message` 的 `compaction` 记录，网关据此放行一次——否则会话直接被堵死）。同一前缀只拦一次，用户重试即放行。
- **异常提示不自动消失**：额度不足/用尽、主力号被跳过、没有可用账号、签名组件缺失、代理不可达、**代理最近错误**（区分主动断开与真故障）、近 30 分钟有请求失败、缓存命中率偏低、OpenCode Go 剩余 <10%、面板数据刷新失败、操作失败、大会话缓存被中止，**所有提示一律走这个弹框**（卡片里不再常驻错误文案）。**必须点「知道了」才消失**；问题自行恢复时也会自动收起。同一问题只留一条并累加次数，第一条自动展开、其余收成一行，标题可点开收起，尽量不遮右侧表格。
- **单页控制台**：绑 0.0.0.0:3001 供局域网访问；本机免密码，其他来源需 HTTP Basic 密码（`QW_PANEL_PASS`）。账号（点击切换主力）/ 最近请求（按会话分组，每会话 10 条，带人民币价格）。
- **积分与钱包读取**：每账号两行 `剩余 x 今日已用 y`。**全部改为手动刷新**——面板不自动打上游，避免被当成高频探测；只有点各号「刷新」/ opencode「刷新」才查询。
- **异常时自动诊断**：请求前不补刷余额（宁可偶尔选到没额度的号、由上游 402 拒绝），只有**请求真的失败**时才去查一次真实余额，判断是「欠费」还是「余额够但上游拒绝」，结论弹框直说，例如「查完后确认该号余额已低于预扣线，这就是请求失败的原因；余额 4.89 → 4.89」。同一个号每分钟最多诊断一次。
- **模型代理层并入本面板**：左栏首行同页展示 muse-proxy（127.0.0.1:8788）的出口节点，可换线（测速换最快）/重启代理。
- **一个服务跑两层**：muse-proxy（8788）由网关拉起并看门狗重拉，systemd 只留 `qw-gateway.service` 一个单元；代理挂了日志进 `~/.local/share/muse-proxy.log`。
- **导入已有登录态**：`POST /admin/api/import {access, refresh?, uid?}` 可直接把客户端解出来的 token 灌进来，不用重新授权。
- **每日领取已下线**：prod 主栈没有领取路由（两个号都是 unsupported）相关按钮/定时/接口全部删除。
- **客户端指纹可切换**：一号一盐一 `machineId`，平台/架构稳定派生，客户端版本永远跟运行时一致；控制台可单号换指纹。
- **多账号轮转**：号池按剩余积分优先挑，401 自动续期、5xx 换号重试，已向客户端写字节后绝不重试（不会重复输出）。上游 429 只冷却「该账号 × 该模型」（`QW_MODEL_COOLDOWN_MS`，默认 60s），不会把整个账号标成额度耗尽，也不影响同账号的其它档位。
- **响应模型名改写**：上游返回内部档位名，转发时改回你请求的模型名，客户端只看到自己选的那个。

## 支持的模型（对外名单）

以客户端「模型设置」实测为准：`qwen4-max` / `qwen3.8-max-preview` /
`minimax-m4` / `step-5` / `glm-5.4` / `ling-3.1-flash` /
`deepseek-flash` / `deepseek-v4.1-flash` / `deepseek-v4-pro` / `glm-5.3` /
`glm-5.3-flash` / `kimi-k3.1-pro` / `minimax-m3.1-flash`。旧别名已删，误调回 400 并列出可用名。

**主力档的实际模型**：对外名 **`deepseek-v4.1-flash`**（OpenChamber 里显示
「DeepSeek V4.1 Flash 1017」），网关映射成上游键 `deepseek-flash`，实际跑的是
**DeepSeek 官方 V4.1-Flash 的 1017 快照**（2026-10-17 发布）。DeepSeek 官方 API 名
没变仍是 `deepseek-flash`，所以上游键不能写成 `deepseek-v4.1-flash-1017`（直接 400）。

- 请求 `deepseek-v4.1-flash` → 8788 截下来 → 3001 网关 → 千问或腾讯（按 `state.backend`）
- **`qwen3.8-flash` 已下线**：它和 DeepSeek 的参数/能力不一致。`/v1/models` 不再列出，
  8788 收到旧名直接回 400 并提示改用 `deepseek-v4.1-flash`（不会悄悄走直连扣 Go 额度）

## 快速开始

```bash
git clone https://github.com/xcvsfsd/qwen-gateway.git
cd qwen-gateway

# 1) 取签名组件（唯一硬依赖，从官方 Linux 包提取）
curl -LO https://assets.qwenwork.cn/release/latest/qwenworkcn-linux-amd64.deb
dpkg-deb -x qwenworkcn-linux-amd64.deb unpack
cp unpack/opt/apps/QwenWorkCN/resources/qoder-auth-wasm/qoder_auth_wasm_bg.wasm ./
rm -rf unpack qwenworkcn-linux-amd64.deb

# 2) 起服务
node server.mjs
```

打开 `http://<你的地址>:3001/`（单页控制台；本机免密码，局域网访问要 HTTP Basic 密码 `QW_PANEL_PASS`）→ 「授权登录」→ 浏览器里完成一次设备授权 → 客户端填：

```
Base URL : http://<你的地址>:3001/v1
API Key  : sk-qw-...        # 网关 data/state.json 里 keys[0].key
Model    : deepseek-v4.1-flash   # 即 DeepSeek V4.1 Flash 1017；走千问/腾讯积分
```

## 控制台

| 页面 | 内容 |
|---|---|
| 左栏 | compact 单列：节点栏两行——首行 `节点【名】`，次行 `换线 / 重启 / 刷新额度 / 反代`（换线=测速切最快；刷新额度=真打上游刷全部千问账号+腾讯会话；反代=先真刷千问+腾讯两边余额，按「折合人民币剩余」跨两边挑最多的那个并切到对应线——千问积分×套餐单价（≈¥0.049/分），腾讯 credit×¥0.1/分，只用于横向比富、不计费）；每账号两行 `千问-xxxx【使用中】【刷新】【删除】` + `剩余 x 今日已用 y`（点名切主力/切后端；腾讯一号一卡 `腾讯-手机号后四位`，剩余是官方计费接口的数，与官网/App 一致，今日已用是网关按单条 credit 累计的，重启清零）；`opencode【刷新】` + 5小时/本周/本月三行（标签【重置时间】+ 进度条 + 百分比，不留删除；开页/F5 拉一次，之后只在点按钮时查）；底部只有 `密钥与授权【管理】` 一行（首页不再放授权按钮）：点开独立弹框（不复用右侧异常提示框），分面板密码 / 代理出口与控制口 / 千问授权 / 腾讯授权四组。每号一个固定颜色圆点+同色数字，千问腾讯共用色板。人民币≈¥／冻结／换指纹／N分钟前／延迟流量已去掉，故障走右侧弹框。**千问余额不自动刷新**：只在点各号「刷新」时打上游 |
| 最近请求 | **全部经过 8788 的请求**，按会话渲染成**卡片网格**（1920 宽每行 2~3 张）：卡片按该会话总价降序，头部是 `会话名【最新走向如 千问-0080】 ¥今日 流量xMB`（累计总额收进悬停提示）。卡内是最近 10 条，列：时间 / 模型（会话与实际不一致时实际标红） / 上下文（输入占窗口百分比，和缓存列一样看百分比；QW 档与 muse 全系 1M，未知窗口显示原始量） / 缓存 / 价格 / 首字 / 耗时 / 态。**超阈值标红**：上下文≥80%、缓存冷启动或<60%、单条≥¥0.1、首字≥10s、耗时≥60s（阈值在面板 `TH` 里改）。某会话最新一条输入占窗口≥80%（服务端 `QW_CTX_PRESSURE_PCT`，默认 80）时弹常驻提示，建议压缩或新开会话，压缩后自动消失。1 秒刷新，新行高亮。走向口径：`千问-xxxx`（千问号）/ `腾讯-xxxx`（腾讯会话，按当前选中）/ `go` / `go-proxy`。会话名取自 OpenCode 会话库的标题，查不到标题的显示「会话 · 尾 4 位」。页面不限宽（只适配 1920 屏），左列固定 300px |
| 请求价格 | 按模型官网标准价（USD / 百万 token）折算人民币：**写入** = 未命中 × input、**缓存** = 命中 × cache.read、**写出** = completion × output，三者相加。价格表在 `lib/pricing.mjs`，汇率默认 6.69 且每小时自动刷新（`QW_FX_URL` / `QW_FX_TTL_MS`）。`*-free` 档位按 0 计费；未知模型或没有 token 数据的请求显示 `—`，不猜数 |
| 模型代理 | 左栏首行只留节点名 + 换线/重启（1 秒轮询本地状态，不打上游）。延迟/在途/路由规则已去掉；走向口径收进各会话卡头（最新一条），流量按会话算。代理的最后一次错误走右侧弹框提示，并区分「客户端主动断开」这种正常情况 |
| OpenCode Go | 左栏 `opencode` 三行：直连线路的 5 小时 / 本周 / 本月已用百分比与重置时间（开页/F5 拉一次，之后只在点「刷新」时查上游，不轮询）。key 自动跟随 OpenCode 凭据（读 credential 表，兜底 auth.json），无需手动设置。异常（读不到/≥90%）走右侧弹框 |
| 密钥与授权 | 独立居中弹框（和右侧异常提示框分离，点遮罩空白或 Esc 关闭），分四组：面板密码（局域网 Basic，明文回显——能连进面板的人本来就知道密码；改完重启网关）、代理出口/控制口（host:port，保存前本地校验格式，改完自动重启代理）、千问授权（仅 OAuth 一个按钮）、腾讯授权（仅粘贴会话 JSON）。左栏 `密钥与授权【管理】` 一行进这个框（带定位）。**Go 额度与客户端鉴权都跟随 OpenCode**：opencode-go 的 key 直接从 OpenCode 凭据读，拿它调 3001/v1 也放行，不必另建 sk-qw-*；代理专用的 muse-proxy Key 由网关自建并自动同步到 `~/.config/muse-proxy/qw-gateway.key`，删了自动重建。 |

添加账号的流程：`POST /admin/api/login/start` 拿设备授权链接 → 浏览器确认 → 控制台每 3 秒轮询 `login/poll?flowId=` → 授权完成自动入库。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `4021` | 监听端口 |
| `QW_MAX_RETRIES` | `2` | 首次之外的额外尝试次数 |
| `QW_HEADER_TIMEOUT_MS` | `45000` | 首字节超时（会真正中断底层请求） |
| `QW_STREAM_IDLE_MS` | `60000` | 流式空闲超时 |
| `QW_MODEL_COOLDOWN_MS` | `60000` | 上游 429 时对「该账号 × 该模型」的冷却时长（不影响同账号其它模型，也不改账号状态） |
| `QW_QUOTA_RESERVE` | `5.05` | 上游预扣线：剩余低于此值的账号不派单（状态 `quota_low`）。上游一次请求要冻结约 5 积分，余额不够时对所有模型统一回 402 |
| `QW_CACHE_GUARD` | `block` | 大会话缓存失效时的动作：`block` 拦截（返回 409 `cache_stale`）/ `warn` 只记日志与提示 / `off` 关闭 |
| `QW_CACHE_GUARD_MIN_TOKENS` | `120000` | 触发门槛（粗估 token）。低于此规模即便全冷也不贵，不拦 |
| `QW_CACHE_GUARD_WINDOW_MS` | `7200000` | 判定「同一会话连续上下文」的窗口（默认 2 小时）。超出则视为新会话，不拦 |
| `MUSE_PROXY_BASE` | `http://127.0.0.1:8788` | 模型代理（muse-proxy）地址，面板从这里聚合状态 |
| `QW_OPENCODE_TIMEOUT_MS` | `300000` | opencode 线路的总超时（5 分钟）。连 DeepSeek 直连，不经出口代理 |
| `QW_PANEL_PASS` | — | 局域网访问管理页/管理 API 的 HTTP Basic 密码；本机回环免验证；未设置则不启用 |
| `OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | 读 opencode-go 凭据（credential 表，auth.json 为回退） |
| `QW_GO_QUOTA_MS` | `300000` | OpenCode Go 额度缓存时长（失败时 60 秒） |
| `WB_QUOTA_TTL_MS` | `60000` | WB 剩余额度缓存时长（官方计费接口，按会话分桶）。开页/F5 读缓存（空才拉一次），WB 卡「刷新」强制真打 |
| `QW_CTX_PRESSURE_PCT` | `80` | 会话上下文吃紧提醒阈值（最新一条输入占窗口百分比）；同档（按 10 取整）只提醒一次，压缩/新开后自动消失 |
| `WB_SESSION_DIR` | `~/.codebuddy-sessions` | WB 多会话目录：一号一文件 `wb-<uid>.json`，面板自动发现。粘贴导入落这里；老单文件 `~/.codebuddy-session.json` 照读（同 uid 目录优先） |
| `QW_PANEL_QUOTA_MS` | `60000` | 连点「刷新余额」时，服务端两次真打上游的最小间隔 |
| `QW_BALANCE_REFRESH_MS` | `0`（关闭） | 后台定时修正余额的间隔。**默认关闭**：进程空转打上游最容易被风控盯上。要恢复自动修正就设毫秒值 |
| `QW_DIAG_COOLDOWN_MS` | `60000` | 异常诊断的冷却：同一个号失败后最多每分钟查一次真实余额 |
| `MUSE_PROXY_BIN` | `~/.local/bin/muse-proxy` | 被托管的代理脚本路径 |
| `MUSE_PROXY_ENV_FILE` | `~/.config/muse-proxy/env` | 代理的环境变量文件（启动时解析后传给子进程） |
| `MUSE_PROXY_LOG` | `~/.local/share/muse-proxy.log` | 代理子进程输出 |
| `QWENWORK_WASM_PATH` | 同目录 | 签名组件路径 |
| `QWENWORK_CLIENT_VERSION` | `2.1.0` | 伪装用的客户端版本 |

## 请求取消与重试

- **客户端断开就中断上游**：OpenCode 里按 Esc/切会话时，网关会取消上游请求（QW / WB / opencode 三条线都做了）。不取消的话上游会继续生成，token/积分照扣而用户什么都拿不到。
- **发出去之后不换号重试**：首字节超时、流中断、10 分钟总超时都属于「请求可能已在跑」，网关不再换账号重发（muse-proxy 也不再换节点重发），避免同一段 prompt 被扣两次。只有 401/402/429（上游明确拒绝，未开始计费）和尚未发出的 5xx 才重试。
- **同一账号的刷新合流**：并发 401、手动刷新、反代选号同时触发时只跑一份 `refreshAccount`，避免一次性 refresh token 被并发消费导致账号异常。
- **设备头一致**：`X-QwenWork-Platform/Arch` 跟随该账号自己的设备画像，与 `Cosy-MachineOS` 保持一致（此前固定写进程平台，Windows 画像的账号会同时表现成 Linux）。

## 文件边界

```
server.mjs               HTTP / 账号池 / 重试 / 管理 API（单页账号控制台免登录只绑 127.0.0.1）
panel.html               管理页（单文件自带极简样式；panel_template.html 为同内容源码）
lib/                     协议层（账号、签名、聊天转发、指纹、余额）
data/state.json          账号与令牌（首次运行自动生成，勿提交）
data/logs.jsonl          调用流水
qoder_auth_wasm_bg.wasm  签名组件（从官方包提取，勿提交）
```

## 常见问题

**上游回 403 / 没有权限**：账号套餐不含该档位，换档位或换号。

**`max_tokens` 报错**：千问办公上游硬上限 32000，超过要自己夹。

**报「模型 X 的全部 N 个账号正在限流冷却，约 M 秒后自动恢复」**：上游对**该档位**回了 429（典型是
DeepSeek 档位）。这是短时冷却，不是账号坏了、也不是额度耗尽：冷却按「账号 × 模型」记账，同账号的
Qwen 档位照常可用，账号状态也不会被改成 `quota_exhausted`。等 M 秒或换档位即可；嫌等待长可调
`QW_MODEL_COOLDOWN_MS`。

**首帧慢**：这个网关没有前缀缓存，长上下文由 prefill 决定；想要快就把上下文压小或改用带缓存的通道。

**多个账号一起跑会怎样**：手动指定的主力优先（面板点击账号名切换），否则按列表顺序第一个可用号先用，失败换号不会同时压同一个号。

## AI 一键安装

把下面整段丢给 Claude Code / Codex / Cursor：

> 在远端 Linux 机器上帮我部署 qwen-gateway：
> 1. `git clone https://github.com/xcvsfsd/qwen-gateway.git && cd qwen-gateway`
> 2. 下载 `https://assets.qwenwork.cn/release/latest/qwenworkcn-linux-amd64.deb`，用 `dpkg-deb -x` 解开，把 `opt/apps/QwenWorkCN/resources/qoder-auth-wasm/qoder_auth_wasm_bg.wasm` 拷到项目根目录，删掉 deb 和解包目录
> 3. `node server.mjs`（Node ≥ 18.17），确认 `/health` 返回 `wasm:true`
> 4. 用 PM2 常驻：`pm2 start server.mjs --name qwenwork2api && pm2 save`
> 5. 打开 `/`（免登录只绑 127.0.0.1），点「授权登录」完成设备授权

## License

MIT。

本项目是 [jianhx189/qwenwork2api](https://github.com/jianhx189/qwenwork2api)（MIT）的改造版，
在上游基础上重做了控制台（单页卡片看板）、加了人民币计价、大会话缓存失效拦截、
以及本地模型代理（muse-proxy）托管。改造部分见本仓提交历史。

协议层来自 [tianyn1990/qwenwork-magpie](https://github.com/tianyn1990/qwenwork-magpie)（MIT，
与上游同源）；服务层原始实现由 [jianhx](https://github.com/jianhx189) 编写。

本项目只做账号自助接入，请遵守上游服务条款；签名组件不入库，需从官方安装包自行提取。

## 安全

- `data/state.json` 权限 **0600**（内含千问 access/refresh token 与网关 key 明文，同机其他用户不可读；`saveState()` 每次重写都强制 0600）
- **CSRF 防护**：本机回环免鉴权，但写操作（非 GET/HEAD）+ `Origin` 不是本站 → 403。挡掉"浏览器里任意恶意网页打 127.0.0.1:3001"。curl/脚本不发 Origin，不受影响
- `/v1/*` 需 Bearer key（网关 key 或 OpenCode 的 opencode-go key）；8788 只监听 127.0.0.1
- 面板密码在 API 里明文回显（能连进面板的人本来就知道密码）；3001 绑 0.0.0.0，Basic 为明文，仅限可信局域网
- `logs.jsonl` >8MB 自动清空；会话/诊断类内存表每 10 分钟清 6 小时未活动的条目

## 部署注意（新环境）

1. **wasm 签名文件不在仓库**（`.gitignore` 排除 `*.wasm`）：必须从官方千问办公 App 提取
   `qoder_auth_wasm_bg.wasm`，落到项目根或用 `QWENWORK_WASM_PATH` 指定。缺它 3001 能起但所有千问请求 503
2. 需要 Node ≥18 与 Python 3 双运行时
3. 两个 env：`~/.config/qw-gateway/env`（PORT/HOST/QW_PANEL_PASS）、`~/.config/muse-proxy/env`（出口/控制口）
4. `scripts/install.sh` 会检测 `qw-gateway` 是否已接管代理：**若已接管则不再 enable `muse-proxy.service`**，避免抢 8788 造成无穷重启
5. 出口代理是局域网地址（现 `192.168.34.201:7897`），换环境必改；**只有 muse 模型**直连 opencode.ai 会 403 RegionError，必须走出口。`deepseek-v4.1-flash` 走 opencode 线时是**直连 opencode.ai，不经出口代理**（不需要，也不该多这一跳）。

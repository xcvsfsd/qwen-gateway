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
- **积分与钱包读取**：账号卡直接显示 `balance` 与各钱包余额（含有效期）。**全部改为手动刷新**——面板不自动打上游，避免被当成高频探测；只有点「刷新余额」/「刷新」才查询，卡片上会显示上次刷新于多久前。
- **异常时自动诊断**：请求前不补刷余额（宁可偶尔选到没额度的号、由上游 402 拒绝），只有**请求真的失败**时才去查一次真实余额，判断是「欠费」还是「余额够但上游拒绝」，结论弹框直说，例如「查完后确认该号余额已低于预扣线，这就是请求失败的原因；余额 4.89 → 4.89」。同一个号每分钟最多诊断一次。
- **模型代理层并入本面板**：同页展示 muse-proxy（127.0.0.1:8788）的出口节点、延迟、流量、在途与路由，可测速换最快/重启代理。
- **一个服务跑两层**：muse-proxy（8788）由网关拉起并看门狗重拉，systemd 只留 `qw-gateway.service` 一个单元；代理挂了日志进 `~/.local/share/muse-proxy.log`。
- **导入已有登录态**：`POST /admin/api/import {access, refresh?, uid?}` 可直接把客户端解出来的 token 灌进来，不用重新授权。
- **每日领取已下线**：prod 主栈没有领取路由（两个号都是 unsupported）相关按钮/定时/接口全部删除。
- **客户端指纹可切换**：一号一盐一 `machineId`，平台/架构稳定派生，客户端版本永远跟运行时一致；控制台可单号换指纹。
- **多账号轮转**：号池按剩余积分优先挑，401 自动续期、5xx 换号重试，已向客户端写字节后绝不重试（不会重复输出）。上游 429 只冷却「该账号 × 该模型」（`QW_MODEL_COOLDOWN_MS`，默认 60s），不会把整个账号标成额度耗尽，也不影响同账号的其它档位。
- **响应模型名改写**：上游返回内部档位名，转发时改回你请求的模型名，客户端只看到自己选的那个。

## 支持的模型（13 个，对外名 = 上游键 1:1）

以客户端「模型设置」实测为准（2026-12-10）：`qwen4-max` / `qwen3.8-max-preview` /
`qwen3.8-flash` / `minimax-m4` / `step-5` / `glm-5.4` / `ling-3.1-flash` /
`deepseek-flash` / `deepseek-v4-pro` / `glm-5.3` / `glm-5.3-flash` /
`kimi-k3.1-pro` / `minimax-m3.1-flash`。旧别名已删，误调回 400 并列出可用名。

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
Model    : qwen3.8-flash
```

## 控制台

| 页面 | 内容 |
|---|---|
| 账号 | 授权登录 / 粘贴导入 / 换指纹 / 删除；顶部汇总「今日已用 总积分」与各账号用量（按账号色区分）；当前主力号始终排第一位（点击账号名切换，持久化到 state.json）。**余额不自动刷新**：区头有「刷新余额」按钮，只在点击时打上游（`QW_PANEL_QUOTA_MS` 仍是服务端的最小间隔，防止连点） |
| 最近请求 | **全部经过 8788 的请求**，按会话渲染成**卡片网格**（1920 宽每行 2~3 张，一屏看全所有会话，不用逐个展开）：卡片按该会话总价降序，头部是会话名 + 总价 + **模型首字节三档**（最小/最大/平均，只统计本卡内成功请求），卡内是最近 10 条。列：时间 / 路由 / 模型 / token / 缓存 / **价格** / 首字 / 耗时 / 结果，1 秒刷新，新行高亮。路由口径：走 QW 网关的显示 `qwen-<账号>`（如 qwen-3008），`/zen/go` 直连显示 `go`、经代理显示 `go-proxy`。会话名取自 OpenCode 会话库的标题（`x-opencode-session-id`），查不到标题的显示「会话 · 尾 4 位」。页面不限宽（只适配 1920 屏），左列固定 300px |
| 请求价格 | 按模型官网标准价（USD / 百万 token）折算人民币：**写入** = 未命中 × input、**缓存** = 命中 × cache.read、**写出** = completion × output，三者相加。价格表在 `lib/pricing.mjs`，汇率默认 6.69 且每小时自动刷新（`QW_FX_URL` / `QW_FX_TTL_MS`）。`*-free` 档位按 0 计费；未知模型或没有 token 数据的请求显示 `—`，不猜数 |
| 模型代理 | 出口节点 / 延迟 / 累计流量 / 在途 / 路由规则，跟随 1 秒轮询刷新。另有两行用量：**今日缓存命中**（进程内按自然日累计，落盘跨重启保留）与**近 30 分钟花费**（按标价逐条算出的人民币合计 + 冷启动数）。代理只保留最近 200 条：请求密集时这 200 条不到 30 分钟，此时金额只是下限，副标题改显「近 N 分钟」（N 为实际覆盖时长），悬停还会给出按此速率折算的 30 分钟估算。代理的最后一次错误不再常驻卡片，改由右侧弹框提示，并区分「客户端主动断开」这种正常情况 |
| OpenCode Go | 直连线路的 5 小时 / 本周 / 本月已用百分比与重置时间（5 分钟缓存） |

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
| `QW_PANEL_PASS` | — | 局域网访问管理页/管理 API 的 HTTP Basic 密码；本机回环免验证；未设置则不启用 |
| `OPENCODE_DB` | `~/.local/share/opencode/opencode.db` | 读 opencode-go 凭据（credential 表，auth.json 为回退） |
| `QW_GO_QUOTA_MS` | `300000` | OpenCode Go 额度缓存时长（失败时 60 秒） |
| `QW_PANEL_QUOTA_MS` | `60000` | 连点「刷新余额」时，服务端两次真打上游的最小间隔 |
| `QW_BALANCE_REFRESH_MS` | `0`（关闭） | 后台定时修正余额的间隔。**默认关闭**：进程空转打上游最容易被风控盯上。要恢复自动修正就设毫秒值 |
| `QW_DIAG_COOLDOWN_MS` | `60000` | 异常诊断的冷却：同一个号失败后最多每分钟查一次真实余额 |
| `MUSE_PROXY_BIN` | `~/.local/bin/muse-proxy` | 被托管的代理脚本路径 |
| `MUSE_PROXY_ENV_FILE` | `~/.config/muse-proxy/env` | 代理的环境变量文件（启动时解析后传给子进程） |
| `MUSE_PROXY_LOG` | `~/.local/share/muse-proxy.log` | 代理子进程输出 |
| `QWENWORK_WASM_PATH` | 同目录 | 签名组件路径 |
| `QWENWORK_CLIENT_VERSION` | `2.1.0` | 伪装用的客户端版本 |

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

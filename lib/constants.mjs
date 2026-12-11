export const PROVIDER_ID = 'qwenwork-community'
export const GATEWAY = 'https://gateway.qwenwork.cn'
export const CLIENT_ID = 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb'
export const REDIRECT_URI = 'qwenwork-cn://'
export const ACCOUNT_PATH = '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing'
export const REFRESH_PATH = '/api/v1/deviceToken/refresh'
export const FALLBACK_VERSION = '2.1.0'
export const FALLBACK_RELEASE = '2.1.0-26111315'
// 档位名来自官方客户端 1.3.x 的 modelSelector 枚举：
//   LITE qwork-lite · STANDARD qwork-auto · ADVANCED qwork-advanced · PREMIUM qwork-ultimate
//   SAFETY safety · PITAYA q35model_preview · QWEN qmodel · QWEN_LATEST qmodel_latest
// display 名取自客户端 resources/dynamic-text/qwenwork.json，换版本要按同一位置复核。
const T = { input: ['text', 'image'], output: ['text'] }
const M1 = { context: 1000000, output: 8192 }  // 实测目录里多数档 maxIn=100 万
const M5 = { context: 500000, output: 8192 }   // minimax-m4 maxIn=50 万
export const MODELS = {
  // 上游注册表 = 客户端「模型设置」13 个（2026-12-10），display 照客户端显示名。
  'qwen4-max': { name: 'Qwen4-Max', display: 'Qwen4-Max', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'qwen3.8-max-preview': { name: 'Qwen3.8-Max', display: 'Qwen3.8-Max', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'qwen3.8-flash': { name: 'Qwen3.8-Flash', display: 'Qwen3.8-Flash', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'minimax-m4': { name: 'MiniMax-M4', display: 'MiniMax-M4', reasoning: true, tool_call: true, modalities: T, limit: M5 },
  'step-5': { name: 'Step-5', display: 'Step-5', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'glm-5.4': { name: 'GLM-5.4', display: 'GLM-5.4', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'ling-3.1-flash': { name: 'Ling-3.1-Flash', display: 'Ling-3.1-Flash', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  // DeepSeek 官方 V4.1-Flash，当前线上快照是 1017（2026-10-17 发布）。
  // 上游键仍叫 deepseek-flash（DeepSeek 官方也没改名），display 带上 1017 便于对账。
  'deepseek-flash': { name: 'DeepSeek-V4.1-Flash-1017', display: 'DeepSeek-V4.1-Flash-1017', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'deepseek-v4-pro': { name: 'Deepseek-V4-Pro', display: 'Deepseek-V4-Pro', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'glm-5.3': { name: 'GLM-5.3', display: 'GLM-5.3', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'glm-5.3-flash': { name: 'GLM-5.3-Flash', display: 'GLM-5.3-Flash', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'kimi-k3.1-pro': { name: 'Kimi-K3.1-Pro', display: 'Kimi-K3.1-Pro', reasoning: true, tool_call: true, modalities: T, limit: M1 },
  'minimax-m3.1-flash': { name: 'MiniMax-M3.1-Flash', display: 'MiniMax-M3.1-Flash', reasoning: true, tool_call: true, modalities: T, limit: M1 },
}

// 目录同步：补上官方新增/改名的上游键（只增不减，本地别名不受影响）。
// display/limit 尽量取目录里的真实声明，拿不到就用保守默认。
export function registerCatalogModel(key, meta = {}) {
  if (!key || MODELS[key]) return false
  const display = typeof meta.display === 'string' && meta.display ? meta.display : key
  const maxIn = Number.isFinite(meta.maxIn) && meta.maxIn > 0 ? Math.floor(meta.maxIn) : 131072
  MODELS[key] = { name: display, display, reasoning: true, tool_call: true, modalities: T, limit: { context: maxIn, output: 8192 } }
  return true
}


export function clientHeaders(runtime = {}) {
  const version = runtime.version || FALLBACK_VERSION
  const release = runtime.releaseVersion || FALLBACK_RELEASE
  // 平台/架构必须跟这个账号自己的设备画像一致：chat 请求里的 Cosy-MachineOS
  // 已经按账号设备填了，如果这里永远写 process.platform（linux），同一个账号
  // 会同时表现成「Windows 机器」和「Linux 客户端」，风控上属于自相矛盾。
  const platform = runtime.platform || process.platform
  const arch = runtime.arch || process.arch
  return {
    Accept: 'application/json',
    'User-Agent': `QwenWork/${version}`,
    'X-QwenWork-Version': version,
    'X-QwenWork-Release-Version': release,
    'X-QwenWork-Build': release.split('-').at(-1),
    'X-QwenWork-Platform': platform,
    'X-QwenWork-Arch': arch,
    'X-QwenWork-Channel': 'stable',
    'X-QwenWork-App-Mode': 'standard',
  }
}

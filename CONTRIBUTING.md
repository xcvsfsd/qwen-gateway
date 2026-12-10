# 开发与推送约定

## 这个仓库是什么

[jianhx189/qwenwork2api](https://github.com/jianhx189/qwenwork2api)（MIT）的改造版。
上游原文与协议层的来源见 README 的 License 段。

## 分支与远程

本仓只维护 `main`。两个 remote：

| remote | 地址 | 用途 |
|---|---|---|
| `origin` | `github.com/xcvsfsd/qwen-gateway` | 本仓，正常 push 的目标 |
| `upstream` | `github.com/jianhx189/qwenwork2api` | 只是上游参考，**push 地址已被置为禁用串** |

`upstream` 的 push URL 是 `DISABLED-push-to-upstream-not-allowed`，
所以 `git push upstream` 会直接失败而不是误推到别人仓库。
**不要**把它改回真实地址，除非确实要往上游提 PR（那种情况走 fork + PR 流程）。

拉上游更新：

```bash
git fetch upstream
git log --oneline upstream/main -5   # 看有什么新东西
# 需要的话 cherry-pick 或 merge，再 push 到 origin
```

## 提交身份

- 提交作者固定 `liaozs <lzslov@qq.com>`（`git config user.name/user.email` 已是这个）。
- 不要用 `--author` 指定别人。历史上有过一次硬编码他人身份、导致 76 个提交要
  filter-branch 重写并 force push 的事故。

## 推送前

1. `npm test` 要全绿（当前 45 条）。
2. `panel.html` 与 `panel_template.html` 必须逐字节一致：
   ```bash
   cp panel.html panel_template.html && cmp panel.html panel_template.html
   ```
3. 不要提交 `data/`：里面有 `state.json`（账号 access token、API key）和
   `logs.jsonl`。仓库根 `.gitignore` 已排除，别用 `git add -f` 绕过。
4. 签名组件 `qoder_auth_wasm_bg.wasm` 不入库（需从官方安装包自行提取）。
5. 改动里不要出现内网 IP、账号邮箱、真实令牌。提交前自查：
   ```bash
   git diff --cached | grep -nE '192\.168\.|10\.[0-9]+\.|oc_sk_|Bearer [A-Za-z0-9_-]{25,}'
   ```

## 提交风格

一个提交讲清一件事，标题用 `feat:` / `fix:` / `refactor:` / `docs:` 前缀，
正文说明**为什么**改（现象、根因、取舍），而不只是改了什么。
关键逻辑和不变量要写注释——尤其是那些"看起来可以简化、但简化就会出错"的地方
（例如缓存失效拦截里"拦截时也要更新指纹"，少了它用户重试永远过不去）。
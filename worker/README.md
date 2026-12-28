# Cloudflare Workers 版

单模块 Worker：内嵌 `frontend/dist` 静态资源（gzip+base64）+ 占卜 API，
是 FastAPI 后端（`src/`）的 TypeScript/JS 移植，接口契约保持一致。

三种调用模式：

- **服务端预置 DeepSeek（邀请码）**：请求不带 `x-api-key`、带请求头
  `x-site-password` 填内测邀请码时走站长预置的 DeepSeek Key，该码须存在于
  机密 `USER_CODES` 中，否则 401「邀请码无效」（错码不降级为游客）；
  码对但机密 `API_KEY` 未配置返回 503。按码计每日次数（`dailyLimit`，
  缺省 30/天，北京时间零点重置），计数键只用邀请码的 SHA-256 摘要，不落明文。
  默认 `API_BASE=https://api.deepseek.com`、`API_MODEL=deepseek-flash`、
  `API_STYLE=chat`，均可被同名 env 变量覆盖（chat completions 最终拼为
  `https://api.deepseek.com/v1/chat/completions`，不会双 `/v1`）。
- **游客免费**：既不带邀请码也不带 `x-api-key` 时走服务端预置 Key，
  每 IP 每天 3 次、全站每天共 300 次（北京时间零点重置，计数键用 IP 的
  SHA-256 摘要）；超任一上限返回 429 提示填邀请码或自己的 Key。
  限额逻辑在 `src/guest.js`，单测 `node --test worker/test/guest.test.mjs`。
- **BYOK**：请求带 `x-api-key`（用户自己的 Key）时按原逻辑走，不需要访问
  邀请码；`x-api-url`、`x-api-model`、`x-api-style`（chat|responses|messages）、
  `x-api-temperature`、`x-api-reasoning-effort` 均可自定义。限流 60 次/小时/IP。

响应 SSE，`data:` 为 JSON 字符串增量，错误事件 `event: FatalError`。
`GET /api/v1/settings` 返回前端启动配置（默认 DeepSeek 地址/模型、限流、
`server_api_enabled`、`guest_daily_limit`、`guest_global_limit`）；`GET /health` 返回 `ok`。

## 机密配置（站长在 Cloudflare 后台填，勿写进仓库）

Workers & Pages → `tarot` → 设置 → 变量和机密，添加两个机密：
`API_KEY`（DeepSeek 平台创建的 Key）和 `USER_CODES`（每人一个邀请码的
JSON，键为邀请码、值为姓名与每日上限，家人可设更高额度），例如：

```json
{"family-example-code":{"name":"家人","dailyLimit":200},"beta01-example-code":{"name":"内测01","dailyLimit":30}}
```

邀请码自己编、每人一个、分别发给对应的人，在站点设置页「内测邀请码」填写。
增删用户或改额度：改这个机密的值保存即可，无需重新部署。
通过 API 上传新版 Worker 时 metadata 必须带
`keep_bindings: ["secret_text", "plain_text"]`，否则会清掉已填机密。

26 种占卜的 system prompt 由 `scripts/gen-prompts.py` 从 `src/divination/*.py`
用 AST 提取生成 `src/prompts.js`；user prompt 拼装在 `src/divination.js` 逐类型对照原
`build_prompt`，四柱计算用 `lunar-javascript`（`lunar_python` 的 JS 对应库）。

## 构建与部署

```bash
cd frontend && pnpm install && VITE_SITE_URL=https://tarot.victorhkok.cn pnpm build
cd .. && python3 worker/scripts/gen-prompts.py && node worker/scripts/build.mjs
# 产物 worker/dist/worker.js，用 wrangler deploy 或 Cloudflare API 上传
# （metadata 带 keep_bindings 保留机密），
# 再给 tarot.victorhkok.cn/* 加 Worker 路由 + 代理 AAAA 占位记录（100::）
```

## 邀请码生成与写入

```bash
node worker/scripts/gen-user-codes.mjs                # 首次初始化清单并打印 JSON
node worker/scripts/gen-user-codes.mjs --add 内测11:30 # 加人（名称:每日上限）
node worker/scripts/gen-user-codes.mjs --remove 内测03 # 删人
node worker/scripts/gen-user-codes.mjs --list          # 查看清单
node worker/scripts/gen-user-codes.mjs --write         # 写入 Cloudflare 机密 USER_CODES
```

清单存 `worker/user-codes.local.json`（已 gitignore，另存一份 Bitwarden）。
`--write` 需要 wrangler 已登录，或环境变量 `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`。

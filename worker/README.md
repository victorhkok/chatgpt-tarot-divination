# Cloudflare Workers 版

单模块 Worker：内嵌 `frontend/dist` 静态资源（gzip+base64）+ BYOK 占卜 API，
是 FastAPI 后端（`src/`）的 TypeScript/JS 移植，接口契约保持一致：

- `POST /api/divination` — 请求头 `x-api-key`（必填，用户自己的 Key）、
  `x-api-url`、`x-api-model`、`x-api-style`（chat|responses|messages）、
  `x-api-temperature`、`x-api-reasoning-effort`；响应 SSE，`data:` 为 JSON 字符串增量，
  错误事件 `event: FatalError`。无服务端 Key，没填 Key 返回 403 提示去设置页配置。
- `GET /api/v1/settings` — 前端启动配置（登录关闭，限流 60 次/小时/IP，Cache API 近似计数）。
- `GET /health` — `ok`。

26 种占卜的 system prompt 由 `scripts/gen-prompts.py` 从 `src/divination/*.py`
用 AST 提取生成 `src/prompts.js`；user prompt 拼装在 `src/divination.js` 逐类型对照原
`build_prompt`，四柱计算用 `lunar-javascript`（`lunar_python` 的 JS 对应库）。

## 构建与部署

```bash
cd frontend && pnpm install && VITE_SITE_URL=https://tarot.victorhkok.cn pnpm build
cd .. && python3 worker/scripts/gen-prompts.py && node worker/scripts/build.mjs
# 产物 worker/dist/worker.js，用 wrangler deploy 或 Cloudflare API 上传，
# 再给 tarot.victorhkok.cn/* 加 Worker 路由 + 代理 AAAA 占位记录（100::）
```

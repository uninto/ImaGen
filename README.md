# ImaGen

Vite + React 单页应用（`src/`）+ EdgeOne Node 云函数（`cloud-functions/`，挂在 `/api` 下）。

## 环境变量（云函数经 `context.env` 读取）

| 变量 | 说明 |
|---|---|
| `OPENAI_BASE_URL` | 自建反代基址，**含 `/v1`**，如 `https://<反代域名>/v1`。未配置时生成接口返回 `config` 错误事件，不回落到 OpenAI 官方地址 |
| `OPENAI_SITE_KEY` | 站点 Key。访客未带自带 Key 时使用，受站点额度约束；只在云函数里读取，**不要加 `VITE_` 前缀**（否则会被打进前端）。未配置时无自带 Key 的请求返回 `missing_key` 错误事件 |
| `SITE_DAILY_IMAGE_LIMIT` | 每个访客 IP 每天可用站点 Key 产出的图像张数，默认 `5`；一个 GIF 计 1 张，失败不计，北京时间 0 点重置。非正整数时站点 Key 请求返回 `config` 错误事件 |

站点额度计数存在 EdgeOne Blob 的 `site-quota` 存储（强一致读）。访客 IP 只取平台注入的 `context.clientIp`。

## 生成接口事件（SSE）

`POST /api/generate` 请求体 `{ prompt, image?, markup? }`：带 `image: { b64, format }`（format 为 png、webp 或 jpeg）即为编辑，经 Images 编辑端点以该图像为输入，产生它的**派生**；不带则从提示词直接出图。`markup: { b64, format: 'png' }` 是圈画在 `image` 上的透明标注层（与源图像同尺寸），用于标注引导编辑；须配 `image`，不能与蒙版同用。依次推送：`preview`（中间预览图，可有多张）→ `done`（最终图像与 usage）或 `error`。`error.category` 为 `timeout`（临近云函数 120 秒上限时主动结束，默认 110 秒）、`upstream`（`reason` 细分：`invalid_key`、`moderation_blocked`、`insufficient_balance`、`rate_limited`、`unavailable`、`other`）等。

## 脚本

- `npm run dev`：Vite 开发服务器；`/api/generate`、`/api/quota` 由 vite.config.ts 的开发中间件交给云函数 handler，env 取自本机环境变量（Blob 未接入，站点 Key 路径会报 `quota_unavailable`）
- `npm test`：vitest（生成接口：假上游 + 内存计数存储；工作站模块：fake-indexeddb）
- `npm run build` / `npm run typecheck`

工具链需要 Node ≥22.12（vitest 5）；云函数代码只用 Node 20 运行时已有的 API。

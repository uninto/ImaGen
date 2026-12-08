# ImaGen

Vite + React 单页应用（`src/`）+ EdgeOne Node 云函数（`cloud-functions/`，挂在 `/api` 下）。

## 环境变量（云函数经 `context.env` 读取）

| 变量 | 说明 |
|---|---|
| `OPENAI_BASE_URL` | 自建反代基址，**含 `/v1`**，如 `https://<反代域名>/v1`。未配置时生成接口返回 `config` 错误事件，不回落到 OpenAI 官方地址 |
| `OPENAI_SITE_KEY` | 站点 Key。访客未带自带 Key 时使用，受站点额度约束；只在云函数里读取，**不要加 `VITE_` 前缀**（否则会被打进前端）。未配置时无自带 Key 的请求返回 `missing_key` 错误事件 |
| `SITE_DAILY_IMAGE_LIMIT` | 每个访客 IP 每天可用站点 Key 产出的图像张数，默认 `5`；一个 GIF 计 1 张，失败不计，北京时间 0 点重置。非正整数时站点 Key 请求返回 `config` 错误事件 |
| `SITE_DAILY_BUDGET_USD` | 全站每天站点 Key 的花费上限（美元），默认 `5`；北京时间 0 点重置。预检时剩余预算不足以支付本次最大花费就在发往上游前返回 `budget_exceeded` 错误事件；完成后按上游 usage 扣减，失败或超时不扣；Blob 无事务，并发时可能少量超出。非正数时返回 `config` 错误事件 |
| `SITE_PRICE_TABLE` | 价格表 JSON，只需写要覆盖的项，如 `{"maxOutputTokensPerImage":8000}`。字段：`inputTextPerMTok`（5）、`inputImagePerMTok`（8）、`outputPerMTok`（30）为每 1M token 美元价；`maxInputTokensPerImage`（10000）为预检估算用的编辑请求单张输入图像 token 上限；`maxOutputTokensPerImage`（10000）、`maxOutputTokensPerGif`（90000）为预检估算用的单张输出 token 上限；`svgPerMTok`（30）为 SVG 作者模型（`svg_usage`）每 1M token 美元价，`maxSvgTokens`（50000）为预检估算用的单次 SVG 作者模型 token 上限，SVG 应答缺 `svg_usage` 时按该上限结算（作者模型费率官方未给，默认按图像输出价保守取）。官方没有 2.6 各尺寸×画质的静态 token 表，上限按历史高位留余量取，应按线上 usage 校准。JSON 无效、含未知字段或非正数时返回 `config` 错误事件 |

站点额度计数和全站当日花费（整数微美元）存在 EdgeOne Blob 的 `site-quota` 存储（强一致读）。访客 IP 只取平台注入的 `context.clientIp`。

## 生成接口事件（SSE）

`POST /api/generate` 请求体 `{ prompt, n?, outputFormat?, frameCount?, image?, mask?, markup? }`：`n` 为 1–4；`outputFormat` 为 `png`（缺省）、`svg` 或 `gif`，SVG 只能 `n=1`；`frameCount` 仅 GIF 使用，2–16，缺省 9。带 `image: { b64, format }`（format 为 png、webp 或 jpeg）即为编辑，经 Images 编辑端点以该图像为输入，产生它的**派生**；不带则从提示词直接出图。编辑可输出 PNG 或 GIF，暂不支持 SVG；`mask` 为带透明通道的 PNG 蒙版，GIF 输出不支持蒙版。`markup: { b64, format: 'png' }` 是圈画在 `image` 上的透明标注层（与源图像同尺寸），用于标注引导编辑；须配 `image`，不能与蒙版同用。生成与编辑（含 SVG、GIF）同样先经过额度与预算预检。依次推送：`preview`（中间预览图，可有多张）→ `done`（最终图像与 usage；SVG 另带 `svgUsage`）或 `error`。SVG 和 GIF 上游不支持流式，没有 `preview`，直接推送 `done` 或 `error`。`error.category` 为 `quota_exhausted`（该 IP 今日张数用完）、`budget_exceeded`（全站今日预算不足，未发往上游）、`timeout`（临近云函数 120 秒上限时主动结束，默认 110 秒）、`upstream`（`reason` 细分：`invalid_key`、`moderation_blocked`、`insufficient_balance`、`rate_limited`、`unavailable`、`other`）等。

## 脚本

- `npm run dev`：Vite 开发服务器；`/api/generate`、`/api/quota` 由 vite.config.ts 的开发中间件交给云函数 handler，env 取自本机环境变量（Blob 未接入，站点 Key 路径会报 `quota_unavailable`）
- `npm test`：vitest（生成接口：假上游 + 内存计数存储；工作站模块：fake-indexeddb）
- `npm run build` / `npm run typecheck`

工具链需要 Node ≥22.12（vitest 5）；云函数代码只用 Node 20 运行时已有的 API。

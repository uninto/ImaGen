# ImaGen

Vite + React 单页应用（`src/`）+ EdgeOne Node 云函数（`cloud-functions/`，挂在 `/api` 下）。

## 环境变量（云函数经 `context.env` 读取）

| 变量 | 说明 |
|---|---|
| `OPENAI_BASE_URL` | 自建反代基址，**含 `/v1`**，如 `https://<反代域名>/v1`。未配置时生成接口返回 `config` 错误事件，不回落到 OpenAI 官方地址 |

## 脚本

- `npm run dev`：Vite 开发服务器；`/api/generate` 由 vite.config.ts 的开发中间件交给云函数 handler，env 取自本机环境变量
- `npm test`：vitest（生成接口：假上游 + 内存计数存储；工作站模块：fake-indexeddb）
- `npm run build` / `npm run typecheck`

工具链需要 Node ≥22.12（vitest 5）；云函数代码只用 Node 20 运行时已有的 API。

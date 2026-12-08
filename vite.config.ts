import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { Readable } from 'node:stream'

// 本地开发：把 /api/generate、/api/quota 交给云函数 handler，env 取自本地环境变量（生产由 EdgeOne 路由和注入）
// shortcut: 本地 vite 下 Blob 未登录 link，站点 Key 路径会报 quota_unavailable；要验站点额度用 edgeone makers dev
function cloudFunctionsDev(mode: string): Plugin {
  return {
    name: 'imagen-cloud-functions-dev',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        const route = /^\/api\/(generate|quota)(?:\?|$)/.exec(req.originalUrl ?? '')?.[1]
        if (!route) return next()
        const mod = await server.ssrLoadModule(`/cloud-functions/api/${route}.ts`)
        const handler = mod[req.method === 'GET' ? 'onRequestGet' : 'onRequestPost']
        if (!handler) return void res.writeHead(405).end()
        const request = new Request(`http://localhost${req.originalUrl}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : (Readable.toWeb(req) as ReadableStream),
          duplex: 'half',
        } as RequestInit)
        const response: Response = await handler({ request, env: loadEnv(mode, process.cwd(), ''), clientIp: req.socket.remoteAddress })
        res.writeHead(response.status, Object.fromEntries(response.headers))
        if (response.body) Readable.fromWeb(response.body as any).pipe(res)
        else res.end()
      })
    },
  }
}

export default defineConfig(({ mode }) => ({
  base: process.env.EDGEONE_PREVIEW_ASSET_PREFIX || '/',
  plugins: [react(), cloudFunctionsDev(mode)],
  test: { include: ['test/**/*.test.ts'] },
}))

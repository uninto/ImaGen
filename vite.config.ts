import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { Readable } from 'node:stream'

// 本地开发：把 /api/generate 交给云函数 handler，env 取自本地环境变量（生产由 EdgeOne 路由和注入）
function cloudFunctionsDev(mode: string): Plugin {
  return {
    name: 'imagen-cloud-functions-dev',
    configureServer(server) {
      server.middlewares.use('/api/generate', async (req, res) => {
        const { onRequestPost } = await server.ssrLoadModule('/cloud-functions/api/generate.ts')
        const request = new Request(`http://localhost${req.originalUrl}`, {
          method: req.method,
          headers: req.headers as Record<string, string>,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : (Readable.toWeb(req) as ReadableStream),
          duplex: 'half',
        } as RequestInit)
        const response: Response = await onRequestPost({ request, env: loadEnv(mode, process.cwd(), ''), clientIp: req.socket.remoteAddress })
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

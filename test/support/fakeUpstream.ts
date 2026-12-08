import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface UpstreamRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: any
}

type Reply = (req: UpstreamRequest) => { status: number; body: unknown }

/** 假上游：替代反代基址后的 OpenAI Images API，记录收到的请求并按 reply 应答。 */
export async function startFakeUpstream(reply: Reply) {
  const requests: UpstreamRequest[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const request = { method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined }
    requests.push(request)
    const { status, body } = reply(request)
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

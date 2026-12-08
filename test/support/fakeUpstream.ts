import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface UpstreamRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: any
}

export interface SseFrame { event: string; data: unknown }

/** body：一次性 JSON 应答，先等 hold 落定再写出；sse：逐帧写出 SSE，写完后等 hold 落定再结束（永不落定即模拟上游卡住）。 */
type Reply = (req: UpstreamRequest) => { status: number; body: unknown; hold?: Promise<void> } | { status: 200; sse: SseFrame[]; hold?: Promise<void> }

/** 假上游：替代反代基址后的 OpenAI Images API，记录收到的请求并按 reply 应答。 */
export async function startFakeUpstream(reply: Reply) {
  const requests: UpstreamRequest[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const request = { method: req.method!, url: req.url!, headers: req.headers, body: raw ? JSON.parse(raw) : undefined }
    requests.push(request)
    const answer = reply(request)
    if ('body' in answer) await answer.hold
    if ('body' in answer) return void res.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const { event, data } of answer.sse) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    await answer.hold
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections() // 卡住的 SSE 连接不会自行结束
      }),
  }
}

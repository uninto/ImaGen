import { createGenerate } from '../../cloud-functions/api/generate.ts'
import { memoryStore } from './memoryStore.ts'
import type { CountStore } from '../../cloud-functions/api/_siteQuota.ts'

export interface SseEvent { event: string; data: any }

interface GenerateCall {
  env: Record<string, string | undefined>
  body: unknown
  ownKey?: string
  now?: Date
  store?: CountStore
  /** EdgeOne 注入的访客地址；传 null 模拟平台未注入 */
  clientIp?: string | null
  headers?: Record<string, string>
  timeoutMs?: number
}

/** 以 EdgeOne context 的形状调用生成接口，返回尚未读取的 SSE 响应。 */
export async function openGenerate(opts: GenerateCall) {
  const store = opts.store ?? memoryStore()
  const onRequestPost = createGenerate({ store, now: () => opts.now ?? new Date(), timeoutMs: opts.timeoutMs })
  const headers: Record<string, string> = { 'content-type': 'application/json', ...opts.headers }
  if (opts.ownKey) headers['x-own-key'] = opts.ownKey
  const response = await onRequestPost({
    request: new Request('http://localhost/api/generate', { method: 'POST', headers, body: opts.body === undefined ? 'not json' : JSON.stringify(opts.body) }),
    env: opts.env,
    clientIp: opts.clientIp === null ? undefined : (opts.clientIp ?? '203.0.113.9'),
  })
  return { response, store }
}

/** 边读边拆 SSE 帧，每拆出一帧就产出一个事件。 */
export async function* readEvents(response: Response): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of response.body!) {
    buffer += decoder.decode(chunk, { stream: true })
    let end: number
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      const event = /^event: (.*)$/m.exec(frame)?.[1] ?? ''
      const data = /^data: (.*)$/m.exec(frame)?.[1]
      yield { event, data: data ? JSON.parse(data) : undefined }
    }
  }
}

/** 调用生成接口并读完整个 SSE 流。 */
export async function callGenerate(opts: GenerateCall) {
  const { response, store } = await openGenerate(opts)
  const [forText, forEvents] = response.body!.tee()
  const events: SseEvent[] = []
  const text = new Response(forText).text()
  for await (const event of readEvents(new Response(forEvents))) events.push(event)
  return { response, text: await text, events, store }
}

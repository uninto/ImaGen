import { createGenerate } from '../../cloud-functions/api/generate.ts'
import { memoryStore } from './memoryStore.ts'

export interface SseEvent { event: string; data: any }

/** 以 EdgeOne context 的形状调用生成接口，读完 SSE 流并拆成事件。 */
export async function callGenerate(opts: {
  env: Record<string, string | undefined>
  body: unknown
  ownKey?: string
  now?: Date
}) {
  const store = memoryStore()
  const onRequestPost = createGenerate({ store, now: () => opts.now ?? new Date() })
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.ownKey) headers['x-own-key'] = opts.ownKey
  const response = await onRequestPost({
    request: new Request('http://localhost/api/generate', { method: 'POST', headers, body: opts.body === undefined ? 'not json' : JSON.stringify(opts.body) }),
    env: opts.env,
    clientIp: '203.0.113.9',
  })
  const text = await response.text()
  const events: SseEvent[] = text
    .split('\n\n')
    .filter(Boolean)
    .map((frame) => {
      const event = /^event: (.*)$/m.exec(frame)?.[1] ?? ''
      const data = /^data: (.*)$/m.exec(frame)?.[1]
      return { event, data: data ? JSON.parse(data) : undefined }
    })
  return { response, text, events, store }
}

// 调用生成接口并解析 SSE 帧。

export type GenerateEvent =
  | { event: 'done'; data: { images: { b64: string; format: string }[]; usage?: unknown } }
  | { event: 'error'; data: { category: string; message: string } }

export async function requestGeneration(prompt: string, ownKey: string): Promise<GenerateEvent[]> {
  const response = await fetch('/api/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-own-key': ownKey },
    body: JSON.stringify({ prompt }),
  })
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error(`生成接口返回了意外的响应（HTTP ${response.status}）`)
  }
  // shortcut: 读完整个响应再拆帧；接入中间预览事件时改为边读边拆
  const text = await response.text()
  return text
    .split('\n\n')
    .filter((frame) => frame.trim())
    .map((frame) => ({
      event: /^event: (.*)$/m.exec(frame)?.[1],
      data: JSON.parse(/^data: (.*)$/m.exec(frame)?.[1] ?? 'null'),
    })) as GenerateEvent[]
}

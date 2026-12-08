// 调用生成接口并解析 SSE 帧。

export interface SiteQuota {
  remaining: number
  limit: number
}

export type GenerateEvent =
  | { event: 'done'; data: { images: { b64: string; format: string }[]; usage?: unknown; siteQuota?: SiteQuota } }
  | { event: 'error'; data: { category: string; message: string; siteQuota?: SiteQuota } }

/** 今日站点额度；站点未提供站点 Key 时 siteKey 为 false。 */
export async function fetchSiteQuota(): Promise<({ siteKey: true } & SiteQuota) | { siteKey: false }> {
  const response = await fetch('/api/quota')
  const body = await response.json().catch(() => undefined)
  if (!response.ok || typeof body?.siteKey !== 'boolean') throw new Error(body?.error ?? `额度查询失败（HTTP ${response.status}）`)
  return body
}

/** 没有自带 Key 时不带 x-own-key，服务端改用站点 Key 并计入站点额度。 */
export async function requestGeneration(prompt: string, ownKey?: string): Promise<GenerateEvent[]> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (ownKey) headers['x-own-key'] = ownKey
  const response = await fetch('/api/generate', {
    method: 'POST',
    headers,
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

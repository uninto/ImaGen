// 调用生成接口，边读 SSE 流边拆帧，逐个回调事件。

export type GenerateError = { category: string; reason?: string; message: string }

export interface SiteQuota {
  remaining: number
  limit: number
}

export type GenerateEvent =
  | { event: 'preview'; data: { index: number; b64: string } }
  | { event: 'done'; data: { images: { b64: string; format: string }[]; usage?: unknown; siteQuota?: SiteQuota } }
  | { event: 'error'; data: GenerateError & { siteQuota?: SiteQuota } }

export type OutputFormat = 'png' | 'svg' | 'gif'

/** 生成接口请求体：SVG 只能 1 张；frameCount 仅 GIF 使用，2–16，缺省 9；省略的参数由服务端或上游取默认值；透明背景不能配 GIF。 */
export interface GenerateRequest {
  prompt: string
  outputFormat: OutputFormat
  frameCount?: number
  model?: string
  n?: number
  size?: string
  quality?: string
  complexity?: string
  background?: string
}

/** 今日站点额度；站点未提供站点 Key 时 siteKey 为 false。 */
export async function fetchSiteQuota(): Promise<({ siteKey: true } & SiteQuota) | { siteKey: false }> {
  const response = await fetch('/api/quota')
  const body = await response.json().catch(() => undefined)
  if (!response.ok || typeof body?.siteKey !== 'boolean') throw new Error(body?.error ?? `额度查询失败（HTTP ${response.status}）`)
  return body
}

export interface EncodedImage {
  b64: string
  format: string
}

/** EdgeOne 云函数的请求体上限是 6MB，超出会被平台直接拒绝，所以发送前先拦下并说明原因。 */
export const MAX_REQUEST_BYTES = 6 * 1024 * 1024

/** 没有自带 Key 时不带 x-own-key，服务端改用站点 Key 并计入站点额度；edit：编辑的源图像（图像或素材）及可选蒙版，给出时走编辑端点；markup：圈画在源图像上的透明 PNG 标注层（base64），不能与蒙版同用。 */
export async function requestGeneration(
  request: GenerateRequest,
  ownKey: string | undefined,
  edit: { image: EncodedImage; mask?: EncodedImage } | undefined,
  onEvent: (event: GenerateEvent) => void,
  markup?: string,
): Promise<void> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (ownKey) headers['x-own-key'] = ownKey
  const body = JSON.stringify({ ...request, ...edit, markup: markup && { b64: markup, format: 'png' } })
  const bytes = new Blob([body]).size
  if (bytes > MAX_REQUEST_BYTES) {
    throw new Error(`源图像、蒙版和标注合计约 ${(bytes / 1024 / 1024).toFixed(1)}MB，超过服务器单次请求 6MB 的上限，请换用更小的图片`)
  }
  const response = await fetch('/api/generate', { method: 'POST', headers, body })
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    throw new Error(`生成接口返回了意外的响应（HTTP ${response.status}）`)
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return
    buffer += value
    let end: number
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      onEvent({ event: /^event: (.*)$/m.exec(frame)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(frame)?.[1] ?? 'null') } as GenerateEvent)
    }
  }
}

const UPSTREAM_HINTS: Record<string, string> = {
  invalid_key: 'OpenAI 拒绝了这个 Key：Key 无效或已被撤销。请检查后重新保存。',
  moderation_blocked: '提示词或生成的图像未通过 OpenAI 的内容审核，请修改提示词后重试。',
  insufficient_balance: 'OpenAI 账户余额不足或已达花费上限，请到 OpenAI 后台充值或调整上限。',
  rate_limited: '请求过于频繁，被 OpenAI 限流，请稍等片刻再试。',
  unavailable: 'OpenAI 暂时不可用，请稍后重试。',
}

/** 把错误事件转成给访客看的提示：超时和已分类的上游错误用固定文案，其余用服务端给的说明。 */
export function describeError(error: GenerateError): string {
  if (error.category === 'timeout') return `生成超时：${error.message}`
  if (error.category === 'upstream') return UPSTREAM_HINTS[error.reason ?? ''] ?? `OpenAI 返回错误：${error.message}`
  return error.message
}

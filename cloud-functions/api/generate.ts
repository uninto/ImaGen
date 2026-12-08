// 生成接口 POST /api/generate：经反代基址调 OpenAI Images API，以 SSE 返回。

/** 站点额度的计数存储接缝：生产为 EdgeOne Blob，测试为内存实现。 */
export interface CountStore {
  get(key: string): Promise<number | undefined>
  set(key: string, value: number): Promise<void>
}

interface GenerateContext {
  request: Request
  env: Record<string, string | undefined>
  clientIp?: string
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

function sseResponse(frames: string | ReadableStream<Uint8Array>) {
  return new Response(frames, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
}

/** 云函数单次最长 120 秒（edgeone.json maxDuration）；留出余量推送超时事件并收尾。 */
export const GENERATE_TIMEOUT_MS = 110_000

const EDITABLE_FORMATS = ['png', 'webp', 'jpeg']

export function createGenerate({ timeoutMs = GENERATE_TIMEOUT_MS }: { store: CountStore; now: () => Date; timeoutMs?: number }) {
  return async ({ request, env }: GenerateContext): Promise<Response> => {
    const deadline = Date.now() + timeoutMs
    const ownKey = request.headers.get('x-own-key')
    // shortcut: 只支持自带 Key；站点 Key 与站点额度由后续票接入
    if (!ownKey) return sseResponse(sse('error', { category: 'missing_key', message: '请先填写自带 Key' }))
    const baseUrl = env.OPENAI_BASE_URL
    if (!baseUrl) return sseResponse(sse('error', { category: 'config', message: '服务端未配置 OpenAI 反代基址' }))
    const { prompt, image } = (await request.json().catch(() => undefined)) ?? {}
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000) {
      return sseResponse(sse('error', { category: 'bad_request', message: '提示词须为 1–32000 字符的文本' }))
    }
    // 带源图像即为编辑：走 Images 编辑端点（显式指定 flare，编辑端点缺省是 sunburst）
    if (image !== undefined && !(typeof image?.b64 === 'string' && image.b64 && EDITABLE_FORMATS.includes(image.format))) {
      return sseResponse(sse('error', { category: 'bad_request', message: '源图像须为 png、webp 或 jpeg 的 base64 数据' }))
    }
    const edit = image ? { images: [{ image_url: `data:image/${image.format};base64,${image.b64}` }] } : {}
    return sseResponse(
      relayGeneration(
        `${baseUrl}/images/${image ? 'edits' : 'generations'}`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${ownKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-image-2.6-flare', prompt, ...edit, n: 1, output_format: 'png', stream: true, partial_images: 2 }),
        },
        ownKey,
        deadline,
      ),
    )
  }
}

/** 调上游并把它的 SSE 流逐帧转成生成接口的事件：preview*，然后 done 或 error。 */
function relayGeneration(url: string, init: RequestInit, ownKey: string, deadline: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const abort = new AbortController()
  return new ReadableStream({
    start(controller) {
      const send = (event: string, data: unknown) => controller.enqueue(encoder.encode(sse(event, data)))
      const timer = setTimeout(() => abort.abort(), deadline - Date.now())
      const run = async () => {
        let upstream: Response
        try {
          upstream = await fetch(url, { ...init, signal: abort.signal })
        } catch {
          if (abort.signal.aborted) return send('error', TIMEOUT_ERROR)
          // 不透传底层异常原文，避免带出请求细节
          return send('error', { category: 'upstream', message: '无法连接 OpenAI 反代' })
        }
        if (!upstream.ok || !upstream.body) {
          const error = (await upstream.json().catch(() => undefined))?.error ?? {}
          return send('error', upstreamError(upstream.status, error, ownKey))
        }
        const images: { b64: string; format: string }[] = []
        let usage: unknown
        try {
          for await (const data of upstreamEvents(upstream.body)) {
            if (data.error) return send('error', upstreamError(undefined, data.error, ownKey))
            if (data.type?.endsWith('.partial_image')) send('preview', { index: data.partial_image_index, b64: data.b64_json })
            else if (data.type?.endsWith('.completed')) {
              images.push({ b64: data.b64_json, format: 'png' })
              usage = data.usage
            }
            // 其他事件类型未见文档，跳过
          }
        } catch {
          if (abort.signal.aborted) return send('error', TIMEOUT_ERROR)
          return send('error', { category: 'upstream', message: '上游流意外中断' })
        }
        if (images.length) send('done', { images, usage })
        else send('error', { category: 'upstream', message: '上游流已结束但没有返回图像' })
      }
      run()
        .catch(() => {}) // 访客已断开时 enqueue 会抛错，无处可报
        .finally(() => {
          clearTimeout(timer)
          try {
            controller.close()
          } catch {
            // 已被访客取消
          }
        })
    },
    cancel() {
      abort.abort() // 访客断开：不再等上游
    },
  })
}

interface OpenAIError { message?: string; type?: string; code?: string }

/** 把上游错误归类为访客能理解的原因；分类以 error.code/type 为准，HTTP 状态兜底。 */
function upstreamError(status: number | undefined, error: OpenAIError, ownKey: string) {
  const { code, type } = error
  const reason =
    code === 'moderation_blocked'
      ? 'moderation_blocked'
      : status === 401 || code === 'invalid_api_key'
        ? 'invalid_key'
        : type === 'insufficient_quota' || code === 'credit_balance_exhausted' || /_(spend|usage)_limit_exceeded$/.test(code ?? '')
          ? 'insufficient_balance'
          : status === 429 || type === 'rate_limit_error'
            ? 'rate_limited'
            : (status ?? 0) >= 500 || type === 'service_unavailable_error'
              ? 'unavailable'
              : 'other'
  const message = String(error.message ?? `上游返回 HTTP ${status}`).replaceAll(ownKey, '[自带 Key]')
  return { category: 'upstream', reason, status, code, message }
}

const TIMEOUT_ERROR = { category: 'timeout', message: '生成超过时限，已中止。可降低画质或复杂度后重试' }

/** 按空行拆上游 SSE 帧，产出每帧 data 解析后的 JSON。 */
async function* upstreamEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder()
  let buffer = ''
  for await (const chunk of body) {
    buffer = (buffer + decoder.decode(chunk, { stream: true })).replaceAll('\r\n', '\n')
    let end: number
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const data = buffer
        .slice(0, end)
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
      buffer = buffer.slice(end + 2)
      if (data) yield JSON.parse(data)
    }
  }
}

// shortcut: Blob 计数存储未接入（需 @edgeone/pages-blob 依赖获准），站点额度票接入前任何读写都显式报错
const unconnectedStore: CountStore = {
  get: () => Promise.reject(new Error('站点额度计数存储未接入')),
  set: () => Promise.reject(new Error('站点额度计数存储未接入')),
}

export const onRequestPost = createGenerate({ store: unconnectedStore, now: () => new Date() })

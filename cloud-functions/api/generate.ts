// 生成接口 POST /api/generate：经反代基址调 OpenAI Images API，以 SSE 返回。
import { blobCountStore } from './_blobCountStore.ts'
import { createSiteQuota, parseDailyImageLimit, type CountStore } from './_siteQuota.ts'

interface GenerateContext {
  request: Request
  env: Record<string, string | undefined>
  clientIp?: string
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

function sseResponse(frames: string | ReadableStream<Uint8Array>) {
  return new Response(frames, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
}

const MODELS = ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst']
/** 访客可选的 Images API 参数及取值；尺寸只开放 auto 与三个标准尺寸 */
const OPTIONS: Record<string, string[]> = {
  size: ['auto', '1024x1024', '1536x1024', '1024x1536'],
  quality: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
  complexity: ['low', 'medium', 'high'],
  background: ['auto', 'opaque', 'transparent'],
}

/** 云函数单次最长 120 秒（edgeone.json maxDuration）；留出余量推送超时事件并收尾。 */
export const GENERATE_TIMEOUT_MS = 110_000

export function createGenerate({ store, now, timeoutMs = GENERATE_TIMEOUT_MS }: { store: CountStore; now: () => Date; timeoutMs?: number }) {
  return async ({ request, env, clientIp }: GenerateContext): Promise<Response> => {
    const deadline = Date.now() + timeoutMs
    const fail = (data: Record<string, unknown>) => sseResponse(sse('error', data))
    const ownKey = request.headers.get('x-own-key')
    const apiKey = ownKey || env.OPENAI_SITE_KEY
    if (!apiKey) return fail({ category: 'missing_key', message: '本站未提供站点 Key，请填写自带 Key' })
    const baseUrl = env.OPENAI_BASE_URL
    if (!baseUrl) return fail({ category: 'config', message: '服务端未配置 OpenAI 反代基址' })
    const body = await request.json().catch(() => undefined)
    const prompt = body?.prompt
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000) {
      return fail({ category: 'bad_request', message: '提示词须为 1–32000 字符的文本' })
    }
    const n = body.n ?? 1
    if (!Number.isInteger(n) || n < 1 || n > 4) return fail({ category: 'bad_request', message: '张数须为 1–4' })
    const outputFormat = body.outputFormat ?? 'png'
    if (outputFormat !== 'png' && outputFormat !== 'gif') return fail({ category: 'bad_request', message: '输出格式须为 png 或 gif' })
    const model = body.model ?? 'gpt-image-2.6-flare'
    if (!MODELS.includes(model)) return fail({ category: 'bad_request', message: '模型变体须为 flare 或 sunburst' })
    // 访客可选参数：未给的不发，由上游取默认值
    const options: Record<string, string> = {}
    for (const [name, allowed] of Object.entries(OPTIONS)) {
      const value = body[name]
      if (value === undefined) continue
      if (!allowed.includes(value)) return fail({ category: 'bad_request', message: `${name} 须为 ${allowed.join('、')} 之一` })
      options[name] = value
    }
    if (options.background === 'transparent' && outputFormat === 'gif') return fail({ category: 'bad_request', message: 'GIF 不支持透明背景' })

    // 只有不带自带 Key 的请求走站点额度；IP 只取平台注入的 clientIp，不读访客可伪造的请求头
    let siteQuota: ReturnType<typeof createSiteQuota> | undefined
    if (!ownKey) {
      const dailyImageLimit = parseDailyImageLimit(env.SITE_DAILY_IMAGE_LIMIT)
      if (!dailyImageLimit) return fail({ category: 'config', message: '服务端的每日张数上限配置无效' })
      if (!clientIp) return fail({ category: 'config', message: '无法识别访客地址，站点 Key 暂不可用，请填写自带 Key' })
      siteQuota = createSiteQuota({ store, now, dailyImageLimit })
      // 一个 GIF 是 1 张图像，最多产出 n 张
      const check = await siteQuota.preflight(clientIp, n).catch((error) => error as Error)
      if (check instanceof Error) {
        console.error('站点额度预检失败', check.message)
        return fail({ category: 'quota_unavailable', message: '站点额度暂时无法核对，请稍后重试或填写自带 Key' })
      }
      if (!check.ok) {
        const { remaining } = check.siteQuota
        const message = remaining ? `今日站点额度只剩 ${remaining} 张，不够本次的 ${n} 张` : '今日站点额度已用完'
        return fail({ category: check.category, siteQuota: check.siteQuota, message: `${message}，北京时间 0 点重置；填写自带 Key 可继续使用` })
      }
    }

    // 只在上游完成并返回图像后按实际张数结算；失败、超时不结算。记账失败不收回已产出的图像，但要留下记录
    const settle = siteQuota
      ? (count: number) =>
          siteQuota.settle(clientIp!, count).catch((error: Error) => {
            console.error('站点额度结算失败', error.message)
            return undefined
          })
      : undefined
    return sseResponse(
      relayGeneration(
        `${baseUrl}/images/generations`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ model, prompt, n, output_format: outputFormat, ...options, stream: true, partial_images: 2 }),
        },
        { redact: (text) => text.replaceAll(apiKey, ownKey ? '[自带 Key]' : '[站点 Key]'), outputFormat, deadline, settle },
      ),
    )
  }
}

/** 调上游并把它的 SSE 流逐帧转成生成接口的事件：preview*，然后 done 或 error。 */
interface RelayOptions {
  /** 抹掉上游错误信息里回显的 Key */
  redact: (text: string) => string
  outputFormat: string
  deadline: number
  /** 站点 Key 请求：完成时按图像张数结算，结果随完成事件返回 */
  settle?: (count: number) => Promise<unknown>
}

function relayGeneration(url: string, init: RequestInit, { redact, outputFormat, deadline, settle }: RelayOptions): ReadableStream<Uint8Array> {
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
          return send('error', upstreamError(upstream.status, error, redact))
        }
        const images: { b64: string; format: string }[] = []
        let usage: unknown
        try {
          for await (const data of upstreamEvents(upstream.body)) {
            if (data.error) return send('error', upstreamError(undefined, data.error, redact))
            if (data.type?.endsWith('.partial_image')) send('preview', { index: data.partial_image_index, b64: data.b64_json })
            else if (data.type?.endsWith('.completed')) {
              images.push({ b64: data.b64_json, format: outputFormat })
              usage = data.usage
            }
            // 其他事件类型未见文档，跳过
          }
        } catch {
          if (abort.signal.aborted) return send('error', TIMEOUT_ERROR)
          return send('error', { category: 'upstream', message: '上游流意外中断' })
        }
        if (!images.length) return send('error', { category: 'upstream', message: '上游流已结束但没有返回图像' })
        if (!settle) return send('done', { images, usage })
        send('done', { images, usage, siteQuota: await settle(images.length) })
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
function upstreamError(status: number | undefined, error: OpenAIError, redact: (text: string) => string) {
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
  const message = redact(String(error.message ?? `上游返回 HTTP ${status}`))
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

export const onRequestPost = createGenerate({ store: blobCountStore(), now: () => new Date() })

// 生成接口 POST /api/generate：经反代基址调 OpenAI Images API，以 SSE 返回。
import { blobCountStore } from './_blobCountStore.ts'
import { createSiteQuota, parseDailyImageLimit, type CountStore } from './_siteQuota.ts'

interface GenerateContext {
  request: Request
  env: Record<string, string | undefined>
  clientIp?: string
}

const sse = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

function sseResponse(frames: string) {
  return new Response(frames, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
}

export function createGenerate({ store, now }: { store: CountStore; now: () => Date }) {
  return async ({ request, env, clientIp }: GenerateContext): Promise<Response> => {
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
        return fail({ category: check.category, siteQuota: check.siteQuota, message: '今日站点额度已用完，北京时间 0 点重置；填写自带 Key 可继续使用' })
      }
    }

    let upstream: Response
    try {
      upstream = await fetch(`${baseUrl}/images/generations`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-image-2.6-flare', prompt, n, output_format: outputFormat }),
      })
    } catch {
      // 不透传底层异常原文，避免带出请求细节
      return fail({ category: 'upstream', message: '无法连接 OpenAI 反代' })
    }
    const result = await upstream.json().catch(() => undefined)
    if (!upstream.ok || !Array.isArray(result?.data)) {
      const error = result?.error ?? {}
      const message = String(error.message ?? `上游返回 HTTP ${upstream.status}`).replaceAll(apiKey, ownKey ? '[自带 Key]' : '[站点 Key]')
      return fail({ category: 'upstream', status: upstream.status, code: error.code, message })
    }
    const images = result.data.map((d: { b64_json: string }) => ({ b64: d.b64_json, format: outputFormat }))
    if (!siteQuota) return sseResponse(sse('done', { images, usage: result.usage }))
    // 按上游实际返回的图像张数结算；记账失败不收回已产出的图像，但要留下记录
    const settled = await siteQuota.settle(clientIp!, images.length).catch((error: Error) => {
      console.error('站点额度结算失败', error.message)
      return undefined
    })
    return sseResponse(sse('done', { images, usage: result.usage, siteQuota: settled }))
  }
}

export const onRequestPost = createGenerate({ store: blobCountStore(), now: () => new Date() })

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

function sseResponse(frames: string) {
  return new Response(frames, { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } })
}

export function createGenerate(_deps: { store: CountStore; now: () => Date }) {
  return async ({ request, env }: GenerateContext): Promise<Response> => {
    const ownKey = request.headers.get('x-own-key')
    // shortcut: 只支持自带 Key；站点 Key 与站点额度由后续票接入
    if (!ownKey) return sseResponse(sse('error', { category: 'missing_key', message: '请先填写自带 Key' }))
    const baseUrl = env.OPENAI_BASE_URL
    if (!baseUrl) return sseResponse(sse('error', { category: 'config', message: '服务端未配置 OpenAI 反代基址' }))
    const prompt = (await request.json().catch(() => undefined))?.prompt
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32000) {
      return sseResponse(sse('error', { category: 'bad_request', message: '提示词须为 1–32000 字符的文本' }))
    }
    let upstream: Response
    try {
      upstream = await fetch(`${baseUrl}/images/generations`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ownKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-image-2.6-flare', prompt, n: 1, output_format: 'png' }),
      })
    } catch {
      // 不透传底层异常原文，避免带出请求细节
      return sseResponse(sse('error', { category: 'upstream', message: '无法连接 OpenAI 反代' }))
    }
    const body = await upstream.json().catch(() => undefined)
    if (!upstream.ok || !Array.isArray(body?.data)) {
      const error = body?.error ?? {}
      const message = String(error.message ?? `上游返回 HTTP ${upstream.status}`).replaceAll(ownKey, '[自带 Key]')
      return sseResponse(sse('error', { category: 'upstream', status: upstream.status, code: error.code, message }))
    }
    return sseResponse(
      sse('done', { images: body.data.map((d: { b64_json: string }) => ({ b64: d.b64_json, format: 'png' })), usage: body.usage }),
    )
  }
}

// shortcut: Blob 计数存储未接入（需 @edgeone/pages-blob 依赖获准），站点额度票接入前任何读写都显式报错
const unconnectedStore: CountStore = {
  get: () => Promise.reject(new Error('站点额度计数存储未接入')),
  set: () => Promise.reject(new Error('站点额度计数存储未接入')),
}

export const onRequestPost = createGenerate({ store: unconnectedStore, now: () => new Date() })

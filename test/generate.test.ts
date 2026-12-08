import { afterEach, describe, expect, it, vi } from 'vitest'
import { startFakeUpstream } from './support/fakeUpstream.ts'
import { callGenerate } from './support/callGenerate.ts'

const OWN_KEY = 'sk-own-0123456789abcdefSECRET'
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUg=='
const USAGE = { input_tokens: 50, output_tokens: 1056, total_tokens: 1106, input_tokens_details: { text_tokens: 50, image_tokens: 0 } }

let upstream: Awaited<ReturnType<typeof startFakeUpstream>> | undefined
afterEach(async () => {
  await upstream?.close()
  upstream = undefined
  vi.restoreAllMocks()
})

/** 监听所有 console 输出，返回拼接后的全文。 */
function captureLogs() {
  const lines: string[] = []
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args.map(String).join(' ')))
  }
  return () => lines.join('\n')
}

describe('生成接口：自带 Key 文生图', () => {
  it('经反代基址用 flare 出 1 张 PNG 图像，以 SSE 完成事件返回图像和 usage', async () => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { created: 1, data: [{ b64_json: PNG_B64 }], usage: USAGE } }))

    const { response, events } = await callGenerate({
      env: { OPENAI_BASE_URL: upstream.baseUrl },
      ownKey: OWN_KEY,
      body: { prompt: '一只橘猫' },
    })

    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(events).toEqual([{ event: 'done', data: { images: [{ b64: PNG_B64, format: 'png' }], usage: USAGE } }])

    expect(upstream.requests).toHaveLength(1)
    const sent = upstream.requests[0]
    expect(sent.method).toBe('POST')
    expect(sent.url).toBe('/v1/images/generations')
    expect(sent.headers.authorization).toBe(`Bearer ${OWN_KEY}`)
    expect(sent.body).toEqual({ model: 'gpt-image-2.6-flare', prompt: '一只橘猫', n: 1, output_format: 'png' })
  })

  it('上游报错且错误信息回显自带 Key 时，推送上游错误事件，Key 不出现在错误信息和日志中', async () => {
    const logs = captureLogs()
    upstream = await startFakeUpstream(() => ({
      status: 401,
      body: { error: { message: `Incorrect API key provided: ${OWN_KEY}.`, type: 'invalid_request_error', code: 'invalid_api_key' } },
    }))

    const { text, events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '一只橘猫' } })

    expect(events).toHaveLength(1)
    expect(events[0].event).toBe('error')
    expect(events[0].data).toMatchObject({ category: 'upstream', status: 401, code: 'invalid_api_key' })
    expect(events[0].data.message).toContain('Incorrect API key provided')
    expect(text).not.toContain(OWN_KEY)
    expect(logs()).not.toContain(OWN_KEY)
  })

  it.each([
    { name: '没有自带 Key 且未配置站点 Key', ownKey: undefined, baseUrl: true, body: { prompt: '一只橘猫' }, category: 'missing_key' },
    { name: '未配置反代基址', ownKey: OWN_KEY, baseUrl: false, body: { prompt: '一只橘猫' }, category: 'config' },
    { name: '提示词为空', ownKey: OWN_KEY, baseUrl: true, body: { prompt: '  ' }, category: 'bad_request' },
    { name: '提示词不是字符串', ownKey: OWN_KEY, baseUrl: true, body: { prompt: 42 }, category: 'bad_request' },
    { name: '提示词超过 32000 字符', ownKey: OWN_KEY, baseUrl: true, body: { prompt: 'x'.repeat(32001) }, category: 'bad_request' },
    { name: '请求体不是 JSON', ownKey: OWN_KEY, baseUrl: true, body: undefined, category: 'bad_request' },
  ])('$name 时不调用上游，推送 $category 错误事件', async ({ ownKey, baseUrl, body, category }) => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: PNG_B64 }] } }))

    const { text, events } = await callGenerate({ env: { OPENAI_BASE_URL: baseUrl ? upstream.baseUrl : undefined }, ownKey, body })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category, message: expect.any(String) }) }])
    expect(upstream.requests).toHaveLength(0)
    expect(text).not.toContain(OWN_KEY)
  })

  it('连不上反代时推送上游错误事件，Key 不出现在错误信息和日志中', async () => {
    const logs = captureLogs()
    upstream = await startFakeUpstream(() => ({ status: 200, body: {} }))
    const deadBaseUrl = upstream.baseUrl
    await upstream.close()
    upstream = undefined

    const { text, events } = await callGenerate({ env: { OPENAI_BASE_URL: deadBaseUrl }, ownKey: OWN_KEY, body: { prompt: '一只橘猫' } })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'upstream' }) }])
    expect(text).not.toContain(OWN_KEY)
    expect(logs()).not.toContain(OWN_KEY)
  })
})

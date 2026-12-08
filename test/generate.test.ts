import { afterEach, describe, expect, it, vi } from 'vitest'
import { startFakeUpstream } from './support/fakeUpstream.ts'
import { callGenerate, openGenerate, readEvents } from './support/callGenerate.ts'
import { memoryStore } from './support/memoryStore.ts'

const OWN_KEY = 'sk-own-0123456789abcdefSECRET'
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUg=='
const PREVIEW_1 = 'cHJldmlldy0x'
const PREVIEW_2 = 'cHJldmlldy0y'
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
  it('经反代基址用 flare 流式出 1 张 PNG 图像：先依次推送预览事件，再推送带图像和 usage 的完成事件', async () => {
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [
        { event: 'image_generation.partial_image', data: { type: 'image_generation.partial_image', b64_json: PREVIEW_1, partial_image_index: 0 } },
        { event: 'image_generation.partial_image', data: { type: 'image_generation.partial_image', b64_json: PREVIEW_2, partial_image_index: 1 } },
        { event: 'image_generation.completed', data: { type: 'image_generation.completed', b64_json: PNG_B64, usage: USAGE } },
      ],
    }))

    const { response, events } = await callGenerate({
      env: { OPENAI_BASE_URL: upstream.baseUrl },
      ownKey: OWN_KEY,
      body: { prompt: '一只橘猫' },
    })

    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(events).toEqual([
      { event: 'preview', data: { index: 0, b64: PREVIEW_1 } },
      { event: 'preview', data: { index: 1, b64: PREVIEW_2 } },
      { event: 'done', data: { images: [{ b64: PNG_B64, format: 'png' }], usage: USAGE } },
    ])

    expect(upstream.requests).toHaveLength(1)
    const sent = upstream.requests[0]
    expect(sent.method).toBe('POST')
    expect(sent.url).toBe('/v1/images/generations')
    expect(sent.headers.authorization).toBe(`Bearer ${OWN_KEY}`)
    expect(sent.body).toEqual({ model: 'gpt-image-2.6-flare', prompt: '一只橘猫', n: 1, output_format: 'png', stream: true, partial_images: 2 })
  })

  it('访客选择的模型变体、尺寸、画质、complexity、背景原样传到上游', async () => {
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [{ event: 'image_generation.completed', data: { type: 'image_generation.completed', b64_json: PNG_B64, usage: USAGE } }],
    }))

    const { events } = await callGenerate({
      env: { OPENAI_BASE_URL: upstream.baseUrl },
      ownKey: OWN_KEY,
      body: { prompt: '一只橘猫', model: 'gpt-image-2.6-sunburst', size: '1536x1024', quality: 'high', complexity: 'low', background: 'transparent' },
    })

    expect(events.map((e) => e.event)).toEqual(['done'])
    expect(upstream.requests[0].body).toEqual({
      model: 'gpt-image-2.6-sunburst',
      prompt: '一只橘猫',
      n: 1,
      output_format: 'png',
      size: '1536x1024',
      quality: 'high',
      complexity: 'low',
      background: 'transparent',
      stream: true,
      partial_images: 2,
    })
  })

  it('预览事件实时转发：上游还没结束时访客已收到第一张预览', async () => {
    let release!: () => void
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [{ event: 'image_generation.partial_image', data: { type: 'image_generation.partial_image', b64_json: PREVIEW_1, partial_image_index: 0 } }],
      hold: new Promise<void>((resolve) => (release = resolve)),
    }))

    const { response } = await openGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '一只橘猫' } })
    const events = readEvents(response)

    expect((await events.next()).value).toEqual({ event: 'preview', data: { index: 0, b64: PREVIEW_1 } })
    release()
    expect((await events.next()).value).toMatchObject({ event: 'error', data: { category: 'upstream' } })
  })

  it('接近时限上游仍未完成时，主动结束流并推送超时错误事件', async () => {
    const logs = captureLogs()
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [{ event: 'image_generation.partial_image', data: { type: 'image_generation.partial_image', b64_json: PREVIEW_1, partial_image_index: 0 } }],
      hold: new Promise<void>(() => {}),
    }))

    const started = Date.now()
    const { text, events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '一只橘猫' }, timeoutMs: 200 })

    expect(Date.now() - started).toBeLessThan(2000)
    expect(events).toEqual([
      { event: 'preview', data: { index: 0, b64: PREVIEW_1 } },
      { event: 'error', data: { category: 'timeout', message: expect.any(String) } },
    ])
    expect(text).not.toContain(OWN_KEY)
    expect(logs()).not.toContain(OWN_KEY)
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
    expect(events[0].data).toMatchObject({ category: 'upstream', reason: 'invalid_key', status: 401, code: 'invalid_api_key' })
    expect(events[0].data.message).toContain('Incorrect API key provided')
    expect(text).not.toContain(OWN_KEY)
    expect(logs()).not.toContain(OWN_KEY)
  })

  it.each([
    { name: 'Key 无效', status: 401, error: { type: 'invalid_request_error', code: 'invalid_api_key' }, reason: 'invalid_key' },
    { name: '内容被拦截', status: 400, error: { type: 'image_generation_user_error', code: 'moderation_blocked' }, reason: 'moderation_blocked' },
    { name: '余额不足', status: 429, error: { type: 'insufficient_quota', code: 'credit_balance_exhausted' }, reason: 'insufficient_balance' },
    { name: '账户花费上限', status: 429, error: { type: 'insufficient_quota', code: 'project_spend_limit_exceeded' }, reason: 'insufficient_balance' },
    { name: '请求过快被限流', status: 429, error: { type: 'rate_limit_error', code: 'slow_down' }, reason: 'rate_limited' },
    { name: 'OpenAI 过载', status: 503, error: { type: 'service_unavailable_error', code: 'server_is_overloaded' }, reason: 'unavailable' },
    { name: '其他请求错误', status: 400, error: { type: 'invalid_request_error', code: 'invalid_value' }, reason: 'other' },
  ])('上游返回 $name 时，推送带 $reason 分类的上游错误事件', async ({ status, error, reason }) => {
    upstream = await startFakeUpstream(() => ({ status, body: { error: { message: `upstream says no (${OWN_KEY})`, ...error } } }))

    const { text, events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '一只橘猫' } })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'upstream', reason, status, message: expect.any(String) }) }])
    expect(text).not.toContain(OWN_KEY)
  })

  const SITE_KEY = 'sk-site-mask-test-wxyz9876'
  it.each([
    { name: '自带 Key 的前缀加尾号掩码', key: OWN_KEY, ownKey: true, echo: (k: string) => `Incorrect API key provided: ${k.slice(0, 3)}****${k.slice(-4)}.` },
    { name: '自带 Key 的尾号', key: OWN_KEY, ownKey: true, echo: (k: string) => `The API key ending in ${k.slice(-4)} was revoked.` },
    { name: '站点 Key 的前缀加尾号掩码', key: SITE_KEY, ownKey: false, echo: (k: string) => `Incorrect API key provided: ${k.slice(0, 8)}************${k.slice(-4)}.` },
    { name: '站点 Key 的尾号', key: SITE_KEY, ownKey: false, echo: (k: string) => `The API key ending in ${k.slice(-4)} was revoked.` },
  ])('上游错误信息回显 $name 时，也抹掉，不出现在错误信息中', async ({ key, ownKey, echo }) => {
    upstream = await startFakeUpstream(() => ({ status: 401, body: { error: { message: echo(key), type: 'invalid_request_error', code: 'invalid_api_key' } } }))

    const { events } = await callGenerate({
      env: { OPENAI_BASE_URL: upstream.baseUrl, OPENAI_SITE_KEY: SITE_KEY },
      ...(ownKey && { ownKey: key }),
      body: { prompt: '一只橘猫' },
    })

    expect(events[0].data).toMatchObject({ category: 'upstream', reason: 'invalid_key' })
    expect(events[0].data.message).toContain(ownKey ? '[自带 Key]' : '[站点 Key]')
    expect(events[0].data.message).not.toContain(key.slice(-4))
  })

  it('上游在流中推送错误时，推送已分类的上游错误事件，Key 不出现在错误信息中', async () => {
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [
        { event: 'image_generation.partial_image', data: { type: 'image_generation.partial_image', b64_json: PREVIEW_1, partial_image_index: 0 } },
        { event: 'error', data: { type: 'error', error: { type: 'image_generation_user_error', code: 'moderation_blocked', message: `blocked for ${OWN_KEY}` } } },
      ],
    }))

    const { text, events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '一只橘猫' } })

    expect(events).toEqual([
      { event: 'preview', data: { index: 0, b64: PREVIEW_1 } },
      { event: 'error', data: expect.objectContaining({ category: 'upstream', reason: 'moderation_blocked', message: expect.any(String) }) },
    ])
    expect(text).not.toContain(OWN_KEY)
  })

  it('上游流结束却没有完成事件时，推送上游错误事件而不是完成事件', async () => {
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [{ event: 'image_generation.partial_image', data: { type: 'image_generation.partial_image', b64_json: PREVIEW_1, partial_image_index: 0 } }],
    }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '一只橘猫' } })

    expect(events.map((e) => e.event)).toEqual(['preview', 'error'])
    expect(events[1].data).toMatchObject({ category: 'upstream' })
  })

  it.each([
    { name: '没有自带 Key 且未配置站点 Key', ownKey: undefined, baseUrl: true, body: { prompt: '一只橘猫' }, category: 'missing_key' },
    { name: '未配置反代基址', ownKey: OWN_KEY, baseUrl: false, body: { prompt: '一只橘猫' }, category: 'config' },
    { name: '提示词为空', ownKey: OWN_KEY, baseUrl: true, body: { prompt: '  ' }, category: 'bad_request' },
    { name: '提示词不是字符串', ownKey: OWN_KEY, baseUrl: true, body: { prompt: 42 }, category: 'bad_request' },
    { name: '提示词超过 32000 字符', ownKey: OWN_KEY, baseUrl: true, body: { prompt: 'x'.repeat(32001) }, category: 'bad_request' },
    { name: '请求体不是 JSON', ownKey: OWN_KEY, baseUrl: true, body: undefined, category: 'bad_request' },
    { name: '模型变体不在 flare、sunburst 之内', ownKey: OWN_KEY, baseUrl: true, body: { prompt: '猫', model: 'dall-e-3' }, category: 'bad_request' },
    { name: '尺寸不受支持', ownKey: OWN_KEY, baseUrl: true, body: { prompt: '猫', size: '999x999' }, category: 'bad_request' },
    { name: '画质不受支持', ownKey: OWN_KEY, baseUrl: true, body: { prompt: '猫', quality: 'ultra' }, category: 'bad_request' },
    { name: 'complexity 不受支持', ownKey: OWN_KEY, baseUrl: true, body: { prompt: '猫', complexity: 'extreme' }, category: 'bad_request' },
    { name: '背景不受支持', ownKey: OWN_KEY, baseUrl: true, body: { prompt: '猫', background: 'blurred' }, category: 'bad_request' },
    { name: '透明背景配 GIF', ownKey: OWN_KEY, baseUrl: true, body: { prompt: '猫', background: 'transparent', outputFormat: 'gif' }, category: 'bad_request' },
  ])('$name 时不调用上游，推送 $category 错误事件', async ({ ownKey, baseUrl, body, category }) => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: PNG_B64 }] } }))

    const { text, events } = await callGenerate({ env: { OPENAI_BASE_URL: baseUrl ? upstream.baseUrl : undefined }, ownKey, body })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category, message: expect.any(String) }) }])
    expect(upstream.requests).toHaveLength(0)
    expect(text).not.toContain(OWN_KEY)
  })

  it('带源图像时走 Images 编辑端点：以 flare 编辑该图像，流式转发编辑的预览与完成事件', async () => {
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [
        { event: 'image_edit.partial_image', data: { type: 'image_edit.partial_image', b64_json: PREVIEW_1, partial_image_index: 0 } },
        { event: 'image_edit.completed', data: { type: 'image_edit.completed', b64_json: PNG_B64, usage: USAGE } },
      ],
    }))

    const { events } = await callGenerate({
      env: { OPENAI_BASE_URL: upstream.baseUrl },
      ownKey: OWN_KEY,
      body: { prompt: '把猫换成柴犬', image: { b64: PREVIEW_2, format: 'png' } },
    })

    expect(events).toEqual([
      { event: 'preview', data: { index: 0, b64: PREVIEW_1 } },
      { event: 'done', data: { images: [{ b64: PNG_B64, format: 'png' }], usage: USAGE } },
    ])
    expect(upstream.requests).toHaveLength(1)
    const sent = upstream.requests[0]
    expect(sent.url).toBe('/v1/images/edits')
    expect(sent.headers.authorization).toBe(`Bearer ${OWN_KEY}`)
    expect(sent.body).toEqual({
      model: 'gpt-image-2.6-flare',
      prompt: '把猫换成柴犬',
      images: [{ image_url: `data:image/png;base64,${PREVIEW_2}` }],
      n: 1,
      output_format: 'png',
      stream: true,
      partial_images: 2,
    })
  })

  it('没有自带 Key 时，编辑也走站点 Key 并受站点额度约束：完成后按张数扣额度，额度不足时不调上游', async () => {
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [{ event: 'image_edit.completed', data: { type: 'image_edit.completed', b64_json: PNG_B64, usage: USAGE } }],
    }))
    const env = { OPENAI_BASE_URL: upstream.baseUrl, OPENAI_SITE_KEY: 'sk-site-edit-test', SITE_DAILY_IMAGE_LIMIT: '1' }
    const store = memoryStore()
    const body = { prompt: '把猫换成柴犬', image: { b64: PREVIEW_2, format: 'png' } }

    const first = await callGenerate({ env, store, body })
    expect(first.events).toEqual([{ event: 'done', data: expect.objectContaining({ siteQuota: { remaining: 0, limit: 1 } }) }])
    expect(upstream.requests[0].url).toBe('/v1/images/edits')
    expect(upstream.requests[0].headers.authorization).toBe('Bearer sk-site-edit-test')

    const second = await callGenerate({ env, store, body })
    expect(second.events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'quota_exhausted', siteQuota: { remaining: 0, limit: 1 } }) }])
    expect(upstream.requests).toHaveLength(1)
  })

  it('带标注层时以标注引导编辑：源图像作为第一张输入图，标注层作为 markup 一起发给编辑端点', async () => {
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [{ event: 'image_edit.completed', data: { type: 'image_edit.completed', b64_json: PNG_B64, usage: USAGE } }],
    }))

    const { events } = await callGenerate({
      env: { OPENAI_BASE_URL: upstream.baseUrl },
      ownKey: OWN_KEY,
      body: { prompt: '把圈出的杯子换成花瓶，并去掉红圈', image: { b64: PREVIEW_2, format: 'jpeg' }, markup: { b64: PREVIEW_1, format: 'png' } },
    })

    expect(events).toEqual([{ event: 'done', data: { images: [{ b64: PNG_B64, format: 'png' }], usage: USAGE } }])
    const sent = upstream.requests[0]
    expect(sent.url).toBe('/v1/images/edits')
    expect(sent.body.images).toEqual([{ image_url: `data:image/jpeg;base64,${PREVIEW_2}` }])
    expect(sent.body.markup).toEqual({ image_url: `data:image/png;base64,${PREVIEW_1}` })
    expect(sent.body).not.toHaveProperty('mask')
  })

  it.each([
    { name: '标注层没有源图像', body: { markup: { b64: PREVIEW_1, format: 'png' } } },
    { name: '标注层不是 PNG', body: { image: { b64: PREVIEW_2, format: 'png' }, markup: { b64: PREVIEW_1, format: 'jpeg' } } },
    { name: '标注层数据为空', body: { image: { b64: PREVIEW_2, format: 'png' }, markup: { b64: '', format: 'png' } } },
    { name: '标注层与蒙版同用', body: { image: { b64: PREVIEW_2, format: 'png' }, markup: { b64: PREVIEW_1, format: 'png' }, mask: { b64: PREVIEW_1, format: 'png' } } },
  ])('$name 时不调用上游，推送 bad_request 错误事件', async ({ body }) => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: {} }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '改这里', ...body } })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'bad_request', message: expect.any(String) }) }])
    expect(upstream.requests).toHaveLength(0)
  })

  it.each([
    { name: '源图像缺少数据', image: { format: 'png' } },
    { name: '源图像数据为空', image: { b64: '', format: 'png' } },
    { name: '源图像格式不受支持', image: { b64: PREVIEW_1, format: 'svg' } },
    { name: '源图像不是对象', image: 'data:image/png;base64,abc' },
  ])('$name 时不调用上游，推送 bad_request 错误事件', async ({ image }) => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: {} }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '改一下', image } })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'bad_request', message: expect.any(String) }) }])
    expect(upstream.requests).toHaveLength(0)
  })

  it('带蒙版时把蒙版连同源图像一起交给编辑端点，只改动蒙版标出的局部', async () => {
    upstream = await startFakeUpstream(() => ({
      status: 200,
      sse: [{ event: 'image_edit.completed', data: { type: 'image_edit.completed', b64_json: PNG_B64, usage: USAGE } }],
    }))

    const { events } = await callGenerate({
      env: { OPENAI_BASE_URL: upstream.baseUrl },
      ownKey: OWN_KEY,
      body: { prompt: '把天空换成晚霞', image: { b64: PREVIEW_2, format: 'jpeg' }, mask: { b64: PREVIEW_1, format: 'png' } },
    })

    expect(events).toEqual([{ event: 'done', data: { images: [{ b64: PNG_B64, format: 'png' }], usage: USAGE } }])
    const sent = upstream.requests[0]
    expect(sent.url).toBe('/v1/images/edits')
    expect(sent.body).toEqual(
      expect.objectContaining({
        images: [{ image_url: `data:image/jpeg;base64,${PREVIEW_2}` }],
        mask: { image_url: `data:image/png;base64,${PREVIEW_1}` },
      }),
    )
  })

  it.each([
    { name: '蒙版没有源图像', body: { prompt: '改一下', mask: { b64: PREVIEW_1, format: 'png' } } },
    { name: '蒙版不是带透明通道的 PNG', body: { prompt: '改一下', image: { b64: PREVIEW_2, format: 'png' }, mask: { b64: PREVIEW_1, format: 'jpeg' } } },
    { name: '蒙版数据为空', body: { prompt: '改一下', image: { b64: PREVIEW_2, format: 'png' }, mask: { b64: '', format: 'png' } } },
    { name: '蒙版用于 GIF 输出', body: { prompt: '改一下', image: { b64: PREVIEW_2, format: 'png' }, mask: { b64: PREVIEW_1, format: 'png' }, outputFormat: 'gif' } },
  ])('$name 时不调用上游，推送 bad_request 错误事件', async ({ body }) => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: {} }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'bad_request', message: expect.any(String) }) }])
    expect(upstream.requests).toHaveLength(0)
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

describe('生成接口：SVG 与 GIF 输出', () => {
  const GIF_B64 = 'R0lGODlhAQABAAAAACw='
  const SVG_B64 = btoa('<svg xmlns="http://www.w3.org/2000/svg"/>')

  it('GIF 不走流式：按帧数请求上游，直接推送带 GIF 图像的完成事件', async () => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { output_format: 'gif', data: [{ b64_json: GIF_B64 }, { b64_json: GIF_B64 }], usage: USAGE } }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '跳舞的猫', n: 2, outputFormat: 'gif', frameCount: 12 } })

    expect(upstream.requests[0].body).toEqual({ model: 'gpt-image-2.6-flare', prompt: '跳舞的猫', n: 2, output_format: 'gif', frame_count: 12 })
    expect(events).toEqual([{ event: 'done', data: { images: [{ b64: GIF_B64, format: 'gif' }, { b64: GIF_B64, format: 'gif' }], usage: USAGE } }])
  })

  it('GIF 不指定帧数时默认 9 帧', async () => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: GIF_B64 }] } }))

    await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '跳舞的猫', outputFormat: 'gif' } })

    expect(upstream.requests[0].body).toMatchObject({ output_format: 'gif', frame_count: 9 })
  })

  it.each([1, 17, 2.5, '9'])('GIF 帧数为 %s 时不调用上游，推送 bad_request 错误事件', async (frameCount) => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: GIF_B64 }] } }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '跳舞的猫', outputFormat: 'gif', frameCount } })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'bad_request', message: expect.any(String) }) }])
    expect(upstream.requests).toHaveLength(0)
  })

  it('SVG 不走流式：请求上游出 1 张 SVG，完成事件带 SVG 图像、usage 和 svg_usage', async () => {
    const SVG_USAGE = { input_tokens: 10, model: 'svg-author', output_tokens: 200, reasoning_tokens: 0, total_tokens: 210 }
    upstream = await startFakeUpstream(() => ({ status: 200, body: { output_format: 'svg', data: [{ b64_json: SVG_B64 }], usage: USAGE, svg_usage: SVG_USAGE } }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '极简猫头标志', outputFormat: 'svg' } })

    expect(upstream.requests[0].body).toEqual({ model: 'gpt-image-2.6-flare', prompt: '极简猫头标志', n: 1, output_format: 'svg' })
    expect(events).toEqual([{ event: 'done', data: { images: [{ b64: SVG_B64, format: 'svg' }], usage: USAGE, svgUsage: SVG_USAGE } }])
  })

  it('SVG 一次要多张时不调用上游，推送 bad_request 错误事件', async () => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: SVG_B64 }] } }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '极简猫头标志', n: 2, outputFormat: 'svg' } })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'bad_request', message: expect.any(String) }) }])
    expect(upstream.requests).toHaveLength(0)
  })

  it('站点 Key 下以图像编辑出 GIF：走编辑端点、一次性 JSON 不带 stream，完成后按 1 张扣额度', async () => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: GIF_B64 }], usage: USAGE } }))
    const env = { OPENAI_BASE_URL: upstream.baseUrl, OPENAI_SITE_KEY: 'sk-site-gif-edit', SITE_DAILY_IMAGE_LIMIT: '2' }

    const { events } = await callGenerate({ env, body: { prompt: '让猫跳起来', image: { b64: PREVIEW_2, format: 'png' }, outputFormat: 'gif', frameCount: 4 } })

    expect(upstream.requests[0].url).toBe('/v1/images/edits')
    expect(upstream.requests[0].body).toEqual({
      model: 'gpt-image-2.6-flare',
      prompt: '让猫跳起来',
      images: [{ image_url: `data:image/png;base64,${PREVIEW_2}` }],
      n: 1,
      output_format: 'gif',
      frame_count: 4,
    })
    expect(events).toEqual([{ event: 'done', data: expect.objectContaining({ images: [{ b64: GIF_B64, format: 'gif' }], siteQuota: { remaining: 1, limit: 2 } }) }])
  })

  it('以图像编辑出 SVG 时不调用上游，推送 bad_request 错误事件', async () => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: SVG_B64 }] } }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '改成矢量', image: { b64: PREVIEW_2, format: 'png' }, outputFormat: 'svg' } })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'bad_request' }) }])
    expect(upstream.requests).toHaveLength(0)
  })

  it('不支持的输出格式不调用上游，推送 bad_request 错误事件', async () => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: GIF_B64 }] } }))

    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: upstream.baseUrl }, ownKey: OWN_KEY, body: { prompt: '猫', outputFormat: 'webp' } })

    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'bad_request' }) }])
    expect(upstream.requests).toHaveLength(0)
  })

  it('GIF 上游迟迟不应答时，临近时限推送超时错误事件，站点额度不扣', async () => {
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: GIF_B64 }] }, hold: new Promise<void>(() => {}) }))
    const env = { OPENAI_BASE_URL: upstream.baseUrl, OPENAI_SITE_KEY: 'sk-site-test' }

    const first = await callGenerate({ env, body: { prompt: '跳舞的猫', outputFormat: 'gif' }, timeoutMs: 200 })
    expect(first.events).toEqual([{ event: 'error', data: { category: 'timeout', message: expect.any(String) } }])

    await upstream.close()
    upstream = await startFakeUpstream(() => ({ status: 200, body: { data: [{ b64_json: GIF_B64 }] } }))
    const second = await callGenerate({ env: { ...env, OPENAI_BASE_URL: upstream.baseUrl }, store: first.store, body: { prompt: '跳舞的猫', outputFormat: 'gif' } })
    expect(second.events[0]).toMatchObject({ event: 'done', data: { siteQuota: { remaining: 4, limit: 5 } } })
  })
})

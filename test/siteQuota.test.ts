import { afterEach, describe, expect, it, vi } from 'vitest'
import { startFakeUpstream } from './support/fakeUpstream.ts'
import { callGenerate } from './support/callGenerate.ts'
import { memoryStore } from './support/memoryStore.ts'

const SITE_KEY = 'sk-site-test-0000000000000000'
const OWN_KEY = 'sk-own-test-1111111111111111'
const IMG = 'aW1hZ2U='

let upstream: Awaited<ReturnType<typeof startFakeUpstream>> | undefined
afterEach(async () => {
  await upstream?.close()
  upstream = undefined
  vi.restoreAllMocks()
})

/** 假上游流式应答：按请求的张数推送完成事件。 */
const completedFrames = (n = 1) =>
  Array.from({ length: n }, () => ({ event: 'image_generation.completed', data: { type: 'image_generation.completed', b64_json: IMG, usage: { total_tokens: 1 } } }))

async function okUpstream() {
  // 上游的 GIF、SVG 不支持流式，一次性返回 JSON
  upstream = await startFakeUpstream((req) =>
    req.body?.stream
      ? { status: 200 as const, sse: completedFrames(req.body?.n) }
      : { status: 200, body: { data: Array.from({ length: req.body?.n ?? 1 }, () => ({ b64_json: IMG })), usage: { total_tokens: 1 } } },
  )
  return upstream
}

function captureLogs() {
  const lines: string[] = []
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void lines.push(args.map(String).join(' ')))
  }
  return () => lines.join('\n')
}

describe('生成接口：站点 Key', () => {
  it('访客没有自带 Key 时用站点 Key 调上游，完成事件附带今日剩余额度，站点 Key 不出现在响应中', async () => {
    const up = await okUpstream()
    const { text, events } = await callGenerate({
      env: { OPENAI_BASE_URL: up.baseUrl, OPENAI_SITE_KEY: SITE_KEY },
      body: { prompt: '一只橘猫' },
    })

    expect(up.requests).toHaveLength(1)
    expect(up.requests[0].headers.authorization).toBe(`Bearer ${SITE_KEY}`)
    expect(events).toEqual([
      { event: 'done', data: expect.objectContaining({ images: [{ b64: IMG, format: 'png' }], siteQuota: { remaining: 4, limit: 5 } }) },
    ])
    expect(text).not.toContain(SITE_KEY)
  })

  const env = () => ({ OPENAI_BASE_URL: upstream!.baseUrl, OPENAI_SITE_KEY: SITE_KEY })

  it('按图像张数计数：一次 4 张计 4，今日剩 1 张时再要 2 张被拒绝且不调上游', async () => {
    const up = await okUpstream()
    const store = memoryStore()
    const first = await callGenerate({ env: env(), store, body: { prompt: '猫', n: 4 } })
    expect(first.events[0].data.siteQuota).toEqual({ remaining: 1, limit: 5 })

    const second = await callGenerate({ env: env(), store, body: { prompt: '猫', n: 2 } })
    expect(second.events).toEqual([
      { event: 'error', data: expect.objectContaining({ category: 'quota_exhausted', siteQuota: { remaining: 1, limit: 5 }, message: expect.stringMatching(/只剩 1 张.*自带 Key/) }) },
    ])
    expect(up.requests).toHaveLength(1)

    const third = await callGenerate({ env: env(), store, body: { prompt: '猫', n: 1 } })
    expect(third.events[0]).toMatchObject({ event: 'done', data: { siteQuota: { remaining: 0, limit: 5 } } })
    const fourth = await callGenerate({ env: env(), store, body: { prompt: '猫' } })
    expect(fourth.events[0]).toMatchObject({ event: 'error', data: { category: 'quota_exhausted', siteQuota: { remaining: 0, limit: 5 } } })
    expect(up.requests).toHaveLength(2)
  })

  it('一个 GIF 计 1 张', async () => {
    const up = await okUpstream()
    const { events } = await callGenerate({ env: env(), body: { prompt: '跳舞的猫', outputFormat: 'gif' } })
    expect(up.requests[0].body).toMatchObject({ output_format: 'gif', n: 1 })
    expect(events[0]).toMatchObject({ event: 'done', data: { images: [{ b64: IMG, format: 'gif' }], siteQuota: { remaining: 4, limit: 5 } } })
  })

  it('上游报错或连不上反代时不扣额度', async () => {
    const store = memoryStore()
    upstream = await startFakeUpstream(() => ({ status: 500, body: { error: { message: 'boom', code: 'server_error' } } }))
    const failed = await callGenerate({ env: env(), store, body: { prompt: '猫', n: 4 } })
    expect(failed.events[0]).toMatchObject({ event: 'error', data: { category: 'upstream' } })
    const deadBaseUrl = upstream.baseUrl
    await upstream.close()
    upstream = undefined
    const unreachable = await callGenerate({ env: { OPENAI_BASE_URL: deadBaseUrl, OPENAI_SITE_KEY: SITE_KEY }, store, body: { prompt: '猫', n: 4 } })
    expect(unreachable.events[0]).toMatchObject({ event: 'error', data: { category: 'upstream' } })

    await okUpstream()
    const ok = await callGenerate({ env: env(), store, body: { prompt: '猫', n: 4 } })
    expect(ok.events[0]).toMatchObject({ event: 'done', data: { siteQuota: { remaining: 1, limit: 5 } } })
  })

  it('上游超时时不扣额度', async () => {
    let calls = 0
    // 第一次请求卡住不结束，之后正常出图
    upstream = await startFakeUpstream((req) =>
      calls++ === 0 ? { status: 200 as const, sse: [], hold: new Promise<void>(() => {}) } : { status: 200 as const, sse: completedFrames(req.body?.n) },
    )
    const store = memoryStore()
    const timedOut = await callGenerate({ env: env(), store, timeoutMs: 200, body: { prompt: '猫', n: 4 } })
    expect(timedOut.events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'timeout' }) }])

    const ok = await callGenerate({ env: env(), store, body: { prompt: '猫', n: 4 } })
    expect(ok.events[0]).toMatchObject({ event: 'done', data: { siteQuota: { remaining: 1, limit: 5 } } })
  })

  it('额度在北京时间 0 点重置', async () => {
    await okUpstream()
    const store = memoryStore()
    const beforeMidnight = new Date('2026-12-08T15:59:59Z') // 北京时间 12-08 23:59:59
    const afterMidnight = new Date('2026-12-08T16:00:00Z') // 北京时间 12-09 00:00:00
    await callGenerate({ env: env(), store, now: new Date('2026-12-07T16:00:00Z'), body: { prompt: '猫', n: 4 } })
    await callGenerate({ env: env(), store, now: beforeMidnight, body: { prompt: '猫', n: 1 } })
    const exhausted = await callGenerate({ env: env(), store, now: beforeMidnight, body: { prompt: '猫' } })
    expect(exhausted.events[0]).toMatchObject({ event: 'error', data: { category: 'quota_exhausted' } })

    const nextDay = await callGenerate({ env: env(), store, now: afterMidnight, body: { prompt: '猫' } })
    expect(nextDay.events[0]).toMatchObject({ event: 'done', data: { siteQuota: { remaining: 4, limit: 5 } } })
  })

  it('每 IP 每日张数上限可配置', async () => {
    await okUpstream()
    const { events } = await callGenerate({ env: { ...env(), SITE_DAILY_IMAGE_LIMIT: '2' }, body: { prompt: '猫', n: 2 } })
    expect(events[0]).toMatchObject({ event: 'done', data: { siteQuota: { remaining: 0, limit: 2 } } })
  })

  it.each(['0', '-1', '2.5', 'abc'])('张数上限配置为 %s 时拒绝使用站点 Key，不调上游', async (raw) => {
    const up = await okUpstream()
    const { events } = await callGenerate({ env: { ...env(), SITE_DAILY_IMAGE_LIMIT: raw }, body: { prompt: '猫' } })
    expect(events[0]).toMatchObject({ event: 'error', data: { category: 'config' } })
    expect(up.requests).toHaveLength(0)
  })

  it('按平台注入的访客地址分别计数，忽略访客自报的转发头', async () => {
    await okUpstream()
    const store = memoryStore()
    const forged = { 'x-forwarded-for': '198.51.100.1', 'x-real-ip': '198.51.100.1' }
    await callGenerate({ env: env(), store, clientIp: '203.0.113.9', body: { prompt: '猫', n: 4 } })
    const sameIp = await callGenerate({ env: env(), store, clientIp: '203.0.113.9', headers: forged, body: { prompt: '猫', n: 2 } })
    expect(sameIp.events[0]).toMatchObject({ event: 'error', data: { category: 'quota_exhausted' } })

    const otherIp = await callGenerate({ env: env(), store, clientIp: '2001:db8::1', headers: { 'x-forwarded-for': '203.0.113.9' }, body: { prompt: '猫', n: 2 } })
    expect(otherIp.events[0]).toMatchObject({ event: 'done', data: { siteQuota: { remaining: 3, limit: 5 } } })
  })

  it('平台未注入访客地址时拒绝使用站点 Key，不调上游', async () => {
    const up = await okUpstream()
    const { events } = await callGenerate({ env: env(), clientIp: null, body: { prompt: '猫' } })
    expect(events[0]).toMatchObject({ event: 'error', data: { category: 'config' } })
    expect(up.requests).toHaveLength(0)
  })

  it('计数存储不可用时拒绝使用站点 Key，不调上游', async () => {
    const up = await okUpstream()
    captureLogs()
    const broken = { get: () => Promise.reject(new Error('blob down')), set: () => Promise.reject(new Error('blob down')) }
    const { events } = await callGenerate({ env: env(), store: broken, body: { prompt: '猫' } })
    expect(events[0]).toMatchObject({ event: 'error', data: { category: 'quota_unavailable' } })
    expect(up.requests).toHaveLength(0)
  })

  it('上游错误信息回显站点 Key 时，站点 Key 不出现在响应和日志中', async () => {
    const logs = captureLogs()
    upstream = await startFakeUpstream(() => ({
      status: 401,
      body: { error: { message: `Incorrect API key provided: ${SITE_KEY}.`, code: 'invalid_api_key' } },
    }))
    const { text, events } = await callGenerate({ env: env(), body: { prompt: '猫' } })
    expect(events[0]).toMatchObject({ event: 'error', data: { category: 'upstream', status: 401 } })
    expect(text).not.toContain(SITE_KEY)
    expect(logs()).not.toContain(SITE_KEY)
  })
})

describe('生成接口：自带 Key 不受站点额度限制', () => {
  it('站点额度已用完的 IP 用自带 Key 仍可生成，且不计入额度', async () => {
    const up = await okUpstream()
    const store = memoryStore()
    const env = { OPENAI_BASE_URL: up.baseUrl, OPENAI_SITE_KEY: SITE_KEY }
    await callGenerate({ env, store, body: { prompt: '猫', n: 4 } })
    await callGenerate({ env, store, body: { prompt: '猫', n: 1 } })

    const own = await callGenerate({ env, store, ownKey: OWN_KEY, body: { prompt: '猫', n: 4 } })
    expect(own.events[0]).toMatchObject({ event: 'done' })
    expect(own.events[0].data.siteQuota).toBeUndefined()
    expect(up.requests.at(-1)!.headers.authorization).toBe(`Bearer ${OWN_KEY}`)

    const site = await callGenerate({ env, store, body: { prompt: '猫' } })
    expect(site.events[0]).toMatchObject({ event: 'error', data: { category: 'quota_exhausted', siteQuota: { remaining: 0, limit: 5 } } })
  })

  it('自带 Key 请求不读写计数存储', async () => {
    const up = await okUpstream()
    const broken = { get: () => Promise.reject(new Error('blob down')), set: () => Promise.reject(new Error('blob down')) }
    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: up.baseUrl, OPENAI_SITE_KEY: SITE_KEY }, store: broken, ownKey: OWN_KEY, body: { prompt: '猫' } })
    expect(events[0]).toMatchObject({ event: 'done' })
  })
})

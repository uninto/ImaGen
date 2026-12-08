import { afterEach, describe, expect, it } from 'vitest'
import { startFakeUpstream } from './support/fakeUpstream.ts'
import { callGenerate } from './support/callGenerate.ts'
import { memoryStore } from './support/memoryStore.ts'

const SITE_KEY = 'sk-site-budget-test'
const IMG = 'aW1hZ2U='

let upstream: Awaited<ReturnType<typeof startFakeUpstream>> | undefined
afterEach(async () => {
  await upstream?.close()
  upstream = undefined
})

/** 假上游：每张图一个完成事件，带给定的 usage。 */
async function upstreamWithUsage(usage: unknown) {
  upstream = await startFakeUpstream((req) => ({
    status: 200 as const,
    sse: Array.from({ length: req.body?.n ?? 1 }, () => ({ event: 'image_generation.completed', data: { type: 'image_generation.completed', b64_json: IMG, usage } })),
  }))
  return upstream
}

describe('生成接口：全站每日预算', () => {
  it('当日剩余预算不足以支付本次最大花费时，请求不发往上游并说明原因', async () => {
    const up = await upstreamWithUsage({ input_tokens: 10, output_tokens: 100 })
    const { events } = await callGenerate({ env: { OPENAI_BASE_URL: up.baseUrl, OPENAI_SITE_KEY: SITE_KEY, SITE_DAILY_BUDGET_USD: '0.01' }, body: { prompt: '猫' } })
    expect(events).toEqual([{ event: 'error', data: expect.objectContaining({ category: 'budget_exceeded', message: expect.stringContaining('预算') }) }])
    expect(up.requests).toHaveLength(0)
  })

  // 以下用例的价格表把单张输出上限设为 1000 token：提示词「猫」3 字节，n=1、2 张预览时
  // 最大花费 = 3×5 + (1000 + 2×100)×30 = 36015 微美元 ≈ $0.036；日预算 $0.06 = 60000 微美元
  const env = (extra: Record<string, string> = {}) => ({
    OPENAI_BASE_URL: upstream!.baseUrl,
    OPENAI_SITE_KEY: SITE_KEY,
    SITE_DAILY_BUDGET_USD: '0.06',
    SITE_PRICE_TABLE: '{"maxOutputTokensPerImage":1000}',
    ...extra,
  })
  // 实际花费 10×5 + 500×30 = 15050 微美元：扣后剩 44950，够下一次
  const smallUsage = { input_tokens: 10, input_tokens_details: { text_tokens: 10, image_tokens: 0 }, output_tokens: 500, total_tokens: 510 }
  // 实际花费 10×5 + 1000×30 = 30050 微美元：扣后剩 29950，不够下一次
  const largeUsage = { input_tokens: 10, input_tokens_details: { text_tokens: 10, image_tokens: 0 }, output_tokens: 1000, total_tokens: 1010 }

  it('按实际 usage 扣减而非按预估：实际花费小，下一次仍放行', async () => {
    await upstreamWithUsage(smallUsage)
    const store = memoryStore()
    expect((await callGenerate({ env: env(), store, body: { prompt: '猫' } })).events[0].event).toBe('done')
    expect((await callGenerate({ env: env(), store, body: { prompt: '猫' } })).events[0].event).toBe('done')
  })

  it('按实际 usage 扣减：实际花费大，下一次在发出前被拒绝', async () => {
    const up = await upstreamWithUsage(largeUsage)
    const store = memoryStore()
    expect((await callGenerate({ env: env(), store, body: { prompt: '猫' } })).events[0].event).toBe('done')
    const second = await callGenerate({ env: env(), store, body: { prompt: '猫' } })
    expect(second.events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
    expect(up.requests).toHaveLength(1)
  })

  it('一次多张时把每张的 usage 都计入', async () => {
    await upstreamWithUsage(largeUsage)
    const store = memoryStore()
    // 预算 $0.08：2 张最大花费 15 + 2×36000 = 72015 可放行；实际 2 × 30050 = 60100，剩 19900 < 36015
    // （若只记最后一张的 30050，会剩 49950 而放行）
    const wider = env({ SITE_DAILY_BUDGET_USD: '0.08' })
    expect((await callGenerate({ env: wider, store, body: { prompt: '猫', n: 2 } })).events[0].event).toBe('done')
    expect((await callGenerate({ env: wider, store, body: { prompt: '猫' } })).events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
  })

  it('上游没有返回 usage 时按预估最大花费扣减', async () => {
    await upstreamWithUsage(undefined)
    const store = memoryStore()
    expect((await callGenerate({ env: env(), store, body: { prompt: '猫' } })).events[0].event).toBe('done')
    expect((await callGenerate({ env: env(), store, body: { prompt: '猫' } })).events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
  })

  it('上游报错或超时不扣预算', async () => {
    let calls = 0
    upstream = await startFakeUpstream(() => {
      calls++
      if (calls === 1) return { status: 500, body: { error: { message: 'boom' } } }
      if (calls === 2) return { status: 200 as const, sse: [], hold: new Promise<void>(() => {}) }
      return { status: 200 as const, sse: [{ event: 'image_generation.completed', data: { type: 'image_generation.completed', b64_json: IMG, usage: smallUsage } }] }
    })
    const store = memoryStore()
    expect((await callGenerate({ env: env(), store, body: { prompt: '猫' } })).events[0]).toMatchObject({ event: 'error', data: { category: 'upstream' } })
    expect((await callGenerate({ env: env(), store, timeoutMs: 200, body: { prompt: '猫' } })).events[0]).toMatchObject({ event: 'error', data: { category: 'timeout' } })
    // 若失败或超时按预估扣过，这里剩余预算已不足
    expect((await callGenerate({ env: env(), store, body: { prompt: '猫' } })).events[0].event).toBe('done')
    expect((await callGenerate({ env: env(), store, body: { prompt: '猫' } })).events[0].event).toBe('done')
  })

  it('全站预算在北京时间 0 点重置', async () => {
    await upstreamWithUsage(largeUsage)
    const store = memoryStore()
    const beforeMidnight = new Date('2026-12-08T15:59:59Z') // 北京时间 12-08 23:59:59
    const afterMidnight = new Date('2026-12-08T16:00:00Z') // 北京时间 12-09 00:00:00
    // 不同 IP 也共用同一份全站预算
    await callGenerate({ env: env(), store, now: new Date('2026-12-07T16:00:00Z'), clientIp: '198.51.100.7', body: { prompt: '猫' } })
    const exhausted = await callGenerate({ env: env(), store, now: beforeMidnight, body: { prompt: '猫' } })
    expect(exhausted.events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
    expect((await callGenerate({ env: env(), store, now: afterMidnight, body: { prompt: '猫' } })).events[0].event).toBe('done')
  })

  it('价格表来自环境变量：同一请求在默认价格表下超预算，调低输出上限后放行', async () => {
    await upstreamWithUsage(smallUsage)
    // 默认单张输出上限 10000 token：最大花费 3×5 + 10200×30 = 306015 微美元 > 60000
    const byDefault = await callGenerate({ env: env({ SITE_PRICE_TABLE: '' }), body: { prompt: '猫' } })
    expect(byDefault.events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
    expect((await callGenerate({ env: env(), body: { prompt: '猫' } })).events[0].event).toBe('done')
  })

  it('价格表的单价用于结算：输出单价翻倍后同样的 usage 扣得更多', async () => {
    await upstreamWithUsage(smallUsage)
    const store = memoryStore()
    // 单价 60：最大花费 15 + 1200×60 = 72015 > 60000，预算放宽到 0.1；实际 50 + 500×60 = 30050，剩 69950 < 72015
    const priced = env({ SITE_DAILY_BUDGET_USD: '0.1', SITE_PRICE_TABLE: '{"maxOutputTokensPerImage":1000,"outputPerMTok":60}' })
    expect((await callGenerate({ env: priced, store, body: { prompt: '猫' } })).events[0].event).toBe('done')
    expect((await callGenerate({ env: priced, store, body: { prompt: '猫' } })).events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
  })

  it('GIF 按 GIF 的输出上限估算', async () => {
    await upstreamWithUsage(smallUsage)
    const gifCapped = env({ SITE_PRICE_TABLE: '{"maxOutputTokensPerImage":1000,"maxOutputTokensPerGif":5000}' })
    const gif = await callGenerate({ env: gifCapped, body: { prompt: '猫', outputFormat: 'gif' } })
    expect(gif.events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
    expect((await callGenerate({ env: gifCapped, body: { prompt: '猫' } })).events[0].event).toBe('done')
  })

  it('编辑请求把输入图像按输入图像 token 上限计入最大花费', async () => {
    const up = await upstreamWithUsage(smallUsage)
    // 输入图像上限 3000 token × 8 = 24000 微美元：生成最大花费 36015 放行，编辑 60015 > 60000 被拒
    const inputCapped = env({ SITE_PRICE_TABLE: '{"maxOutputTokensPerImage":1000,"maxInputTokensPerImage":3000}' })
    const editing = await callGenerate({ env: inputCapped, body: { prompt: '猫', image: { b64: IMG, format: 'png' } } })
    expect(editing.events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
    expect(up.requests).toHaveLength(0)
    expect((await callGenerate({ env: inputCapped, body: { prompt: '猫' } })).events[0].event).toBe('done')
  })

  describe('SVG 另计作者模型用量（svg_usage）', () => {
    /** 假上游：SVG 不走流式，一次性返回图像、usage 和可选的 svg_usage。 */
    async function svgUpstream(svgUsage: unknown) {
      upstream = await startFakeUpstream(() => ({ status: 200, body: { output_format: 'svg', data: [{ b64_json: IMG }], usage: smallUsage, ...(svgUsage !== undefined && { svg_usage: svgUsage }) } }))
      return upstream
    }
    const svg = { prompt: '猫', outputFormat: 'svg' }

    it('预检的最大花费含 SVG 作者模型上限：同样的预算放行 PNG、拒绝 SVG', async () => {
      const up = await svgUpstream(undefined)
      // SVG 无预览：3×5 + 1000×30 + 作者模型上限 1000×30 = 60015 > 60000；PNG 为 36015，放行
      const svgCapped = env({ SITE_PRICE_TABLE: '{"maxOutputTokensPerImage":1000,"maxSvgTokens":1000,"svgPerMTok":30}' })
      const rejected = await callGenerate({ env: svgCapped, body: svg })
      expect(rejected.events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
      expect(up.requests).toHaveLength(0)
      await callGenerate({ env: svgCapped, body: { prompt: '猫', outputFormat: 'png' } })
      expect(up.requests).toHaveLength(1)
    })

    // SVG 最大花费 = 3×5 + 1000×30 + 作者模型上限 × 10；实际花费 = 15050 + 作者模型 token × 10
    it('结算计入 svg_usage：作者模型用量大，下一次 SVG 在发出前被拒绝', async () => {
      const up = await svgUpstream({ input_tokens: 500, model: 'svg-author', output_tokens: 1500, reasoning_tokens: 0, total_tokens: 2000 })
      const store = memoryStore()
      // 上限 100 token：最大花费 31015；实际 15050 + 2000×10 = 35050，剩 24950 < 31015（若漏记 svg_usage 会剩 44950 而放行）
      const priced = env({ SITE_PRICE_TABLE: '{"maxOutputTokensPerImage":1000,"maxSvgTokens":100,"svgPerMTok":10}' })
      expect((await callGenerate({ env: priced, store, body: svg })).events[0].event).toBe('done')
      expect((await callGenerate({ env: priced, store, body: svg })).events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
      expect(up.requests).toHaveLength(1)
    })

    it('SVG 应答缺 svg_usage 时按作者模型上限扣减', async () => {
      await svgUpstream(undefined)
      const store = memoryStore()
      // 上限 1000 token：最大花费 40015；实际 15050 + 1000×10 = 25050，剩 34950 < 40015（若不记会剩 44950 而放行）
      const priced = env({ SITE_PRICE_TABLE: '{"maxOutputTokensPerImage":1000,"maxSvgTokens":1000,"svgPerMTok":10}' })
      expect((await callGenerate({ env: priced, store, body: svg })).events[0].event).toBe('done')
      expect((await callGenerate({ env: priced, store, body: svg })).events[0]).toMatchObject({ event: 'error', data: { category: 'budget_exceeded' } })
    })
  })

  it('自带 Key 不受全站预算限制', async () => {
    const up = await upstreamWithUsage(largeUsage)
    const { events } = await callGenerate({ env: env({ SITE_DAILY_BUDGET_USD: '0.000001' }), ownKey: 'sk-own-budget-test', body: { prompt: '猫', n: 4 } })
    expect(events[0].event).toBe('done')
    expect(up.requests).toHaveLength(1)
  })

  it.each([
    ['SITE_DAILY_BUDGET_USD', 'abc'],
    ['SITE_DAILY_BUDGET_USD', '0'],
    ['SITE_DAILY_BUDGET_USD', '-1'],
    ['SITE_PRICE_TABLE', '{bad'],
    ['SITE_PRICE_TABLE', '[1]'],
    ['SITE_PRICE_TABLE', '{"outputPerMTok":-1}'],
    ['SITE_PRICE_TABLE', '{"outputPerMTok":"30"}'],
    ['SITE_PRICE_TABLE', '{"outputPrice":30}'],
  ])('%s 配置为 %s 时拒绝使用站点 Key，不调上游', async (name, raw) => {
    const up = await upstreamWithUsage(smallUsage)
    const { events } = await callGenerate({ env: env({ [name]: raw }), body: { prompt: '猫' } })
    expect(events[0]).toMatchObject({ event: 'error', data: { category: 'config', message: expect.stringContaining(name) } })
    expect(up.requests).toHaveLength(0)
  })
})

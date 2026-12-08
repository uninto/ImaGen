// 站点额度：站点 Key 的每 IP 每日图像张数上限，以及全站每日花费上限。生成接口只经 preflight / settle / remaining 使用它。

/** 计数存储接缝：生产为 EdgeOne Blob，测试为内存实现。 */
export interface CountStore {
  get(key: string): Promise<number | undefined>
  set(key: string, value: number): Promise<void>
}

export interface SiteQuotaStatus {
  remaining: number
  limit: number
}

/** 价格表：单价为每 1M token 的美元价；输入图像与输出 token 上限只用于预检估算最大花费。 */
export interface PriceTable {
  inputTextPerMTok: number
  inputImagePerMTok: number
  outputPerMTok: number
  maxInputTokensPerImage: number
  maxOutputTokensPerImage: number
  maxOutputTokensPerGif: number
  /** SVG 作者模型（svg_usage）每 1M token 的美元价，输入输出同价计 */
  svgPerMTok: number
  /** 预检估算用的单次 SVG 作者模型 token 上限 */
  maxSvgTokens: number
}

// 单价取自 OpenAI 价格页（gpt-image-2.6 两个变体同价，Images API 不适用缓存输入价）。
// 输出 token 上限不是官方数值：官方只给交互式计算器，没有 2.6 各尺寸×画质的静态 token 表。
// 默认值按历史高位取并留余量：gpt-image-1 high 最多 6240 token/张，gpt-image-2 high 约 $0.211/张（按 $30/M 约 7000 token）→ 取 10000。
// GIF（默认 9 帧）的 token 量官方未给，按 9 帧 × 单张上限保守估。
// 编辑请求的输入图像 token 上限同样不是官方数值：gpt-image-1 高输入保真度单张输入图约 6000 token 以内，留余量取 10000。
// shortcut: SVG 作者模型的费率与 token 量官方未给，按图像输出价 $30/M、上限 50000 token 保守估；查到官方费率后改默认值。
// 以上上限都可经 SITE_PRICE_TABLE 覆盖，应按线上实际 usage 校准。
export const DEFAULT_PRICE_TABLE: PriceTable = {
  inputTextPerMTok: 5,
  inputImagePerMTok: 8,
  outputPerMTok: 30,
  maxInputTokensPerImage: 10_000,
  maxOutputTokensPerImage: 10_000,
  maxOutputTokensPerGif: 90_000,
  svgPerMTok: 30,
  maxSvgTokens: 50_000,
}

/** 一次生成的预检输入：用于估算最多产出几张图像、最多花多少钱。 */
export interface GenerationPlan {
  images: number
  gif: boolean
  /** SVG 另有作者模型的用量（svg_usage），与图像 usage 分开计费 */
  svg: boolean
  prompt: string
  /** 编辑请求随附的输入图像张数（生成为 0），按输入图像价计入最大花费 */
  inputImages: number
  /** 每张中间预览图另计 100 个输出 token（OpenAI 图像生成指南） */
  partialImages: number
}

/** 上游 completed 事件里的 usage；字段均可能缺失。 */
export interface Usage {
  input_tokens?: number
  input_tokens_details?: { text_tokens?: number; image_tokens?: number }
  output_tokens?: number
  total_tokens?: number
}

/** SVG 应答里作者模型的用量；字段均可能缺失。 */
export interface SvgUsage {
  model?: string
  input_tokens?: number
  output_tokens?: number
  reasoning_tokens?: number
  total_tokens?: number
}

export type Preflight =
  | { ok: true }
  | { ok: false; category: 'quota_exhausted'; siteQuota: SiteQuotaStatus }
  | { ok: false; category: 'budget_exceeded'; maxCostUsd: number }

export interface SiteQuotaConfig {
  dailyImageLimit: number
  dailyBudgetUsd: number
  prices: PriceTable
}

export function createSiteQuota({ store, now, dailyImageLimit, dailyBudgetUsd, prices }: SiteQuotaConfig & { store: CountStore; now: () => Date }) {
  // 按北京时间（UTC+8，无夏令时）日期分键，0 点自然换键即重置
  const day = () => new Date(now().getTime() + 8 * 3600_000).toISOString().slice(0, 10)
  const imagesKey = (ip: string) => `images/${day()}/${encodeURIComponent(ip)}`
  // 全站花费按整数微美元累计（token 数 × 每 1M token 美元价 = 微美元），避免浮点累加误差
  const spendKey = () => `spend/${day()}`
  const used = async (ip: string) => (await store.get(imagesKey(ip))) ?? 0
  const status = (usedCount: number): SiteQuotaStatus => ({ remaining: Math.max(0, dailyImageLimit - usedCount), limit: dailyImageLimit })

  /** 本次生成中图像模型部分的最大花费（微美元）。输入文本 token 不会超过提示词的 UTF-8 字节数（BPE 每个 token 至少 1 字节）。 */
  const maxImageCost = ({ images, gif, prompt, inputImages, partialImages }: GenerationPlan) =>
    new TextEncoder().encode(prompt).length * prices.inputTextPerMTok +
    inputImages * prices.maxInputTokensPerImage * prices.inputImagePerMTok +
    images * ((gif ? prices.maxOutputTokensPerGif : prices.maxOutputTokensPerImage) + partialImages * 100) * prices.outputPerMTok
  /** SVG 作者模型部分（微美元）：按 svg_usage 的 total_tokens 记，缺失时按上限记 */
  const svgCost = (plan: GenerationPlan, svgUsage?: SvgUsage) => (plan.svg ? (svgUsage?.total_tokens ?? prices.maxSvgTokens) * prices.svgPerMTok : 0)
  const maxCost = (plan: GenerationPlan) => Math.ceil(maxImageCost(plan) + svgCost(plan))

  /** 实际花费（微美元）；没有可用 usage 时按预检估算的最大花费记，宁多勿少。 */
  const actualCost = (plan: GenerationPlan, usage: Usage | undefined, svgUsage: SvgUsage | undefined) => {
    const input = usage?.input_tokens ?? 0
    const text = usage?.input_tokens_details?.text_tokens ?? 0
    // 缺 output_tokens 时把 total_tokens 全按输出价（最贵的一档）记
    const output = usage?.output_tokens ?? (usage?.input_tokens === undefined ? usage?.total_tokens : undefined)
    // 输入里非文本的部分按图像输入价记；输出 token 全按图像输出价记（官方文本输出无价）
    const image =
      output === undefined
        ? maxImageCost(plan)
        : text * prices.inputTextPerMTok + Math.max(0, input - text) * prices.inputImagePerMTok + output * prices.outputPerMTok
    return Math.ceil(image + svgCost(plan, svgUsage))
  }

  return {
    /** 发往上游前：张数超出该 IP 今日剩余，或最大花费超出全站今日剩余预算，就拒绝。 */
    async preflight(ip: string, plan: GenerationPlan): Promise<Preflight> {
      const current = await used(ip)
      if (current + plan.images > dailyImageLimit) return { ok: false, category: 'quota_exhausted', siteQuota: status(current) }
      const cost = maxCost(plan)
      const spent = (await store.get(spendKey())) ?? 0
      if (spent + cost > dailyBudgetUsd * 1e6) return { ok: false, category: 'budget_exceeded', maxCostUsd: cost / 1e6 }
      return { ok: true }
    },
    /** 成功拿到图像后按实际张数、usage 和 svg_usage 记账；失败或超时不调用。Blob 无事务，并发时接受少量超出。 */
    async settle(ip: string, plan: GenerationPlan, images: number, usage: Usage | undefined, svgUsage?: SvgUsage): Promise<SiteQuotaStatus> {
      const next = (await used(ip)) + images
      await store.set(imagesKey(ip), next)
      await store.set(spendKey(), ((await store.get(spendKey())) ?? 0) + actualCost(plan, usage, svgUsage))
      return status(next)
    },
    async remaining(ip: string): Promise<SiteQuotaStatus> {
      return status(await used(ip))
    },
  }
}

const positive = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0

/** 从环境变量读站点额度配置；任一项无效返回出错的变量名。 */
export function parseSiteQuotaConfig(env: Record<string, string | undefined>): SiteQuotaConfig | { invalid: string } {
  const limitRaw = env.SITE_DAILY_IMAGE_LIMIT
  const dailyImageLimit = limitRaw === undefined || limitRaw === '' ? 5 : Number(limitRaw)
  if (!Number.isInteger(dailyImageLimit) || dailyImageLimit <= 0) return { invalid: 'SITE_DAILY_IMAGE_LIMIT' }
  const budgetRaw = env.SITE_DAILY_BUDGET_USD
  const dailyBudgetUsd = budgetRaw === undefined || budgetRaw === '' ? 5 : Number(budgetRaw)
  if (!positive(dailyBudgetUsd)) return { invalid: 'SITE_DAILY_BUDGET_USD' }
  let overrides: unknown = {}
  try {
    if (env.SITE_PRICE_TABLE) overrides = JSON.parse(env.SITE_PRICE_TABLE)
  } catch {
    return { invalid: 'SITE_PRICE_TABLE' }
  }
  if (typeof overrides !== 'object' || overrides === null || Array.isArray(overrides)) return { invalid: 'SITE_PRICE_TABLE' }
  const prices = { ...DEFAULT_PRICE_TABLE, ...overrides } as PriceTable
  if (Object.keys(prices).some((k) => !(k in DEFAULT_PRICE_TABLE)) || !Object.values(prices).every(positive)) return { invalid: 'SITE_PRICE_TABLE' }
  return { dailyImageLimit, dailyBudgetUsd, prices }
}

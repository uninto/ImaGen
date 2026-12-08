// 站点额度：站点 Key 的每 IP 每日图像张数上限。生成接口只经 preflight / settle / remaining 使用它。

/** 计数存储接缝：生产为 EdgeOne Blob，测试为内存实现。 */
export interface CountStore {
  get(key: string): Promise<number | undefined>
  set(key: string, value: number): Promise<void>
}

export interface SiteQuotaStatus {
  remaining: number
  limit: number
}

export type Preflight = { ok: true } | { ok: false; category: 'quota_exhausted'; siteQuota: SiteQuotaStatus }

export function createSiteQuota({ store, now, dailyImageLimit }: { store: CountStore; now: () => Date; dailyImageLimit: number }) {
  // 按北京时间（UTC+8，无夏令时）日期分键，0 点自然换键即重置
  const keyOf = (ip: string) => `images/${new Date(now().getTime() + 8 * 3600_000).toISOString().slice(0, 10)}/${encodeURIComponent(ip)}`
  const used = async (ip: string) => (await store.get(keyOf(ip))) ?? 0
  const status = (usedCount: number): SiteQuotaStatus => ({ remaining: Math.max(0, dailyImageLimit - usedCount), limit: dailyImageLimit })

  return {
    /** 发往上游前：本次最多产出 images 张，超出今日剩余就拒绝。 */
    async preflight(ip: string, images: number): Promise<Preflight> {
      const current = await used(ip)
      return current + images <= dailyImageLimit ? { ok: true } : { ok: false, category: 'quota_exhausted', siteQuota: status(current) }
    },
    /** 成功拿到图像后按实际张数记账；失败或超时不调用。Blob 无事务，并发时接受少量超出。 */
    async settle(ip: string, images: number): Promise<SiteQuotaStatus> {
      const next = (await used(ip)) + images
      await store.set(keyOf(ip), next)
      return status(next)
    },
    async remaining(ip: string): Promise<SiteQuotaStatus> {
      return status(await used(ip))
    },
  }
}

/** 解析每 IP 每日张数上限的配置，缺省 5；非正整数返回 undefined。 */
export function parseDailyImageLimit(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return 5
  const n = Number(raw)
  return Number.isInteger(n) && n > 0 ? n : undefined
}

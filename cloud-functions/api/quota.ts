// 查询接口 GET /api/quota：当前访客今日剩余的站点额度（只读，不扣减）。
import { blobCountStore } from './_blobCountStore.ts'
import { createSiteQuota, parseDailyImageLimit, type CountStore } from './_siteQuota.ts'

interface QuotaContext {
  env: Record<string, string | undefined>
  clientIp?: string
}

export function createQuota({ store, now }: { store: CountStore; now: () => Date }) {
  return async ({ env, clientIp }: QuotaContext): Promise<Response> => {
    if (!env.OPENAI_SITE_KEY) return Response.json({ siteKey: false })
    const dailyImageLimit = parseDailyImageLimit(env.SITE_DAILY_IMAGE_LIMIT)
    if (!dailyImageLimit || !clientIp) return Response.json({ error: '站点额度暂不可用' }, { status: 503 })
    try {
      return Response.json({ siteKey: true, ...(await createSiteQuota({ store, now, dailyImageLimit }).remaining(clientIp)) })
    } catch (error) {
      console.error('站点额度查询失败', (error as Error).message)
      return Response.json({ error: '站点额度暂时无法查询' }, { status: 503 })
    }
  }
}

export const onRequestGet = createQuota({ store: blobCountStore(), now: () => new Date() })

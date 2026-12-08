import { getStore } from '@edgeone/pages-blob'
import type { CountStore } from './_siteQuota.ts'

/** 生产用的计数存储：EdgeOne Blob，强一致读，每个计数器一个 key。 */
export function blobCountStore(): CountStore {
  // 请求处理时才连接 Blob，模块加载时平台凭据可能尚未就绪
  const store = () => getStore({ name: 'site-quota', consistency: 'strong' })
  return {
    get: async (key) => (await store().get(key, { type: 'json' })) ?? undefined,
    set: (key, value) => store().setJSON(key, value),
  }
}

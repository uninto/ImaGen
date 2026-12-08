import type { CountStore } from '../../cloud-functions/api/_siteQuota.ts'

/** 内存计数存储：替代生产环境的 EdgeOne Blob。 */
export function memoryStore(): CountStore & { data: Map<string, number> } {
  const data = new Map<string, number>()
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => void data.set(key, value),
  }
}

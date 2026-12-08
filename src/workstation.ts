// 工作站模块：浏览器端数据（项目、生成、图像、素材、自带 Key）的唯一入口，持久化在 IndexedDB。

const DB_NAME = 'imagen'
const SETTINGS = 'settings'
const OWN_KEY = 'ownKey'

export interface Workstation {
  saveOwnKey(key: string): Promise<void>
  readOwnKey(): Promise<string | undefined>
  clearOwnKey(): Promise<void>
  close(): void
}

function settle<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

export async function openWorkstation(): Promise<Workstation> {
  const opening = indexedDB.open(DB_NAME, 1)
  opening.onupgradeneeded = () => opening.result.createObjectStore(SETTINGS)
  const db = await settle(opening)
  const settings = (mode: IDBTransactionMode) => db.transaction(SETTINGS, mode).objectStore(SETTINGS)

  return {
    saveOwnKey: async (key) => void (await settle(settings('readwrite').put(key, OWN_KEY))),
    readOwnKey: async () => (await settle(settings('readonly').get(OWN_KEY))) as string | undefined,
    clearOwnKey: async () => void (await settle(settings('readwrite').delete(OWN_KEY))),
    close: () => db.close(),
  }
}

// 工作站模块：浏览器端数据（项目、生成、图像、素材、自带 Key）的唯一入口，持久化在 IndexedDB。
import type { ModelVariant } from '../cloud-functions/api/_imageOptions.ts'

const DB_NAME = 'imagen'
const SETTINGS = 'settings'
const PROJECTS = 'projects'
const GENERATIONS = 'generations'
const MATERIALS = 'materials'
const OWN_KEY = 'ownKey'

export interface Project {
  id: string
  name: string
  createdAt: number
}

export interface ProjectSummary extends Project {
  /** 最近一次生成的第一张图像；还没有生成时为空。 */
  thumbnail?: Image
}

export type { ModelVariant }

/** 生成的输入来源：无输入、某张图像（构成派生）或某个素材。 */
export type GenerationInput = { kind: 'none' } | { kind: 'image'; imageId: string } | { kind: 'material'; materialId: string }

export interface Image {
  id: string
  b64: string
  format: string
}

/** 访客上传、作为生成输入的图片，归属一个项目。 */
export interface Material {
  id: string
  projectId: string
  b64: string
  format: string
  createdAt: number
}

export interface GenerationDraft {
  prompt: string
  model: ModelVariant
  params: Record<string, string | number>
  input: GenerationInput
  /** 标注引导编辑时圈画在源图像上的透明 PNG 标注层。 */
  markup?: Omit<Image, 'id'>
  images: Omit<Image, 'id'>[]
}

export interface Generation extends Omit<GenerationDraft, 'images'> {
  id: string
  projectId: string
  images: Image[]
  createdAt: number
}

/** 派生树的节点：一次生成，及以它的图像为输入的派生（按时间先后）。 */
export interface DerivationNode {
  generation: Generation
  children: DerivationNode[]
}

export interface Workstation {
  createProject(name: string): Promise<Project>
  /** 按创建先后列出项目。 */
  listProjects(): Promise<ProjectSummary[]>
  renameProject(id: string, name: string): Promise<void>
  /** 连同项目内全部生成和素材一起删除。 */
  deleteProject(id: string): Promise<void>
  /** 以图像为输入时，该图像须属于同一项目，否则拒绝记录。 */
  recordGeneration(projectId: string, draft: GenerationDraft): Promise<Generation>
  /** 按时间先后列出项目内的生成。 */
  listGenerations(projectId: string): Promise<Generation[]>
  readGeneration(id: string): Promise<Generation | undefined>
  /** 项目内的派生树：根是无输入或以素材为输入的生成，按时间先后排列。 */
  readDerivationTree(projectId: string): Promise<DerivationNode[]>
  /** 连同它的整棵派生子树一起删除。 */
  deleteGeneration(id: string): Promise<void>
  saveMaterial(projectId: string, material: Pick<Material, 'b64' | 'format'>): Promise<Material>
  /** 按上传先后列出项目内的素材。 */
  listMaterials(projectId: string): Promise<Material[]>
  readMaterial(id: string): Promise<Material | undefined>
  saveOwnKey(key: string): Promise<void>
  readOwnKey(): Promise<string | undefined>
  clearOwnKey(): Promise<void>
  close(): void
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function completion(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
  })
}

/** 在派生树里按生成 id 找节点。 */
export const findNode = (nodes: DerivationNode[], id: string): DerivationNode | undefined =>
  nodes.map((node) => (node.generation.id === id ? node : findNode(node.children, id))).find(Boolean)

/** generations 须已按时间先后排序。 */
function derivationTree(generations: Generation[]): DerivationNode[] {
  const nodes = new Map(generations.map((generation) => [generation.id, { generation, children: [] as DerivationNode[] }]))
  const ownerOfImage = new Map(generations.flatMap((generation) => generation.images.map((image) => [image.id, generation.id])))
  const roots: DerivationNode[] = []
  for (const generation of generations) {
    const parentId = generation.input.kind === 'image' ? ownerOfImage.get(generation.input.imageId) : undefined
    ;(parentId ? nodes.get(parentId)!.children : roots).push(nodes.get(generation.id)!)
  }
  return roots
}

const byCreatedAt = (generations: Generation[]) => generations.sort((a, b) => a.createdAt - b.createdAt)

export async function openWorkstation(): Promise<Workstation> {
  const opening = indexedDB.open(DB_NAME, 3)
  opening.onupgradeneeded = (event) => {
    const db = opening.result
    if (event.oldVersion < 1) db.createObjectStore(SETTINGS)
    if (event.oldVersion < 2) {
      db.createObjectStore(PROJECTS, { keyPath: 'id' })
      db.createObjectStore(GENERATIONS, { keyPath: 'id' }).createIndex('projectId', 'projectId')
    }
    if (event.oldVersion < 3) db.createObjectStore(MATERIALS, { keyPath: 'id' }).createIndex('projectId', 'projectId')
  }
  const db = await requestToPromise(opening)
  // 其他标签页升级库版本时让出连接，否则对方的打开会一直挂起
  db.onversionchange = () => db.close()
  const store = (name: string, mode: IDBTransactionMode) => db.transaction(name, mode).objectStore(name)
  const settings = (mode: IDBTransactionMode) => store(SETTINGS, mode)
  let lastCreatedAt = 0
  // 同一毫秒内连续记录也要保持先后顺序
  const nextCreatedAt = () => (lastCreatedAt = Math.max(Date.now(), lastCreatedAt + 1))

  return {
    async createProject(name) {
      const project: Project = { id: crypto.randomUUID(), name, createdAt: nextCreatedAt() }
      await requestToPromise(store(PROJECTS, 'readwrite').add(project))
      return project
    },
    async listProjects() {
      const transaction = db.transaction([PROJECTS, GENERATIONS], 'readonly')
      // shortcut: 为取缩略图读出全部生成（含图像数据），项目和历史很多时改为单独存缩略图
      const [projects, generations] = await Promise.all([
        requestToPromise(transaction.objectStore(PROJECTS).getAll()) as Promise<Project[]>,
        requestToPromise(transaction.objectStore(GENERATIONS).getAll()) as Promise<Generation[]>,
      ])
      const latest = new Map<string, Generation>()
      for (const generation of generations) {
        const current = latest.get(generation.projectId)
        if (!current || generation.createdAt > current.createdAt) latest.set(generation.projectId, generation)
      }
      return projects
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((project) => ({ ...project, thumbnail: latest.get(project.id)?.images[0] }))
    },
    async renameProject(id, name) {
      const projects = store(PROJECTS, 'readwrite')
      const project = (await requestToPromise(projects.get(id))) as Project | undefined
      if (!project) throw new Error('项目不存在')
      await requestToPromise(projects.put({ ...project, name }))
    },
    async deleteProject(id) {
      const transaction = db.transaction([PROJECTS, GENERATIONS, MATERIALS], 'readwrite')
      transaction.objectStore(PROJECTS).delete(id)
      for (const name of [GENERATIONS, MATERIALS]) {
        const owned = transaction.objectStore(name)
        for (const key of await requestToPromise(owned.index('projectId').getAllKeys(id))) owned.delete(key)
      }
      await completion(transaction)
    },
    async recordGeneration(projectId, draft) {
      const generation: Generation = {
        ...draft,
        id: crypto.randomUUID(),
        projectId,
        images: draft.images.map((image) => ({ ...image, id: crypto.randomUUID() })),
        createdAt: nextCreatedAt(),
      }
      const transaction = db.transaction([GENERATIONS, MATERIALS], 'readwrite')
      const generations = transaction.objectStore(GENERATIONS)
      const { input } = draft
      if (input.kind === 'image') {
        const siblings = (await requestToPromise(generations.index('projectId').getAll(projectId))) as Generation[]
        if (!siblings.some((g) => g.images.some((image) => image.id === input.imageId))) throw new Error('派生的源图像不在本项目中')
      }
      if (input.kind === 'material') {
        const material = (await requestToPromise(transaction.objectStore(MATERIALS).get(input.materialId))) as Material | undefined
        if (material?.projectId !== projectId) throw new Error('所用素材不在本项目中')
      }
      await requestToPromise(generations.add(generation))
      return generation
    },
    async listGenerations(projectId) {
      return byCreatedAt((await requestToPromise(store(GENERATIONS, 'readonly').index('projectId').getAll(projectId))) as Generation[])
    },
    async readDerivationTree(projectId) {
      return derivationTree(byCreatedAt((await requestToPromise(store(GENERATIONS, 'readonly').index('projectId').getAll(projectId))) as Generation[]))
    },
    async deleteGeneration(id) {
      const transaction = db.transaction(GENERATIONS, 'readwrite')
      const generations = transaction.objectStore(GENERATIONS)
      const target = (await requestToPromise(generations.get(id))) as Generation | undefined
      if (!target) throw new Error('生成不存在')
      const all = byCreatedAt((await requestToPromise(generations.index('projectId').getAll(target.projectId))) as Generation[])
      const subtree = (node: DerivationNode): string[] => [node.generation.id, ...node.children.flatMap(subtree)]
      for (const doomed of subtree(findNode(derivationTree(all), id)!)) generations.delete(doomed)
      await completion(transaction)
    },
    async saveMaterial(projectId, { b64, format }) {
      const material: Material = { id: crypto.randomUUID(), projectId, b64, format, createdAt: nextCreatedAt() }
      await requestToPromise(store(MATERIALS, 'readwrite').add(material))
      return material
    },
    async listMaterials(projectId) {
      const materials = (await requestToPromise(store(MATERIALS, 'readonly').index('projectId').getAll(projectId))) as Material[]
      return materials.sort((a, b) => a.createdAt - b.createdAt)
    },
    readMaterial: (id) => requestToPromise(store(MATERIALS, 'readonly').get(id)) as Promise<Material | undefined>,
    readGeneration: (id) => requestToPromise(store(GENERATIONS, 'readonly').get(id)) as Promise<Generation | undefined>,
    saveOwnKey: async (key) => void (await requestToPromise(settings('readwrite').put(key, OWN_KEY))),
    readOwnKey: async () => (await requestToPromise(settings('readonly').get(OWN_KEY))) as string | undefined,
    clearOwnKey: async () => void (await requestToPromise(settings('readwrite').delete(OWN_KEY))),
    close: () => db.close(),
  }
}

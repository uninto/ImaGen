import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, describe, expect, it } from 'vitest'
import { openWorkstation } from '../src/workstation.ts'

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
})

async function reopen(workstation: Awaited<ReturnType<typeof openWorkstation>>) {
  workstation.close()
  return openWorkstation()
}

describe('工作站模块：项目', () => {
  it('新建的项目重新打开后仍在列表里', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('海报')

    const reopened = await reopen(workstation)
    expect(await reopened.listProjects()).toEqual([expect.objectContaining({ id: project.id, name: '海报' })])
  })
})

describe('工作站模块：项目改名与删除', () => {
  it('重命名后重新打开看到新名字', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('草稿')
    await workstation.renameProject(project.id, '封面')

    const reopened = await reopen(workstation)
    expect((await reopened.listProjects()).map((p) => p.name)).toEqual(['封面'])
  })
})

const draft = {
  prompt: '雨夜的霓虹街道',
  model: 'gpt-image-2.6-flare' as const,
  params: { size: '1024x1024', quality: 'medium' },
  input: { kind: 'none' as const },
  images: [
    { b64: 'aW1hZ2UtMQ==', format: 'png' },
    { b64: 'aW1hZ2UtMg==', format: 'png' },
  ],
}

describe('工作站模块：生成记录', () => {
  it('记录的生成及其图像重新打开后可按项目列出并读取详情', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('街景')
    const generation = await workstation.recordGeneration(project.id, draft)

    const reopened = await reopen(workstation)
    expect(await reopened.listGenerations(project.id)).toEqual([generation])
    expect(await reopened.readGeneration(generation.id)).toEqual(
      expect.objectContaining({
        projectId: project.id,
        prompt: '雨夜的霓虹街道',
        model: 'gpt-image-2.6-flare',
        params: { size: '1024x1024', quality: 'medium' },
        input: { kind: 'none' },
        images: [
          expect.objectContaining({ b64: 'aW1hZ2UtMQ==', format: 'png' }),
          expect.objectContaining({ b64: 'aW1hZ2UtMg==', format: 'png' }),
        ],
      }),
    )
  })

  it('生成只出现在所属项目里', async () => {
    const workstation = await openWorkstation()
    const mine = await workstation.createProject('甲')
    const other = await workstation.createProject('乙')
    await workstation.recordGeneration(mine.id, draft)
    expect(await workstation.listGenerations(other.id)).toEqual([])
  })

  it('同一生成的每张图像有各自的标识', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('甲')
    const { images } = await workstation.recordGeneration(project.id, draft)
    expect(new Set(images.map((image) => image.id)).size).toBe(2)
  })
})

describe('工作站模块：项目缩略图', () => {
  it('没有生成的项目没有缩略图；有生成时取最近一次生成的第一张图像', async () => {
    const workstation = await openWorkstation()
    const empty = await workstation.createProject('空')
    const busy = await workstation.createProject('忙')
    await workstation.recordGeneration(busy.id, draft)
    const latest = await workstation.recordGeneration(busy.id, { ...draft, images: [{ b64: 'bGF0ZXN0', format: 'png' }] })

    const projects = await (await reopen(workstation)).listProjects()
    expect(projects.find((p) => p.id === empty.id)?.thumbnail).toBeUndefined()
    expect(projects.find((p) => p.id === busy.id)?.thumbnail).toEqual(latest.images[0])
  })
})

describe('工作站模块：删除项目', () => {
  it('删除项目后它和它的生成重新打开后都不在了，其他项目不受影响', async () => {
    const workstation = await openWorkstation()
    const doomed = await workstation.createProject('废稿')
    const kept = await workstation.createProject('留存')
    const doomedGeneration = await workstation.recordGeneration(doomed.id, draft)
    const keptGeneration = await workstation.recordGeneration(kept.id, draft)
    await workstation.deleteProject(doomed.id)

    const reopened = await reopen(workstation)
    expect((await reopened.listProjects()).map((p) => p.id)).toEqual([kept.id])
    expect(await reopened.readGeneration(doomedGeneration.id)).toBeUndefined()
    expect(await reopened.listGenerations(kept.id)).toEqual([keptGeneration])
  })
})

describe('工作站模块：自带 Key', () => {
  it('未保存时读取为空', async () => {
    const workstation = await openWorkstation()
    expect(await workstation.readOwnKey()).toBeUndefined()
  })

  it('保存后重新打开仍能读到', async () => {
    const first = await openWorkstation()
    await first.saveOwnKey('sk-own-abc')
    first.close()

    const reopened = await openWorkstation()
    expect(await reopened.readOwnKey()).toBe('sk-own-abc')
  })

  it('再次保存会覆盖旧 Key', async () => {
    const workstation = await openWorkstation()
    await workstation.saveOwnKey('sk-own-old')
    await workstation.saveOwnKey('sk-own-new')
    expect(await workstation.readOwnKey()).toBe('sk-own-new')
  })

  it('清除后重新打开也读不到', async () => {
    const first = await openWorkstation()
    await first.saveOwnKey('sk-own-abc')
    await first.clearOwnKey()
    first.close()

    const reopened = await openWorkstation()
    expect(await reopened.readOwnKey()).toBeUndefined()
  })
})

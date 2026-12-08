import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, describe, expect, it } from 'vitest'
import { openWorkstation, type DerivationNode } from '../src/workstation.ts'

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

const derivedFrom = (imageId: string) => ({ ...draft, images: [{ b64: 'ZGVyaXZlZA==', format: 'png' }], input: { kind: 'image' as const, imageId } })
const ids = (nodes: DerivationNode[]): unknown[] => nodes.map((node) => (node.children.length ? [node.generation.id, ids(node.children)] : node.generation.id))

describe('工作站模块：派生树', () => {
  it('以图像为输入的生成挂在该图像所属生成之下，同一图像的多个派生按时间先后并列；无输入和以素材为输入的生成是根', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('猫')
    const root = await workstation.recordGeneration(project.id, draft)
    const fromFirst = await workstation.recordGeneration(project.id, derivedFrom(root.images[0].id))
    const fromSecond = await workstation.recordGeneration(project.id, derivedFrom(root.images[1].id))
    const fromFirstAgain = await workstation.recordGeneration(project.id, derivedFrom(root.images[0].id))
    const grandchild = await workstation.recordGeneration(project.id, derivedFrom(fromSecond.images[0].id))
    const material = await workstation.saveMaterial(project.id, { b64: 'bWF0ZXJpYWw=', format: 'png' })
    const fromMaterial = await workstation.recordGeneration(project.id, { ...draft, input: { kind: 'material', materialId: material.id } })

    const tree = await (await reopen(workstation)).readDerivationTree(project.id)
    expect(ids(tree)).toEqual([[root.id, [fromFirst.id, [fromSecond.id, [grandchild.id]], fromFirstAgain.id]], fromMaterial.id])
    expect(tree[0].generation).toEqual(root)
  })

  it('标注引导编辑的生成连同标注层一起记录，重新打开后仍在，且仍是源图像的派生', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('厨房')
    const root = await workstation.recordGeneration(project.id, draft)
    const markup = { b64: 'bWFya3Vw', format: 'png' }
    const guided = await workstation.recordGeneration(project.id, {
      ...draft,
      prompt: '把圈出的杯子换成花瓶',
      input: { kind: 'image', imageId: root.images[0].id },
      markup,
    })

    const reopened = await reopen(workstation)
    expect((await reopened.readGeneration(guided.id))?.markup).toEqual(markup)
    const [tree] = await reopened.readDerivationTree(project.id)
    expect(tree.children.map((node) => node.generation.id)).toEqual([guided.id])
  })

  it('树只包含本项目的生成', async () => {
    const workstation = await openWorkstation()
    const mine = await workstation.createProject('甲')
    const other = await workstation.createProject('乙')
    const kept = await workstation.recordGeneration(mine.id, draft)
    await workstation.recordGeneration(other.id, draft)
    expect(ids(await workstation.readDerivationTree(mine.id))).toEqual([kept.id])
  })

  it('不能以其他项目或不存在的图像为输入记录派生', async () => {
    const workstation = await openWorkstation()
    const mine = await workstation.createProject('甲')
    const other = await workstation.createProject('乙')
    const elsewhere = await workstation.recordGeneration(other.id, draft)
    await expect(workstation.recordGeneration(mine.id, derivedFrom(elsewhere.images[0].id))).rejects.toThrow()
    await expect(workstation.recordGeneration(mine.id, derivedFrom('missing'))).rejects.toThrow()
    expect(await workstation.listGenerations(mine.id)).toEqual([])
  })
})

describe('工作站模块：删除生成', () => {
  it('删除一次生成时连同它的整棵派生子树一起删除，兄弟分支、上级和其他项目不受影响', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('猫')
    const other = await workstation.createProject('狗')
    const root = await workstation.recordGeneration(project.id, draft)
    const doomed = await workstation.recordGeneration(project.id, derivedFrom(root.images[0].id))
    const sibling = await workstation.recordGeneration(project.id, derivedFrom(root.images[1].id))
    const child = await workstation.recordGeneration(project.id, derivedFrom(doomed.images[0].id))
    const grandchild = await workstation.recordGeneration(project.id, derivedFrom(child.images[0].id))
    const elsewhere = await workstation.recordGeneration(other.id, draft)

    await workstation.deleteGeneration(doomed.id)

    const reopened = await reopen(workstation)
    expect(ids(await reopened.readDerivationTree(project.id))).toEqual([[root.id, [sibling.id]]])
    for (const gone of [doomed, child, grandchild]) expect(await reopened.readGeneration(gone.id)).toBeUndefined()
    expect(await reopened.listGenerations(other.id)).toEqual([elsewhere])
  })

  it('删除后项目缩略图随之更新', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('猫')
    const root = await workstation.recordGeneration(project.id, draft)
    const latest = await workstation.recordGeneration(project.id, derivedFrom(root.images[0].id))
    await workstation.deleteGeneration(latest.id)
    expect((await workstation.listProjects())[0].thumbnail).toEqual(root.images[0])
    await workstation.deleteGeneration(root.id)
    expect((await workstation.listProjects())[0].thumbnail).toBeUndefined()
  })
})

describe('工作站模块：素材', () => {
  it('上传的素材重新打开后仍可按项目列出并读取', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('自拍')
    const other = await workstation.createProject('风景')
    const material = await workstation.saveMaterial(project.id, { b64: 'bWF0ZXJpYWw=', format: 'jpeg' })

    const reopened = await reopen(workstation)
    expect(await reopened.listMaterials(project.id)).toEqual([material])
    expect(await reopened.listMaterials(other.id)).toEqual([])
    expect(await reopened.readMaterial(material.id)).toEqual(expect.objectContaining({ projectId: project.id, b64: 'bWF0ZXJpYWw=', format: 'jpeg' }))
  })
})

describe('工作站模块：以素材为输入的生成', () => {
  it('记录所用素材作为来源，且不进入派生关系：它是树根，素材再次使用时也只产生新的根', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('自拍')
    const material = await workstation.saveMaterial(project.id, { b64: 'bWF0ZXJpYWw=', format: 'png' })
    const first = await workstation.recordGeneration(project.id, { ...draft, input: { kind: 'material', materialId: material.id } })
    const again = await workstation.recordGeneration(project.id, { ...draft, input: { kind: 'material', materialId: material.id } })

    const reopened = await reopen(workstation)
    expect((await reopened.readGeneration(first.id))?.input).toEqual({ kind: 'material', materialId: material.id })
    expect(ids(await reopened.readDerivationTree(project.id))).toEqual([first.id, again.id])
  })

  it('不能以其他项目或不存在的素材为输入记录生成', async () => {
    const workstation = await openWorkstation()
    const mine = await workstation.createProject('甲')
    const other = await workstation.createProject('乙')
    const elsewhere = await workstation.saveMaterial(other.id, { b64: 'bWF0ZXJpYWw=', format: 'png' })
    for (const materialId of [elsewhere.id, 'missing']) {
      await expect(workstation.recordGeneration(mine.id, { ...draft, input: { kind: 'material', materialId } })).rejects.toThrow()
    }
    expect(await workstation.listGenerations(mine.id)).toEqual([])
  })

  it('删除项目时一并删除它的素材', async () => {
    const workstation = await openWorkstation()
    const project = await workstation.createProject('甲')
    const material = await workstation.saveMaterial(project.id, { b64: 'bWF0ZXJpYWw=', format: 'png' })
    await workstation.deleteProject(project.id)
    expect(await (await reopen(workstation)).readMaterial(material.id)).toBeUndefined()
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

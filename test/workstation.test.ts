import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { beforeEach, describe, expect, it } from 'vitest'
import { openWorkstation } from '../src/workstation.ts'

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory()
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

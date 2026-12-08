import { useEffect, useRef, useState, type FormEvent } from 'react'
import { openWorkstation, type DerivationNode, type Generation, type Image, type ProjectSummary, type Workstation } from './workstation.ts'
import { MarkupCanvas } from './MarkupCanvas.tsx'
import { describeError, fetchSiteQuota, requestGeneration, type GenerateEvent, type SiteQuota } from './generateClient.ts'

type Status = { kind: 'idle' } | { kind: 'generating' } | { kind: 'error'; message: string }

// 生成接口目前固定这些参数（见 cloud-functions/api/generate.ts）
const MODEL = 'gpt-image-2.6-flare'
const PARAMS = { n: 1, output_format: 'png' }

const flatten = (nodes: DerivationNode[]): Generation[] => nodes.flatMap((node) => [node.generation, ...flatten(node.children)])
const descendantCount = (node: DerivationNode): number => node.children.reduce((sum, child) => sum + 1 + descendantCount(child), 0)
const findNode = (nodes: DerivationNode[], id: string): DerivationNode | undefined =>
  nodes.map((node) => (node.generation.id === id ? node : findNode(node.children, id))).find(Boolean)

const imageUrl = (image: Image) => `data:image/${image.format === 'svg' ? 'svg+xml' : image.format};base64,${image.b64}`

export function App() {
  const [workstation, setWorkstation] = useState<Workstation>()
  const [ownKey, setOwnKey] = useState('')
  const [savedKey, setSavedKey] = useState<string>()
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [projectId, setProjectId] = useState<string>()
  const [newProjectName, setNewProjectName] = useState('')
  const [renaming, setRenaming] = useState<{ id: string; name: string }>()
  const [tree, setTree] = useState<DerivationNode[]>([])
  /** 编辑的源图像；为空时从提示词直接出图。 */
  const [source, setSource] = useState<Image>()
  /** 是否在源图像上圈画标注；markup 是导出的标注层 PNG（base64），没画时为空。 */
  const [markupOn, setMarkupOn] = useState(false)
  const [markup, setMarkup] = useState<string>()
  const [detailId, setDetailId] = useState<string>()
  const [prompt, setPrompt] = useState('')
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  // undefined：查询中或查询失败；null：本站没有站点 Key
  const [siteQuota, setSiteQuota] = useState<SiteQuota | null>()
  const [unsaved, setUnsaved] = useState<Image[]>([])
  const [preview, setPreview] = useState<{ src: string; index: number }>()
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId

  const fail = (message: string) => (error: unknown) =>
    setStatus({ kind: 'error', message: error instanceof Error ? `${message}：${error.message}` : message })

  useEffect(() => {
    openWorkstation()
      .then(async (ws) => {
        setWorkstation(ws)
        setSavedKey(await ws.readOwnKey())
        const list = await ws.listProjects()
        setProjects(list)
        setProjectId(list[0]?.id)
      })
      .catch(fail('无法打开浏览器本地存储，项目和自带 Key 都无法保存'))
    fetchSiteQuota()
      .then((quota) => setSiteQuota(quota.siteKey ? { remaining: quota.remaining, limit: quota.limit } : null))
      .catch((error) => console.error('站点额度查询失败', error))
  }, [])

  useEffect(() => {
    setDetailId(undefined)
    setSource(undefined)
    if (!workstation || !projectId) return setTree([])
    workstation.readDerivationTree(projectId).then(setTree, fail('读取生成历史失败'))
  }, [workstation, projectId])

  useEffect(() => {
    setMarkupOn(false)
    setMarkup(undefined)
  }, [source?.id])

  async function reloadTree(id: string) {
    if (!workstation) return
    const next = await workstation.readDerivationTree(id)
    if (id === projectIdRef.current) setTree(next)
  }

  async function refreshProjects() {
    if (workstation) setProjects(await workstation.listProjects())
  }

  async function createProject(event: FormEvent) {
    event.preventDefault()
    const name = newProjectName.trim()
    if (!workstation || !name) return
    try {
      const project = await workstation.createProject(name)
      setNewProjectName('')
      await refreshProjects()
      setProjectId(project.id)
    } catch (error) {
      fail('新建项目失败')(error)
    }
  }

  async function renameProject(event: FormEvent) {
    event.preventDefault()
    const name = renaming?.name.trim()
    if (!workstation || !renaming || !name) return
    try {
      await workstation.renameProject(renaming.id, name)
      setRenaming(undefined)
      await refreshProjects()
    } catch (error) {
      fail('重命名项目失败')(error)
    }
  }

  async function deleteProject(project: ProjectSummary) {
    if (!workstation || !confirm(`删除项目“${project.name}”及其全部生成？此操作无法撤销。`)) return
    try {
      await workstation.deleteProject(project.id)
      const list = await workstation.listProjects()
      setProjects(list)
      if (project.id === projectId) setProjectId(list[0]?.id)
    } catch (error) {
      fail('删除项目失败')(error)
    }
  }

  async function saveKey(event: FormEvent) {
    event.preventDefault()
    const key = ownKey.trim()
    if (!workstation || !key) return
    await workstation.saveOwnKey(key)
    setSavedKey(key)
    setOwnKey('')
  }

  async function clearKey() {
    await workstation?.clearOwnKey()
    setSavedKey(undefined)
  }

  async function generate(prompt: string, source?: Image, markup?: string) {
    if ((!savedKey && siteQuota === null) || !workstation || !projectId) return
    const targetProjectId = projectId
    setStatus({ kind: 'generating' })
    setUnsaved([])
    setPreview(undefined)
    try {
      let done: Extract<GenerateEvent, { event: 'done' }> | undefined
      let failed: Extract<GenerateEvent, { event: 'error' }> | undefined
      await requestGeneration(prompt, savedKey, source && { b64: source.b64, format: source.format }, (e) => {
        if ((e.event === 'done' || e.event === 'error') && e.data.siteQuota) setSiteQuota(e.data.siteQuota)
        if (e.event === 'preview') setPreview({ src: `data:image/png;base64,${e.data.b64}`, index: e.data.index + 1 })
        else if (e.event === 'done') done = e
        else if (e.event === 'error') failed = e
      }, source && markup)
      setPreview(undefined)
      if (done?.data.images.length) {
        const images = done.data.images
        let generation: Generation
        try {
          generation = await workstation.recordGeneration(targetProjectId, {
            prompt,
            model: MODEL,
            params: PARAMS,
            input: source ? { kind: 'image', imageId: source.id } : { kind: 'none' },
            ...(source && markup && { markup: { b64: markup, format: 'png' } }),
            images,
          })
        } catch (error) {
          // 图像已经生成（可能已计费），保存失败时仍展示出来让访客下载
          setUnsaved(images.map((image, index) => ({ ...image, id: `unsaved-${index}` })))
          return fail('图像未能保存到本浏览器，请立即下载')(error)
        }
        await reloadTree(targetProjectId)
        if (targetProjectId === projectIdRef.current) {
          setDetailId(generation.id)
          setSource(undefined)
        }
        await refreshProjects()
        setStatus({ kind: 'idle' })
      } else {
        setStatus({ kind: 'error', message: failed ? describeError(failed.data) : '生成没有返回图像，请重试。' })
      }
    } catch (error) {
      setPreview(undefined)
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : '网络请求失败，请重试。' })
    }
  }

  function startFrom(generation: Generation) {
    // 生成接口目前参数固定，再生成沿用提示词、输入来源和标注层（派生仍以同一张图像为源）；提示词留在输入框里方便微调后重试
    const input = generation.input
    const from = input.kind === 'image' ? generations.flatMap((g) => g.images).find((image) => image.id === input.imageId) : undefined
    setPrompt(generation.prompt)
    setSource(from)
    promptRef.current?.focus()
    void generate(generation.prompt, from, from && generation.markup?.b64)
  }

  function editFrom(image: Image) {
    setSource(image)
    promptRef.current?.focus()
  }

  async function deleteGeneration(node: DerivationNode) {
    const derived = descendantCount(node)
    const warning = derived ? `它的 ${derived} 个派生也会一起删除。` : ''
    if (!workstation || !projectId || !confirm(`删除这次生成？${warning}此操作无法撤销。`)) return
    try {
      await workstation.deleteGeneration(node.generation.id)
      const doomed = new Set(flatten([node]).flatMap((g) => [g.id, ...g.images.map((image) => image.id)]))
      if (detailId && doomed.has(detailId)) setDetailId(undefined)
      if (source && doomed.has(source.id)) setSource(undefined)
      await reloadTree(projectId)
      await refreshProjects()
    } catch (error) {
      fail('删除生成失败')(error)
    }
  }

  const generating = status.kind === 'generating'
  const project = projects.find((p) => p.id === projectId)
  const generations = flatten(tree)
  const detailNode = detailId ? findNode(tree, detailId) : undefined
  const detail = detailNode?.generation
  const sourceOwner = source && generations.find((g) => g.images.some((image) => image.id === source.id))

  const renderTree = (nodes: DerivationNode[]) => (
    <ul className="tree">
      {nodes.map(({ generation: g, children }) => (
        <li key={g.id}>
          <button type="button" className="history-item" aria-pressed={g.id === detailId} onClick={() => setDetailId(g.id === detailId ? undefined : g.id)}>
            <img src={imageUrl(g.images[0])} alt="" />
            <span className="history-prompt">{g.prompt}</span>
          </button>
          {children.length > 0 && renderTree(children)}
        </li>
      ))}
    </ul>
  )

  return (
    <div className="layout">
      <header className="masthead">
        <h1>ImaGen</h1>
        <p className="lede">用 GPT-Image-2.6 出图。</p>
        <p className="notice" role="note">
          项目、历史和自带 Key 只保存在当前浏览器里。清除浏览器数据或换设备后会全部丢失，无法找回；需要的图像请及时下载。
        </p>
      </header>

      <nav className="projects" aria-labelledby="projects-title">
        <h2 id="projects-title">项目</h2>
        <form className="row" onSubmit={createProject}>
          <label className="visually-hidden" htmlFor="new-project">新项目名称</label>
          <input id="new-project" placeholder="新项目名称" value={newProjectName} onChange={(e) => setNewProjectName(e.target.value)} />
          <button type="submit" className="secondary" disabled={!workstation || !newProjectName.trim()}>新建</button>
        </form>
        {projects.length === 0 ? (
          <p className="note">还没有项目。先新建一个，生成会归档在项目里。</p>
        ) : (
          <ul className="project-list">
            {projects.map((p) => (
              <li key={p.id} className={p.id === projectId ? 'current' : undefined}>
                {p.thumbnail ? <img className="thumb" src={imageUrl(p.thumbnail)} alt="" /> : <span className="thumb" aria-hidden="true" />}
                {renaming?.id === p.id ? (
                  <form className="row grow" onSubmit={renameProject}>
                    <label className="visually-hidden" htmlFor={`rename-${p.id}`}>项目新名称</label>
                    <input id={`rename-${p.id}`} autoFocus value={renaming.name} onChange={(e) => setRenaming({ id: p.id, name: e.target.value })} onKeyDown={(e) => e.key === 'Escape' && setRenaming(undefined)} />
                    <button type="submit" className="secondary" disabled={!renaming.name.trim()}>保存</button>
                  </form>
                ) : (
                  <>
                    <button type="button" className="project-name" aria-current={p.id === projectId ? 'true' : undefined} onClick={() => setProjectId(p.id)}>{p.name}</button>
                    <button type="button" className="link" onClick={() => setRenaming({ id: p.id, name: p.name })}>重命名</button>
                    <button type="button" className="link danger" onClick={() => deleteProject(p)}>删除</button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </nav>

      <main>
        <section aria-labelledby="own-key-title">
          <h2 id="own-key-title">自带 Key</h2>
          {savedKey ? (
            <div className="row">
              <p className="key-state">已保存（以 {savedKey.slice(0, 3)}… 开头）</p>
              <button type="button" className="secondary" onClick={clearKey}>清除 Key</button>
            </div>
          ) : (
            <form className="row" onSubmit={saveKey}>
              <label className="visually-hidden" htmlFor="own-key">OpenAI API Key</label>
              <input id="own-key" type="password" autoComplete="off" spellCheck={false} placeholder="sk-…" value={ownKey} onChange={(e) => setOwnKey(e.target.value)} />
              <button type="submit" className="secondary" disabled={!workstation || !ownKey.trim()}>保存 Key</button>
            </form>
          )}
          <p className="note">Key 只保存在这个浏览器里，生成时经本站服务器转发给 OpenAI，服务器不记录也不保存。</p>
        </section>

        <form className="compose" onSubmit={(event) => (event.preventDefault(), void generate(prompt, source, markupOn ? markup : undefined))}>
          <label htmlFor="prompt">{source ? '修改提示词' : '提示词'}{project && <span className="note">（生成存入“{project.name}”）</span>}</label>
          {source && (
            <div className="row source">
              <img className="thumb" src={imageUrl(source)} alt="" />
              <span className="grow">
                基于图像编辑：{sourceOwner ? `“${sourceOwner.prompt}”的第 ${sourceOwner.images.findIndex((image) => image.id === source.id) + 1} 张` : '已选图像'}
              </span>
              <button type="button" className="link" aria-pressed={markupOn} onClick={() => setMarkupOn(!markupOn)}>{markupOn ? '不用标注' : '圈画标注'}</button>
              <button type="button" className="link" onClick={() => setSource(undefined)}>改为直接出图</button>
            </div>
          )}
          {source && markupOn && <MarkupCanvas key={source.id} image={source} onChange={setMarkup} />}
          <textarea ref={promptRef} id="prompt" rows={4} maxLength={32000} placeholder={source ? '描述要怎样修改这张图像' : '描述你想要的图像'} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <div className="row end">
            {!project && <span className="note">先新建或选择一个项目</span>}
            {project && !savedKey && siteQuota === null && <span className="note">本站未提供站点 Key，先保存自带 Key 才能生成</span>}
            {project && !savedKey && siteQuota && (
              <span className="note">
                使用站点 Key：今日剩余 {siteQuota.remaining} / {siteQuota.limit} 张，北京时间 0 点重置
                {siteQuota.remaining === 0 && '。额度已用完，填写自带 Key 可继续生成'}
              </span>
            )}
            <button type="submit" disabled={(!savedKey && siteQuota === null) || !project || !prompt.trim() || generating}>{generating ? '生成中…' : source ? (markupOn && markup ? '按标注编辑' : '编辑') : '生成'}</button>
          </div>
        </form>

        <div role="status" aria-live="polite" className={status.kind === 'error' ? 'error' : 'visually-hidden'}>
          {status.kind === 'error' ? status.message : generating ? (preview ? `已收到第 ${preview.index} 张预览` : '正在生成图像') : ''}
        </div>

        {preview && (
          <figure>
            <img src={preview.src} alt={`生成中的预览：${prompt}`} />
            <figcaption className="note">预览 {preview.index}，最终图像生成后会存入生成历史</figcaption>
          </figure>
        )}

        {unsaved.map((image, index) => (
          <figure key={image.id}>
            <img src={imageUrl(image)} alt={`未保存的第 ${index + 1} 张图像`} />
            <figcaption>
              <a href={imageUrl(image)} download={`imagen-unsaved-${index + 1}.${image.format}`}>下载第 {index + 1} 张（未保存）</a>
            </figcaption>
          </figure>
        ))}

        {project && (
          <section aria-labelledby="history-title">
            <h2 id="history-title">生成历史</h2>
            {tree.length === 0 ? (
              <p className="note">这个项目还没有生成。</p>
            ) : (
              <>
                <p className="note">按派生关系排列：从某张图像继续编辑得到的生成，缩进在它下面。</p>
                {renderTree(tree)}
              </>
            )}
          </section>
        )}

        {detail && (
          <section className="detail" aria-labelledby="detail-title">
            <div className="row">
              <h2 id="detail-title" className="grow">生成详情</h2>
              <button type="button" className="secondary" disabled={(!savedKey && siteQuota === null) || generating} onClick={() => startFrom(detail)}>以此再生成</button>
              <button type="button" className="link danger" disabled={generating} onClick={() => deleteGeneration(detailNode!)}>删除</button>
            </div>
            <dl>
              <dt>提示词</dt>
              <dd>{detail.prompt}</dd>
              <dt>模型变体</dt>
              <dd>{detail.model}</dd>
              <dt>输入</dt>
              <dd>{detail.input.kind === 'image' ? `派生：基于本项目中的一张图像编辑${detail.markup ? '，附圈画标注' : ''}` : detail.input.kind === 'material' ? '素材' : '无，从提示词直接出图'}</dd>
              <dt>参数</dt>
              <dd>{Object.entries(detail.params).map(([k, v]) => `${k}=${v}`).join('，')}</dd>
              <dt>时间</dt>
              <dd>{new Date(detail.createdAt).toLocaleString()}</dd>
            </dl>
            {detail.images.map((image, index) => (
              <figure key={image.id}>
                <img src={imageUrl(image)} alt={`第 ${index + 1} 张图像，提示词：${detail.prompt}`} />
                <figcaption>
                  <a href={imageUrl(image)} download={`imagen-${image.id}.${image.format}`}>下载第 {index + 1} 张</a>
                  <button type="button" className="link" disabled={(!savedKey && siteQuota === null) || generating} onClick={() => editFrom(image)}>以此图编辑</button>
                </figcaption>
              </figure>
            ))}
          </section>
        )}
      </main>
    </div>
  )
}
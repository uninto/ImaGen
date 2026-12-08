import { useEffect, useRef, useState, type FormEvent } from 'react'
import { openWorkstation, type Generation, type Image, type ModelVariant, type ProjectSummary, type Workstation } from './workstation.ts'
import { describeError, fetchSiteQuota, requestGeneration, type GenerateEvent, type SiteQuota } from './generateClient.ts'

type Status = { kind: 'idle' } | { kind: 'generating' } | { kind: 'error'; message: string }

// 取值与生成接口的校验一致（见 cloud-functions/api/generate.ts）
const MODELS: { value: ModelVariant; label: string }[] = [
  { value: 'gpt-image-2.6-flare', label: 'flare（快速试错）' },
  { value: 'gpt-image-2.6-sunburst', label: 'sunburst（细节精修）' },
]
const CHOICES = {
  size: [['auto', '自动'], ['1024x1024', '方 1024×1024'], ['1536x1024', '横 1536×1024'], ['1024x1536', '竖 1024×1536']],
  quality: [['auto', '自动'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '更高'], ['max', '最高']],
  complexity: [['high', '高'], ['medium', '中'], ['low', '低']],
  background: [['auto', '自动'], ['opaque', '不透明'], ['transparent', '透明']],
} as const
const CHOICE_LABELS: Record<keyof typeof CHOICES, string> = { size: '尺寸', quality: '画质', complexity: 'complexity', background: '背景' }
type Options = { model: ModelVariant; n: number } & Record<keyof typeof CHOICES, string>
const DEFAULT_OPTIONS: Options = { model: 'gpt-image-2.6-flare', n: 1, size: 'auto', quality: 'auto', complexity: 'high', background: 'auto' }

/** 从生成记录恢复参数；早期记录只有 n 和 output_format，缺的项用默认值。 */
function optionsOf(generation: Generation): Options {
  const { size, quality, complexity, background, n } = { ...DEFAULT_OPTIONS, ...generation.params }
  return { model: generation.model, n: Number(n), size: String(size), quality: String(quality), complexity: String(complexity), background: String(background) }
}

const imageUrl = (image: Image) => `data:image/${image.format === 'svg' ? 'svg+xml' : image.format};base64,${image.b64}`

export function App() {
  const [workstation, setWorkstation] = useState<Workstation>()
  const [ownKey, setOwnKey] = useState('')
  const [savedKey, setSavedKey] = useState<string>()
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [projectId, setProjectId] = useState<string>()
  const [newProjectName, setNewProjectName] = useState('')
  const [renaming, setRenaming] = useState<{ id: string; name: string }>()
  const [generations, setGenerations] = useState<Generation[]>([])
  const [detailId, setDetailId] = useState<string>()
  const [prompt, setPrompt] = useState('')
  const [options, setOptions] = useState<Options>(DEFAULT_OPTIONS)
  const [selectedImageId, setSelectedImageId] = useState<string>()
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
    if (!workstation || !projectId) return setGenerations([])
    workstation.listGenerations(projectId).then(setGenerations, fail('读取生成历史失败'))
  }, [workstation, projectId])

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

  async function generate(prompt: string, { model, ...params }: Options) {
    if ((!savedKey && siteQuota === null) || !workstation || !projectId) return
    const targetProjectId = projectId
    setStatus({ kind: 'generating' })
    setUnsaved([])
    setPreview(undefined)
    try {
      let done: Extract<GenerateEvent, { event: 'done' }> | undefined
      let failed: Extract<GenerateEvent, { event: 'error' }> | undefined
      await requestGeneration({ prompt, model, ...params, outputFormat: 'png' }, savedKey, (e) => {
        if ((e.event === 'done' || e.event === 'error') && e.data.siteQuota) setSiteQuota(e.data.siteQuota)
        if (e.event === 'preview') setPreview({ src: `data:image/png;base64,${e.data.b64}`, index: e.data.index + 1 })
        else if (e.event === 'done') done = e
        else if (e.event === 'error') failed = e
      })
      setPreview(undefined)
      if (done?.data.images.length) {
        const images = done.data.images
        let generation: Generation
        try {
          generation = await workstation.recordGeneration(targetProjectId, {
            prompt,
            model,
            params: { ...params, output_format: 'png' },
            input: { kind: 'none' },
            images,
          })
        } catch (error) {
          // 图像已经生成（可能已计费），保存失败时仍展示出来让访客下载
          setUnsaved(images.map((image, index) => ({ ...image, id: `unsaved-${index}` })))
          return fail('图像未能保存到本浏览器，请立即下载')(error)
        }
        if (targetProjectId === projectIdRef.current) {
          setGenerations((list) => [...list, generation])
          setDetailId(generation.id)
          setSelectedImageId(undefined)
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
    // 提示词和参数留在表单里，方便微调后重试
    const restored = optionsOf(generation)
    setPrompt(generation.prompt)
    setOptions(restored)
    promptRef.current?.focus()
    void generate(generation.prompt, restored)
  }

  const generating = status.kind === 'generating'
  const project = projects.find((p) => p.id === projectId)
  const detail = generations.find((g) => g.id === detailId)
  const selectedImage = detail?.images.find((image) => image.id === selectedImageId) ?? detail?.images[0]
  const selectedIndex = selectedImage && detail ? detail.images.indexOf(selectedImage) : 0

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

        <form className="compose" onSubmit={(event) => (event.preventDefault(), void generate(prompt, options))}>
          <label htmlFor="prompt">提示词{project && <span className="note">（生成存入“{project.name}”）</span>}</label>
          <textarea ref={promptRef} id="prompt" rows={4} maxLength={32000} placeholder="描述你想要的图像" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <fieldset className="params">
            <legend className="visually-hidden">生成参数</legend>
            <label>
              模型变体
              <select value={options.model} onChange={(e) => setOptions({ ...options, model: e.target.value as ModelVariant })}>
                {MODELS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </label>
            {(Object.keys(CHOICES) as (keyof typeof CHOICES)[]).map((name) => (
              <label key={name}>
                {CHOICE_LABELS[name]}
                <select value={options[name]} onChange={(e) => setOptions({ ...options, [name]: e.target.value })}>
                  {CHOICES[name].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
            ))}
            <label>
              张数
              <select value={options.n} onChange={(e) => setOptions({ ...options, n: Number(e.target.value) })}>
                {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n} 张</option>)}
              </select>
            </label>
          </fieldset>
          <div className="row end">
            {!project && <span className="note">先新建或选择一个项目</span>}
            {project && !savedKey && siteQuota === null && <span className="note">本站未提供站点 Key，先保存自带 Key 才能生成</span>}
            {project && !savedKey && siteQuota && (
              <span className="note">
                使用站点 Key：今日剩余 {siteQuota.remaining} / {siteQuota.limit} 张，北京时间 0 点重置
                {siteQuota.remaining === 0 && '。额度已用完，填写自带 Key 可继续生成'}
              </span>
            )}
            <button type="submit" disabled={(!savedKey && siteQuota === null) || !project || !prompt.trim() || generating}>{generating ? '生成中…' : '生成'}</button>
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
            {generations.length === 0 ? (
              <p className="note">这个项目还没有生成。</p>
            ) : (
              <ul className="history">
                {[...generations].reverse().map((g) => (
                  <li key={g.id}>
                    <button type="button" className="history-item" aria-pressed={g.id === detailId} onClick={() => (setDetailId(g.id === detailId ? undefined : g.id), setSelectedImageId(undefined))}>
                      <img src={imageUrl(g.images[0])} alt="" />
                      <span className="history-prompt">{g.prompt}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {detail && (
          <section className="detail" aria-labelledby="detail-title">
            <div className="row">
              <h2 id="detail-title" className="grow">生成详情</h2>
              <button type="button" className="secondary" disabled={(!savedKey && siteQuota === null) || generating} onClick={() => startFrom(detail)}>以此再生成</button>
            </div>
            <dl>
              <dt>提示词</dt>
              <dd>{detail.prompt}</dd>
              <dt>模型变体</dt>
              <dd>{detail.model}</dd>
              <dt>参数</dt>
              <dd>{Object.entries(detail.params).map(([k, v]) => `${k}=${v}`).join('，')}</dd>
              <dt>时间</dt>
              <dd>{new Date(detail.createdAt).toLocaleString()}</dd>
            </dl>
            {detail.images.length > 1 && (
              <ul className="candidates" aria-label={`${detail.images.length} 张候选`}>
                {detail.images.map((image, index) => (
                  <li key={image.id}>
                    <button type="button" className="candidate" aria-pressed={image === selectedImage} onClick={() => setSelectedImageId(image.id)}>
                      <img src={imageUrl(image)} alt={`候选 ${index + 1}`} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {selectedImage && (
              <figure>
                <img src={imageUrl(selectedImage)} alt={`第 ${selectedIndex + 1} 张图像，提示词：${detail.prompt}`} />
                <figcaption>
                  <a href={imageUrl(selectedImage)} download={`imagen-${selectedImage.id}.${selectedImage.format}`}>下载第 {selectedIndex + 1} 张</a>
                </figcaption>
              </figure>
            )}
          </section>
        )}
      </main>
    </div>
  )
}
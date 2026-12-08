import { useEffect, useRef, useState, type FormEvent } from 'react'
import { findNode, openWorkstation, type DerivationNode, type Generation, type Image, type Material, type ModelVariant, type ProjectSummary, type Workstation } from './workstation.ts'
import { EDITABLE_FORMATS, MODELS } from '../cloud-functions/api/_imageOptions.ts'
import { describeError, fetchSiteQuota, requestGeneration, type EncodedImage, type GenerateEvent, type GenerateRequest, type OutputFormat, type SiteQuota } from './generateClient.ts'
import { MarkupCanvas } from './MarkupCanvas.tsx'

type Status = { kind: 'idle' } | { kind: 'generating' } | { kind: 'error'; message: string }

// 模型取值与生成接口共用（见 cloud-functions/api/_imageOptions.ts）；其余选项的取值与生成接口的校验一致（见 cloud-functions/api/generate.ts）
const MODEL_LABELS: Record<ModelVariant, string> = { 'gpt-image-2.6-flare': 'flare（快速试错）', 'gpt-image-2.6-sunburst': 'sunburst（细节精修）' }
const CHOICES = {
  size: [['auto', '自动'], ['1024x1024', '方 1024×1024'], ['1536x1024', '横 1536×1024'], ['1024x1536', '竖 1024×1536']],
  quality: [['auto', '自动'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '更高'], ['max', '最高']],
  complexity: [['high', '高'], ['medium', '中'], ['low', '低']],
  background: [['auto', '自动'], ['opaque', '不透明'], ['transparent', '透明']],
} as const
const CHOICE_LABELS: Record<keyof typeof CHOICES, string> = { size: '尺寸', quality: '画质', complexity: 'complexity', background: '背景' }
type Options = { model: ModelVariant; n: number } & Record<keyof typeof CHOICES, string>
const DEFAULT_OPTIONS: Options = { model: 'gpt-image-2.6-flare', n: 1, size: 'auto', quality: 'auto', complexity: 'high', background: 'auto' }
const DEFAULT_FRAME_COUNT = 9

/** 从生成记录恢复参数；早期记录只有 n 和 output_format，缺的项用默认值。 */
function optionsOf(generation: Generation): Options {
  const { size, quality, complexity, background, n } = { ...DEFAULT_OPTIONS, ...generation.params }
  return { model: generation.model, n: Number(n), size: String(size), quality: String(quality), complexity: String(complexity), background: String(background) }
}

type GenerateRequestWithOptions = GenerateRequest & Options

/** 记入生成的参数：张数、尺寸等访客参数与输出格式，GIF 另记帧数；模型单独记。 */
const paramsOf = ({ prompt, model, outputFormat, frameCount, ...params }: GenerateRequestWithOptions): Record<string, string | number> =>
  outputFormat === 'gif' ? { ...params, output_format: outputFormat, frame_count: frameCount ?? DEFAULT_FRAME_COUNT } : { ...params, output_format: outputFormat }

const requestOf = (prompt: string, options: Options, outputFormat: OutputFormat, frameCount: number): GenerateRequestWithOptions =>
  outputFormat === 'gif' ? { prompt, ...options, outputFormat, frameCount } : { prompt, ...options, outputFormat }

const flatten = (nodes: DerivationNode[]): Generation[] => nodes.flatMap((node) => [node.generation, ...flatten(node.children)])
const descendantCount = (node: DerivationNode): number => node.children.reduce((sum, child) => sum + 1 + descendantCount(child), 0)

/** 编辑的源：本项目的一张图像（构成派生）或一个素材（不算派生）。 */
type Source = { kind: 'image' | 'material'; id: string; b64: string; format: string }

// 单张上传以 base64 发送会膨胀约 1/3，4MB 素材约 5.3MB，留给提示词和其余字段的余量在服务器 6MB 上限之内
const MAX_UPLOAD_BYTES = 4 * 1024 * 1024
const MATERIAL_TYPES: Record<string, string> = Object.fromEntries(EDITABLE_FORMATS.map((format) => [`image/${format}`, format]))

/** 读取访客选的图片文件；类型不受支持或过大时抛出可直接展示的错误。 */
async function readUpload(file: File, types: Record<string, string>): Promise<EncodedImage> {
  const format = types[file.type]
  if (!format) throw new Error(`不支持“${file.name}”的格式，请选择 ${Object.values(types).join('、')} 图片`)
  if (file.size > MAX_UPLOAD_BYTES) {
    throw new Error(`“${file.name}”有 ${(file.size / 1024 / 1024).toFixed(1)}MB，超过 4MB 上限（服务器单次请求最多 6MB），请压缩后再上传`)
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
  return { b64: dataUrl.slice(dataUrl.indexOf(',') + 1), format }
}

const imageUrl = (image: EncodedImage) => `data:image/${image.format === 'svg' ? 'svg+xml' : image.format};base64,${image.b64}`

export function App() {
  const [workstation, setWorkstation] = useState<Workstation>()
  const [ownKey, setOwnKey] = useState('')
  const [savedKey, setSavedKey] = useState<string>()
  const [projects, setProjects] = useState<ProjectSummary[]>([])
  const [projectId, setProjectId] = useState<string>()
  const [newProjectName, setNewProjectName] = useState('')
  const [renaming, setRenaming] = useState<{ id: string; name: string }>()
  const [tree, setTree] = useState<DerivationNode[]>([])
  const [materials, setMaterials] = useState<Material[]>([])
  /** 编辑的源；为空时从提示词直接出图。 */
  const [source, setSource] = useState<Source>()
  /** 编辑时可选的蒙版（带透明通道的 PNG），换源时清空。 */
  const [mask, setMask] = useState<EncodedImage & { name: string }>()
  /** 是否在源图像上圈画标注；markup 是导出的标注层 PNG（base64），没画时为空。标注不能与蒙版同用。 */
  const [markupOn, setMarkupOn] = useState(false)
  const [markup, setMarkup] = useState<string>()
  const [detailId, setDetailId] = useState<string>()
  const [prompt, setPrompt] = useState('')
  const [options, setOptions] = useState<Options>(DEFAULT_OPTIONS)
  const [selectedImageId, setSelectedImageId] = useState<string>()
  const [outputFormat, setOutputFormat] = useState<OutputFormat>('png')
  const [frameCount, setFrameCount] = useState(DEFAULT_FRAME_COUNT)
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
    setMask(undefined)
    if (!workstation || !projectId) return (setTree([]), setMaterials([]))
    workstation.readDerivationTree(projectId).then(setTree, fail('读取生成历史失败'))
    workstation.listMaterials(projectId).then(setMaterials, fail('读取素材失败'))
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

  function chooseSource(next: Source | undefined) {
    setSource(next)
    setMask(undefined)
  }

  async function uploadMaterial(file: File | undefined) {
    if (!file || !workstation || !projectId) return
    const targetProjectId = projectId
    try {
      const material = await workstation.saveMaterial(targetProjectId, await readUpload(file, MATERIAL_TYPES))
      if (targetProjectId !== projectIdRef.current) return
      setMaterials(await workstation.listMaterials(targetProjectId))
      chooseSource({ kind: 'material', ...material })
      setStatus({ kind: 'idle' })
      promptRef.current?.focus()
    } catch (error) {
      fail('上传素材失败')(error)
    }
  }

  async function chooseMask(file: File | undefined) {
    if (!file) return
    try {
      setMask({ ...(await readUpload(file, { 'image/png': 'png' })), name: file.name })
      setStatus({ kind: 'idle' })
    } catch (error) {
      fail('蒙版不可用')(error)
    }
  }

  async function generate(request: GenerateRequestWithOptions, source?: Source, mask?: EncodedImage, markup?: string) {
    const { prompt } = request
    if ((!savedKey && siteQuota === null) || !workstation || !projectId) return
    const targetProjectId = projectId
    setStatus({ kind: 'generating' })
    setUnsaved([])
    setPreview(undefined)
    try {
      let done: Extract<GenerateEvent, { event: 'done' }> | undefined
      let failed: Extract<GenerateEvent, { event: 'error' }> | undefined
      const edit = source && { image: { b64: source.b64, format: source.format }, ...(mask && { mask: { b64: mask.b64, format: mask.format } }) }
      await requestGeneration(request, savedKey, edit, (e) => {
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
            model: request.model,
            params: paramsOf(request),
            input: !source ? { kind: 'none' } : source.kind === 'image' ? { kind: 'image', imageId: source.id } : { kind: 'material', materialId: source.id },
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
          setSelectedImageId(undefined)
          chooseSource(undefined)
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
    // 沿用提示词、模型与参数、输出格式（含 GIF 帧数）、输入来源和标注层（派生仍以同一张图像为源，素材仍用同一素材）；早期记录没有 output_format，按 PNG 处理；蒙版不保存，不沿用；提示词和参数留在表单里方便微调后重试
    const { output_format, frame_count } = generation.params
    const format: OutputFormat = output_format === 'svg' || output_format === 'gif' ? output_format : 'png'
    const frames = typeof frame_count === 'number' ? frame_count : DEFAULT_FRAME_COUNT
    const restored = optionsOf(generation)
    const input = generation.input
    const image = input.kind === 'image' ? generations.flatMap((g) => g.images).find((i) => i.id === input.imageId) : undefined
    const material = input.kind === 'material' ? materials.find((m) => m.id === input.materialId) : undefined
    const from: Source | undefined = image ? { kind: 'image', ...image } : material ? { kind: 'material', ...material } : undefined
    setPrompt(generation.prompt)
    setOptions(restored)
    setOutputFormat(format)
    setFrameCount(frames)
    chooseSource(from)
    promptRef.current?.focus()
    void generate(requestOf(generation.prompt, restored, format, frames), from, undefined, from && generation.markup?.b64)
  }

  function editFrom(image: Image) {
    chooseSource({ kind: 'image', ...image })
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
      if (source && doomed.has(source.id)) chooseSource(undefined)
      await reloadTree(projectId)
      await refreshProjects()
    } catch (error) {
      fail('删除生成失败')(error)
    }
  }

  const composeRequest = () => requestOf(prompt, options, outputFormat, frameCount)

  const generating = status.kind === 'generating'
  const project = projects.find((p) => p.id === projectId)
  const generations = flatten(tree)
  const detailNode = detailId ? findNode(tree, detailId) : undefined
  const detail = detailNode?.generation
  const selectedImage = detail?.images.find((image) => image.id === selectedImageId) ?? detail?.images[0]
  const selectedIndex = selectedImage && detail ? detail.images.indexOf(selectedImage) : 0
  const sourceOwner = source?.kind === 'image' ? generations.find((g) => g.images.some((image) => image.id === source.id)) : undefined
  const materialLabel = (id: string) => `素材 ${materials.findIndex((m) => m.id === id) + 1}`

  const renderTree = (nodes: DerivationNode[]) => (
    <ul className="tree">
      {nodes.map(({ generation: g, children }) => (
        <li key={g.id}>
          <button type="button" className="history-item" aria-pressed={g.id === detailId} onClick={() => (setDetailId(g.id === detailId ? undefined : g.id), setSelectedImageId(undefined))}>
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

        {project && (
          <section aria-labelledby="materials-title">
            <h2 id="materials-title">素材</h2>
            <div className="row">
              <label className="secondary file-button">
                上传素材
                <input type="file" className="visually-hidden" accept="image/png,image/jpeg,image/webp" disabled={!workstation || generating} onChange={(e) => (void uploadMaterial(e.target.files?.[0]), (e.target.value = ''))} />
              </label>
              <span className="note">PNG、JPEG 或 WebP，单张不超过 4MB；只保存在本浏览器。以素材为起点的生成不算派生。</span>
            </div>
            {materials.length > 0 && (
              <ul className="material-list">
                {materials.map((m) => (
                  <li key={m.id}>
                    <button type="button" className="material" aria-pressed={source?.id === m.id} disabled={generating} onClick={() => chooseSource({ kind: 'material', ...m })}>
                      <img className="thumb" src={imageUrl(m)} alt="" />
                      <span>以{materialLabel(m.id)}编辑</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        <form className="compose" onSubmit={(event) => (event.preventDefault(), void generate(composeRequest(), source, markupOn ? undefined : mask, markupOn ? markup : undefined))}>
          <label htmlFor="prompt">{source ? '修改提示词' : '提示词'}{project && <span className="note">（生成存入“{project.name}”）</span>}</label>
          {source && (
            <div className="row source">
              <img className="thumb" src={imageUrl(source)} alt="" />
              <span className="grow">
                {source.kind === 'material'
                  ? `基于${materialLabel(source.id)}编辑`
                  : `基于图像编辑：${sourceOwner ? `“${sourceOwner.prompt}”的第 ${sourceOwner.images.findIndex((image) => image.id === source.id) + 1} 张` : '已选图像'}`}
              </span>
              <button type="button" className="link" aria-pressed={markupOn} disabled={!!mask} title={mask ? '标注不能与蒙版同用' : undefined} onClick={() => setMarkupOn(!markupOn)}>{markupOn ? '不用标注' : '圈画标注'}</button>
              <button type="button" className="link" onClick={() => chooseSource(undefined)}>改为直接出图</button>
            </div>
          )}
          {source && !markupOn && (
            <div className="row source">
              {mask ? (
                <>
                  <img className="thumb" src={imageUrl(mask)} alt="" />
                  <span className="grow">蒙版：{mask.name}（只修改透明区域）</span>
                  <button type="button" className="link" onClick={() => setMask(undefined)}>移除蒙版</button>
                </>
              ) : (
                <>
                  <label className="link file-button">
                    添加蒙版
                    <input type="file" className="visually-hidden" accept="image/png" disabled={generating} onChange={(e) => (void chooseMask(e.target.files?.[0]), (e.target.value = ''))} />
                  </label>
                  <span className="grow note">可选：与源图同尺寸、带透明通道的 PNG，透明处为要修改的局部；不提供则整张修改。</span>
                </>
              )}
            </div>
          )}
          {source && markupOn && <MarkupCanvas key={source.id} image={source} onChange={setMarkup} />}
          <textarea ref={promptRef} id="prompt" rows={4} maxLength={32000} placeholder={source ? '描述要怎样修改这张图像' : '描述你想要的图像'} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
          <fieldset className="params">
            <legend className="visually-hidden">生成参数</legend>
            <label>
              模型变体
              <select value={options.model} onChange={(e) => setOptions({ ...options, model: e.target.value as ModelVariant })}>
                {MODELS.map((model) => <option key={model} value={model}>{MODEL_LABELS[model]}</option>)}
              </select>
            </label>
            {(Object.keys(CHOICES) as (keyof typeof CHOICES)[]).map((name) => (
              <label key={name}>
                {CHOICE_LABELS[name]}
                <select value={options[name]} onChange={(e) => setOptions({ ...options, [name]: e.target.value })}>
                  {CHOICES[name].map(([value, label]) => (
                    <option key={value} value={value} disabled={value === 'transparent' && outputFormat === 'gif'}>{label}</option>
                  ))}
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
          <div className="row options">
            <label htmlFor="output-format">输出格式</label>
            <select id="output-format" value={outputFormat} onChange={(e) => setOutputFormat(e.target.value as OutputFormat)}>
              <option value="png">PNG</option>
              <option value="svg">SVG（矢量）</option>
              <option value="gif" disabled={options.background === 'transparent'}>GIF（动图）</option>
            </select>
            {outputFormat === 'gif' && (
              <>
                <label htmlFor="frame-count">帧数</label>
                <input id="frame-count" type="number" min={2} max={16} step={1} required value={frameCount} onChange={(e) => setFrameCount(e.target.valueAsNumber)} />
              </>
            )}
            {outputFormat !== 'png' && <span className="note">{outputFormat === 'gif' ? '2–16 帧；' : ''}不显示中间预览，完成后直接出图</span>}
          </div>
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
              <dd>{detail.input.kind === 'image' ? `派生：基于本项目中的一张图像编辑${detail.markup ? '，附圈画标注' : ''}` : detail.input.kind === 'material' ? `${materialLabel(detail.input.materialId)}（不算派生）${detail.markup ? '，附圈画标注' : ''}` : '无，从提示词直接出图'}</dd>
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
                  <button type="button" className="link" disabled={(!savedKey && siteQuota === null) || generating || !EDITABLE_FORMATS.includes(selectedImage.format)} title={EDITABLE_FORMATS.includes(selectedImage.format) ? undefined : 'SVG、GIF 图像不能作为编辑源'} onClick={() => editFrom(selectedImage)}>以此图编辑</button>
                </figcaption>
              </figure>
            )}
          </section>
        )}
      </main>
    </div>
  )
}
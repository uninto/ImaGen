import { useEffect, useState, type FormEvent } from 'react'
import { openWorkstation, type Workstation } from './workstation.ts'
import { describeError, requestGeneration } from './generateClient.ts'

type Status = { kind: 'idle' } | { kind: 'generating' } | { kind: 'error'; message: string }

export function App() {
  const [workstation, setWorkstation] = useState<Workstation>()
  const [ownKey, setOwnKey] = useState('')
  const [savedKey, setSavedKey] = useState<string>()
  const [prompt, setPrompt] = useState('')
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const [image, setImage] = useState<{ src: string; preview?: number }>()

  useEffect(() => {
    openWorkstation()
      .then(async (ws) => {
        setWorkstation(ws)
        setSavedKey(await ws.readOwnKey())
      })
      .catch(() => setStatus({ kind: 'error', message: '无法打开浏览器本地存储，自带 Key 无法保存。' }))
  }, [])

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

  async function generate(event: FormEvent) {
    event.preventDefault()
    if (!savedKey) return
    setStatus({ kind: 'generating' })
    setImage(undefined)
    let finished = false
    try {
      await requestGeneration(prompt, savedKey, (e) => {
        if (e.event === 'preview') setImage({ src: `data:image/png;base64,${e.data.b64}`, preview: e.data.index + 1 })
        else if (e.event === 'done' && e.data.images[0]) {
          finished = true
          setImage({ src: `data:image/png;base64,${e.data.images[0].b64}` })
          setStatus({ kind: 'idle' })
        } else if (e.event === 'error') {
          finished = true
          setStatus({ kind: 'error', message: describeError(e.data) })
        }
      })
      if (!finished) setStatus({ kind: 'error', message: '生成没有返回图像，请重试。' })
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : '网络请求失败，请重试。' })
    }
  }

  const generating = status.kind === 'generating'

  return (
    <main>
      <header>
        <h1>ImaGen</h1>
        <p className="lede">用 GPT-Image-2.6 出图。历史只保存在当前浏览器里。</p>
      </header>

      <section aria-labelledby="own-key-title">
        <h2 id="own-key-title">自带 Key</h2>
        {savedKey ? (
          <div className="row">
            <p className="key-state">已保存（以 {savedKey.slice(0, 3)}… 开头）</p>
            <button type="button" className="secondary" onClick={clearKey}>
              清除 Key
            </button>
          </div>
        ) : (
          <form className="row" onSubmit={saveKey}>
            <label className="visually-hidden" htmlFor="own-key">
              OpenAI API Key
            </label>
            <input
              id="own-key"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-…"
              value={ownKey}
              onChange={(e) => setOwnKey(e.target.value)}
            />
            <button type="submit" className="secondary" disabled={!workstation || !ownKey.trim()}>
              保存 Key
            </button>
          </form>
        )}
        <p className="note">Key 只保存在这个浏览器里，生成时经本站服务器转发给 OpenAI，服务器不记录也不保存。</p>
      </section>

      <form className="compose" onSubmit={generate}>
        <label htmlFor="prompt">提示词</label>
        <textarea
          id="prompt"
          rows={4}
          maxLength={32000}
          placeholder="描述你想要的图像"
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
        <div className="row end">
          {!savedKey && <span className="note">先保存自带 Key 才能生成</span>}
          <button type="submit" disabled={!savedKey || !prompt.trim() || generating}>
            {generating ? '生成中…' : '生成'}
          </button>
        </div>
      </form>

      <div role="status" aria-live="polite" className={status.kind === 'error' ? 'error' : 'visually-hidden'}>
        {status.kind === 'error' ? status.message : generating ? (image?.preview ? `已收到第 ${image.preview} 张预览` : '正在生成图像') : ''}
      </div>

      {image && (
        <figure>
          <img src={image.src} alt={`${image.preview ? '生成中的预览' : '根据提示词生成的图像'}：${prompt}`} />
          {image.preview && <figcaption className="note">预览 {image.preview}，最终图像生成后会替换它</figcaption>}
        </figure>
      )}
    </main>
  )
}

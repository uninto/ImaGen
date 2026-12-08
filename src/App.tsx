import { useEffect, useState, type FormEvent } from 'react'
import { openWorkstation, type Workstation } from './workstation.ts'
import { fetchSiteQuota, requestGeneration, type SiteQuota } from './generateClient.ts'

type Status = { kind: 'idle' } | { kind: 'generating' } | { kind: 'error'; message: string }

export function App() {
  const [workstation, setWorkstation] = useState<Workstation>()
  const [ownKey, setOwnKey] = useState('')
  const [savedKey, setSavedKey] = useState<string>()
  const [prompt, setPrompt] = useState('')
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const [image, setImage] = useState<string>()
  // undefined：查询中或查询失败；null：本站没有站点 Key
  const [siteQuota, setSiteQuota] = useState<SiteQuota | null>()

  useEffect(() => {
    openWorkstation()
      .then(async (ws) => {
        setWorkstation(ws)
        setSavedKey(await ws.readOwnKey())
      })
      .catch(() => setStatus({ kind: 'error', message: '无法打开浏览器本地存储，自带 Key 无法保存。' }))
    fetchSiteQuota()
      .then((quota) => setSiteQuota(quota.siteKey ? { remaining: quota.remaining, limit: quota.limit } : null))
      .catch((error) => console.error('站点额度查询失败', error))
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
    if (!savedKey && siteQuota === null) return
    setStatus({ kind: 'generating' })
    try {
      const events = await requestGeneration(prompt, savedKey)
      const done = events.find((e) => e.event === 'done')
      const failed = events.find((e) => e.event === 'error')
      const quota = done?.data.siteQuota ?? failed?.data.siteQuota
      if (quota) setSiteQuota(quota)
      if (done?.event === 'done' && done.data.images[0]) {
        setImage(`data:image/png;base64,${done.data.images[0].b64}`)
        setStatus({ kind: 'idle' })
      } else {
        setStatus({ kind: 'error', message: failed?.event === 'error' ? failed.data.message : '生成没有返回图像，请重试。' })
      }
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
          {!savedKey && siteQuota === null && <span className="note">本站未提供站点 Key，先保存自带 Key 才能生成</span>}
          {!savedKey && siteQuota && (
            <span className="note">
              使用站点 Key：今日剩余 {siteQuota.remaining} / {siteQuota.limit} 张，北京时间 0 点重置
              {siteQuota.remaining === 0 && '。额度已用完，填写自带 Key 可继续生成'}
            </span>
          )}
          <button type="submit" disabled={(!savedKey && siteQuota === null) || !prompt.trim() || generating}>
            {generating ? '生成中…' : '生成'}
          </button>
        </div>
      </form>

      <div role="status" aria-live="polite" className={status.kind === 'error' ? 'error' : 'visually-hidden'}>
        {status.kind === 'error' ? status.message : generating ? '正在生成图像' : ''}
      </div>

      {image && (
        <figure>
          <img src={image} alt={`根据提示词生成的图像：${prompt}`} />
        </figure>
      )}
    </main>
  )
}

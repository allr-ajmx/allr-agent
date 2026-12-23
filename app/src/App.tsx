import React, { useEffect, useRef, useState } from 'react'
import {
  Cpu,
  FileSpreadsheet,
  FolderSearch,
  Layers,
  MessageSquare,
  PlugZap,
  Send,
  ShieldCheck,
} from 'lucide-react'
import {
  AllrGatewayClient,
  type BridgeCapabilities,
  type FsSearchMatch,
  type GatewaySessionSummary,
} from './bridge/gateway'
import {
  offloadRuntime,
  type CsvSummary,
  type OffloadCapabilities,
  type OoxmlInspection,
} from './bridge/offload'
import { allrWorkSignIn, isTauriRuntime } from './bridge/runtime'

type SurfaceTab = 'chat' | 'files' | 'office' | 'canvas'

interface ChatItem {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
}

export function App() {
  const [tab, setTab] = useState<SurfaceTab>('chat')
  const [gatewayUrl, setGatewayUrl] = useState('http://127.0.0.1:9119')
  const [token, setToken] = useState('')
  const [connState, setConnState] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle')
  const [connDetail, setConnDetail] = useState('')
  const [bridgeCaps, setBridgeCaps] = useState<BridgeCapabilities | null>(null)
  const [offloadCaps, setOffloadCaps] = useState<OffloadCapabilities | null>(null)

  const clientRef = useRef<AllrGatewayClient | null>(null)
  const [sessions, setSessions] = useState<GatewaySessionSummary[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string>('')
  const [messages, setMessages] = useState<ChatItem[]>([
    {
      id: 'welcome',
      role: 'system',
      text: 'Allr Workspace (Strategy A) — wire-only gateway client + client-side compute offload. Connect to an allr-agent gateway or test Office/Canvas offload locally.',
    },
  ])
  const [draft, setDraft] = useState('')

  // Files surface
  const [fileQuery, setFileQuery] = useState('')
  const [fileMatches, setFileMatches] = useState<FsSearchMatch[]>([])

  // Office / Offload studio
  const [ooxmlInfo, setOoxmlInfo] = useState<{
    filename: string
    result: OoxmlInspection
    elapsedMs: number
    runtime: string
  } | null>(null)
  const [csvInfo, setCsvInfo] = useState<{
    result: CsvSummary
    elapsedMs: number
    runtime: string
  } | null>(null)
  const [csvInput, setCsvInput] = useState(
    'Item,Category,Owner,Status\n"mjx-hermes-agent",Core Fork,Akhil,Pushed\n"openviking",Memory Plugin,Akhil,Pushed\n"allr-agent",Platform Overlay,Akhil,Live\n"allr-workspace",Tauri + Offload,Akhil,Phase 3',
  )
  const [offloadError, setOffloadError] = useState('')

  // Lightweight canvas scratchpad (Phase 4 replaces/mounts @quickdrawjs/react)
  const [strokes, setStrokes] = useState<string[]>([])
  const drawingRef = useRef<string | null>(null)

  useEffect(() => {
    void offloadRuntime.getCapabilities().then(setOffloadCaps)
    return () => {
      void clientRef.current?.disconnect()
    }
  }, [])

  async function handleConnect(overrideUrl?: string) {
    const target = overrideUrl ?? gatewayUrl
    setConnState('connecting')
    setConnDetail('')
    try {
      await clientRef.current?.disconnect()
      const client = new AllrGatewayClient(target, token)
      clientRef.current = client
      await client.getStatus()
      const [caps, sess] = await Promise.all([
        client.getBridgeCapabilities(),
        client.listSessions().catch(() => []),
      ])
      setBridgeCaps(caps)
      setSessions(sess)
      if (sess[0]?.id) setActiveSessionId(sess[0].id)

      client.onEvent((ev) => {
        if (ev.method === 'event' && ev.params) {
          const text = String(ev.params.delta ?? ev.params.content ?? ev.params.text ?? '')
          if (text) {
            setMessages((prev) => [
              ...prev,
              { id: `${Date.now()}-${Math.random()}`, role: 'assistant', text },
            ])
          }
        }
      })
      await client.connectWs((st, detail) => {
        if (st === 'open') setConnState('connected')
        else if (st === 'error') {
          setConnState('error')
          setConnDetail(detail ?? 'WebSocket error')
        }
      })
      setConnState('connected')
    } catch (err) {
      setConnState('error')
      setConnDetail(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleAllrWorkSignIn() {
    setConnDetail('')
    const res = await allrWorkSignIn(false)
    if (res.ok && res.workspace) {
      setGatewayUrl(res.workspace)
      await handleConnect(res.workspace)
    } else if (res.error) {
      setConnDetail(res.error.message)
    }
  }

  async function handleSendPrompt(e: React.FormEvent) {
    e.preventDefault()
    const text = draft.trim()
    if (!text) return
    setDraft('')
    setMessages((prev) => [...prev, { id: `${Date.now()}`, role: 'user', text }])
    const client = clientRef.current
    if (!client || connState !== 'connected') {
      setMessages((prev) => [
        ...prev,
        {
          id: `${Date.now()}-local`,
          role: 'system',
          text: 'Connect to an allr-agent gateway above to stream live agent turns.',
        },
      ])
      return
    }
    try {
      let sid = activeSessionId
      if (!sid) {
        const created = await client.rpc<{ session_id?: string; id?: string }>('session.create', {
          source: 'universal',
        })
        sid = created.session_id ?? created.id ?? ''
        setActiveSessionId(sid)
      }
      await client.rpc('prompt.submit', { session_id: sid, text })
    } catch (err) {
      setMessages((prev) => [
        ...prev,
        {
          id: `${Date.now()}-err`,
          role: 'system',
          text: `RPC error: ${err instanceof Error ? err.message : String(err)}`,
        },
      ])
    }
  }

  async function handleSearchFiles(e: React.FormEvent) {
    e.preventDefault()
    const client = clientRef.current
    if (!client) return
    try {
      const results = await client.searchFiles(fileQuery)
      setFileMatches(results)
    } catch (err) {
      setConnDetail(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleOoxmlFilePick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setOffloadError('')
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      const out = await offloadRuntime.inspectOoxml(bytes)
      setOoxmlInfo({ filename: file.name, ...out })
    } catch (err) {
      setOffloadError(err instanceof Error ? err.message : String(err))
    }
  }

  async function handleRunCsvOffload() {
    setOffloadError('')
    try {
      const out = await offloadRuntime.summarizeCsv(csvInput)
      setCsvInfo(out)
    } catch (err) {
      setOffloadError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span>Allr Workspace</span>
          <span className="badge">{isTauriRuntime() ? 'Tauri' : 'Web'}</span>
        </div>

        <nav className="nav">
          <button className={`nav-btn ${tab === 'chat' ? 'active' : ''}`} onClick={() => setTab('chat')}>
            <MessageSquare size={16} /> Agent Chat
          </button>
          <button className={`nav-btn ${tab === 'files' ? 'active' : ''}`} onClick={() => setTab('files')}>
            <FolderSearch size={16} /> Files
          </button>
          <button className={`nav-btn ${tab === 'office' ? 'active' : ''}`} onClick={() => setTab('office')}>
            <FileSpreadsheet size={16} /> Office Offload
          </button>
          <button className={`nav-btn ${tab === 'canvas' ? 'active' : ''}`} onClick={() => setTab('canvas')}>
            <Layers size={16} /> Canvas
          </button>
        </nav>

        <div className="sidebar-footer" style={{ marginTop: 'auto', fontSize: 12, color: 'var(--muted)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
            <Cpu size={14} />
            <span>Offload: {offloadCaps?.runtime ?? 'initializing'}</span>
          </div>
          {bridgeCaps && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <ShieldCheck size={14} color="var(--ok)" />
              <span>Bridge v{bridgeCaps.version}</span>
            </div>
          )}
        </div>
      </aside>

      <main className="main">
        <header className="topbar">
          <span
            className={`status-dot ${connState === 'connected' ? 'connected' : connState === 'error' ? 'error' : ''}`}
          />
          <input
            className="input"
            style={{ flex: '1 1 240px' }}
            value={gatewayUrl}
            onChange={(e) => setGatewayUrl(e.target.value)}
            placeholder="https://alice.allr.work or http://127.0.0.1:9119"
          />
          <input
            className="input"
            style={{ width: 150 }}
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="Bearer token (opt)"
          />
          <button className="btn primary" onClick={() => void handleConnect()}>
            <PlugZap size={14} /> {connState === 'connecting' ? 'Connecting…' : 'Connect'}
          </button>
          <button className="btn" onClick={() => void handleAllrWorkSignIn()}>
            Allr Work SSO
          </button>
          {connDetail && <span style={{ fontSize: 12, color: 'var(--err)' }}>{connDetail}</span>}
        </header>

        {tab === 'chat' && (
          <section className="pane">
            {sessions.length > 0 && (
              <div style={{ display: 'flex', gap: 8, overflowX: 'auto' }}>
                {sessions.slice(0, 8).map((s) => (
                  <button
                    key={s.id}
                    className={`btn ${activeSessionId === s.id ? 'primary' : ''}`}
                    onClick={() => setActiveSessionId(s.id)}
                  >
                    {s.title || s.id.slice(0, 8)}
                  </button>
                ))}
              </div>
            )}

            <div className="card" style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {messages.map((m) => (
                <div
                  key={m.id}
                  style={{
                    alignSelf: m.role === 'user' ? 'flex-end' : 'flex-start',
                    maxWidth: '82%',
                    padding: '10px 12px',
                    borderRadius: 10,
                    background: m.role === 'user' ? 'var(--accent-dim)' : 'var(--bg-card)',
                    border: '1px solid var(--border)',
                    fontSize: 14,
                    whiteSpace: 'pre-wrap',
                  }}
                >
                  <div style={{ fontSize: 11, color: 'var(--muted)', marginBottom: 4 }}>{m.role}</div>
                  {m.text}
                </div>
              ))}
            </div>

            <form onSubmit={(e) => void handleSendPrompt(e)} style={{ display: 'flex', gap: 8 }}>
              <input
                className="input"
                style={{ flex: 1 }}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="Send a prompt over Hermes JSON-RPC (/api/ws)…"
              />
              <button className="btn primary" type="submit">
                <Send size={14} /> Send
              </button>
            </form>
          </section>
        )}

        {tab === 'files' && (
          <section className="pane">
            <div className="card">
              <h3 style={{ marginTop: 0 }}>Fuzzy Workspace Search (GET /api/fs/search)</h3>
              <form onSubmit={(e) => void handleSearchFiles(e)} style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input"
                  style={{ flex: 1 }}
                  value={fileQuery}
                  onChange={(e) => setFileQuery(e.target.value)}
                  placeholder="Search workspace files…"
                />
                <button className="btn primary" type="submit" disabled={connState !== 'connected'}>
                  Search
                </button>
              </form>
              <ul style={{ marginTop: 12, paddingLeft: 18, fontSize: 13 }}>
                {fileMatches.map((m) => (
                  <li key={m.path} style={{ marginBottom: 6 }}>
                    <code>{m.path}</code>
                  </li>
                ))}
              </ul>
            </div>
          </section>
        )}

        {tab === 'office' && (
          <section className="pane">
            <div className="card">
              <h3 style={{ marginTop: 0 }}>Client-Side OOXML Inspector (.docx / .xlsx / .pptx)</h3>
              <p style={{ fontSize: 13, color: 'var(--muted)' }}>
                Runs 100% on-device ({offloadCaps?.runtime ?? 'detecting'}) — zero remote container CPU. Phase 4 mounts
                <code> mjx-ooxml-rs </code> (native Rust + WASM) &amp; <code>mjx-genoffice</code> editors directly in
                this pane.
              </p>
              <input type="file" accept=".docx,.xlsx,.pptx,.zip" onChange={(e) => void handleOoxmlFilePick(e)} />
              {offloadError && <p style={{ color: 'var(--err)', fontSize: 13 }}>{offloadError}</p>}
              {ooxmlInfo && (
                <div style={{ marginTop: 12, fontSize: 13 }}>
                  <strong>{ooxmlInfo.filename}</strong> · kind: <code>{ooxmlInfo.result.kind}</code> · entries:{' '}
                  {ooxmlInfo.result.entryCount} · slides: {ooxmlInfo.result.slideCount} · sheets:{' '}
                  {ooxmlInfo.result.sheetCount} · <strong>{ooxmlInfo.elapsedMs} ms</strong> ({ooxmlInfo.runtime})
                </div>
              )}
            </div>

            <div className="card">
              <h3 style={{ marginTop: 0 }}>Client-Side CSV / Sheet Offload</h3>
              <textarea
                className="input"
                rows={5}
                style={{ width: '100%', fontFamily: 'monospace' }}
                value={csvInput}
                onChange={(e) => setCsvInput(e.target.value)}
              />
              <div style={{ marginTop: 8 }}>
                <button className="btn primary" onClick={() => void handleRunCsvOffload()}>
                  Run Local Offload
                </button>
              </div>
              {csvInfo && (
                <div style={{ marginTop: 12 }}>
                  <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6 }}>
                    {csvInfo.result.rowCount} rows × {csvInfo.result.columnCount} cols · {csvInfo.elapsedMs} ms (
                    {csvInfo.runtime})
                  </div>
                  <table className="table">
                    <thead>
                      <tr>
                        {csvInfo.result.headers.map((h, i) => (
                          <th key={i}>{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {csvInfo.result.previewRows.map((row, rIdx) => (
                        <tr key={rIdx}>
                          {row.map((cell, cIdx) => (
                            <td key={cIdx}>{cell}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </section>
        )}

        {tab === 'canvas' && (
          <section className="pane">
            <div className="card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                <div>
                  <h3 style={{ margin: 0 }}>Infinite Canvas Surface</h3>
                  <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                    Client-side vector surface (Phase 4 mounts <code>@quickdrawjs/react</code> from{' '}
                    <code>jaxmatrix/mjx-quickdraw</code>).
                  </span>
                </div>
                <button className="btn" onClick={() => setStrokes([])}>
                  Clear
                </button>
              </div>
              <svg
                className="canvas-board"
                onPointerDown={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  const pt = `M ${Math.round(e.clientX - rect.left)} ${Math.round(e.clientY - rect.top)}`
                  drawingRef.current = pt
                  setStrokes((prev) => [...prev, pt])
                }}
                onPointerMove={(e) => {
                  if (!drawingRef.current) return
                  const rect = e.currentTarget.getBoundingClientRect()
                  drawingRef.current += ` L ${Math.round(e.clientX - rect.left)} ${Math.round(e.clientY - rect.top)}`
                  const d = drawingRef.current
                  setStrokes((prev) => [...prev.slice(0, -1), d])
                }}
                onPointerUp={() => {
                  drawingRef.current = null
                }}
              >
                {strokes.map((d, i) => (
                  <path key={i} d={d} fill="none" stroke="#f59e0b" strokeWidth={2.5} strokeLinecap="round" />
                ))}
              </svg>
            </div>
          </section>
        )}
      </main>
    </div>
  )
}

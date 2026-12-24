import React, { useEffect, useRef, useState } from 'react'
import { Quickdraw, useQuickdrawStore, type GridId } from '@quickdrawjs/react'
import '@quickdrawjs/core/quickdraw.css'
import {
  Cpu,
  Download,
  FileSpreadsheet,
  FolderSearch,
  Layers,
  MessageSquare,
  PlugZap,
  Send,
  ShieldCheck,
  Sparkles,
} from 'lucide-react'
import { applyCanvasOps } from './bridge/canvas-ops'
import {
  AllrGatewayClient,
  type BridgeCapabilities,
  type FsSearchMatch,
  type GatewaySessionSummary,
} from './bridge/gateway'
import {
  base64ToBytes,
  offloadRuntime,
  type CsvSummary,
  type GeneratedOfficeArtifact,
  type OffloadCapabilities,
  type OoxmlInspection,
} from './bridge/offload'
import { AllrOffloadAgent, type OffloadLogEntry } from './bridge/offload-agent'
import { allrWorkSignIn, isTauriRuntime } from './bridge/runtime'

type SurfaceTab = 'chat' | 'files' | 'office' | 'canvas'

interface ChatItem {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
}

function triggerDownload(artifact: GeneratedOfficeArtifact) {
  const bytes = base64ToBytes(artifact.base64Bytes)
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: artifact.mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = artifact.filename
  a.click()
  URL.revokeObjectURL(url)
}

export function App() {
  const [tab, setTab] = useState<SurfaceTab>('chat')
  const [gatewayUrl, setGatewayUrl] = useState(
    () =>
      localStorage.getItem('allr.gatewayUrl') ||
      import.meta.env.VITE_ALLR_GATEWAY_URL ||
      // Served by the Allr ingress itself (NetBird / prod): the gateway is this origin.
      (window.location.protocol === 'https:' ? window.location.origin : 'http://127.0.0.1:9500'),
  )
  const [token, setToken] = useState(() => localStorage.getItem('allr.token') || '')
  const [connState, setConnState] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle')
  const [connDetail, setConnDetail] = useState('')
  const [bridgeCaps, setBridgeCaps] = useState<BridgeCapabilities | null>(null)
  const [offloadCaps, setOffloadCaps] = useState<OffloadCapabilities | null>(null)
  const [offloadLog, setOffloadLog] = useState<OffloadLogEntry[]>([])

  const clientRef = useRef<AllrGatewayClient | null>(null)
  const offloadAgentRef = useRef<AllrOffloadAgent | null>(null)
  const canvasStore = useQuickdrawStore()
  const [canvasGrid, setCanvasGrid] = useState<GridId>('dots')
  const [canvasShapeCount, setCanvasShapeCount] = useState(0)

  const [sessions, setSessions] = useState<GatewaySessionSummary[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string>('')
  const [messages, setMessages] = useState<ChatItem[]>([
    {
      id: 'welcome',
      role: 'system',
      text: 'Allr Workspace (Phase 4) — wire-only gateway client + bidirectional on-device offload (mjx-ooxml Rust + Quickdraw infinite canvas).',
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
  const [generatedArtifact, setGeneratedArtifact] = useState<{
    artifact: GeneratedOfficeArtifact
    elapsedMs: number
  } | null>(null)
  const [csvInfo, setCsvInfo] = useState<{
    result: CsvSummary
    elapsedMs: number
    runtime: string
  } | null>(null)
  const [csvInput, setCsvInput] = useState(
    'Component,Engine,Tests,Status\n"mjx-hermes-agent",Hermes Core,453,Pushed\n"openviking",Memory Plugin,405,Pushed\n"allr-agent",Platform Overlay,12,Live\n"allr-workspace",mjx-ooxml + Quickdraw,291,Phase 4',
  )
  const [offloadError, setOffloadError] = useState('')

  useEffect(() => {
    void offloadRuntime.getCapabilities().then(setOffloadCaps)
    const unsub = canvasStore.listen(() => {
      setCanvasShapeCount(canvasStore.shapes().length)
    })
    return () => {
      unsub()
      offloadAgentRef.current?.stop()
      void clientRef.current?.disconnect()
    }
  }, [canvasStore])

  async function handleConnect(overrideUrl?: string) {
    const target = overrideUrl ?? gatewayUrl
    setConnState('connecting')
    setConnDetail('')
    try {
      offloadAgentRef.current?.stop()
      await clientRef.current?.disconnect()
      localStorage.setItem('allr.gatewayUrl', target)
      localStorage.setItem('allr.token', token)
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

      const streaming = new Map<string, string>()
      client.onEvent((ev) => {
        if (ev.method !== 'event' || !ev.params) return
        const type = String(ev.params.type ?? '')
        const payload = (ev.params.payload ?? {}) as Record<string, unknown>
        const sid = String(ev.params.session_id ?? '')
        if (type === 'message.delta') {
          const delta = String(payload.text ?? '')
          if (!delta) return
          const msgId = streaming.get(sid) ?? `stream-${sid}-${Date.now()}`
          const isNew = !streaming.has(sid)
          streaming.set(sid, msgId)
          setMessages((prev) =>
            isNew
              ? [...prev, { id: msgId, role: 'assistant', text: delta }]
              : prev.map((m) => (m.id === msgId ? { ...m, text: m.text + delta } : m)),
          )
        } else if (type === 'message.complete') {
          const msgId = streaming.get(sid)
          streaming.delete(sid)
          const finalText = String(payload.text ?? '')
          if (!msgId && finalText) {
            setMessages((prev) => [...prev, { id: `done-${Date.now()}`, role: 'assistant', text: finalText }])
          } else if (msgId && finalText) {
            setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, text: finalText } : m)))
          }
        } else if (type === 'tool.start' || type === 'tool.started') {
          const name = String(payload.name ?? payload.tool_name ?? 'tool')
          setMessages((prev) => [...prev, { id: `tool-${Date.now()}-${Math.random()}`, role: 'system', text: `⚙ ${name}` }])
        } else if (type === 'error') {
          const msg = String(payload.message ?? payload.text ?? 'error')
          setMessages((prev) => [...prev, { id: `err-${Date.now()}`, role: 'system', text: msg }])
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

      // Start bidirectional offload worker loop if bridge plugin is active on gateway.
      if (caps) {
        const agent = new AllrOffloadAgent({
          baseUrl: client.baseUrl,
          token,
          canvasStore,
          onLog: (entry) => setOffloadLog((prev) => [entry, ...prev].slice(0, 10)),
        })
        offloadAgentRef.current = agent
        await agent.start()
      }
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
        const created = await client.rpc<{ session_id?: string; id?: string }>('session.create', {})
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

  async function handleCreateSampleOffice(kind: 'pptx' | 'docx' | 'xlsx') {
    setOffloadError('')
    try {
      let out: { result: GeneratedOfficeArtifact; elapsedMs: number; runtime: string }
      if (kind === 'pptx') {
        out = await offloadRuntime.createDeck(
          [
            { title: 'Allr Platform Architecture', body: 'Zero Hermes UI coupling · Strategy A' },
            { title: 'On-Device Compute Offload', body: 'Powered by mjx-ooxml + Quickdraw' },
          ],
          'allr-overview.pptx',
        )
      } else if (kind === 'docx') {
        out = await offloadRuntime.createDocument(
          [
            'Allr Workspace Brief',
            'Generated natively on your device via mjx-ooxml with zero remote container CPU.',
          ],
          'allr-brief.docx',
        )
      } else {
        const csvSummary = await offloadRuntime.summarizeCsv(csvInput)
        out = await offloadRuntime.createWorkbook(
          [csvSummary.result.headers, ...csvSummary.result.previewRows],
          'AllrMetrics',
          'allr-metrics.xlsx',
        )
      }
      setGeneratedArtifact({ artifact: out.result, elapsedMs: out.elapsedMs })
      const inspected = await offloadRuntime.inspectOoxml(base64ToBytes(out.result.base64Bytes))
      setOoxmlInfo({ filename: out.result.filename, ...inspected })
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

  function handleSeedArchitectureCanvas() {
    applyCanvasOps(canvasStore, [
      { op: 'add_text', text: 'Allr Strategy A — Isolated Platform Architecture', x: 80, y: 40, color: 'orange', size: 'l' },
      { op: 'add_geo', geo: 'rectangle', label: 'mjx-hermes-agent\n(5 upstream PRs)', x: 80, y: 120, w: 220, h: 100, color: 'blue', fill: 'semi' },
      { op: 'add_geo', geo: 'rectangle', label: 'allr-ajmx/openviking\n(Memory + Schema)', x: 340, y: 120, w: 220, h: 100, color: 'violet', fill: 'semi' },
      { op: 'add_geo', geo: 'rectangle', label: 'allr-agent\n(SDK Plugins + Shim)', x: 600, y: 120, w: 220, h: 100, color: 'green', fill: 'semi' },
      { op: 'add_note', text: 'On-device Offload:\nmjx-ooxml (Rust)\n+ Quickdraw Canvas', x: 340, y: 270, color: 'yellow' },
    ])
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
            <FileSpreadsheet size={16} /> Office Studio
          </button>
          <button className={`nav-btn ${tab === 'canvas' ? 'active' : ''}`} onClick={() => setTab('canvas')}>
            <Layers size={16} /> Canvas ({canvasShapeCount})
          </button>
        </nav>

        <div className="sidebar-footer" style={{ marginTop: 'auto', fontSize: 12, color: 'var(--muted)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
            <Cpu size={14} />
            <span>
              Offload: {offloadCaps?.runtime ?? 'init'}
              {offloadCaps?.mjxOoxml ? ' · mjx-ooxml' : ''}
            </span>
          </div>
          {bridgeCaps && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
              <ShieldCheck size={14} color="var(--ok)" />
              <span>Bridge v{bridgeCaps.version}</span>
            </div>
          )}
          {offloadLog.length > 0 && (
            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 6 }}>
              <div style={{ fontSize: 11, marginBottom: 4 }}>Recent Offload Jobs</div>
              {offloadLog.slice(0, 3).map((item) => (
                <div key={item.jobId} style={{ fontSize: 11, color: item.ok ? 'var(--ok)' : 'var(--err)' }}>
                  {item.kind} · {item.elapsedMs}ms
                </div>
              ))}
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
              <h3 style={{ marginTop: 0 }}>On-Device Office Studio (`mjx-ooxml` Rust + Browser Worker)</h3>
              <p style={{ fontSize: 13, color: 'var(--muted)' }}>
                Create and inspect real <code>.pptx</code>, <code>.docx</code>, and <code>.xlsx</code> files on your own
                device ({offloadCaps?.runtime ?? 'detecting'}
                {offloadCaps?.mjxOoxml ? ' · mjx-ooxml linked' : ''}) — zero remote container CPU.
              </p>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 12 }}>
                <button className="btn primary" onClick={() => void handleCreateSampleOffice('pptx')}>
                  <Sparkles size={14} /> Create .pptx Deck
                </button>
                <button className="btn primary" onClick={() => void handleCreateSampleOffice('docx')}>
                  <Sparkles size={14} /> Create .docx Doc
                </button>
                <button className="btn primary" onClick={() => void handleCreateSampleOffice('xlsx')}>
                  <Sparkles size={14} /> Create .xlsx Sheet
                </button>
                <input type="file" accept=".docx,.xlsx,.pptx,.zip" onChange={(e) => void handleOoxmlFilePick(e)} />
              </div>
              {offloadError && <p style={{ color: 'var(--err)', fontSize: 13 }}>{offloadError}</p>}
              {generatedArtifact && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, fontSize: 13 }}>
                  <span>
                    Generated <strong>{generatedArtifact.artifact.filename}</strong> ({generatedArtifact.artifact.summary}
                    ) in <strong>{generatedArtifact.elapsedMs} ms</strong>
                  </span>
                  <button className="btn" onClick={() => triggerDownload(generatedArtifact.artifact)}>
                    <Download size={14} /> Save file
                  </button>
                </div>
              )}
              {ooxmlInfo && (
                <div style={{ marginTop: 8, fontSize: 13 }}>
                  <div>
                    <strong>{ooxmlInfo.filename}</strong> · kind: <code>{ooxmlInfo.result.kind}</code> · engine:{' '}
                    <code>{ooxmlInfo.result.engine}</code> · entries: {ooxmlInfo.result.entryCount} · slides:{' '}
                    {ooxmlInfo.result.slideCount} · sheets: {ooxmlInfo.result.sheetCount} · paragraphs:{' '}
                    {ooxmlInfo.result.paragraphCount} · <strong>{ooxmlInfo.elapsedMs} ms</strong>
                  </div>
                  {ooxmlInfo.result.textPreview.length > 0 && (
                    <pre
                      style={{
                        marginTop: 8,
                        padding: 10,
                        borderRadius: 8,
                        background: 'var(--bg)',
                        border: '1px solid var(--border)',
                        overflowX: 'auto',
                        fontSize: 12,
                      }}
                    >
                      {ooxmlInfo.result.textPreview.join('\n')}
                    </pre>
                  )}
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
          <section className="pane" style={{ padding: 12 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' }}>
              <div>
                <strong>Quickdraw Infinite Canvas</strong>{' '}
                <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                  (@quickdrawjs/react · {canvasShapeCount} shapes · live agent <code>workspace_canvas_op</code> target)
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn primary" onClick={handleSeedArchitectureCanvas}>
                  <Sparkles size={14} /> Seed Architecture Diagram
                </button>
                <button
                  className="btn"
                  onClick={() => setCanvasGrid((g) => (g === 'dots' ? 'lines' : g === 'lines' ? 'none' : 'dots'))}
                >
                  Grid: {canvasGrid}
                </button>
                <button className="btn" onClick={() => applyCanvasOps(canvasStore, [{ op: 'clear' }])}>
                  Clear
                </button>
              </div>
            </div>
            <div
              style={{
                flex: 1,
                minHeight: 520,
                borderRadius: 12,
                overflow: 'hidden',
                border: '1px solid var(--border)',
              }}
            >
              <Quickdraw
                store={canvasStore}
                theme="dark"
                grid={canvasGrid}
                watermark={false}
                style={{ width: '100%', height: '100%' }}
              />
            </div>
          </section>
        )}
      </main>
    </div>
  )
}

/**
 * Wire-only Hermes / Allr gateway client.
 * Speaks ONLY the stable network contract (/api/* REST + /api/ws JSON-RPC +
 * /plugins/allr-workspace-bridge/*) — zero coupling to Hermes UI internals.
 */

import { httpRequest, openWebSocket, type WebSocketHandle } from './runtime'

export interface GatewaySessionSummary {
  id: string
  title?: string
  updated_at?: string
  model?: string
}

export interface FsSearchMatch {
  path: string
  score?: number
}

export interface BridgeCapabilities {
  plugin: string
  version: string
  surfaces: {
    browser_offload: boolean
    office_canvas: boolean
    helix_publish: boolean
  }
}

export interface GatewayRpcEvent {
  method: string
  params: Record<string, unknown>
}

export function normalizeGatewayUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return `https://${trimmed}`
}

export function toWebSocketUrl(baseUrl: string, path: string, token?: string): string {
  const normalized = normalizeGatewayUrl(baseUrl)
  const wsBase = normalized.replace(/^http/i, 'ws')
  const suffix = token ? `${path}${path.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}` : path
  return `${wsBase}${suffix}`
}

export class AllrGatewayClient {
  readonly baseUrl: string
  readonly token?: string
  private socket: WebSocketHandle | null = null
  private nextId = 1
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >()
  private listeners = new Set<(ev: GatewayRpcEvent) => void>()

  constructor(baseUrl: string, token?: string) {
    this.baseUrl = normalizeGatewayUrl(baseUrl)
    this.token = token?.trim() || undefined
  }

  private authHeaders(): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    return headers
  }

  async getStatus(): Promise<Record<string, unknown>> {
    const resp = await httpRequest({
      url: `${this.baseUrl}/api/status`,
      headers: this.authHeaders(),
    })
    if (resp.status >= 400) throw new Error(`Gateway status HTTP ${resp.status}`)
    return JSON.parse(resp.body) as Record<string, unknown>
  }

  async getBridgeCapabilities(): Promise<BridgeCapabilities | null> {
    try {
      const resp = await httpRequest({
        url: `${this.baseUrl}/plugins/allr-workspace-bridge/capabilities`,
        headers: this.authHeaders(),
      })
      if (resp.status !== 200) return null
      return JSON.parse(resp.body) as BridgeCapabilities
    } catch {
      return null
    }
  }

  async listSessions(): Promise<GatewaySessionSummary[]> {
    const resp = await httpRequest({
      url: `${this.baseUrl}/api/sessions`,
      headers: this.authHeaders(),
    })
    if (resp.status >= 400) throw new Error(`Sessions HTTP ${resp.status}`)
    const data = JSON.parse(resp.body) as { sessions?: GatewaySessionSummary[] } | GatewaySessionSummary[]
    return Array.isArray(data) ? data : data.sessions ?? []
  }

  async searchFiles(query: string, root?: string): Promise<FsSearchMatch[]> {
    const params = new URLSearchParams({ q: query, path: root || '~' })
    const resp = await httpRequest({
      url: `${this.baseUrl}/api/fs/search?${params.toString()}`,
      headers: this.authHeaders(),
    })
    if (resp.status >= 400) throw new Error(`File search HTTP ${resp.status}`)
    const data = JSON.parse(resp.body) as {
      entries?: { path: string; rank?: number }[]
      matches?: FsSearchMatch[]
      paths?: string[]
      error?: string
    }
    if (Array.isArray(data.entries)) return data.entries.map((e) => ({ path: e.path, score: e.rank }))
    if (Array.isArray(data.matches)) return data.matches
    if (Array.isArray(data.paths)) return data.paths.map((path) => ({ path }))
    return []
  }

  archiveDownloadUrl(folderPath: string): string {
    const params = new URLSearchParams({ path: folderPath })
    return `${this.baseUrl}/api/files/download-archive?${params.toString()}`
  }

  onEvent(listener: (ev: GatewayRpcEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async connectWs(onStatus?: (state: 'open' | 'closed' | 'error', detail?: string) => void): Promise<void> {
    if (this.socket) await this.socket.close()
    const url = toWebSocketUrl(this.baseUrl, '/api/ws', this.token)
    this.socket = await openWebSocket(url, {
      onOpen: () => onStatus?.('open'),
      onMessage: (raw) => this.handleFrame(raw),
      onClose: (_code, reason) => {
        for (const [, waiter] of this.pending) waiter.reject(new Error('WebSocket closed'))
        this.pending.clear()
        onStatus?.('closed', reason)
      },
      onError: (msg) => onStatus?.('error', msg),
    })
  }

  async rpc<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (!this.socket) throw new Error('Not connected to gateway WebSocket')
    const id = this.nextId++
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params })
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      })
      void this.socket!.send(payload).catch((err) => {
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      })
    })
  }

  async disconnect(): Promise<void> {
    if (this.socket) {
      const s = this.socket
      this.socket = null
      await s.close()
    }
  }

  private handleFrame(raw: string): void {
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return
    }
    if (typeof parsed.id === 'number' && this.pending.has(parsed.id)) {
      const waiter = this.pending.get(parsed.id)!
      this.pending.delete(parsed.id)
      if (parsed.error) {
        const msg =
          typeof parsed.error === 'object' && parsed.error && 'message' in parsed.error
            ? String((parsed.error as { message: unknown }).message)
            : JSON.stringify(parsed.error)
        waiter.reject(new Error(msg))
      } else {
        waiter.resolve(parsed.result)
      }
      return
    }
    if (typeof parsed.method === 'string') {
      const ev: GatewayRpcEvent = {
        method: parsed.method,
        params: (parsed.params as Record<string, unknown>) ?? {},
      }
      for (const fn of this.listeners) fn(ev)
    }
  }
}

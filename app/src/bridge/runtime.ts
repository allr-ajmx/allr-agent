/**
 * Platform bridge: routes HTTP, WebSocket, and Allr Work SSO through Tauri's
 * Rust core when running as a native Desktop/iOS/Android app, or transparently
 * falls back to standard browser fetch/WebSocket on the Web.
 */

export interface HttpResponse {
  status: number
  headers: Record<string, string>
  body: string
}

export interface WebSocketHandle {
  send(data: string): Promise<void>
  close(): Promise<void>
}

export interface WebSocketCallbacks {
  onOpen?: () => void
  onMessage?: (text: string) => void
  onClose?: (code: number, reason: string) => void
  onError?: (message: string) => void
}

export interface AllrWorkSignInResult {
  ok: boolean
  workspace?: string
  error?: { kind: string; message: string }
}

export function isTauriRuntime(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean((window as unknown as Record<string, unknown>).__TAURI_INTERNALS__)
  )
}

export async function tauriInvoke<T>(
  cmd: string,
  args?: Record<string, unknown>,
): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(cmd, args)
}

export async function httpRequest(opts: {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
}): Promise<HttpResponse> {
  const method = opts.method ?? 'GET'
  if (isTauriRuntime()) {
    const resp = await tauriInvoke<{
      status: number
      headers: Record<string, string>
      body: string
    }>('http_request', {
      req: {
        url: opts.url,
        method,
        headers: opts.headers ?? {},
        body: opts.body ?? null,
      },
    })
    return resp
  }

  const resp = await fetch(opts.url, {
    method,
    headers: opts.headers,
    body: opts.body,
    credentials: 'include',
  })
  const headers: Record<string, string> = {}
  resp.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v
  })
  return {
    status: resp.status,
    headers,
    body: await resp.text(),
  }
}

export async function openWebSocket(
  url: string,
  callbacks: WebSocketCallbacks,
): Promise<WebSocketHandle> {
  if (isTauriRuntime()) {
    const { listen } = await import('@tauri-apps/api/event')
    const socketId = await tauriInvoke<string>('ws_open', {
      req: { url, headers: {} },
    })
    const unlisteners = await Promise.all([
      listen<{ id: string }>('ws:open', (e) => {
        if (e.payload.id === socketId) callbacks.onOpen?.()
      }),
      listen<{ id: string; text?: string }>('ws:message', (e) => {
        if (e.payload.id === socketId && typeof e.payload.text === 'string') {
          callbacks.onMessage?.(e.payload.text)
        }
      }),
      listen<{ id: string; code?: number; reason?: string }>('ws:close', (e) => {
        if (e.payload.id === socketId) {
          callbacks.onClose?.(e.payload.code ?? 1000, e.payload.reason ?? '')
          unlisteners.forEach((u) => u())
        }
      }),
      listen<{ id: string; error?: string }>('ws:error', (e) => {
        if (e.payload.id === socketId) {
          callbacks.onError?.(e.payload.error ?? 'WebSocket error')
        }
      }),
    ])
    return {
      send: (data: string) => tauriInvoke('ws_send', { id: socketId, text: data }),
      close: async () => {
        try {
          await tauriInvoke('ws_close', { id: socketId })
        } finally {
          unlisteners.forEach((u) => u())
        }
      },
    }
  }

  const ws = new WebSocket(url)
  ws.addEventListener('open', () => callbacks.onOpen?.())
  ws.addEventListener('message', (e) => {
    if (typeof e.data === 'string') callbacks.onMessage?.(e.data)
  })
  ws.addEventListener('close', (e) => callbacks.onClose?.(e.code, e.reason))
  ws.addEventListener('error', () => callbacks.onError?.('WebSocket connection error'))

  return {
    send: async (data: string) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data)
    },
    close: async () => ws.close(),
  }
}

export async function allrWorkSignIn(switchAccount = false): Promise<AllrWorkSignInResult> {
  if (!isTauriRuntime()) {
    return {
      ok: false,
      error: {
        kind: 'web-browser',
        message: 'Allr Work native 2-hop sign-in runs in the Tauri desktop/mobile app. On web, enter your workspace URL directly.',
      },
    }
  }
  const reply = await tauriInvoke<{
    workspace?: string
    error?: { kind: string; message: string }
  }>('allr_work_sign_in', { switchAccount })
  if (reply.workspace) return { ok: true, workspace: reply.workspace }
  return { ok: false, error: reply.error ?? { kind: 'unknown', message: 'Sign-in did not return a workspace' } }
}

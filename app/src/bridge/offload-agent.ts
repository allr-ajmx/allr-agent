/**
 * Live bidirectional Offload Agent loop.
 *
 * When Allr Workspace connects to an allr-agent gateway, this loop registers
 * the user's device with `/plugins/allr-workspace-bridge/offload/register`,
 * polls `/offload/jobs/next`, executes incoming `office.*`, `csv.*`, and
 * `canvas.*` jobs locally (Tauri Rust `mjx-ooxml` / WebWorker / Quickdraw
 * Store), and posts results back to `/offload/jobs/{job_id}/result`.
 */

import type { Store } from '@quickdrawjs/core'
import { applyCanvasOps, type CanvasOp } from './canvas-ops'
import {
  base64ToBytes,
  offloadRuntime,
  type OffloadRuntime,
  type SlideDraft,
} from './offload'
import { httpRequest } from './runtime'

export interface RemoteOffloadJob {
  job_id: string
  kind: string
  payload: Record<string, unknown>
}

export interface OffloadLogEntry {
  jobId: string
  kind: string
  ok: boolean
  elapsedMs: number
  summary: string
}

export async function executeOffloadJob(
  job: RemoteOffloadJob,
  deps: { runtime: OffloadRuntime; canvasStore: Store },
): Promise<Record<string, unknown>> {
  const { kind, payload } = job

  if (kind === 'canvas.apply_ops') {
    const ops = Array.isArray(payload.ops) ? (payload.ops as CanvasOp[]) : []
    const includeSnapshot = Boolean(payload.include_snapshot ?? payload.includeSnapshot)
    return applyCanvasOps(deps.canvasStore, ops, includeSnapshot) as unknown as Record<string, unknown>
  }

  if (kind === 'canvas.snapshot') {
    return {
      shapeCount: deps.canvasStore.shapes().length,
      snapshot: deps.canvasStore.getSnapshot(),
    }
  }

  if (kind === 'canvas.clear') {
    deps.canvasStore.clear('remote')
    return { shapeCount: 0 }
  }

  if (kind === 'csv.summarize') {
    const text = String(payload.text ?? '')
    const maxPreview = typeof payload.max_preview === 'number' ? payload.max_preview : 25
    const out = await deps.runtime.summarizeCsv(text, maxPreview)
    return { ...out.result, elapsedMs: out.elapsedMs, runtime: out.runtime }
  }

  if (kind === 'office.inspect') {
    const b64 = String(payload.base64_bytes ?? payload.base64Bytes ?? '')
    if (!b64) throw new Error('office.inspect requires base64_bytes')
    const out = await deps.runtime.inspectOoxml(base64ToBytes(b64))
    return { ...out.result, elapsedMs: out.elapsedMs, runtime: out.runtime }
  }

  if (kind === 'office.create_deck') {
    const slides = Array.isArray(payload.slides) ? (payload.slides as SlideDraft[]) : []
    const filename = typeof payload.filename === 'string' ? payload.filename : undefined
    const out = await deps.runtime.createDeck(slides, filename)
    return { ...out.result, elapsedMs: out.elapsedMs, runtime: out.runtime }
  }

  if (kind === 'office.create_document') {
    const paragraphs = Array.isArray(payload.paragraphs)
      ? payload.paragraphs.map((p) => String(p))
      : []
    const filename = typeof payload.filename === 'string' ? payload.filename : undefined
    const out = await deps.runtime.createDocument(paragraphs, filename)
    return { ...out.result, elapsedMs: out.elapsedMs, runtime: out.runtime }
  }

  if (kind === 'office.create_workbook') {
    const rows = Array.isArray(payload.rows)
      ? payload.rows.map((r) => (Array.isArray(r) ? r.map(String) : [String(r)]))
      : []
    const sheetName = typeof payload.sheet_name === 'string' ? payload.sheet_name : undefined
    const filename = typeof payload.filename === 'string' ? payload.filename : undefined
    const out = await deps.runtime.createWorkbook(rows, sheetName, filename)
    return { ...out.result, elapsedMs: out.elapsedMs, runtime: out.runtime }
  }

  throw new Error(`Unsupported offload job kind: ${kind}`)
}

export class AllrOffloadAgent {
  readonly clientId: string
  private readonly baseUrl: string
  private readonly token?: string
  private readonly canvasStore: Store
  private readonly onLog?: (entry: OffloadLogEntry) => void
  private timer: ReturnType<typeof setInterval> | null = null
  private busy = false

  constructor(opts: {
    baseUrl: string
    token?: string
    canvasStore: Store
    clientId?: string
    onLog?: (entry: OffloadLogEntry) => void
  }) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '')
    this.token = opts.token?.trim() || undefined
    this.canvasStore = opts.canvasStore
    this.clientId = opts.clientId ?? `allr-ws-${Math.random().toString(36).slice(2, 10)}`
    this.onLog = opts.onLog
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    }
    if (this.token) h.Authorization = `Bearer ${this.token}`
    return h
  }

  async start(pollIntervalMs = 1500): Promise<void> {
    this.stop()
    const caps = await offloadRuntime.getCapabilities()
    await httpRequest({
      url: `${this.baseUrl}/plugins/allr-workspace-bridge/offload/register`,
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        client_id: this.clientId,
        runtime: caps.runtime,
        os: caps.os,
        arch: caps.arch,
        capabilities: {
          ooxml_inspect: caps.ooxmlInspect,
          ooxml_create: caps.ooxmlCreate,
          mjx_ooxml: caps.mjxOoxml,
          csv_transform: caps.csvTransform,
          quickdraw: true,
        },
      }),
    })

    this.timer = setInterval(() => {
      void this.pollOnce()
    }, pollIntervalMs)
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  async pollOnce(): Promise<void> {
    if (this.busy) return
    this.busy = true
    try {
      const nextResp = await httpRequest({
        url: `${this.baseUrl}/plugins/allr-workspace-bridge/offload/jobs/next?client_id=${encodeURIComponent(this.clientId)}`,
        headers: this.headers(),
      })
      if (nextResp.status !== 200) return
      const parsed = JSON.parse(nextResp.body) as { job?: RemoteOffloadJob | null }
      const job = parsed.job
      if (!job) return

      const start = performance.now()
      try {
        const result = await executeOffloadJob(job, {
          runtime: offloadRuntime,
          canvasStore: this.canvasStore,
        })
        const elapsedMs = Math.round((performance.now() - start) * 100) / 100
        await httpRequest({
          url: `${this.baseUrl}/plugins/allr-workspace-bridge/offload/jobs/${encodeURIComponent(job.job_id)}/result`,
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({ ok: true, result }),
        })
        this.onLog?.({
          jobId: job.job_id,
          kind: job.kind,
          ok: true,
          elapsedMs,
          summary: String(result.summary ?? `${job.kind} completed`),
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        const elapsedMs = Math.round((performance.now() - start) * 100) / 100
        await httpRequest({
          url: `${this.baseUrl}/plugins/allr-workspace-bridge/offload/jobs/${encodeURIComponent(job.job_id)}/result`,
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({ ok: false, error: message }),
        })
        this.onLog?.({
          jobId: job.job_id,
          kind: job.kind,
          ok: false,
          elapsedMs,
          summary: message,
        })
      }
    } catch {
      // Transient network errors are ignored until next heartbeat poll.
    } finally {
      this.busy = false
    }
  }
}

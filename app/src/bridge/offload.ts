/**
 * Client-side Compute Offload Runtime (Phase 4 — Tauri Rust `mjx-ooxml` + Browser WebWorker).
 *
 * Executes Office Open XML (.pptx / .docx / .xlsx) creation, lossless parsing,
 * and CSV transforms on the user's own hardware instead of burning remote agent
 * container CPU:
 * - In Tauri native builds: dispatches to Rust `mjx-ooxml` (`src-tauri/src/offload.rs`).
 * - In Browser/Web builds: dispatches inspection & CSV transforms to a dedicated
 *   WebWorker (`src/workers/offload.worker.ts`), ready to mount `@mjx/ooxml` WASM.
 */

import { isTauriRuntime, tauriInvoke } from './runtime'

export interface OffloadCapabilities {
  runtime: 'tauri-rust' | 'browser-worker'
  os: string
  arch: string
  ooxmlInspect: boolean
  ooxmlCreate: boolean
  mjxOoxml: boolean
  csvTransform: boolean
  wasmFallback: boolean
}

export interface OoxmlInspection {
  kind: 'docx' | 'xlsx' | 'pptx' | 'zip'
  engine: string
  entryCount: number
  uncompressedBytes: number
  primaryParts: string[]
  slideCount: number
  sheetCount: number
  paragraphCount: number
  sheetNames: string[]
  textPreview: string[]
}

export interface GeneratedOfficeArtifact {
  kind: 'pptx' | 'docx' | 'xlsx'
  filename: string
  mimeType: string
  engine: string
  byteLen: number
  base64Bytes: string
  summary: string
}

export interface SlideDraft {
  title: string
  body?: string
}

export interface CsvSummary {
  headers: string[]
  rowCount: number
  columnCount: number
  previewRows: string[][]
}

/**
 * Pure-TS ZIP Central Directory reader for browser/worker OOXML inspection
 * without external libraries or server round-trips.
 */
export function inspectOoxmlBytesLocal(bytes: Uint8Array): OoxmlInspection {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocdOffset = -1
  const minOffset = Math.max(0, bytes.byteLength - 65557)
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP/OOXML archive: missing EOCD signature')
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  const decoder = new TextDecoder('utf-8')

  let pos = cdOffset
  let uncompressedBytes = 0
  let hasWord = false
  let hasXl = false
  let hasPpt = false
  let slideCount = 0
  let sheetCount = 0
  const primaryParts: string[] = []

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > bytes.byteLength || view.getUint32(pos, true) !== 0x02014b50) {
      throw new Error(`Corrupt ZIP central directory entry at index ${i}`)
    }
    const size = view.getUint32(pos + 24, true)
    const nameLen = view.getUint16(pos + 28, true)
    const extraLen = view.getUint16(pos + 30, true)
    const commentLen = view.getUint16(pos + 32, true)
    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen))

    uncompressedBytes += size
    if (name === 'word/document.xml') {
      hasWord = true
      primaryParts.push(name)
    } else if (name === 'xl/workbook.xml') {
      hasXl = true
      primaryParts.push(name)
    } else if (name === 'ppt/presentation.xml') {
      hasPpt = true
      primaryParts.push(name)
    } else if (name.startsWith('ppt/slides/slide') && name.endsWith('.xml')) {
      slideCount++
    } else if (name.startsWith('xl/worksheets/sheet') && name.endsWith('.xml')) {
      sheetCount++
    }

    pos += 46 + nameLen + extraLen + commentLen
  }

  const kind: OoxmlInspection['kind'] = hasWord
    ? 'docx'
    : hasXl
      ? 'xlsx'
      : hasPpt
        ? 'pptx'
        : 'zip'

  return {
    kind,
    engine: 'browser-zip',
    entryCount: totalEntries,
    uncompressedBytes,
    primaryParts,
    slideCount,
    sheetCount,
    paragraphCount: 0,
    sheetNames: [],
    textPreview: [],
  }
}

export function parseCsvLine(line: string): string[] {
  const cells: string[] = []
  let current = ''
  let inQuotes = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"'
        i++
      } else {
        inQuotes = !inQuotes
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current.trim())
  return cells
}

export function summarizeCsvTextLocal(text: string, maxPreview = 25): CsvSummary {
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  if (lines.length === 0) {
    return { headers: [], rowCount: 0, columnCount: 0, previewRows: [] }
  }
  const headers = parseCsvLine(lines[0])
  const previewRows: string[][] = []
  const limit = Math.min(maxPreview, 200)
  for (let i = 1; i < lines.length; i++) {
    if (previewRows.length < limit) previewRows.push(parseCsvLine(lines[i]))
  }
  return {
    headers,
    rowCount: lines.length - 1,
    columnCount: headers.length,
    previewRows,
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

export class OffloadRuntime {
  private worker: Worker | null = null
  private reqId = 1

  async getCapabilities(): Promise<OffloadCapabilities> {
    if (isTauriRuntime()) {
      return tauriInvoke<OffloadCapabilities>('offload_capabilities')
    }
    return {
      runtime: 'browser-worker',
      os: typeof navigator !== 'undefined' ? navigator.platform || 'web' : 'node',
      arch: 'wasm32',
      ooxmlInspect: true,
      ooxmlCreate: false,
      mjxOoxml: false,
      csvTransform: true,
      wasmFallback: true,
    }
  }

  async inspectOoxml(bytes: Uint8Array): Promise<{ result: OoxmlInspection; elapsedMs: number; runtime: string }> {
    const start = performance.now()
    if (isTauriRuntime()) {
      const result = await tauriInvoke<OoxmlInspection>('offload_inspect_ooxml', {
        base64Bytes: bytesToBase64(bytes),
      })
      return { result, elapsedMs: Math.round((performance.now() - start) * 100) / 100, runtime: 'tauri-rust' }
    }
    const result = await this.runInWorker<OoxmlInspection>('inspect_ooxml', { bytes }, () =>
      inspectOoxmlBytesLocal(bytes),
    )
    return { result, elapsedMs: Math.round((performance.now() - start) * 100) / 100, runtime: 'browser-worker' }
  }

  async createDeck(
    slides: SlideDraft[],
    filename?: string,
  ): Promise<{ result: GeneratedOfficeArtifact; elapsedMs: number; runtime: string }> {
    const start = performance.now()
    if (!isTauriRuntime()) {
      throw new Error('Native mjx-ooxml deck creation runs in the Tauri app (WASM bundle loads in browser mode).')
    }
    const result = await tauriInvoke<GeneratedOfficeArtifact>('offload_create_deck', {
      slides: slides.map((s) => ({ title: s.title, body: s.body ?? '' })),
      filename: filename ?? null,
    })
    return { result, elapsedMs: Math.round((performance.now() - start) * 100) / 100, runtime: 'tauri-rust' }
  }

  async createDocument(
    paragraphs: string[],
    filename?: string,
  ): Promise<{ result: GeneratedOfficeArtifact; elapsedMs: number; runtime: string }> {
    const start = performance.now()
    if (!isTauriRuntime()) {
      throw new Error('Native mjx-ooxml document creation runs in the Tauri app (WASM bundle loads in browser mode).')
    }
    const result = await tauriInvoke<GeneratedOfficeArtifact>('offload_create_document', {
      paragraphs,
      filename: filename ?? null,
    })
    return { result, elapsedMs: Math.round((performance.now() - start) * 100) / 100, runtime: 'tauri-rust' }
  }

  async createWorkbook(
    rows: string[][],
    sheetName?: string,
    filename?: string,
  ): Promise<{ result: GeneratedOfficeArtifact; elapsedMs: number; runtime: string }> {
    const start = performance.now()
    if (!isTauriRuntime()) {
      throw new Error('Native mjx-ooxml workbook creation runs in the Tauri app (WASM bundle loads in browser mode).')
    }
    const result = await tauriInvoke<GeneratedOfficeArtifact>('offload_create_workbook', {
      sheetName: sheetName ?? null,
      rows,
      filename: filename ?? null,
    })
    return { result, elapsedMs: Math.round((performance.now() - start) * 100) / 100, runtime: 'tauri-rust' }
  }

  async summarizeCsv(
    text: string,
    maxPreview = 25,
  ): Promise<{ result: CsvSummary; elapsedMs: number; runtime: string }> {
    const start = performance.now()
    if (isTauriRuntime()) {
      const result = await tauriInvoke<CsvSummary>('offload_summarize_csv', { text, maxPreview })
      return { result, elapsedMs: Math.round((performance.now() - start) * 100) / 100, runtime: 'tauri-rust' }
    }
    const result = await this.runInWorker<CsvSummary>('summarize_csv', { text, maxPreview }, () =>
      summarizeCsvTextLocal(text, maxPreview),
    )
    return { result, elapsedMs: Math.round((performance.now() - start) * 100) / 100, runtime: 'browser-worker' }
  }

  private runInWorker<T>(
    op: string,
    payload: Record<string, unknown>,
    fallback: () => T,
  ): Promise<T> {
    if (typeof Worker === 'undefined') {
      return Promise.resolve(fallback())
    }
    if (!this.worker) {
      this.worker = new Worker(new URL('../workers/offload.worker.ts', import.meta.url), {
        type: 'module',
      })
    }
    const id = this.reqId++
    const worker = this.worker
    return new Promise<T>((resolve, reject) => {
      const onMessage = (ev: MessageEvent<{ id: number; ok: boolean; result?: T; error?: string }>) => {
        if (ev.data.id !== id) return
        worker.removeEventListener('message', onMessage)
        if (ev.data.ok) resolve(ev.data.result as T)
        else reject(new Error(ev.data.error ?? 'Offload worker error'))
      }
      worker.addEventListener('message', onMessage)
      worker.postMessage({ id, op, payload })
    })
  }
}

export const offloadRuntime = new OffloadRuntime()

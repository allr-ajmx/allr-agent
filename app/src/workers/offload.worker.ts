/// <reference lib="webworker" />
import { inspectOoxmlBytesLocal, summarizeCsvTextLocal } from '../bridge/offload'

interface WorkerRequest {
  id: number
  op: 'inspect_ooxml' | 'summarize_csv'
  payload: Record<string, unknown>
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const { id, op, payload } = event.data
  try {
    if (op === 'inspect_ooxml') {
      const bytes = payload.bytes as Uint8Array
      const result = inspectOoxmlBytesLocal(bytes)
      self.postMessage({ id, ok: true, result })
      return
    }
    if (op === 'summarize_csv') {
      const text = String(payload.text ?? '')
      const maxPreview = typeof payload.maxPreview === 'number' ? payload.maxPreview : 25
      const result = summarizeCsvTextLocal(text, maxPreview)
      self.postMessage({ id, ok: true, result })
      return
    }
    self.postMessage({ id, ok: false, error: `Unknown offload operation: ${String(op)}` })
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    })
  }
})

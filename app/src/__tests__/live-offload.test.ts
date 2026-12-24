// Live E2E (skipped unless ALLR_LIVE=1): a real Quickdraw Store registers as an offload
// device with the running gateway, then an agent-side job is dispatched and executed here.
import { Store } from '@quickdrawjs/core'
import { describe, expect, it } from 'vitest'
import { AllrOffloadAgent } from '../bridge/offload-agent'

const env = ((globalThis as any).process?.env ?? {}) as Record<string, string | undefined>
const BASE = env.ALLR_GATEWAY_URL ?? 'http://127.0.0.1:9500'

describe.skipIf(!env.ALLR_LIVE)('live offload round-trip', () => {
  it('claims a canvas job from the gateway and posts the result back', async () => {
    const store = new Store()
    const agent = new AllrOffloadAgent({ baseUrl: BASE, canvasStore: store, clientId: 'vitest-live' })
    await agent.start(300)
    try {
      const created = await fetch(`${BASE}/plugins/allr-workspace-bridge/offload/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'canvas.apply_ops',
          target_client_id: 'vitest-live',
          payload: { ops: [{ op: 'add_note', text: 'Hello from the Allr agent', color: 'yellow' }] },
        }),
      }).then((r) => r.json() as Promise<{ job: { job_id: string } }>)
      let status = ''
      let job: Record<string, unknown> = {}
      for (let i = 0; i < 30 && status !== 'completed' && status !== 'failed'; i++) {
        await new Promise((r) => setTimeout(r, 200))
        const resp = await fetch(`${BASE}/plugins/allr-workspace-bridge/offload/jobs/${created.job.job_id}`)
        job = ((await resp.json()) as { job: Record<string, unknown> }).job
        status = String(job.status)
      }
      expect(status).toBe('completed')
      expect(store.shapes()).toHaveLength(1)
      expect((job.result as { shapeCount: number }).shapeCount).toBe(1)
    } finally {
      agent.stop()
    }
  }, 20000)
})

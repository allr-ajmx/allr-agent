// Live agent E2E (ALLR_LIVE_AGENT=1): a Quickdraw device stays connected while a real
// agent turn (driven by ~/AllrLocal/smoke_e2e.py) calls workspace_canvas_op against it.
import { Store } from '@quickdrawjs/core'
import { describe, expect, it } from 'vitest'
import { AllrOffloadAgent } from '../bridge/offload-agent'

const env = ((globalThis as any).process?.env ?? {}) as Record<string, string | undefined>
const BASE = env.ALLR_GATEWAY_URL ?? 'http://127.0.0.1:9500'

describe.skipIf(!env.ALLR_LIVE_AGENT)('live agent → device canvas', () => {
  it('receives shapes drawn by the agent', async () => {
    const store = new Store()
    const agent = new AllrOffloadAgent({ baseUrl: BASE, canvasStore: store, clientId: 'vitest-agent-device' })
    await agent.start(300)
    try {
      for (let i = 0; i < 600 && store.shapes().length === 0; i++) {
        await new Promise((r) => setTimeout(r, 300))
      }
      const shapes = store.shapes()
      console.log('DEVICE CANVAS:', JSON.stringify(shapes.map((s) => ({ type: s.type, props: s.props }))))
      expect(shapes.length).toBeGreaterThan(0)
      await new Promise((r) => setTimeout(r, 1500)) // let the result POST land
    } finally {
      agent.stop()
    }
  }, 200000)
})

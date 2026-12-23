import { Store } from '@quickdrawjs/core'
import { describe, expect, it } from 'vitest'
import { applyCanvasOps } from '../bridge/canvas-ops'
import { offloadRuntime } from '../bridge/offload'
import { executeOffloadJob } from '../bridge/offload-agent'

describe('Quickdraw canvas offload bridge', () => {
  it('applies add_text, add_geo, add_note, remove, and clear on a real @quickdrawjs/core Store', () => {
    const store = new Store()
    const res = applyCanvasOps(
      store,
      [
        { op: 'add_text', text: 'System Overview', x: 20, y: 20 },
        { op: 'add_geo', geo: 'rectangle', label: 'allr-agent', x: 40, y: 100, w: 180, h: 90 },
        { op: 'add_note', text: 'Client-side offload', x: 260, y: 100, color: 'yellow' },
      ],
      true,
    )

    expect(res.applied).toBe(3)
    expect(res.createdIds).toHaveLength(3)
    expect(res.shapeCount).toBe(3)
    expect(res.snapshot?.document.store).toBeDefined()
    expect(Object.keys(res.snapshot!.document.store)).toHaveLength(3)

    const removed = applyCanvasOps(store, [{ op: 'remove', ids: [res.createdIds[0]] }])
    expect(removed.shapeCount).toBe(2)

    const cleared = applyCanvasOps(store, [{ op: 'clear' }])
    expect(cleared.shapeCount).toBe(0)
  })

  it('executes remote canvas.* and csv.* offload jobs through executeOffloadJob', async () => {
    const store = new Store()
    const canvasOut = await executeOffloadJob(
      {
        job_id: 'job_1',
        kind: 'canvas.apply_ops',
        payload: { ops: [{ op: 'add_note', text: 'From Hermes agent' }] },
      },
      { runtime: offloadRuntime, canvasStore: store },
    )
    expect(canvasOut.shapeCount).toBe(1)

    const snapOut = await executeOffloadJob(
      { job_id: 'job_2', kind: 'canvas.snapshot', payload: {} },
      { runtime: offloadRuntime, canvasStore: store },
    )
    expect(snapOut.shapeCount).toBe(1)

    const csvOut = await executeOffloadJob(
      { job_id: 'job_3', kind: 'csv.summarize', payload: { text: 'a,b\n1,2\n3,4' } },
      { runtime: offloadRuntime, canvasStore: store },
    )
    expect(csvOut.rowCount).toBe(2)
    expect(csvOut.headers).toEqual(['a', 'b'])
  })
})

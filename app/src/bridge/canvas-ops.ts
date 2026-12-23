/**
 * Agent-to-Quickdraw bridge: translates structured `canvas.*` offload operations
 * into transactions against a live `@quickdrawjs/core` Store.
 */

import { newId, type ColorId, type GeoId, type Snapshot, type Store } from '@quickdrawjs/core'

export type CanvasOp =
  | {
      op: 'add_note'
      text: string
      x?: number
      y?: number
      color?: ColorId
    }
  | {
      op: 'add_text'
      text: string
      x?: number
      y?: number
      color?: ColorId
      size?: 's' | 'm' | 'l' | 'xl'
    }
  | {
      op: 'add_geo'
      geo?: GeoId
      x?: number
      y?: number
      w?: number
      h?: number
      label?: string
      color?: ColorId
      fill?: 'none' | 'semi' | 'solid' | 'pattern'
    }
  | {
      op: 'remove'
      ids: string[]
    }
  | {
      op: 'clear'
    }

export interface CanvasOpResult {
  applied: number
  createdIds: string[]
  shapeCount: number
  snapshot?: Snapshot
}

export function applyCanvasOps(
  store: Store,
  ops: CanvasOp[],
  includeSnapshot = false,
): CanvasOpResult {
  const createdIds: string[] = []
  let applied = 0

  store.transact(() => {
    for (let i = 0; i < ops.length; i++) {
      const item = ops[i]
      if (!item || typeof item !== 'object') continue

      if (item.op === 'clear') {
        store.clear('remote')
        applied++
        continue
      }

      if (item.op === 'remove' && Array.isArray(item.ids)) {
        store.remove(item.ids, 'remote')
        applied++
        continue
      }

      if (item.op === 'add_note') {
        const id = newId()
        store.put(
          {
            id,
            typeName: 'shape',
            type: 'note',
            x: item.x ?? 80 + i * 240,
            y: item.y ?? 100,
            rot: 0,
            z: store.maxZ() + 1,
            props: {
              text: item.text ?? '',
              color: item.color ?? 'yellow',
              size: 'm',
              font: 'sans',
              scale: 1,
            },
          },
          'remote',
        )
        createdIds.push(id)
        applied++
        continue
      }

      if (item.op === 'add_text') {
        const id = newId()
        store.put(
          {
            id,
            typeName: 'shape',
            type: 'text',
            x: item.x ?? 80,
            y: item.y ?? 40 + i * 48,
            rot: 0,
            z: store.maxZ() + 1,
            props: {
              text: item.text ?? '',
              color: item.color ?? 'orange',
              size: item.size ?? 'l',
              font: 'sans',
              autosize: true,
              scale: 1,
            },
          },
          'remote',
        )
        createdIds.push(id)
        applied++
        continue
      }

      if (item.op === 'add_geo') {
        const id = newId()
        store.put(
          {
            id,
            typeName: 'shape',
            type: 'geo',
            x: item.x ?? 100 + i * 220,
            y: item.y ?? 260,
            rot: 0,
            z: store.maxZ() + 1,
            props: {
              geo: item.geo ?? 'rectangle',
              w: item.w ?? 200,
              h: item.h ?? 110,
              label: item.label ?? '',
              color: item.color ?? 'blue',
              size: 'm',
              dash: 'solid',
              fill: item.fill ?? 'semi',
              font: 'sans',
            },
          },
          'remote',
        )
        createdIds.push(id)
        applied++
      }
    }
  }, 'remote')

  return {
    applied,
    createdIds,
    shapeCount: store.shapes().length,
    ...(includeSnapshot ? { snapshot: store.getSnapshot() } : {}),
  }
}

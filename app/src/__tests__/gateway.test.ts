import { describe, expect, it } from 'vitest'
import { AllrGatewayClient, normalizeGatewayUrl, toWebSocketUrl } from '../bridge/gateway'

describe('wire-only gateway client helpers', () => {
  it('normalizes gateway URLs and derives websocket endpoints', () => {
    expect(normalizeGatewayUrl('alice.allr.work/')).toBe('https://alice.allr.work')
    expect(normalizeGatewayUrl('http://127.0.0.1:9119///')).toBe('http://127.0.0.1:9119')
    expect(toWebSocketUrl('https://alice.allr.work', '/api/ws')).toBe('wss://alice.allr.work/api/ws')
    expect(toWebSocketUrl('http://127.0.0.1:9119', '/api/ws', 'tok 1')).toBe(
      'ws://127.0.0.1:9119/api/ws?token=tok%201',
    )
  })

  it('builds streaming archive download URLs', () => {
    const client = new AllrGatewayClient('https://alice.allr.work')
    expect(client.archiveDownloadUrl('/workspace/project')).toBe(
      'https://alice.allr.work/api/files/download-archive?path=%2Fworkspace%2Fproject',
    )
  })
})

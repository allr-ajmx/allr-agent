import { describe, expect, it } from 'vitest'
import { inspectOoxmlBytesLocal, summarizeCsvTextLocal } from '../bridge/offload'

/** Build a valid minimal uncompressed ZIP archive (store method 0) in pure JS for testing. */
function buildMinimalZip(entries: Array<[string, string]>): Uint8Array {
  const enc = new TextEncoder()
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0

  for (const [name, body] of entries) {
    const nameBytes = enc.encode(name)
    const bodyBytes = enc.encode(body)

    const local = new Uint8Array(30 + nameBytes.length + bodyBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint32(18, bodyBytes.length, true)
    lv.setUint32(22, bodyBytes.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    local.set(bodyBytes, 30 + nameBytes.length)
    localParts.push(local)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint32(20, bodyBytes.length, true)
    cv.setUint32(24, bodyBytes.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    centralParts.push(cd)

    offset += local.length
  }

  const cdSize = centralParts.reduce((sum, p) => sum + p.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)

  const total = offset + cdSize + eocd.length
  const out = new Uint8Array(total)
  let pos = 0
  for (const p of [...localParts, ...centralParts, eocd]) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

describe('browser offload runtime', () => {
  it('inspects docx, xlsx, and pptx archives without server round trips', () => {
    const pptx = buildMinimalZip([
      ['[Content_Types].xml', '<Types/>'],
      ['ppt/presentation.xml', '<p:presentation/>'],
      ['ppt/slides/slide1.xml', '<p:sld/>'],
      ['ppt/slides/slide2.xml', '<p:sld/>'],
    ])
    const info = inspectOoxmlBytesLocal(pptx)
    expect(info.kind).toBe('pptx')
    expect(info.entryCount).toBe(4)
    expect(info.slideCount).toBe(2)
    expect(info.primaryParts).toEqual(['ppt/presentation.xml'])

    const docx = buildMinimalZip([['word/document.xml', '<w:document/>']])
    expect(inspectOoxmlBytesLocal(docx).kind).toBe('docx')

    const xlsx = buildMinimalZip([
      ['xl/workbook.xml', '<workbook/>'],
      ['xl/worksheets/sheet1.xml', '<worksheet/>'],
    ])
    const xlInfo = inspectOoxmlBytesLocal(xlsx)
    expect(xlInfo.kind).toBe('xlsx')
    expect(xlInfo.sheetCount).toBe(1)
  })

  it('summarizes CSV with quoted commas and escaped quotes', () => {
    const csv = 'Name,Note\n"Agrawal, Akhil","Says ""hello"""\nAlice,Ready\n'
    const summary = summarizeCsvTextLocal(csv, 10)
    expect(summary.headers).toEqual(['Name', 'Note'])
    expect(summary.rowCount).toBe(2)
    expect(summary.previewRows[0]).toEqual(['Agrawal, Akhil', 'Says "hello"'])
  })
})

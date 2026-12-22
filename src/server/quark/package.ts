import { crc32, inflateRawSync } from 'node:zlib'
import { parseKeys } from './extract'
export const compressedLimit = 4 * 1024 * 1024
export const expandedLimit = 16 * 1024 * 1024
function check(ok: boolean): asserts ok {
  if (!ok) throw Error('Invalid package')
}
// Read a single regular file in memory. ZIP64, encryption, data descriptors,
// split archives and ambiguous paths are deliberately unsupported.
export function extractPackage(bytes: Uint8Array) {
  const size = bytes.byteLength
  check(size <= compressedLimit && size >= 22)
  const view = new DataView(bytes.buffer, bytes.byteOffset, size)
  const u16 = (i: number) => view.getUint16(i, true)
  const u32 = (i: number) => view.getUint32(i, true)
  const str = (i: number, n: number) =>
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(i, i + n))
  const end = size - 22
  check(u32(end) === 0x06054b50 && u32(end + 4) === 0 && u16(end + 20) === 0)
  const count = u16(end + 10),
    central = u32(end + 16)
  check(count > 0 && count <= 512 && count === u16(end + 8) && central + u32(end + 12) === end)
  let pos = central,
    total = 0,
    found: Uint8Array | undefined
  const names = new Set<string>()
  const spans: [number, number][] = []
  for (let i = 0; i < count; i++) {
    check(u32(pos) === 0x02014b50)
    const flags = u16(pos + 8),
      method = u16(pos + 10),
      crc = u32(pos + 16),
      packed = u32(pos + 20),
      raw = u32(pos + 24),
      n = u16(pos + 28),
      offset = u32(pos + 42)
    total += raw
    check(
      total <= expandedLimit &&
        !(flags & ~0x806) &&
        (method === 0 || method === 8) &&
        u16(pos + 34) === 0,
    )
    const name = str(pos + 46, n)
    check(
      !!name &&
        !names.has(name) &&
        !name.startsWith('/') &&
        !name.includes('\\') &&
        !name.includes('\0') &&
        !name.includes('//') &&
        !name.split('/').some((s) => s === '.' || s === '..'),
    )
    names.add(name)
    check(
      u32(offset) === 0x04034b50 &&
        u16(offset + 6) === flags &&
        u16(offset + 8) === method &&
        u32(offset + 14) === crc &&
        u32(offset + 18) === packed &&
        u32(offset + 22) === raw &&
        u16(offset + 26) === n &&
        str(offset + 30, n) === name,
    )
    const start = offset + 30 + n + u16(offset + 28),
      stop = start + packed
    check(stop <= central && !spans.some(([a, b]) => a < stop && b > offset))
    spans.push([offset, stop])
    const data = bytes.subarray(start, stop)
    const content =
      method === 8 ? inflateRawSync(data, { maxOutputLength: Math.max(1, raw) }) : data
    check(content.length === raw && crc32(content) === crc)
    if (/^(?:[^/]+\/)?scripts\/quark-drive\.cjs$/.test(name)) {
      check(!found)
      found = content
    }
    pos += 46 + n + u16(pos + 30) + u16(pos + 32)
  }
  spans.sort(([a], [b]) => a - b)
  check(
    spans.every(([start], i) => start === (i === 0 ? 0 : spans[i - 1][1])) &&
      spans[count - 1][1] === central,
  )
  check(pos === end && !!found)
  return parseKeys(new TextDecoder('utf-8', { fatal: true }).decode(found))
}

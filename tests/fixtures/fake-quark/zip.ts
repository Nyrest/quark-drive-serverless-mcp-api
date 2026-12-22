import { Buffer } from 'node:buffer'
import { crc32, deflateRawSync } from 'node:zlib'
import { dummy } from './index'
export const source = JSON.stringify(dummy)
export function archive(text = source, path = 'scripts/quark-drive.cjs') {
  const data = Buffer.from(text),
    name = Buffer.from(path),
    compressed = deflateRawSync(data)
  const local = Buffer.alloc(30),
    central = Buffer.alloc(46),
    end = Buffer.alloc(22)
  local.writeUInt32LE(0x04034b50)
  local.writeUInt16LE(20, 4)
  local.writeUInt16LE(8, 8)
  local.writeUInt32LE(crc32(data), 14)
  local.writeUInt32LE(compressed.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(name.length, 26)
  central.writeUInt32LE(0x02014b50)
  local.copy(central, 6, 4)
  end.writeUInt32LE(0x06054b50)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + name.length, 12)
  end.writeUInt32LE(local.length + name.length + compressed.length, 16)
  return new Uint8Array(Buffer.concat([local, name, compressed, central, name, end]))
}

import { readFileSync, writeFileSync } from 'node:fs'
import { parseKeys } from '../src/server/quark/extract.ts'
const source = readFileSync(process.argv[2], 'utf8')
const keys = parseKeys(source)
const deviceId = source.match(/signKey:"[^"]+",deviceId:"([^"]+)"/)?.[1]
if (!deviceId) throw Error('Missing default device')
writeFileSync(
  'src/server/quark/bundled.server.ts',
  '// Generated server-side defaults.\nexport const bundled = ' +
    JSON.stringify({ ...keys, deviceId, version: '1.0.26' }) +
    ' as const\n',
)

import { readFileSync, globSync, statSync } from 'node:fs'
import { bundled } from '../src/server/quark/bundled.server.ts'
for (const path of globSync('dist/client/**/*')) {
  if (!statSync(path).isFile()) continue
  const content = readFileSync(path)
  if ([bundled.signKey, bundled.clientId, 'src/server/'].some((marker) => content.includes(marker)))
    throw Error('Private material reached a client asset')
}
console.info('Client assets passed server boundary checks.')

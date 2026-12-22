import { spawnSync } from 'node:child_process'
import { globSync } from 'node:fs'
if (globSync('tests/python/**/test*.py').length) {
  const python = process.env.PYTHON || 'python'
  const result = spawnSync(python, ['-m', 'unittest', 'discover', '-s', 'tests/python'], {
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} else console.info('No Python tests registered yet.')

import { spawnSync } from 'node:child_process'

// Requires requests, psutil and Python with OpenSSL SHA1_Init/SHA1_Update.
const runner = spawnSync(
  process.env.PYTHON || 'python',
  ['-B', '-X', 'utf8', 'tests/integration/run.py', ...process.argv.slice(2)],
  { stdio: 'inherit' },
)
if (runner.error) throw runner.error
process.exitCode = runner.status ?? 1

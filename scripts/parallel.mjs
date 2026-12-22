import { spawn } from 'node:child_process'
const tasks = process.argv.slice(2)
async function run() {
  while (tasks.length) {
    const name = tasks.shift()
    const code = await new Promise((resolve, reject) =>
      spawn(process.execPath, [process.env.npm_execpath, 'run', name], {
        stdio: 'inherit',
        env: { ...process.env, RAYON_NUM_THREADS: '3', GOMAXPROCS: '3' },
      })
        .on('error', reject)
        .on('exit', resolve),
    )
    if (code !== 0) process.exitCode = 1
  }
}
await Promise.all([run(), run(), run()])

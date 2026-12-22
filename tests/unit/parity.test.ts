import { spawnSync } from 'node:child_process'
import { expect, test } from 'vitest'
import { operations } from '../../src/server/registry'
import { openapi } from '../../src/server/http/openapi'
import baseline from '../fixtures/skill-operations.json'
import pending from '../fixtures/pending.json'

const sharedReasons = [
  'Local display or telemetry only',
  'CLI display or tracing only',
  'Local CLI display or tracing only',
]
// Explanations belong to the operation registry. An invented rationale must not
// qualify even when the old CLI flag really is handled outside the server.
const reasons = {
  'dashboard only': ['Manual exchange is dashboard-only'],
  'Python local': ['Handled locally by Python', 'Python stores local artifacts'],
  'replaced by a durable id': [
    'Server record selected by batch ID',
    'Durable task replaces local directory',
    'Use organize.resume',
  ],
  telemetry: [...sharedReasons, 'CLI tracing only'],
  'display only': [...sharedReasons, 'CLI debugging only', 'Local package update notice only'],
}
function operation(id: string) {
  const op = operations.find((item) => item.id === id)
  if (!op) throw Error(id)
  return op
}
test('the baseline maps every command, option and omission to its actual adapter', () => {
  expect(pending).toEqual([])
  expect(new Set(baseline.operations.map((x) => x.id)).size).toBe(41)
  expect(baseline.common).toEqual({
    '--session-input': 'telemetry',
    '--raw-query': 'telemetry',
    '--session-id': 'telemetry',
    '--verbose': 'display only',
    '--skill-updated': 'display only',
  })
  const omitted: Record<string, string> = {}
  for (const item of baseline.operations) {
    const op = operation(item.operation)
    expect(
      operations
        .filter((o) => o.skill.includes(item.id))
        .map((o) => o.id)
        .sort(),
    ).toEqual([item.operation, ...(item.continuations ?? [])].sort())
    expect(op.input.safeParse(item.input).success, item.id).toBe(true)
    for (const [flag, expected] of Object.entries({ ...baseline.common, ...item.options })) {
      const name = `${item.id} ${flag}`
      const target = op.skillOptions?.[flag] ?? flag.replace(/^--/, '')
      if (typeof target === 'string') {
        expect(target, name).toBe(expected)
        expect(Object.hasOwn(op.input.shape, target), name).toBe(true)
        continue
      }
      expect(Object.hasOwn(reasons, expected), name).toBe(true)
      expect(reasons[expected as keyof typeof reasons], name).toContain(target.omitted)
      if (!Object.hasOwn(baseline.common, flag)) omitted[name] = expected
      // Exclude both raw CLI flags and their JSON spellings from this operation.
      const field = flag
        .replace(/^--/, '')
        .replace(/^\[(.+)\.\.\.\]$/, '$1')
        .replace(/-([a-z])/g, (_, c) => c.toUpperCase())
      for (const key of [flag, field]) {
        expect(Object.hasOwn(op.input.shape, key), name).toBe(false)
        expect(op.input.safeParse({ ...item.input, [key]: 'local' }).success, name).toBe(false)
      }
    }
  }
  expect(omitted).toEqual({
    'auth.login --token': 'dashboard only',
    'files.list --task-dir': 'Python local',
    'files.rename_revert --record-file': 'replaced by a durable id',
    'files.organize.init --base-dir': 'replaced by a durable id',
    'files.organize.apply --resume': 'replaced by a durable id',
    'files.organize.undo --resume': 'replaced by a durable id',
    'upload.start [paths...]': 'Python local',
    'upload.start --file-path': 'Python local',
    'upload.resume --file-path': 'Python local',
    'download.start --output-dir': 'Python local',
    'download.start --overwrite': 'Python local',
    'download.resume --output-dir': 'Python local',
    'read.start [fids...]': 'Python local',
    'read.start --overwrite': 'Python local',
  })
})

function localDefaults() {
  const parsed = spawnSync(
    process.env.PYTHON || 'python',
    [
      '-B',
      '-c',
      `
import json, os, sys, tempfile, uuid
from pathlib import Path
from types import SimpleNamespace
import quark_drive as client
def parse(*args):
    sys.argv = ['client', *args]
    return client.arguments()
assert str(parse('find', '--task-dir', 'workspace').task_dir) == 'workspace'
assert parse('find', '--keyword', 'demo', '--quiet').quiet
assert parse('upload', 'one', 'two').paths == ['one', 'two']
assert parse('upload', 'one').paths == ['one']
assert parse('resume', 'record', '--file', 'one').file == 'one'
assert parse('resume', 'record', '--output', 'folder').output == 'folder'
download = parse('download', 'one', 'two', '--output', 'folder', '--overwrite')
assert download.fids == ['one', 'two'] and download.output == 'folder' and download.overwrite
start = parse('download', 'one')
resume = parse('resume', 'record')
# Without a saved directory, a resumed download uses the same local fallback.
with tempfile.TemporaryDirectory() as tmp:
    prev = Path.cwd()
    try:
        os.chdir(tmp)
        c = SimpleNamespace(home=Path(tmp), origin='https://example.org', token='placeholder')
        record = dict(id=str(uuid.uuid4()), size=0, direction='download', name='demo')
        job = client.Job(c, record, directory=resume.output)
        print(json.dumps({
            'files.list': {'taskDir': parse('find').task_dir},
            'download.start': {'outputDir': './' + str(Path(start.output)), 'overwrite':start.overwrite},
            'download.resume': {'outputDir': './' + str(job.path.parent.relative_to(Path.cwd().resolve()))},
            'read.start': {'overwrite': start.overwrite}
        }))
    finally:
        os.chdir(prev)
`,
    ],
    { cwd: 'skills/quark-drive/scripts', encoding: 'utf8' },
  )
  expect(parsed.status, parsed.stderr).toBe(0)
  return JSON.parse(parsed.stdout)
}
test('the Python parser and download job own all local paths and overwrite choices', () => {
  const expected = Object.fromEntries(
    baseline.operations
      .filter((item) => item.localDefaults && !item.id.startsWith('files.organize.'))
      .map((item) => [item.id, item.localDefaults]),
  )
  expect(localDefaults()).toEqual(expected)
})
test('the dashboard owns login and durable IDs replace paths and resume switches', () => {
  const connect = operation('account.connect')
  expect(connect.input.safeParse({ token: 'local' }).success).toBe(false)
  expect(connect.output.safeParse({ url: 'https://example.org/connect' }).success).toBe(true)
  const batchId = '1234567890abcdef'
  expect(operation('rename.revert').input.parse({ batchId })).toEqual({ batchId })
  const taskId = '00000000-0000-4000-8000-000000000001'
  const init = operation('organize.init')
  expect(init.input.parse({})).toEqual({})
  expect(init.output.safeParse({ taskId, status: 'draft', resumable: false }).success).toBe(true)
  const workflow = baseline.operations.filter((item) => item.id.startsWith('files.organize.'))
  expect(workflow.find((x) => x.operation === init.id)?.localDefaults).toEqual({ baseDir: '.' })
  const resume = operation('organize.resume')
  expect(resume.input.parse({ taskId })).toEqual({ taskId })
  for (const action of ['apply', 'undo']) {
    const item = workflow.find((x) => x.operation === `organize.${action}`)
    expect(item?.localDefaults).toEqual({ resume: false })
    expect(operation(`organize.${action}`).rest.path).not.toBe(resume.rest.path)
  }
})
test('registry routes, tools and ids are unique and agree with OpenAPI', () => {
  const doc = openapi()
  const names = new Set<string>(),
    actions = new Set<string>(),
    effects = new Map<string, boolean>()
  for (const op of operations) {
    expect(names.has(op.id)).toBe(false)
    names.add(op.id)
    for (const id of op.skill) expect(baseline.operations.some((x) => x.id === id)).toBe(true)
    const method = op.rest.method.toLowerCase() as 'get' | 'post' | 'delete' | 'put'
    expect(doc.paths?.[`/api/v1${op.rest.path}`]?.[method]?.operationId).toBe(op.id)
    if ('tool' in op.mcp) {
      const { tool, action } = op.mcp
      const pair = `${tool}.${action}`
      expect(actions.has(pair)).toBe(false)
      actions.add(pair)
      expect(effects.get(tool) ?? op.effect === 'read').toBe(op.effect === 'read')
      effects.set(tool, op.effect === 'read')
    } else expect(op.mcp.restOnly.trim()).toBeTruthy()
  }
})

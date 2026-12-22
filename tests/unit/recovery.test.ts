import { readFileSync, readdirSync } from 'node:fs'
import { test, expect } from 'vitest'
import { operations } from '../../src/server/registry'
import { commitMode } from '../../src/server/registry/operation'
test('only the job gateway accesses the object namespace', () => {
  for (const file of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
    if (
      !/\.[jt]sx?$/.test(file) ||
      file.endsWith('.d.ts') ||
      file.replaceAll('\\', '/') === 'server/durable/job.ts'
    )
      continue
    expect(readFileSync(`src/${file}`, 'utf8'), file).not.toMatch(/\bJOBS\b/)
  }
})
test('write recovery policy belongs to the operation, defaulting to uncertain remote writes', () => {
  const sources = ['execute', 'recovery']
    .map((file) => readFileSync(`src/server/registry/${file}.ts`, 'utf8'))
    .join('')
  for (const op of operations) {
    expect(sources).not.toContain(op.id)
    if (op.effect === 'read') continue
    const mode = commitMode(op, {})
    expect(['remote', 'local', 'accepted']).toContain(mode)
    if (!op.commit) expect(mode).toBe('remote')
    if (op.onLostRace) expect(mode).toBe('local')
    if (op.id === 'transfer.create_upload')
      expect(commitMode(op, { directory: true })).toBe('remote')
  }
})

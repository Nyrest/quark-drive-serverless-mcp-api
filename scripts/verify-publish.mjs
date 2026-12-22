import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { bundled } from '../src/server/quark/bundled.server.ts'

const allow = 'src/server/quark/bundled.server.ts'
const ids = [bundled.clientId, bundled.signKey, bundled.deviceId]
const git = (...args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
const files = git('ls-files', '--cached', '--others', '--exclude-standard', '-z')
  .split('\0')
  .filter(Boolean)
const internal =
  /(?:^|[\s"'/(\\\x60])(?:\.[o]rchestrator\b|docs[/\\]|(?:AGENTS|CLAUDE|platform-research|live-gaps|architecture|contracts|decisions)\.md\b)/i
const vendor = /quarkcloud[d]rive|(?:quark-drive|hash-worker)\.cjs\b/i
// Normalized fingerprints catch renamed upstream scripts in a clean checkout.
const fingerprints = new Set([
  '893ab72680d89fddd58f35f54be8277fad7133657279c78aa1b00c4047a7e017',
  '12520f9f0de52efb9d12fdaaaaa314c5a0767eb798896e4f54952de6653caf4f',
  'a9d2fd99ad9c9750065eeea18290ec8eba3d329314594c7868d9865e3696c72e',
  '5890a5c5299233a0d310f5ea18af8832d01dee972c1b1b372358b710c0999576',
])
const secrets = [
  /\b(?:qdm_|gh[pousr]_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[\w-]{16,}/,
  /\bBearer\s+[\w.+/~=-]{20,}/i,
  /\beyJ[\w_-]{8,}\.[\w_-]{8,}\.[\w_-]{8,}/,
  /\b(?:access_token|refresh_token|api[_-]?key|client[_-]?secret|BETTER_AUTH_SECRET|QUARK_DRIVE_TOKEN|CLOUDFLARE_API_TOKEN|password|token)\b["']?\s*[:=]\s*["'][\w.+/~=-]{24,}["']/i,
  /\b(?:access_token|refresh_token|api[_-]?key|client[_-]?secret|BETTER_AUTH_SECRET|QUARK_DRIVE_TOKEN|CLOUDFLARE_API_TOKEN|token)\s*=\s*[\w+/~=-]{16,}/i,
  /[?&](?:Signature|X-Amz-Signature|access_token|refresh_token)=[\w%+/-]{16,}/i,
]
const machine =
  /(?:\b[a-z]:[/\\]+(?:users|repos|work|projects|dev|code|documents|windows|program files|scoop|temp)[/\\]+|(?:^|[\s"'(\x60])\/(?:home|Users|mnt\/[a-z]|root|private\/var)\/[\w.-]+)/i
const privateKey = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/
const email = /[\w.+-]{1,64}@(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi
function check(path, body) {
  const text = `${path}\n${body}`
  const problems = []
  if (
    internal.test(path) ||
    internal.test(
      path === '.gitignore'
        ? body.replace(/^(?:\.[o]rchestrator\/|\/[d]ocs\/|\/AGENTS\.md|\/CLAUDE\.md)\r?$/gm, '')
        : body,
    )
  )
    problems.push('internal material')
  if (
    vendor.test(path) ||
    fingerprints.has(
      createHash('sha256').update(body.replaceAll('\r\n', '\n').trim()).digest('hex'),
    ) ||
    /\.(?:zip|tgz|gz|rar|7z|tar)$/i.test(path) ||
    body.startsWith('PK\x03\x04') ||
    vendor.test(
      path === '.gitignore'
        ? body.replace(/^quarkcloud[d]rive-\*\.zip\r?$/gm, '')
        : ['tests/unit/package.test.ts', 'tests/fixtures/fake-quark/zip.ts'].includes(path)
          ? body.replace(/scripts\/quark-drive\.cjs/g, '')
          : body,
    ) ||
    (/signKey["']?\s*:\s*["'][^"']{32}["']/.test(body) && path !== allow) ||
    (body.length > 2000 &&
      /node:worker[_]threads/.test(body) &&
      /upload_pre|createHash\(["']sha1/.test(body))
  )
    problems.push('vendor package or code')
  if (path !== allow && ids.some((id) => text.includes(id))) problems.push('app identifier')
  if (
    secrets.some((pattern) => pattern.test(text)) ||
    /(^|\/)\.(env|dev\.vars)(?!\.example$)(\.|$)/.test(path)
  )
    problems.push('credential')
  if (privateKey.test(text)) problems.push('private key')
  const addresses = ['tests/unit/account.test.ts', 'tests/unit/package.test.ts'].includes(path)
    ? text.replace(/https:\/\/(?:user@pan\.|foo@)quark\.cn/g, '')
    : text
  if (
    [...addresses.matchAll(email)].some(
      ([value]) =>
        !/@(?:[\w.-]+\.)?example\.(?:com|org|net)$|@[\w.-]+\.(?:test|invalid|example)$/i.test(
          value,
        ),
    )
  )
    problems.push('email')
  if (machine.test(text)) problems.push('machine path')
  return problems
}
function report(path, findings) {
  if (findings.length) {
    console.error(
      'Publication blocked in %s (%s)',
      check('', path).length ? '[redacted path]' : path,
      findings.join(', '),
    )
    process.exitCode = 1
  }
}
for (const path of files) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat)
    report(path, stat.isFile() ? check(path, readFileSync(path, 'utf8')) : ['unsupported entry'])
}
// A clean working copy can still hide sensitive staged content.
for (const path of git('diff', '--name-only', '-z', '--no-renames').split('\0').filter(Boolean)) {
  if (files.includes(path)) report(path, check(path, git('show', `:${path}`)))
}
if (!process.exitCode) console.info('Publication scan passed for %d files.', files.length)


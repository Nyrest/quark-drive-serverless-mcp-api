import { AppError } from '../../shared/errors'
import { bounded } from '../quark/hosts'
import { execute, type OpContext, operations } from '../registry'

const routes = [...operations].sort((a, b) => a.rest.path.indexOf('{') - b.rest.path.indexOf('{'))
function pattern(path: string) {
  return new RegExp(`^/api/v1${path.replace(/\{(\w+)\}/g, '(?<$1>[^/]+)')}$`)
}
export function isRestRoute(path: string) {
  return routes.some((op) => pattern(op.rest.path).test(path))
}
export async function rest(req: Request, ctx: OpContext) {
  const url = new URL(req.url)
  for (const op of routes) {
    if (op.rest.method !== req.method) continue
    const match = pattern(op.rest.path).exec(url.pathname)
    if (!match) continue
    const fields: Record<string, unknown> = Object.create(null)
    for (const [k, v] of url.searchParams) {
      if (k in fields) throw new AppError('invalid_input')
      fields[k] = v
    }
    if (req.body && op.rest.stream !== 'input') {
      const bytes = await bounded(req, 4 * 1024 * 1024)
      if (bytes.length) {
        try {
          const data = JSON.parse(new TextDecoder().decode(bytes))
          if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error()
          Object.assign(fields, data)
        } catch {
          throw new AppError('invalid_input')
        }
      }
    }
    for (const [k, v] of Object.entries(match.groups ?? {})) {
      try {
        fields[k] = decodeURIComponent(v)
      } catch {
        throw new AppError('invalid_input')
      }
    }
    const result = await execute(op, { ...ctx, request: op.rest.stream ? req : undefined }, fields)
    if (op.rest.stream === 'output' && result.data instanceof Response)
      return conditionalContent(req, result.data)
    return Response.json(result)
  }
  throw new AppError('not_found')
}

// Evaluate after authorization and upstream validation. A matching validator
// cancels the upstream stream without reading a file into Worker memory.
export function conditionalContent(req: Request, response: Response) {
  const condition = req.headers.get('If-None-Match')
  if (!response.ok || !condition) return response
  const etag = response.headers.get('ETag')?.replace(/^W\//, '')
  if (condition !== '*' && (!etag || !condition.match(/"[^"]*"/g)?.includes(etag))) return response
  void response.body?.cancel().catch(() => {})
  const headers = new Headers()
  for (const key of ['ETag', 'Last-Modified', 'Cache-Control']) {
    const value = response.headers.get(key)
    if (value) headers.set(key, value)
  }
  return new Response(null, { status: 304, headers })
}

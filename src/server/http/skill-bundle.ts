import { published } from '../mcp/skills-data'
import { secure } from './security'

export function skillBundle(req: Request, id: string) {
  const response = secure(archiveResponse(req), id)
  if (response.ok || response.status === 304)
    response.headers.set('Cache-Control', 'public, max-age=300')
  return response
}
function archiveResponse(req: Request) {
  if (!['GET', 'HEAD'].includes(req.method))
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
  const { etag, zip } = published
  const headers = {
    ETag: etag,
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="quark-drive.zip"',
  }
  if (
    req.headers
      .get('If-None-Match')
      ?.split(',')
      .some((tag) => ['*', etag].includes(tag.trim().replace(/^W\//, '')))
  )
    return new Response(null, { status: 304, headers })
  return new Response(
    req.method === 'HEAD' ? null : Uint8Array.from(atob(zip), (ch) => ch.charCodeAt(0)),
    { headers },
  )
}

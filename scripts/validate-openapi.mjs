import { readFileSync } from 'node:fs'
import Ajv from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { runnerImport } from 'vite'

// The OpenAPI Initiative document schema is pinned at its $id for offline builds.
// It delegates embedded Schema Objects to the JSON Schema 2020-12 metaschema.
const ajv = new Ajv({ strict: false })
addFormats(ajv)
ajv.addFormat('media-range', /^[^\s/]+\/[^\s/;]+(?:;.*)?$/)
// Ajv resolves nested dynamic anchors against the enclosing document. Bind
// the one schema extension point explicitly to the 2020-12 metaschema.
const validate = ajv.compile(
  JSON.parse(readFileSync(new URL('./openapi-3.1.json', import.meta.url), 'utf8'), (_, value) =>
    value?.$dynamicRef === '#meta'
      ? { $ref: 'https://json-schema.org/draft/2020-12/schema' }
      : value,
  ),
)
const {
  module: { openapi },
} = await runnerImport('./src/server/http/openapi.ts')
for (const locale of ['en', 'zh']) {
  const doc = JSON.parse(JSON.stringify(openapi(locale)))
  if (!validate(doc)) throw Error(ajv.errorsText(validate.errors))
  function visit(value) {
    if (!value || typeof value !== 'object') return
    if (
      value.$ref &&
      !value.$ref
        .split('/')
        .slice(1)
        .reduce((v, k) => v?.[k], doc)
    )
      throw Error(`Unknown reference ${value.$ref}`)
    for (const child of Object.values(value)) visit(child)
  }
  visit(doc)
  console.info(`Validated OpenAPI 3.1 (${locale})`)
}

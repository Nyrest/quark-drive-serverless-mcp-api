import { DatabaseSync } from 'node:sqlite'
import { makeAuth } from '../src/server/auth/config'
export const auth = makeAuth(
  { DB: new DatabaseSync(':memory:'), BETTER_AUTH_SECRET: crypto.randomUUID() },
  'http://localhost:8787',
)

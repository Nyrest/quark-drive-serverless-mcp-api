import { resumeJob } from './jobs'
import { operations as guide } from '../domain/guide'
import { operations as account } from '../domain/account'
import { operations as files } from '../domain/files'
import { operations as rename } from '../domain/rename'
import { operations as organize } from '../domain/organize'
import { operations as album } from '../domain/album'
import { operations as share } from '../domain/share'
import { operations as transfer } from '../domain/transfer'
import { operations as assistant } from '../domain/assistant'
import type { OperationDef } from './operation'
export const operations: OperationDef[] = [
  ...guide,
  ...account,
  ...files,
  ...rename,
  ...organize,
  ...album,
  ...share,
  ...transfer,
  ...assistant,
  resumeJob,
]
export {
  defineOperation,
  type OperationDef,
  type OpContext,
  type OpResult,
  type ToolName,
} from './operation'
export { execute } from './execute'

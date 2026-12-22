import { jobs as account } from '../domain/account/jobs'
import { jobs as files } from '../domain/files/jobs'
import { jobs as rename } from '../domain/rename/jobs'
import { jobs as organize } from '../domain/organize/jobs'
import { jobs as album } from '../domain/album/jobs'
import { jobs as share } from '../domain/share/jobs'
import { jobs as transfer } from '../domain/transfer/jobs'
import { jobs as assistant } from '../domain/assistant/jobs'
export const handlers = [
  ...account,
  ...files,
  ...rename,
  ...organize,
  ...album,
  ...share,
  ...transfer,
  ...assistant,
]

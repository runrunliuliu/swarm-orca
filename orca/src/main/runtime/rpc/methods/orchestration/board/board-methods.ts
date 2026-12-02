import { BOARD_LIST_METHOD } from './board-list-method'
import { BOARD_READ_METHOD } from './board-read-method'
import { BOARD_POST_METHOD } from './board-post-method'
import { BOARD_INSPECT_METHOD } from './board-inspect-method'
import { BOARD_EXPORT_METHOD } from './board-export-method'
import { BOARD_OWNER_RPC_METHODS } from './board-owner-methods'

/**
 * The Run-scoped Native Board RPC surface (issue #137 / D2), `orchestration.board.v1`.
 *
 * Five durable mutations and two read-only owner/observer methods. The split is a contract, not a
 * convenience: only the five allocate a sequence and complete a mutation receipt (§5.6), and only
 * `boardList`/`boardRead` store a *descriptor* receipt instead of a response (§5.3).
 */
export const ORCHESTRATION_BOARD_METHODS = [
  BOARD_POST_METHOD,
  BOARD_LIST_METHOD,
  BOARD_READ_METHOD,
  BOARD_INSPECT_METHOD,
  BOARD_EXPORT_METHOD,
  ...BOARD_OWNER_RPC_METHODS
]

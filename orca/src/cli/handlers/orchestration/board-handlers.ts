import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import type { CommandHandler } from '../../dispatch'
import { printResult } from '../../format'
import {
  getOptionalNonNegativeIntegerFlag,
  getOptionalPositiveIntegerFlag,
  getOptionalStringFlag,
  getRepeatedStringFlag,
  getRequiredStringFlag
} from '../../flags'
import { RuntimeClientError } from '../../runtime-client'
import { BOARD_CONFIG_QUOTAS } from '../../../shared/orchestration-board-quotas'
import { callOrchestrationMutation } from './mutation-request'
import { resolveCoordinatorTerminalHandle } from './terminal-identity'

/**
 * Native Board CLI verbs (issue #138 / D3).
 *
 * Three rules are shared by every verb here and are why this file has helpers rather than seven
 * independent bodies:
 *   * an old runtime is refused by capability, not silently degraded — `board_capability_missing`
 *     replaces `method_not_found` and no verb falls back to a shared file or mailbox;
 *   * the caller is never fabricated — member/owner verbs resolve a live caller the same way every
 *     other orchestration verb does, and the observer verbs pass only an explicitly declared `--from`
 *     so a control-plane caller can present no member evidence at all;
 *   * a member read is an audited write — `board-list`/`board-read` are durable mutations with an
 *     auto-minted request id, so a transport retry replays the page instead of recording a second read.
 */

/**
 * The `--body-file` pre-read bound: the same frozen constant the server enforces, so the CLI cannot
 * become a second, drifting copy of the number. It only avoids buffering a file the server would
 * refuse anyway; the server still owns the refusal for every other bound.
 */
const BOARD_BODY_MAX_BYTES = BOARD_CONFIG_QUOTAS.bodyMaxBytes

type BoardPostReceipt = {
  post: {
    postId: string
    seq: number
    title: string
    tags: string[]
    bodyBytes: number
    createdAt: string
  }
  revision: number
  postCount: number
}

type BoardAccessRef = { accessId: string; accessSeq: number; operation: 'list' | 'read' }

type BoardPostMetadata = {
  postId: string
  seq: number
  authorDispatchId: string
  authorTerminalId: string
  title: string
  tags: string[]
  bodyBytes: number
  createdAt: string
}

type BoardPostDetail = BoardPostMetadata & { body: string }

type BoardListReceipt = {
  page: { posts: BoardPostMetadata[]; nextSince: number; hasMore: boolean; highWater: number }
  revision: number
  access: BoardAccessRef
}

type BoardReadReceipt = { post: BoardPostDetail; revision: number; access: BoardAccessRef }

type BoardCounts = {
  postCount: number
  bodyBytesTotal: number
  accessCount: number
  accessBytesTotal: number
  revision: number
  closedAt: string | null
}

type BoardInspectReceipt = {
  counts: BoardCounts
  page: { posts: BoardPostMetadata[]; nextSince: number; hasMore: boolean; highWater: number }
  post?: BoardPostDetail
  accesses?: { accesses: unknown[]; nextCursor: number; hasMore: boolean }
}

type BoardExportReceipt = {
  snapshot: { ref: string; postHighWater: number; accessHighWater: number; closedAt: string | null }
  kind: 'posts' | 'accesses'
  posts: BoardPostDetail[]
  accesses: unknown[]
  nextCursor: number
  hasMore: boolean
  counts: BoardCounts
  snapshotCounts: { posts: number; accesses: number; revocations: number }
}

type BoardCloseReceipt = { closedAt: string; revision: number; changed: boolean }

type BoardRevokeReceipt = {
  revocation: { runId: string; dispatchId: string; revokedAt: string; reason: string }
  revision: number
  changed: boolean
}

/**
 * Translate the one version-gap answer an old runtime can give.
 *
 * `method_not_found` is indistinguishable from "this Run has no Board" at the RPC layer (both would
 * read as a bug), so the CLI names the capability and stops. It deliberately does not retry, lower the
 * request to an older method, or look for the content anywhere else.
 */
async function withBoardCapability<TResult>(call: () => Promise<TResult>): Promise<TResult> {
  try {
    return await call()
  } catch (error) {
    if (
      error instanceof RuntimeClientError &&
      (error.code === 'method_not_found' || error.code === 'method_not_supported')
    ) {
      throw new RuntimeClientError(
        'board_capability_missing',
        'This Orca runtime does not advertise orchestration.board.v1, so it has no Native Board. No effects were applied. Update the runtime on that host, or run this command against a host that reports the capability; there is no shared-file or mailbox fallback.'
      )
    }
    throw error
  }
}

/** Member and owner verbs: a live caller proof, resolved exactly like every other orchestration verb. */
async function boardCaller(
  flags: Map<string, string | boolean>,
  cwd: string,
  client: Parameters<CommandHandler>[0]['client']
): Promise<string | undefined> {
  return await resolveCoordinatorTerminalHandle(flags, cwd, client)
}

/**
 * Observer verbs: only an explicitly declared `--from` is sent.
 *
 * Resolving an implicit terminal here would fabricate a caller for the control plane, which the
 * design forbids; leaving it out lets the server use the request's own compatibility evidence when
 * there is any, and otherwise resolve the caller as the observer (§5.4).
 */
function observerCaller(flags: Map<string, string | boolean>): string | undefined {
  return getOptionalStringFlag(flags, 'from')
}

/**
 * `--body-file`, read here and sent as the body.
 *
 * The path belongs to the machine the CLI runs on, while the runtime may be paired/remote, so passing
 * `bodyFile` through would read a path that does not exist there. The size check keeps a large file
 * from being buffered before the server can refuse it; it uses the Run's frozen bound, and the server
 * still owns the refusal.
 */
function readBodyFile(path: string): string {
  const absolute = resolve(path)
  let size: number
  try {
    size = statSync(absolute).size
  } catch {
    throw new RuntimeClientError('invalid_argument', `Cannot read --body-file ${path}.`, { path })
  }
  if (size > BOARD_BODY_MAX_BYTES) {
    throw new RuntimeClientError(
      'board_quota_exceeded',
      `--body-file ${path} is ${size} bytes; a Board post body is at most ${BOARD_BODY_MAX_BYTES} bytes. Nothing was posted.`,
      { bound: 'bodyMaxBytes', limit: BOARD_BODY_MAX_BYTES, requested: size }
    )
  }
  try {
    return readFileSync(absolute, 'utf8')
  } catch {
    throw new RuntimeClientError('invalid_argument', `Cannot read --body-file ${path}.`, { path })
  }
}

function boardBody(flags: Map<string, string | boolean>): string {
  const body = getOptionalStringFlag(flags, 'body')
  const bodyFile = getOptionalStringFlag(flags, 'body-file')
  if ((body === undefined) === (bodyFile === undefined)) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Provide exactly one of --body or --body-file (not both, not neither).'
    )
  }
  return body ?? readBodyFile(bodyFile!)
}

function formatBoardCounts(counts: BoardCounts): string {
  const state = counts.closedAt ? `closed ${counts.closedAt}` : 'open'
  return `revision ${counts.revision}; posts ${counts.postCount} (${counts.bodyBytesTotal} B); accesses ${counts.accessCount} (${counts.accessBytesTotal} B); ${state}`
}

function formatPostRow(post: BoardPostMetadata): string {
  const tags = post.tags.length === 0 ? '' : ` [${post.tags.join(', ')}]`
  return `${post.seq}. ${post.postId}${tags} ${post.bodyBytes} B by ${post.authorDispatchId}\n   ${post.title}`
}

function formatPostDetail(post: BoardPostDetail): string {
  return (
    `${post.postId} seq=${post.seq} ${post.title}${post.tags.length === 0 ? '' : ` [${post.tags.join(', ')}]`}\n` +
    `by ${post.authorDispatchId} (terminal ${post.authorTerminalId}) at ${post.createdAt}\n\n${post.body}`
  )
}

export const ORCHESTRATION_BOARD_HANDLERS: Record<string, CommandHandler> = {
  'orchestration board-post': async ({ flags, client, cwd, json }) => {
    // Local arguments first: a missing/duplicated body source is a caller mistake and must not cost an
    // identity probe against the runtime before it is reported.
    const run = getRequiredStringFlag(flags, 'run')
    const title = getRequiredStringFlag(flags, 'title')
    const body = boardBody(flags)
    const tags = getRepeatedStringFlag(flags, 'tag')
    const from = await boardCaller(flags, cwd, client)
    const result = await withBoardCapability(() =>
      callOrchestrationMutation<BoardPostReceipt>(client, flags, 'orchestration.boardPost', {
        run,
        from,
        title,
        body,
        ...(tags.length === 0 ? {} : { tag: tags })
      })
    )
    printResult(
      result,
      json,
      (r) =>
        `Posted ${r.post.postId} seq=${r.post.seq} (${r.post.bodyBytes} B); ` +
        `revision ${r.revision}, ${r.postCount} post(s).`
    )
  },

  'orchestration board-list': async ({ flags, client, cwd, json }) => {
    const from = await boardCaller(flags, cwd, client)
    const result = await withBoardCapability(() =>
      callOrchestrationMutation<BoardListReceipt>(client, flags, 'orchestration.boardList', {
        run: getRequiredStringFlag(flags, 'run'),
        from,
        ...boardPageFlags(flags, 'since')
      })
    )
    printResult(result, json, (r) => {
      const rows =
        r.page.posts.length === 0 ? 'No posts.' : r.page.posts.map(formatPostRow).join('\n')
      const more = r.page.hasMore ? `\nMore: --since ${r.page.nextSince}` : ''
      return (
        `${rows}${more}\n` +
        `revision ${r.revision}; access ${r.access.accessId} #${r.access.accessSeq}; ` +
        `high-water ${r.page.highWater}`
      )
    })
  },

  'orchestration board-read': async ({ flags, client, cwd, json }) => {
    const from = await boardCaller(flags, cwd, client)
    const result = await withBoardCapability(() =>
      callOrchestrationMutation<BoardReadReceipt>(client, flags, 'orchestration.boardRead', {
        run: getRequiredStringFlag(flags, 'run'),
        post: getRequiredStringFlag(flags, 'post'),
        from
      })
    )
    printResult(
      result,
      json,
      (r) =>
        `${formatPostDetail(r.post)}\n\n` +
        `revision ${r.revision}; access ${r.access.accessId} #${r.access.accessSeq}`
    )
  },

  'orchestration board-inspect': async ({ flags, client, json }) => {
    const result = await withBoardCapability(() =>
      client.call<BoardInspectReceipt>('orchestration.boardInspect', {
        run: getRequiredStringFlag(flags, 'run'),
        from: observerCaller(flags),
        ...boardPageFlags(flags, 'cursor'),
        ...optionalString('post', flags),
        ...optionalNonNegativeInteger('access-cursor', flags, 'accessCursor'),
        ...optionalPositiveInteger('access-limit', flags, 'accessLimit')
      })
    )
    printResult(result, json, (r) => {
      const rows =
        r.page.posts.length === 0 ? 'No posts.' : r.page.posts.map(formatPostRow).join('\n')
      const more = r.page.hasMore ? `\nMore: --cursor ${r.page.nextSince}` : ''
      const accessNote = r.accesses
        ? `\naccesses: ${r.accesses.accesses.length} row(s)${r.accesses.hasMore ? `, more: --access-cursor ${r.accesses.nextCursor}` : ''}`
        : ''
      const detail = r.post ? `\n\n${formatPostDetail(r.post)}` : ''
      return `${formatBoardCounts(r.counts)}\n${rows}${more}${accessNote}${detail}`
    })
  },

  'orchestration board-export': async ({ flags, client, json }) => {
    const kind = getRequiredStringFlag(flags, 'kind')
    if (kind !== 'posts' && kind !== 'accesses') {
      throw new RuntimeClientError('invalid_argument', '--kind must be posts or accesses.')
    }
    const result = await withBoardCapability(() =>
      client.call<BoardExportReceipt>('orchestration.boardExport', {
        run: getRequiredStringFlag(flags, 'run'),
        kind,
        from: observerCaller(flags),
        ...optionalString('snapshot', flags),
        ...optionalNonNegativeInteger('cursor', flags),
        ...optionalPositiveInteger('limit', flags),
        ...optionalString('tag', flags),
        ...optionalString('author', flags)
      })
    )
    printResult(result, json, (r) => {
      const rows =
        r.kind === 'posts'
          ? r.posts.length === 0
            ? 'No posts in this snapshot.'
            : r.posts.map(formatPostRow).join('\n')
          : `${r.accesses.length} access row(s)`
      const more = r.hasMore ? `\nMore: --snapshot ${r.snapshot.ref} --cursor ${r.nextCursor}` : ''
      return (
        `snapshot ${r.snapshot.ref} (post high-water ${r.snapshot.postHighWater}, ` +
        `access high-water ${r.snapshot.accessHighWater})\n` +
        `${formatBoardCounts(r.counts)}\n` +
        `snapshot: posts ${r.snapshotCounts.posts}, accesses ${r.snapshotCounts.accesses}, ` +
        `revocations ${r.snapshotCounts.revocations}\n` +
        `${rows}${more}\n` +
        'A live export is interim; only an export after cutoff and quiescence is final.'
      )
    })
  },

  'orchestration board-close': async ({ flags, client, cwd, json }) => {
    const from = await boardCaller(flags, cwd, client)
    const result = await withBoardCapability(() =>
      callOrchestrationMutation<BoardCloseReceipt>(client, flags, 'orchestration.boardClose', {
        run: getRequiredStringFlag(flags, 'run'),
        from
      })
    )
    printResult(
      result,
      json,
      (r) =>
        r.changed
          ? `Board closed at ${r.closedAt}; revision ${r.revision}.`
          : `Board was already closed at ${r.closedAt}; revision ${r.revision} unchanged.`
    )
  },

  'orchestration board-revoke-member': async ({ flags, client, cwd, json }) => {
    const from = await boardCaller(flags, cwd, client)
    const result = await withBoardCapability(() =>
      callOrchestrationMutation<BoardRevokeReceipt>(
        client,
        flags,
        'orchestration.boardRevokeMember',
        {
          run: getRequiredStringFlag(flags, 'run'),
          dispatch: getRequiredStringFlag(flags, 'dispatch'),
          reason: getRequiredStringFlag(flags, 'reason'),
          from
        }
      )
    )
    printResult(
      result,
      json,
      (r) =>
        r.changed
          ? `Revoked ${r.revocation.dispatchId} from the Board of Run ${r.revocation.runId} at ${r.revocation.revokedAt}; revision ${r.revision}.\nThis fences later access only; it stops no process and retracts no response already served.`
          : `Dispatch ${r.revocation.dispatchId} was already revoked at ${r.revocation.revokedAt}; revision ${r.revision} unchanged.`
    )
  }
}

/**
 * The cursor flag differs by verb on purpose: a Worker list pages `--since`, observer inspection
 * pages `--cursor`, and both are the same per-Run `seq`. Renaming one here would make the CLI accept a
 * flag the RPC does not read, so the verb names its own parameter.
 */
function boardPageFlags(
  flags: Map<string, string | boolean>,
  cursorFlag: 'since' | 'cursor'
) {
  return {
    ...optionalNonNegativeInteger(cursorFlag, flags),
    ...optionalPositiveInteger('limit', flags),
    ...optionalString('tag', flags),
    ...optionalString('author', flags)
  }
}

function optionalString(
  flag: string,
  flags: Map<string, string | boolean>,
  param = flag
): Record<string, string> {
  const value = getOptionalStringFlag(flags, flag)
  return value === undefined ? {} : { [param]: value }
}

function optionalNonNegativeInteger(
  flag: string,
  flags: Map<string, string | boolean>,
  param = flag
): Record<string, number> {
  const value = getOptionalNonNegativeIntegerFlag(flags, flag)
  return value === undefined ? {} : { [param]: value }
}

function optionalPositiveInteger(
  flag: string,
  flags: Map<string, string | boolean>,
  param = flag
): Record<string, number> {
  const value = getOptionalPositiveIntegerFlag(flags, flag)
  return value === undefined ? {} : { [param]: value }
}

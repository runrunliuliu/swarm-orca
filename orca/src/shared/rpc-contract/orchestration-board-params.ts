import { z } from 'zod'
import { requiredString } from './rpc-param-primitives'

/**
 * The Run-scoped Native Board wire contract (issue #137 / D2). One schema per method, named after it.
 *
 * Shape only. Every *bound* (title bytes, body bytes, tag bytes/count, page size, quota) belongs to the
 * Run's frozen Board configuration and is enforced by the store, which is the single authority for the
 * refusal codes §5.6 freezes. Duplicating a bound here would turn `board_quota_exceeded` into a bare
 * `invalid_argument` and let the two copies drift, so the schemas below type the fields and stop.
 *
 * `from` is optional because a session caller is resolved at the dispatch entry
 * (`rpc/orchestration-session-caller.ts`); when it is present the handler still requires that it equals
 * the attested terminal handle (`requireStrictTerminalCaller`). A `--from` handle is never proof.
 */

/** `--run <id>`: the Run whose Board is addressed. Required: a Board is Run-scoped (§5.1). */
const runParam = requiredString('Missing --run: the Run whose Board this is')

/** The declared caller, checked against the live PTY proof when supplied. */
const fromParam = z.string().min(1).optional()

/** A page cursor: a Board `seq`. Zero is the start of the Run. */
const cursorParam = z.number().int().min(0).optional()

/** A page size. The store clamps it to the Run's `listMaxLimit`; a non-positive value is a caller bug. */
const limitParam = z.number().int().min(1).optional()

/** Metadata filters shared by the Worker list page and export pages. */
const tagParam = z.string().min(1).optional()
const authorParam = z.string().min(1).optional()

/**
 * `boardPost`.
 *
 * Exactly one of `body` / `bodyFile`, refused by the schema rather than by the store: two bodies have no
 * defined precedence, and silently preferring one would let a caller believe it posted text it did not.
 * `bodyFile` is read on the runtime host, bounded by the Run's `bodyMaxBytes`, so a 4 GiB file cannot be
 * buffered to discover it is too large.
 */
export const BoardPostParams = z
  .object({
    run: runParam,
    from: fromParam,
    title: requiredString('Missing --title'),
    body: z.string().optional(),
    bodyFile: z.string().min(1).optional(),
    // A hard wire bound (M0 §4.1 freezes `maxTags: 8`); the Run's configuration stays authoritative for
    // the refusal a caller sees below that.
    tag: z.array(z.string()).max(8).optional()
  })
  .refine((value) => (value.body === undefined) !== (value.bodyFile === undefined), {
    message: 'Provide exactly one of --body or --body-file (not both, not neither)',
    path: ['body']
  })

/** `boardList`: metadata only. The audit row this call appends is the RPC layer's job. */
export const BoardListParams = z.object({
  run: runParam,
  from: fromParam,
  since: cursorParam,
  limit: limitParam,
  tag: tagParam,
  author: authorParam
})

/** `boardRead`: one full post, plus the audit row for reading it. */
export const BoardReadParams = z.object({
  run: runParam,
  from: fromParam,
  post: requiredString('Missing --post')
})

/**
 * `boardInspect`: the Run owner / observer view. Read-only by contract (§5.4): no access row is created,
 * so a UI that polls it cannot manufacture Worker reads or consume the mutation ledger.
 */
export const BoardInspectParams = z.object({
  run: runParam,
  from: fromParam,
  /** The metadata page cursor/limit (`seq > cursor`), same rules as `boardList`. */
  cursor: cursorParam,
  limit: limitParam,
  /** Include one full post beside the metadata page. */
  post: z.string().min(1).optional(),
  /** Page the Worker access descriptors (the audit trail), starting after this access seq. */
  accessCursor: cursorParam,
  accessLimit: limitParam,
  tag: tagParam,
  author: authorParam
})

/**
 * `boardExport`: snapshot-bound pages of posts or accesses (§5.5). The first page mints the snapshot
 * reference; every later page must present it, or the store refuses `board_snapshot_stale`.
 */
export const BoardExportParams = z.object({
  run: runParam,
  from: fromParam,
  kind: z.enum(['posts', 'accesses']),
  snapshot: z.string().min(1).optional(),
  cursor: cursorParam,
  limit: limitParam,
  tag: tagParam,
  author: authorParam
})

/** `boardClose`: Run owner only, one-way, idempotent. */
export const BoardCloseParams = z.object({
  run: runParam,
  from: fromParam
})

/** `boardRevokeMember`: Run owner only, append-only and idempotent (§5.2, option A). */
export const BoardRevokeMemberParams = z.object({
  run: runParam,
  from: fromParam,
  dispatch: requiredString('Missing --dispatch: the Dispatch whose membership is revoked'),
  reason: requiredString('Missing --reason: why the membership is revoked')
})

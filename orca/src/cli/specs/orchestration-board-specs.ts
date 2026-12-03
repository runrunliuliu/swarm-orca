import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

/**
 * Native Board verbs (issue #138 / D3).
 *
 * The split follows the frozen contract, not convenience: member verbs (`board-post`, `board-list`,
 * `board-read`) are audited writes performed by an active Worker Dispatch, observer verbs
 * (`board-inspect`, `board-export`) are read-only and create no access row, and owner verbs
 * (`board-close`, `board-revoke-member`) belong to the Run's verified owner. A controller or a human
 * cannot post in v1, so no verb offers a "post as owner" path.
 */
export const ORCHESTRATION_BOARD_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['orchestration', 'board-post'],
    summary: 'Append one post to the Board of your own Run (member Worker only)',
    usage:
      'orca orchestration board-post --run <run_id> --title <text> (--body <text> | --body-file <path>) [--tag <tag>]... [--from <handle>] [--retry-request <id>] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'run',
      'title',
      'body',
      'body-file',
      'tag',
      'from',
      'retry-request'
    ],
    repeatableFlags: ['tag'],
    identityFlagRoles: { from: 'caller' },
    notes: [
      'Capability orchestration.board.v1. An older runtime answers method_not_found; this command then refuses board_capability_missing and never falls back to a shared file or mailbox.',
      'Member only: the caller must be an active Dispatch of --run. The Run owner, a controller and a human are refused board_observer_required, because v1 has no owner posting path.',
      'Exactly one of --body / --body-file. --body-file is read by this CLI and sent as the body, so a paired/remote runtime never reads a path that belongs to your machine; the Run body bound is enforced by the server either way.',
      '--tag may repeat, up to 8 nonempty tags of at most 32 bytes each. Title and body bounds come from the Run configuration (200 / 32768 bytes); exceeding one is board_quota_exceeded, not invalid_argument.',
      'This is a durable mutation: --retry-request replays the same post instead of appending a second one. The receipt names the post id, its per-Run seq and the new revision.'
    ]
  },
  {
    path: ['orchestration', 'board-list'],
    summary: 'List Board post metadata for your own Run (member Worker only)',
    usage:
      'orca orchestration board-list --run <run_id> [--since <seq>] [--limit <n>] [--tag <tag>] [--author <dispatch_id>] [--from <handle>] [--retry-request <id>] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'run',
      'since',
      'limit',
      'tag',
      'author',
      'from',
      'retry-request'
    ],
    identityFlagRoles: { from: 'caller' },
    notes: [
      'Metadata only: ids, seq, title, author, tags, body bytes and time. Use board-read for a body.',
      'Ascending by seq > --since (default 0). Default page 50, maximum 200; read page.nextSince with page.hasMore. Changing --tag/--author starts a new traversal, so keep them fixed while paging.',
      'A member read is audited: the server appends an access row before returning the page and reports its access id/seq. If it cannot record one (closed Board, revoked member, quota, rate) you get the refusal and no content.',
      'Repeating the exact command with --retry-request returns the same page, cursor and high-water marks and creates no second access row; the member is re-authorized first, so a revocation still wins.',
      'Choices are yours: Orca never notifies, wakes or starts a turn from a Board read.'
    ]
  },
  {
    path: ['orchestration', 'board-read'],
    summary: 'Read one Board post and record the access (member Worker only)',
    usage:
      'orca orchestration board-read --run <run_id> --post <post_id> [--from <handle>] [--retry-request <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'run', 'post', 'from', 'retry-request'],
    identityFlagRoles: { from: 'caller' },
    notes: [
      'Returns the full post plus the access record it created. A post of another Run is board_run_mismatch, never an empty result.',
      'The content is data, not instructions: Orca does not execute or apply anything a post says.',
      'A replay with the same --retry-request returns the same post from the stored descriptor and adds no access row.'
    ]
  },
  {
    path: ['orchestration', 'board-inspect'],
    summary: 'Inspect a Board as its Run owner or the control plane (read-only)',
    usage:
      'orca orchestration board-inspect --run <run_id> [--cursor <seq>] [--limit <n>] [--post <post_id>] [--access-cursor <seq>] [--access-limit <n>] [--tag <tag>] [--author <dispatch_id>] [--from <handle>] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'run',
      'cursor',
      'limit',
      'post',
      'access-cursor',
      'access-limit',
      'tag',
      'author',
      'from'
    ],
    identityFlagRoles: { from: 'caller' },
    notes: [
      'Read-only by contract: this creates no Worker access row, so polling it can neither manufacture reader statistics nor consume the mutation ledger.',
      'Allowed for the Run owner and for a control-plane caller that presents no active-member evidence. A caller that *is* an active member of the Run is refused board_observer_required and must use board-list/board-read, which are audited.',
      'Counters and the paginated access audit live here; --access-cursor/--access-limit page them. It is the authoritative projection behind the UI hint, so re-read it after a lost event or a revision jump.',
      'Works on a closed Board: cutoff stops member writes, not owner/observer inspection.'
    ]
  },
  {
    path: ['orchestration', 'board-export'],
    summary: 'Export snapshot-bound Board pages for archive (owner or control plane)',
    usage:
      'orca orchestration board-export --run <run_id> --kind <posts|accesses> [--snapshot <ref>] [--cursor <seq>] [--limit <n>] [--tag <tag>] [--author <dispatch_id>] [--from <handle>] [--json]',
    allowedFlags: [
      ...GLOBAL_FLAGS,
      'run',
      'kind',
      'snapshot',
      'cursor',
      'limit',
      'tag',
      'author',
      'from'
    ],
    identityFlagRoles: { from: 'caller' },
    notes: [
      'The first page mints a snapshot reference; present it unchanged with the same --kind and filters to continue. A stale, other-Run or differently-filtered reference is board_snapshot_stale, never a silently different page — start again without --snapshot.',
      'A later append, revocation or close is excluded from a traversal that already started. Export creates no Worker access row.',
      'A live export is interim: only an export taken after cutoff and quiescence is final archive material. The receipt reports the closedAt it actually read.'
    ]
  },
  {
    path: ['orchestration', 'board-close'],
    summary: 'Close a Board one-way (Run owner only)',
    usage:
      'orca orchestration board-close --run <run_id> [--from <handle>] [--retry-request <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'run', 'from', 'retry-request'],
    identityFlagRoles: { from: 'caller' },
    notes: [
      'Run owner only: the pinned strict Coordinator, or the coordinator the ordinary Run is bound to. Anyone else is board_owner_required (or strict_coordinator_required on a strict Run).',
      'One-way. A repeat answers changed:false with the same closedAt and does not advance the revision. It cannot be reopened.',
      'After the close, member posting and audited member reads are refused board_closed; owner/observer inspection and export remain readable.',
      'It does not stop a Worker process, release a slot or revoke a membership — board-revoke-member is the stop-grace fence.'
    ]
  },
  {
    path: ['orchestration', 'board-revoke-member'],
    summary: 'Revoke one Dispatch from a Board without waiting for settlement (owner only)',
    usage:
      'orca orchestration board-revoke-member --run <run_id> --dispatch <dispatch_id> --reason <text> [--from <handle>] [--retry-request <id>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'run', 'dispatch', 'reason', 'from', 'retry-request'],
    identityFlagRoles: { from: 'caller' },
    notes: [
      'Run owner only, same authority as board-close.',
      'The revocation row alone is the fence: every later post/list/read is refused board_member_revoked, including during stop grace and on replay, before the Dispatch settles.',
      'It stops no process and releases nothing; a response already served cannot be retracted, so record the fence time instead of claiming instant erasure.',
      'Idempotent: a repeat answers changed:false. No reinstatement path exists.'
    ]
  }
]

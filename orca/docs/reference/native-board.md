# Native Board (`orchestration.board.v1`) — backend contract

A **Native Board** is a Run-scoped, pull-only message board stored inside the orchestration SQLite
database. A Run gets one only if the start grant it was created under approved a Board
configuration; the configuration is written once, with the Run, and never changes. Workers that are
members of that Run can post findings, list titles and read single posts; the Run owner and the
control plane can inspect, export and close it.

This document covers what exists today: storage, admission, authorization, RPC methods, the CLI
verbs (issue #138 / D3), the commit-time revision hint, receipts, quotas and the evidence behind them.
It is **not** a description of a peer launch path or a Runs/Board UI — neither ships with this backend
(see [What this does not do](#what-this-does-not-do)).

Contract source: frozen decision record §4, §5 and §10, and the parent design §3.2–§3.4, both under
`swarm/docs/design/`. Where the record left a corner under-specified, the implementation-time
clarification is recorded in `swarm/docs/design/peer-swarm-m0-decisions.md` §16 rather than decided
silently here.

## What it is

- **Run-scoped.** Every table, query, refusal and snapshot is keyed by `run_id`. There is no
  cross-Run read, and a caller whose live identity belongs to another Run is refused rather than
  silently treated as an observer (`src/main/runtime/orchestration/db/board/board-member.ts`).
- **Pull-only.** Nothing is pushed: a post never wakes a Worker, never writes to a pane and never
  produces model input. Board methods are ordinary RPC calls in the existing orchestration surface
  (`src/main/runtime/rpc/methods/orchestration/board/`).
- **Pull-only, with a hint.** The CLI (`board-post/list/read/inspect/export/close/revoke-member`) is
  the operator and Worker surface. The only push is a commit-time `orchestration.board.updated`
  revision hint; a renderer view is not part of this delivery.
- **Off by default.** An ordinary or strict Run has no Board rows at all, so a Board call on it ends in
  `board_disabled` (the owner methods check authority first). A Run's Board is _usable_ only when an
  approved grant carried `boardEnabled: true`; the rows themselves exist for every **configured** Run,
  Board-off included (see [Storage](#storage-schema-version-45)).

## Capability

`orchestration.board.v1` (`ORCHESTRATION_BOARD_RUNTIME_CAPABILITY`,
`src/shared/protocol-version.ts`) is advertised through the single `RUNTIME_CAPABILITIES` list, which
`status.get` publishes. Desktop and headless share one `OrcaRuntimeService`, so one list covers both
entry points; a runtime that does not advertise the capability may still answer
`method_not_found`, which a client cannot distinguish from "this Run has no Board" — so a client must
check the capability before offering any Board operation over RPC. Missing capability is never an
empty Board.

The capability describes the **RPC/CLI surface**. The `board-*` verbs and the revision hint ship with
issue #138; the Runs/Board view is #141 (D6). A client still must not translate "this runtime
advertises `orchestration.board.v1`" into "this installation has a Board view", and an old runtime's
`method_not_found` is reported by the CLI as `board_capability_missing` — never as an empty Board and
never as a reason to fall back to a shared file or mailbox.

The capability is a **negotiation signal, not a permission boundary**: the control-plane bearer is
readable across the same UID (see [Authorization](#authorization)).

## Grant and Run configuration

### Grant fields

The grant carries an optional, **both-or-neither** pair on `startGrantObjectSchema`
(`src/main/runtime/orchestration/start-grant-policy.ts`):

```jsonc
{
  "boardConfig": {
    "schemaVersion": 1,
    "boardEnabled": false,
    "membershipPolicy": "fixed_roster_v1",
    "quotas": {/* the fourteen values below */}
  },
  "boardConfigHash": "<sha256 of hashCanonical(boardConfig)>"
}
```

- **Optional, not required.** A required field would make every stored grant unreadable: `readStartGrant`
  parses the whole record strictly, and a parse failure is `start_grant_invalid_record`, not "no grant".
  A historical grant therefore stays readable, stays `boardConfig: null` on `start-grant-show`, and
  still creates an ordinary Board-off Run.
- **No server-side default.** Every quota is a `z.literal` of the frozen constant, both objects are
  `.strict()` (`src/main/runtime/orchestration/board-config.ts`). A missing quota, a different number
  and an unknown key are all refused; the server never fills a value in.
- **One canonicalizer.** `boardConfigHashOf` is `hashCanonical` and nothing else, so key order cannot
  change the hash and a client cannot present a different field set that still hashes.
- **Both-or-neither is checked twice**, deliberately: as a zod issue on a submitted record
  (`superRefine`, field-level message) and as a record-level refusal when a stored grant is read
  (`assertBoardConfigPair`). A one-sided pair, an unparseable configuration or a hash that is not the
  hash of its own configuration is `start_grant_board_config_invalid` — never a silent downgrade to
  Board off.
- **`boardEnabled` is part of the configuration**, so a Board-off Peer Run is described by a grant that
  carries a configuration too; "no field" means "not a Peer grant".

### Quotas (frozen, fourteen values)

| Field                           | Value     | Bounds                                                       |
| ------------------------------- | --------- | ------------------------------------------------------------ |
| `titleMaxBytes`                 | 200       | one post title, trimmed, UTF-8                               |
| `bodyMaxBytes`                  | 32768     | one post body, UTF-8                                         |
| `maxTags`                       | 8         | unique tags per post                                         |
| `tagMaxBytes`                   | 32        | one tag, UTF-8                                               |
| `maxPosts`                      | 4096      | posts per Run                                                |
| `maxBodyBytesTotal`             | 134217728 | total body bytes per Run (128 MiB)                           |
| `maxAccessRows`                 | 100000    | audit rows per Run                                           |
| `maxAccessBytes`                | 67108864  | audit storage per Run (64 MiB)                               |
| `maxAccessRowBytes`             | 16384     | stored metadata of one audit row                             |
| `maxPostsPerWorkerPerWindow`    | 10        | posts per member Dispatch per window                         |
| `maxAccessesPerWorkerPerWindow` | 120       | list/read per member Dispatch per window                     |
| `rateWindowSeconds`             | 60        | the rate window                                              |
| `listDefaultLimit`              | 50        | page size when the caller asks for none                      |
| `listMaxLimit`                  | 200       | page size ceiling (a larger request is clamped, not refused) |

### Order inside `run-create`

`admitStartGrant` (`src/main/runtime/orchestration/db/runs/run-create.ts`) runs inside the same
`BEGIN IMMEDIATE` that inserts the Run, and every refusal happens before the first write:

1. grant exists (`start_grant_unknown`), 2. not revoked (`start_grant_revoked`), 3. not expired
   (`start_grant_expired`), 4. objective hash matches (`start_grant_objective_mismatch`), 5. the Board
   pair is self-consistent (`start_grant_board_config_invalid`), 6. already bound: the caller differs
   (`start_grant_already_bound`) or the persisted configuration differs
   (`start_grant_board_config_mismatch`).

A refused create writes nothing — no Run, no configuration, no Board row.

### The Run's configuration is immutable

`writeRunBoardConfig` (`src/main/runtime/orchestration/db/board/run-board-config.ts`) writes the
immutable receipt row and the mutable counter row together, in the caller's transaction, and
materialises the fourteen quota columns. `readRunBoardConfig` re-parses the receipt, re-hashes it
against `config_hash`, requires the counter row to exist and requires its quota columns to equal the
receipt; any disagreement is `start_grant_board_config_invalid`, never "Board off".

Every single-Run receipt — `runCreate`, `runCreateGranted`, `runCreateStrict`, `runCurrent`, `runShow`
— reports `boardEnabled` and `boardConfigHash` (`rpc/methods/orchestration/runs/run-receipt.ts`,
`boardReceipt`). Both are read from the persisted configuration, so a Run with no configuration reports
`false` / `null` rather than omitting the fields. **Absence therefore means an old host, never "Board
off"**, which is the Rule 1 shape the remote-wire contract requires for a new optional field (#138
closed the D2 gap that left these paths plain).

`runList` deliberately keeps the plain projection. It is a catalogue, not a receipt: reading every
Run's configuration would let one damaged record fail the whole page for unrelated Runs, and the design
requires Board availability to come from the versioned peer projection, not from `boardEnabled` on a
catalogue row.

## Storage (schema version 45)

One additive migration into the existing orchestration database: `BOARD_SCHEMA_SQL`
(`src/main/runtime/orchestration/db/schema/board-schema.ts`) is executed for a new database
(`db/orchestration-db.ts`) and by `db/schema/migrate.ts` for an existing one, with
`SCHEMA_VERSION = 45` in `db/contract-constants.ts`. Tables and indexes are `CREATE … IF NOT EXISTS`;
the triggers are applied by `applyBoardTriggers(db)` on both open paths, which compares the stored body in
`sqlite_master` with the expected one and drops/recreates a trigger **only when the body differs**. So an
existing database picks up a widened guard instead of silently keeping the one it already had (review T11
N1), while a database whose bodies already match is opened with no trigger write at all (review T13 X1).

| Table                                    | Shape                                                                                                                                                                                                                   | Invariants                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orchestration_board_configs`            | `run_id` PK/FK → `runs(id)`, `config_hash`, `receipt`, `created_at`                                                                                                                                                     | Immutable: UPDATE, DELETE and a second INSERT (including `INSERT OR REPLACE`) abort. Written once, with the Run.                                                                                                                                                                                                                                                                                                             |
| `orchestration_boards`                   | `run_id` PK/FK → `orchestration_board_configs(run_id)`, `closed_at`, `revision`, `next_post_seq`, `next_access_seq`, `post_count`, `body_bytes_total`, `access_count`, `access_bytes_total`, the fourteen quota columns | **The counter row — one per configured Run** (a Board-off Peer Run has one too; `boardEnabled` on the receipt decides use, not existence). `run_id`, `created_at`, the fourteen quota columns and an already-set `closed_at` are immutable by trigger; the counters, `revision` and the two sequence columns accept updates but only **non-decreasing** ones. A second row for the same Run and any DELETE of the row abort. |
| `orchestration_board_posts`              | `post_id` PK, `run_id` FK, per-Run `seq`, `author_dispatch_id`, `author_terminal_id`, `title`, `body`, `tags_json`, `body_bytes`, `created_at`                                                                          | `UNIQUE (run_id, seq)` and `UNIQUE (run_id, post_id)`; append-only (UPDATE/DELETE abort).                                                                                                                                                                                                                                                                                                                                    |
| `orchestration_board_accesses`           | `access_id` PK, `run_id` FK, per-Run `seq`, `reader_dispatch_id`, `reader_terminal_id`, `operation` (`list`/`read`), `query_json`, `returned_ids_json`, `response_descriptor_json`, `response_bytes`, `created_at`      | `UNIQUE (run_id, seq)`; append-only; never stores a body or a returned page.                                                                                                                                                                                                                                                                                                                                                 |
| `orchestration_board_member_revocations` | `(run_id, dispatch_id)` PK, `revoked_at`, `authority_json`, `reason`                                                                                                                                                    | Append-only; a second revoke is a no-op, not a rewrite. No reinstatement path.                                                                                                                                                                                                                                                                                                                                               |

Three triggers guard this row (`board-schema.ts`), because one is not enough:
`trg_orchestration_boards_immutable` (`BEFORE UPDATE`), `trg_orchestration_boards_insert_once`
(`BEFORE INSERT`) and `trg_orchestration_boards_delete` (`BEFORE DELETE`). What each statement can
therefore still do is exact:

| Statement                                                                                                                                     | Answer                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `UPDATE` of `run_id`, `created_at`, a quota column, or of an already-set `closed_at`                                                          | refused (`board_config_immutable`); `NULL → timestamp` close is still allowed, so close is one-way                                                            |
| `UPDATE` that lowers `revision`, `next_post_seq`, `next_access_seq`, `post_count`, `body_bytes_total`, `access_count` or `access_bytes_total` | refused — zeroing a counter is a decrease                                                                                                                     |
| `UPDATE` that raises a counter, or moves `closed_at` from `NULL` to a timestamp                                                               | allowed; this is what every append and `boardClose` do                                                                                                        |
| `INSERT` of a second row for a `run_id` that already has one, including `INSERT OR REPLACE`                                                   | refused — this is the statement class a `BEFORE UPDATE` trigger cannot see and a `BEFORE DELETE` trigger does not intercept while `recursive_triggers` is off |
| `DELETE` of the row                                                                                                                           | refused                                                                                                                                                       |
| `INSERT` of the **first** row for a Run whose receipt and quotas disagree                                                                     | allowed by the DDL, refused by the read-back: the next admission is `start_grant_board_config_invalid`                                                        |

Scope, stated honestly: those guarantees are defence against accident and against a wrong writer inside
one UID, not against an adversary — any process that can open this database can drop a trigger, and the
same-UID caveat below applies to the whole surface. `INSERT`/`DELETE` guards also mean a removed counter
row cannot be re-created: it stays a **damaged record**, so every Board call on that Run refuses
`start_grant_board_config_invalid` (the read-back refuses a missing row) instead of admitting with no
limits. One property still sits outside the triggers:

- **Column-level v45 damage is detected, not repaired.** Every table and index is `CREATE … IF NOT EXISTS`,
  so the version-skew probe can force the v45 tail to replay, but a _missing column_ on an existing
  table survives that replay. A crash cannot produce it (the tail is one transaction); a build/DDL
  mismatch can. Recovery is a re-snapshot, not an in-place repair — recorded as record §16.10.

The version-skew probe (`orchestration/orchestration-schema-version-skew.ts`) carries one v45 column
per table, so a database that lacks them is classified by the version it actually has instead of being
read as an old one.

## Authorization

**Every call verifies the Run's record before it trusts a limit.** `assertBoardEnabled`
(`db/board/board-admin-state.ts`) is the single gate for every write and every member read, and it calls
`readRunBoardConfig` first: the receipt is re-parsed, re-hashed against `config_hash`, and the fourteen
materialised quota columns are compared with it. The three outcomes do not overlap:

| Record state                                                                                                                 | Refusal                                                                                              |
| ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| no configuration row (an ordinary or strict Run)                                                                             | `board_disabled`                                                                                     |
| a configuration whose receipt says `boardEnabled: false` (a Board-off Peer Run)                                              | `board_disabled`                                                                                     |
| a damaged record: unparseable receipt, hash mismatch, counter row missing, or a quota column that disagrees with the receipt | `start_grant_board_config_invalid` — the record-level code, never a downgrade and never an admission |

So the counter row exists for **every configured Run**, and "this Run's Board is usable" is a property of
the receipt, not of the row's existence. A damaged record is a recorded decision, not a transient state:
it refuses on every call until the record is repaired.

One shared predicate decides the caller's role (`db/board/board-member.ts`, `resolveBoardCaller`);
nothing else in the layer re-implements it.

| Role         | Definition                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Member**   | A Dispatch of _this_ Run whose `status` is `pending`/`dispatched` and whose recorded identity equals the caller's **live** authority: `assignee_handle`, `assignee_pane_key`, `launch_token_hash`, `process_incarnation`, `host_scope`. The comparison is `dispatchLiveIdentityMatches` (`src/main/runtime/rpc/strict-coordinator-authority.ts`), the same function the strict-Coordinator fence uses. A controller pane is never a member. |
| **Observer** | No active-member evidence for this Run: the control plane (desktop main process / orcad RPC) not carrying member proof, **including a request that presents no caller proof at all** — `optionalBoardCallerProof` returns `undefined` only when the request carried neither evidence nor a declared `--from`. `assertObserver` refuses a member that tries to take this role. |
| **Owner**    | The pinned strict Coordinator of the Run (`assertStrictCoordinator`) **and** the coordinator the Run is bound to (`runsBoundToCoordinator`), compared by pane/session key rather than by a re-mintable handle.                                                                                                                                                                                                                              |

A declared `--from` with no proof is a *claim*, not an absence: it goes through the strict native
proof and is refused rather than sliding into the observer role. A proof that is present but does not
verify is likewise a failed claim (refused), never a free observer read.

Refusal order: the record gate first (`board_disabled`, or `start_grant_board_config_invalid` for a
damaged record), then `board_run_mismatch` when the same live identity is an active Dispatch of another
Run or a named Dispatch does not belong to this one, then `board_member_revoked` when a matched member —
or the caller's terminal, still carrying that Dispatch — has a revocation row. A revoked member whose
live identity changed does not fall through to the observer role.

| Method                                | Member                              | Owner                               | Observer                                                                                           |
| ------------------------------------- | ----------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------- |
| `boardPost`, `boardList`, `boardRead` | allowed                             | refused (`board_observer_required`) | refused (`board_observer_required`, including a proof-less request)                                |
| `boardInspect`, `boardExport`         | refused (`board_observer_required`) | allowed                             | allowed                                                                                            |
| `boardClose`, `boardRevokeMember`     | refused (strict fence)              | allowed                             | refused (`board_owner_required` on an ordinary Run; `strict_coordinator_required` on a strict Run) |

**Same-UID discipline, not isolation.** The control-plane bearer is readable by every process of the
UID, so a Worker can present the observer role by dropping its own member evidence. The record's own
wording applies unchanged: 同 UID 纪律，不是权限隔离 — this is discipline, not an isolation boundary, and
no report or view may describe it as one. A terminal whose Dispatch row is still active but which no longer has live
authority resolves as an observer, not as an inherited member.

**A controller or a human cannot post in v1.** Membership is Dispatch identity; the owner role has no
write path into `boardPost`.

## Methods

Seven RPC methods, registered in `src/main/runtime/rpc/methods/orchestration.ts`, params in
`src/shared/rpc-contract/orchestration-board-params.ts`. Which bound lives where is exact, and the two
layers use different refusal codes:

- **Wire shape (zod, `invalid_argument`)** — `boardPost.tag` is capped at 8 entries and `boardList`'s
  and `boardInspect`'s `limit` at `min(1)`. A 9-tag post is therefore `invalid_argument`, **not**
  `board_quota_exceeded`, and the store's `limit <= 0 → default` branch is unreachable over RPC.
- **The Run's frozen configuration (store, `board_quota_exceeded`/`board_rate_limited`)** — every
  storage bound and both per-worker windows, including the tag-count and tag-byte bounds the wire cap
  does not express (8 unique tags, 32 bytes each).

| Method                            | Params                                                                                     | Returns                                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `orchestration.boardPost`         | `run`, `title`, exactly one of `body`/`bodyFile`, repeated `tag`, optional `from`          | `{ post, revision, postCount }`                                                                            |
| `orchestration.boardList`         | `run`, `since`, `limit`, optional `tag`/`author`, optional `from`                          | `{ page: { posts, nextSince, hasMore, highWater }, revision, access: { accessId, accessSeq, operation } }` |
| `orchestration.boardRead`         | `run`, `post`, optional `from`                                                             | `{ post, revision, access }`                                                                               |
| `orchestration.boardInspect`      | `run`, `cursor`, `limit`, optional `post`, `accessCursor`, `accessLimit`, `tag`, `author`  | `{ counts, page, post?, accesses? }`                                                                       |
| `orchestration.boardExport`       | `run`, `kind` (`posts`/`accesses`), `snapshot`, `cursor`, `limit`, optional `tag`/`author` | `{ snapshot, kind, posts, accesses, nextCursor, hasMore, counts, snapshotCounts }`                         |
| `orchestration.boardClose`        | `run`                                                                                      | `{ closedAt, revision, changed }`                                                                          |
| `orchestration.boardRevokeMember` | `run`, `dispatch`, `reason`                                                                | `{ revocation, revision, changed }`                                                                        |

- **The CLI is `orca orchestration board-*`.** See [CLI](#cli-issue-138).
- `boardInspect` and `boardExport` are not durable mutations: they are absent from
  `ORCHESTRATION_MUTATION_METHODS` (`src/shared/orchestration-rpc-contract.ts`), create no access row
  and write no receipt, so a polling UI can neither manufacture Worker reads nor consume the bounded
  mutation ledger. `boardInspect`'s access page reuses the snapshot-bound export reader.
- `boardClose` is **one-way**: a repeat answers `changed: false` with the same `closedAt` and does not
  advance `revision`. Observer/export reads stay available on a closed Board; member writes and
  audited member reads are refused.
- `boardRevokeMember` is the **stop-grace fence**: the revocation row alone removes access, in the same
  transaction as each admission, without reading Dispatch settlement and without calling any
  stop/release path. It does not stop a process, release a slot or change a Dispatch.
- `boardPost` accepts `bodyFile` **read on the runtime host** and bounded from `stat` before the read,
  so an oversized file is refused instead of buffered. The CLI does not use it: `--body-file` is read
  on the caller's machine and sent as `body`, because a paired/remote runtime cannot see that path.

## CLI (issue #138)

Seven verbs under `orca orchestration`, split exactly like the RPC surface: member
(`board-post`, `board-list`, `board-read`), observer (`board-inspect`, `board-export`) and owner
(`board-close`, `board-revoke-member`). `orca skills get orchestration --reference references/board.md`
is the version-matched operator guide with the same rules.

```text
orca orchestration board-post --run <run_id> --title "<title>" (--body <text> | --body-file <path>) [--tag <tag>]... --json
orca orchestration board-list --run <run_id> [--since <seq>] [--limit <n>] [--tag <tag>] [--author <dispatch_id>] --json
orca orchestration board-read --run <run_id> --post <post_id> --json
orca orchestration board-inspect --run <run_id> [--post <post_id>] [--access-cursor <seq>] --json
orca orchestration board-export --run <run_id> --kind <posts|accesses> [--snapshot <ref>] [--cursor <seq>] --json
orca orchestration board-close --run <run_id> --json
orca orchestration board-revoke-member --run <run_id> --dispatch <dispatch_id> --reason "<why>" --json
```

- **Caller resolution differs by verb, on purpose.** Member and owner verbs resolve a live caller the
  same way every orchestration verb does. Observer verbs send only an explicitly declared `--from`
  and otherwise present no caller, which is what the server resolves as the control-plane observer;
  the CLI never fabricates a terminal id for them.
- **`--body-file` is read by the CLI** and sent as `body`. Exactly one of `--body`/`--body-file` is
  accepted, and a file larger than the frozen body bound is refused before the call instead of being
  buffered; the server still owns every other bound and its refusal.
- **Audited reads are durable mutations.** `board-list`/`board-read` get a request id automatically,
  so a transport retry replays the page and creates no second access row; `--retry-request` makes that
  identity explicit.
- **Version gap.** `method_not_found` from an older runtime is reported as
  `board_capability_missing`, with no fallback to a shared file or mailbox and no retry under another
  method.
- **No CLI-side paging change.** `--since`/`--cursor` are the RPC's `seq` cursor; `--limit` is clamped
  by the Run's configuration. The CLI prints `nextSince`/`nextCursor`, never its own cursor.

## Audit and receipts

- **List and read are audited reads.** `boardList`/`boardRead` authorize, read, then append the access
  row, and only then return the page: if the audit row cannot be written (`board_closed`,
  `board_member_revoked`, quota, rate), no content leaves the handler.
- **The stored descriptor references, never duplicates.** An access row stores the query, the returned
  post ids and the response descriptor (schema version, cursor, `nextSince`, `hasMore`, high-water); it
  never stores a body or a returned page. The two access bounds measure the **stored footprint**, which
  is three things: that descriptor half, the store's own `kind: 'access'` receipt (built inside the
  transaction and handed to `recordReceipt`), and the native binding the RPC layer persists beside it
  (`receiptBytes` from `boardReceiptBindingBytes`, `rpc/methods/orchestration/board/board-member-responses.ts`,
  which measures the four `mutation_receipts` identity fields; the parameter is **required** so a future
  caller cannot silently undercount the bound — a caller that persists no native binding passes `0`). All
  three add into `access_bytes_total`
  (`db/board/board-access-store.ts`), so the 64 MiB bound covers both halves of a read's audit trail.
  `responseBytes` stays a recorded fact: it is neither budgeted nor re-stored. The budget is therefore a
  **reference size**, not `reads × body size` — asserted by `db/board/board-storage-growth.test.ts`,
  `board-quota.test.ts` and `board-receipts.test.ts`.
- **Receipts are written inside the store's transaction.** Every mutating export takes a
  `recordReceipt` callback (`db/board/board-store.ts` header) invoked after the rows and before
  `COMMIT`, so sequence allocation, quota check, append and receipt are one transaction and a throwing
  recorder rolls all of it back. `boardPost`/`boardList`/`boardRead` require that channel: without a
  durable request id they are refused `board_capability_missing` rather than served unaudited.
- **A replay is a re-authorization plus a rebuild.** The executor keeps the store's descriptor receipt
  instead of overwriting it with the returned page (`isDescriptorReceiptMutation`,
  `src/shared/orchestration-rpc-contract.ts`), and re-invokes the handler so the page, cursor,
  `nextSince`, `hasMore` and high-water are rebuilt from the immutable descriptor and the referenced
  posts. Member, revocation, Run and closed state are re-checked first, and the reading Dispatch is
  passed into the rebuild itself (`replayBoardAccess({ …, readerDispatchId })`), so the §5.2 fence is
  re-applied on both sides of the handler's authorize → rebuild pair and a member revoked after the
  original list cannot recover content through it (`board-receipts.test.ts`). No second access row is
  created and no quota is consumed.
- **A missing referenced record is `board_replay_unavailable`**, never a re-run of the query. An absent
  access row and another Run's access row are the same refusal, so the code is not an existence oracle.
  A receipt of another kind, Run or operation is the same refusal.
- **A pending receipt after a crash is `operation_unknown` and is never retried.** Board methods are not
  in the resumable set (`rpc/orchestration-pending-receipt.ts`); a descriptor method that returned
  content without recording its reference is refused `operation_unknown` and left `pending`, so a retry
  cannot silently re-read.
- An access row proves the server accepted an operation and prepared its response. It does not prove
  delivery, comprehension or adoption.

## Revision hint (issue #138)

`orchestration.board.updated` is the only push this surface has, and it is deliberately tiny
(`rpc/methods/orchestration/board/board-updated-event.ts`):

```jsonc
{ "type": "orchestration.board.updated", "runId": "run_…", "revision": 7, "latestPostSeq": 4, "latestAccessSeq": 9 }
```

- **Commit-time only.** Each of the five mutations emits after its store call returned; a replay, an
  idempotent close and a repeated revocation emit nothing, because the revision did not move.
- **No content.** No title, body, post id or access id. Content stays behind `boardInspect` /
  `boardRead`, which authorize on every call.
- **Hint, not projection.** Revision is monotonic per Run. A client that missed a hint (or reconnected)
  detects the gap against `boardInspect`'s `counts.revision` and re-reads instead of applying a delta.
- **No Worker effect.** It travels on the supported runtime client-event stream; it writes no terminal,
  raises no attention, wakes no mailbox and starts no model turn. The runtime test asserts the send
  and nudge spies are untouched.
- **Mixed versions.** The renderer decoder drops a type it does not know, so an older client receiving
  the event ignores it (no error, no fallback branch). A new client against an old host receives no
  hints and polls `boardInspect`; the capability still decides whether Board actions are offered.
  No capability negotiation is required for the event itself, because an unknown type is discarded
  rather than refused.

## Quotas, rate limits and snapshots

- **Enforcement points.** Post bounds (title, body, tags) and the two Run-level post bounds are checked
  in `db/board/board-admission.ts` before the sequence is allocated; the three access bounds are
  checked independently so the refusal names the bound that actually failed. Every write names a
  Dispatch (post author, access reader, revocation target), and each one is checked against
  `dispatch_contexts.id` **and** `run_id` inside its own transaction (`requireDispatchInRun`): a foreign
  or dangling id is `board_run_mismatch` and writes nothing, so a typo cannot persist a permanent no-op
  fence. Foreign keys **are** enforced on this runtime (`node:sqlite` defaults them on, the bun driver
  sets the pragma, and the Board tables' own `REFERENCES` clauses are live), so this is not a
  "we run without FK" workaround: the dispatch columns carry no `REFERENCES` because SQLite cannot add
  one to an existing table without rebuilding it, and the rule needs "exists **and** belongs to this
  Run", which a plain reference cannot express (`db/board/board-store.ts` header). A refusal leaves no
  row: the Board checks run before the write, and a throwing receipt recorder is rolled back with the
  sequence allocation it consumed.
- **Per-worker rate window.** 10 posts and 120 list/read per 60 **server** seconds, computed from
  `created_at` with `datetime('now')`; it is not reset by reconnecting and replays do not count. The
  window is second-resolution, so its boundary is coarse by up to one second. That it really is a
  rolling window — not an unbounded count — is proved by seeding a row at `-61s`: the eleventh post is
  refused with `data.used` still at the limit, and a Run whose only rows are outside the window admits
  the next write (`db/board/board-quota.test.ts`). The refusal carries `retryAt`.
- **Snapshot high-water.** The first export page mints a value, not a server-side cursor row: one read
  transaction takes the post high-water (`next_post_seq`), access high-water, closed state and the
  revocation high-water, and exposes `closedAt`/`maxRevokedAt` UTC-labelled like every other public
  timestamp (`db/board/board-export-store.ts`). Each later page re-presents the opaque reference
  (`bsnap1.<hash>.<base64url descriptor>`, `db/board/board-snapshot.ts`), and pages inside
  `seq <= highWater`.
- **All three snapshot counts are bounded, and are reported.** `snapshotCounts` returns `posts` and
  `accesses` at their `seq` high-waters and `revocations` at `maxRevokedAt`, so a revocation committed
  after a traversal started is excluded from that traversal and appears in the next one
  (`db/board/board-store.test.ts`). One granularity caveat: `revoked_at` is `datetime('now')` —
  second resolution — so a revocation committing in the same second _after_ the snapshot satisfies
  `<= maxRevokedAt` too. The post and access halves are exact because they carry sequence numbers.
- **A later append is excluded by construction**, because the high-water was read before it and the
  page filter is `seq > afterSeq AND seq <= highWater`. The reference binds the database **DDL**
  generation (`PRAGMA schema_version`), which moves on a migration and not on an ordinary write. A reopen
  also moves it, and that is not this backend's doing: the Board triggers no longer write when their body
  matches (review T13 X1), while the pre-existing strict-retirement and administrative-history schema
  steps still rewrite their triggers on every non-resume open, so a reference minted before a reopen
  reads as a moved generation.
- **`board_snapshot_stale`** covers a malformed or edited reference, another Run's reference, a moved
  database generation and a changed filter set. A client starts a new traversal; it never pages across
  generations.
- **A live export is interim, not final.** Only cutoff plus quiescence makes an export an archive
  record; the method reports the snapshot it actually read (including `closedAt`) and leaves that label
  to the caller.

## Refusal codes

Every code below is in `STRUCTURED_RUNTIME_PASSTHROUGH_CODES` (`src/main/runtime/rpc/errors.ts`), so a
client receives the code and its data instead of `runtime_error` prose.

| Code                       | Trigger                                                                                                                                                                                                                                                                   | What a client should do                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `board_disabled`           | The Run has no configuration row at all, or a configuration whose receipt says `boardEnabled: false`. A _damaged_ record is a different code (see the note below).                                                                                                        | Stop. The Run shares nothing; there is no Board to fall back to.                                                                                       |
| `board_run_mismatch`       | The caller's live identity is an active Dispatch of a **different** Run; a named post is absent from / belongs to another Run; or a post author, read reader or revocation target is not a Dispatch of this Run (absent and foreign are the same refusal, on purpose).    | Stop, and re-check which Run the caller and the named ids belong to. Never retry against the same `run`.                                               |
| `board_closed`             | The Board was closed.                                                                                                                                                                                                                                                     | Stop writing and stop audited member reads. Owner/observer inspection and export remain valid.                                                         |
| `board_member_revoked`     | A revocation row fences this Dispatch, including during stop grace — also when the caller's terminal still carries the revoked Dispatch but its live identity changed, so a revoked member cannot slide into the observer role.                                           | Stop. A replay will refuse identically; there is nothing to recover.                                                                                   |
| `board_quota_exceeded`     | A frozen bound was hit; `data.bound`/`limit`/`used`/`requested` name it.                                                                                                                                                                                                  | Stop writing that shape of content. No retention or cleanup exists yet, so the bound does not free up.                                                 |
| `board_rate_limited`       | The per-worker window is full; `data.retryAt` and `data.windowSeconds` name the wait.                                                                                                                                                                                     | Wait until `data.retryAt`. Never retry in a loop.                                                                                                      |
| `board_snapshot_stale`     | The reference is unusable, of another Run, of a moved generation, or presented with different filters.                                                                                                                                                                    | Restart the traversal: call again without `snapshot` to mint a new one.                                                                                |
| `board_observer_required`  | Role and method disagree, in **either** direction: an observer/owner calling a member method, or a member calling an observer method. The message states the direction.                                                                                                   | Use the other method set. A controller or human cannot post: the member methods have no owner path.                                                    |
| `board_replay_unavailable` | The stored access descriptor is absent, of another Run, of another operation, or a post it references is gone.                                                                                                                                                            | Do not retry the same request id; it cannot be rebuilt. Start a new read with a new request id.                                                        |
| `board_capability_missing` | No `orchestration.board.v1` on this host (a client sees `method_not_found` instead), or a member method carried no durable request id, so its audit row could not be written in the same transaction.                                                                     | Check the capability before offering Board actions; when the refusal names the missing request id, retry with one. No content was returned either way. |
| `board_owner_required`     | **Implementation-time addition** (record §16.1): the caller is neither the pinned strict owner nor the Run's bound coordinator on `boardClose`/`boardRevokeMember` of an ordinary Run. On a strict Run the existing pin refusal `strict_coordinator_required` still wins. | Act as the Run owner, or ask it.                                                                                                                       |

Three **record-level** codes are not Board codes, are in the same passthrough set, and every Board
admission can return the first one:

| Code                                | Meaning                                                                                                                                                                                                                                                           |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start_grant_board_config_invalid`  | The persisted configuration record is unreadable (receipt does not parse or re-hash, counter row missing, quota column disagrees with the receipt). Deliberately not `board_disabled`: "the approval is unreadable" and "there is no approval" must not collapse. |
| `start_grant_board_config_mismatch` | A replay of `runCreateGranted` with the same caller asked for a different configuration.                                                                                                                                                                          |
| `start_grant_board_config_required` | A historical grant (no `boardConfig`) was asked to open a Board. Implemented and tested but currently unreachable over the wire (record §16.2).                                                                                                                   |

`operation_unknown` is not a Board code: it is the native pending-receipt answer described under
[Audit and receipts](#audit-and-receipts).

## Evidence status

**Deterministic (D-level) evidence only.** The tests below exercise the store, the authorization
predicate and the RPC surface against temp databases and a stub runtime. They pass in small `vitest`
batches (`--maxWorkers=2`). Two commands, run from `orca/` with `TMPDIR` on a writable path (here
`<worktree>/.swarm-run/tmp`), produce the figures below:

```sh
TMPDIR=<worktree>/.swarm-run/tmp node node_modules/vitest/vitest.mjs run --config .swarm-vitest.config.ts \
  src/main/runtime/orchestration/db/board \
  src/main/runtime/rpc/methods/orchestration/board \
  src/main/runtime/orchestration/orchestration-version-skew-migration.test.ts \
  src/main/runtime/orchestration/db.test.ts --maxWorkers=2
# Test Files  15 passed (15) / Tests  161 passed (161)

TMPDIR=<worktree>/.swarm-run/tmp node node_modules/vitest/vitest.mjs run --config .swarm-vitest.config.ts \
  src/main/runtime/orchestration/db/runs \
  src/main/runtime/orchestration/board-config.test.ts \
  src/main/runtime/orchestration/start-grant-policy.test.ts \
  src/main/runtime/rpc/methods/orchestration/runs \
  src/main/runtime/orchestration/orchestration-mutation-executor.test.ts \
  src/main/runtime/rpc/orchestration-session-caller.test.ts \
  src/main/runtime/orchestration/db/schema --maxWorkers=2
# Test Files  18 passed (18) / Tests  272 passed (272)
```

The first is the Board store and RPC directories plus the version-skew migration and `db.test.ts` —
**15 files / 161 tests**; the second is the wider neighbouring set (runs/start-grant/executor/mutation
suites) — **18 files / 272 tests**.

### D3 additions (issue #138)

The CLI, the revision hint, the proof-less observer path and the Run-receipt projection add four
suites. Run each from `orca/`:

```sh
TMPDIR=<worktree>/.swarm-run/tmp node node_modules/vitest/vitest.mjs run --config .swarm-vitest.config.ts \
  src/main/runtime/orchestration/db/board \
  src/main/runtime/orchestration/board-config.test.ts \
  src/main/runtime/rpc/methods/orchestration/board \
  src/main/runtime/rpc/methods/orchestration/runs --maxWorkers=2
# Test Files  23 passed (23) / Tests  240 passed (240)

TMPDIR=<worktree>/.swarm-run/tmp node node_modules/vitest/vitest.mjs run --config .swarm-vitest.config.ts \
  src/cli/specs src/cli/handler-group-manifest.test.ts \
  src/cli/orchestration-session-caller-cli.test.ts \
  src/cli/handlers/orchestration/board-cli.test.ts --maxWorkers=2
# Test Files  12 passed (12) / Tests  237 passed (237), 4 skipped

TMPDIR=<worktree>/.swarm-run/tmp node node_modules/vitest/vitest.mjs run --config .swarm-vitest.config.ts \
  src/renderer/src/lib/board-updated-window-event.test.ts --maxWorkers=2
# Test Files  1 passed (1) / Tests  4 passed (4)
```

- `board-updated-event.test.ts` (new) — one hint per committed post/list/read/close/revocation; no hint
  for a replayed read, an idempotent close or a repeated revocation; the payload has no title/body/post
  id; the terminal-write and mailbox-nudge spies stay untouched; a proof-less caller may inspect/export
  and creates no access row, while a proof-less member call is refused; a declared `--from` without
  proof is refused rather than treated as an observer; a dropped hint is recoverable from
  `boardInspect`'s revision.
- `board-cli.test.ts` (new) — the seven verbs, `--body`/`--body-file` exclusivity, local body-file
  read, retry identity, observer verbs never resolving a terminal, an unknown `--kind` refused before
  any call, and `method_not_found` becoming `board_capability_missing` with no second attempt.
- `board-updated-window-event.test.ts` (new) — the renderer decoder accepts the Board arm and drops an
  unknown arm; the window fan-out keeps the publishing environment; malformed detail is ignored rather
  than read as revision 0.
- `runs/runs.test.ts`, `runs/run-receipt.test.ts` and the Board suites cover the receipt projection and
  the widened proof-less observer path.

Typecheck: `node config/scripts/run-typecheck-projects-in-parallel.mjs` exits 0 (node/cli/web), and
`node config/scripts/check-changed-code-quality.mjs` reports 0 new findings. `orca/docs/reference/native-board.md`
and the orchestration guide round trip through `verify:bundled-skill-guides`.

**Not run, BLOCKED (D3).** The **I** and **L** rows remain BLOCKED exactly as above: no real headless
runtime was driven with two distinct Runs and a real observer, and no CLI was run against a live Board.
The desktop UI path (renderer → main → runtime observer without terminal proof) is delivered as the RPC
predicate, not as a rendered view: the view is #141 (D6), so no UI acceptance is claimed here.

- Configuration, grant binding and Run create: `orchestration/board-config.test.ts`,
  `orchestration/start-grant-policy.test.ts`, `db/runs/run-create-board-config.test.ts`,
  `db/board/run-board-config.test.ts`, `rpc/methods/orchestration/runs/start-grant-create.test.ts`,
  `rpc/methods/orchestration/runs/start-grant-mint.test.ts`.
- Writer → store, and the migration: `db/board/board-grant-integration.test.ts` (the frozen numbers one
  writer stores are the ones the store enforces, and a Board-off configuration admits nothing),
  `db/board/board-migration.test.ts` together with
  `orchestration/orchestration-version-skew-migration.test.ts` (a database rolled back to v44 gets its
  five tables back and a v45 one that lost a table is classified as v6).
- Store, quotas, sequences, replay, snapshots, growth, the enforced record:
  `db/board/board-store.test.ts` (quota-column UPDATE and reopen, damaged configuration, foreign
  Dispatch ids, an export traversal that started before `boardClose`), `board-quota.test.ts` (the rolling
  window against a seeded out-of-window row, and the access budget including both receipt halves),
  `board-races.test.ts`, `board-replay.test.ts`, `board-storage-growth.test.ts`.
- Caller predicate and RPC: `db/board/board-member.test.ts` (a revoked member whose live identity
  changed, and a reused terminal judged by its own identity), `rpc/methods/orchestration/board/board-methods.test.ts`,
  `board-strict-admission.test.ts`, `board-receipts.test.ts` (a replay refused for a member revoked after
  the original list; the receipt half counted in the budget), `board-capability.test.ts`,
  `rpc/orchestration-session-caller.test.ts`.

The independent review of this backend (`reviews/t5-review1.md`) and its fix commit `1ad6ced7` closed the
items this section relies on: **P1-1** (the enforced numbers are the verified record, and the frozen half
of the counter row is trigger-protected), **P2-2** (Dispatch references validated in code), **P2-3** (a
revoked member on a reused terminal is fenced), **P2-4** (writer → store integration test), **P2-5**
(migration pinned by a test), **P2-6** (the rolling window proved), **P2-7** (two over-claiming comments
corrected), **P3-1** (the replay re-authorizes the reader), **P3-2**, **P3-6**, **P3-8** (receipt bytes in
the access budget), **P3-9** (the test fixture imports the frozen constants), and **P3-10/P3-11** (the
resume-path and column-level gaps documented as detected, not repaired — record §16.10).

**Not run, BLOCKED.** The M0 §10 matrix's **I** (isolated native integration) and **L** (real Agent /
member runs) rows for the Board — two distinct Runs with real PTY identities, a real observer, two-Run
observer isolation, native concurrent append/export — were not attempted. They need separate
authorization and are recorded as `BLOCKED`, not as a pass. §11's native items are unchanged.

Known gaps, from the implementing and review Tasks' reports:

- **No retention or cleanup.** Nothing deletes posts, accesses or revocations, and the immutability
  triggers would refuse it; a retention policy is out of scope here.
- **A counter row exists for every configured Run, Board-off included** (record §16.8). This is a
  recorded decision, not a defect: `boardEnabled` lives on the receipt, so a later count of Board-off
  Runs must read that field — `SELECT COUNT(*) FROM orchestration_boards` is "configured", not "enabled".
- **Column-level v45 damage is detected, not repaired**; it refuses at the record level rather than
  admitting, and recovery is a re-snapshot (see [Storage](#storage-schema-version-45), record §16.10).
  The counter row itself is now guarded against a second insert, a delete and a counter decrease
  (review B1), so "delete and re-insert" is not a way back either.
- **`--body-file` is resolved on the runtime host** for the RPC field of that name, so a paired
  client's path is not its own. The CLI therefore reads the file locally and sends `body`; the RPC's
  `bodyFile` remains available to a caller running on the runtime host.
- **A damaged record refuses rather than admitting.** `start_grant_board_config_invalid` is reachable from
  corrupt data on every admission, which is the fail-closed direction the record asks for but is a
  behaviour change for a database damaged before `1ad6ced7`: such a Run's Board refuses writes instead of
  enforcing a drifted number. It is no longer reported as `board_disabled`.
- **The observer fallback is still reachable by dropping evidence**, and the store cannot stop a process
  from doing that (the same-UID caveat above); the fix narrows it to "a revoked member on the same
  terminal with its Dispatch still active" being fenced.
- The member predicate's runtime input is structural: the RPC layer obtains the proof
  (`verifyOrchestrationCompatibilityCaller`) and the predicate is unit-tested against a stub, so that
  it lines up with the real authority type is a type-level claim.

## What this does not do

- **No controller authority (N1).** There is no supported non-LLM controller launch/caller-proof route;
  the Board's owner role reuses the existing pinned Coordinator, it does not extend it.
- **No peer bridge (N2).** `orchestration.peerLaunch`/`peerStatus`/`peerStop` and
  `orchestration.peer.v1` do not exist.
- **No unattended deadline stop (N3).** A strict Run's Workers cannot be stopped after the coordinator's
  identity is lost; do not describe any Board or deadline path as unattended.
- **No Runs/Board view.** The CLI and the revision hint exist (#138); the renderer view is #141 and
  is not implemented here.
- **No cross-Run scheduling.** One Run, one Board, one membership roster fixed at creation.
- **No security boundary.** Membership, the observer split and the capability are same-UID discipline
  over a readable bearer, not isolation.

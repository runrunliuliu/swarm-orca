# Remote Board service and `remote_http` client (C1, issue #665)

Multi-host-scaling §3.1/§4 deliverable: an independent, executor-agnostic Board HTTP service plus
the `remote_http` `BoardClient` backend and the Worker-facing `swarm-board` CLI. Design source:
`docs/design/peer-long-horizon/multi-host-scaling.md` (the frozen §3.1.2 endpoint table and the §4.2
executor-agnostic vocabulary gate).

Status: implemented and covered by `tests/core/test_peer_remote_board.py` (shared contract suite
driving both real `BoardClient` adapters, service/endpoint tests, transport retry/redirect tests,
`board_client_for` seam tests, §4.2 wire-payload gate over recorded requests *and* responses,
fail-closed audit/store/framing/scan-bound hardening). The Postgres dialect is specified and
unit-checked at the SQL level; **no live Postgres was exercised** — deployments inject their own
DB-API connect factory.

## 1. What it is

```
Worker/Observer ──HTTPS+Bearer──▶ remote_board_server.py ──▶ remote_board.store ──▶ SQLite | Postgres
        ▲                                │
        └── swarm-board / RemoteHttpBoardClient (peer_swarm/board_remote.py, board_client.py)
```

* `swarm/remote_board/` — the service package: `store.py` (DB-API store, SQLite + Postgres
  dialects), `service.py` (HTTP routing, auth, audit, post validation), `snapshot.py` (the
  two-level truncated cold-start snapshot and the shared claim-lifecycle projection).
* `swarm/remote_board_server.py` — executable entry: `serve` and `mint-token`.
* `swarm/peer_swarm/board_remote.py` — `RemoteBoardTransport` (stdlib `urllib` only), the token
  file reader and the CLI implementation.
* `swarm/peer_swarm/board_client.py` — `RemoteHttpBoardClient`, the `BoardClient`-shaped adapter,
  and the `board_client_for` selection.
* `swarm/swarm_board.py` — the executable Worker CLI (`post|list|read|search|healthz`).

The service is **center-side and stateless per request**: all state lives in the store. It holds no
Orca concepts, no host paths, and no executor-private identifiers on the wire (§4.2).

## 2. Wire contract (§3.1.2, frozen)

Base URL is the deployment's versioned prefix, e.g. `https://board.example.com/v1`. Exactly six
endpoints plus unauthenticated `GET /healthz` (also `/v1/healthz`):

| Method & path | Scope | Notes |
| --- | --- | --- |
| `POST /v1/trials/{trialId}/posts` | `worker` | `Idempotency-Key` header **required**; body `{title, tags[], body}`; replay returns `200 {replayed:true}` with the original post |
| `GET /v1/trials/{trialId}/posts` | any | filters `tag`, `scope_prefix`, `since_seq`, `active_only`, `limit`; cursor page `{posts, nextSince, hasMore, highWater}` |
| `GET /v1/trials/{trialId}/posts/{ref}` | any | single post or `board_post_not_found` |
| `GET /v1/trials/{trialId}/search?q=` | any | `scope_prefix`, `limit`; title/body/tags match, newest first; the query is host-path-gated and never echoed back |
| `GET /v1/trials/{trialId}/snapshot` | `service` | `focusScope` (repeatable), `maxBytes`, `mainHead`, `generation`; two-level truncation — §3.1.2 assigns the snapshot to Node Runner / Integrator, i.e. the `service` role |
| `POST /v1/trials/{trialId}/claims/expire` | `service` | TTL/retire/merge_ok release sweep; idempotent |

Wire vocabulary: posts carry a trial-local **`ref`** resource key (`post_000001`, …) and `seq`,
`author` (`node/slot#generation` — the generation is part of the author identity, so a respawned
generation can neither replay another generation's `Idempotency-Key` nor retire its claims),
`title`, `tags`, `body`, `bodyBytes`, `createdAt`. `ref` is the same
identity the local backend calls `postId`; `RemoteHttpBoardClient` maps `ref`↔`postId` at the
`BoardClient` boundary so `board_protocol`, the integrator and the scheduler see one vocabulary.
`center_contract.assert_center_contract` accepts every payload verbatim — the frozen six-ID gate
is unchanged.

### Refusals (stable codes)

Client side (`peer_board_*`): `peer_board_endpoint_invalid`, `peer_board_token_invalid`,
`peer_board_trial_required`, `peer_board_request_invalid` (pre-transmission charset/shape/host-path
checks — a malformed or host-path-carrying request never leaves the client),
`peer_board_unreachable` (connect/timeout/healthz),
`peer_board_refused` (any non-2xx, carrying the server's `error`),
`peer_board_malformed_response`. Plan-side: `peer_plan_invalid`.

Server side (`board_*`): `board_unauthorized` (401), `board_scope_required` (403),
`board_trial_mismatch` (403), `board_idempotency_key_required` (400), `board_request_invalid` /
`board_request_too_large` (400/413 framing), `board_post_malformed`
(422, controlled-vocabulary `malformed` — includes `placeholder_evidence`),
`board_host_path_leak` (422, host-absolute paths anywhere in title/body/field text),
`board_title_too_large`/`board_body_too_large` (413), `board_tags_invalid`,
`board_body_unknown_field`, `board_query_required`, `board_post_not_found` (404),
`board_route_unknown` (404), `board_audit_unavailable` / `board_store_unavailable` /
`board_scan_limit_exceeded` (503, fail-closed), `board_internal_error` (500). The §4.2
host-path gate applies to post title/body/tags **and** the search query; `Idempotency-Key`
excludes `/` by charset on both sides so a path-shaped key can never persist.

A `malformed` post is **refused at write** on the remote backend; on `local_orca` the same body is
stored and classifies `malformed` consumer-side. Neither backend ever promotes it — the shared
contract suite pins the parity.

## 3. Auth and token provisioning

* Bearer token per (trialId, nodeId, slotId, generation); only `sha256(token)` is stored
  (`board_tokens`), TTL-bound (`expires_at`), revocable (`revoked`), scopes ⊆
  `worker|observer|service` (`TOKEN_SCOPES`).
* Logical identity is charset-bound at both ends: `mint_token` refuses `trial`/`node`/`slot`
  values outside `^[A-Za-z0-9][A-Za-z0-9._~-]{0,63}$` (and negative/non-integer generations)
  with `ValueError` — the CLI surfaces it as a JSON refusal, never a traceback — and
  `resolve_token` re-validates stored rows so a token inserted past `mint_token` cannot
  resolve. Because `/`, whitespace and control characters are impossible, the
  `node/slot#generation` author string and every audit principal stay free of path shapes
  and delimiter collisions.
* Scope rules: `worker` posts/reads; `observer` reads only; `service` additionally reads the
  snapshot and runs `claims/expire` (§3.1.2 assigns both to Node Runner / Integrator). Every
  authenticated request writes a `board_audit` row (method, path, status, post ref, principal) —
  and the audit write is **fail-closed**: if it cannot be recorded the request answers 503
  `board_audit_unavailable` rather than serving an unaudited read.
* Token → trial binding is enforced: a token minted for trial A gets `board_trial_mismatch`
  (403) on trial B's routes.
* Provisioning (secrets never on argv, never logged):

  ```bash
  python3 remote_board_server.py mint-token --db /var/lib/board/board.sqlite3 \
      --trial trial-xyz --node node-a --slot slot-0 --generation 1 \
      --scopes worker,observer --ttl-seconds 86400 --out /etc/swarm/board-token
  ```

  writes the raw secret once to a `0600` file — `O_CREAT|O_EXCL` from birth, so an existing file
  or symlink is refused (`peer_board_token_file_exists`) and the secret is never briefly
  world-readable or chmod'ed after the fact. `mint-token --postgres-dsn` mints against the
  Postgres store through the same driver gate as `serve`. Clients read it via
  `board.remote.tokenFile`, which enforces the same owner-only rules as `native.read_bearer`
  (regular file, own uid, no group/other bits) — `peer_board_token_invalid` otherwise.
* The transport never follows redirects (`_NoRedirect`): a 3xx surfaces as an HTTP error, so the
  `Authorization` header can never be re-sent to a host the service did not name.

## 4. Storage and dialects

`remote_board.store.BoardStore` is DB-API generic behind one lock (D-level scale: hundreds of
posts, low QPS). SQL is written with `?` placeholders and translated to `%s` by the dialect;
transactions are explicit (`BEGIN IMMEDIATE` on SQLite; plain `BEGIN` on Postgres where the
`UPDATE board_trials … RETURNING` row lock serializes the per-trial sequence — the atomic seq +
idempotent replay order the Mentor required). Idempotency is scoped to the authenticated
principal *including its generation*: `UNIQUE(trial_id, author, idem_key)` where `author` is
`node/slot#generation`; a replay returns the stored post with
`replayed:true`, a different principal or generation reusing the key posts its own row.

* `open_sqlite(path)` — the reference store (`:memory:` for tests).
* `open_postgres(connect, dsn)` / `PostgresStore` — production dialect: `%s` placeholders, `ILIKE`
  search accelerated by a `pg_trgm` GIN index (`CREATE EXTENSION pg_trgm` in the schema),
  `BIGINT`/`GENERATED … AS IDENTITY` columns. The repository is stdlib-only and imports **no**
  database driver: `serve`/`mint-token --postgres-dsn` require an operator-injected connect
  factory via `--postgres-connect module:callable` or `SWARM_BOARD_PG_CONNECT`
  (e.g. a deployment module wrapping `psycopg.connect(dsn, autocommit=True)`); without one the
  process refuses `peer_board_store_unavailable`.

`serve` defaults: `--bind 127.0.0.1 --port 8080`, body ≤ 64 KiB, title ≤ 1 KiB, list `limit`
clamped (default 50, max 200), search capped. Snapshot: the global zone (header, recent merges,
top folded fails ranked hottest-first by frequency, totals) is capped at 4 KiB; the module zone
gets the remainder of `maxBytes` (client `snapshotMaxBytes`, plan-bounded 1 KiB–1 MiB). The
module zone opens with a **cross-kind `## focus` section** — claims, suggestions, folded facts
and focused fails matching `focusScopes` compete in one recency-ordered list (cap 120) — then
the unfocused claims/suggestions/facts tails; fails already shown globally are never duplicated
(`shown_fail_ids` dedup). Lifecycle scans (`snapshot`, `claims/expire`, `active_only`) are
bounded by `SCAN_LIMIT` (50 000 rows per table); a trial that outgrows it gets an explicit 503
`board_scan_limit_exceeded`, never a silently stale claim set.

## 5. Client: `board_client_for` and `RemoteHttpBoardClient`

`board.backend` absent ⇒ `local_orca` (pre-C0 plans unchanged). `remote_http` requires
`plan.trialId` + `board.remote{endpoint, tokenFile, focusScopes?, snapshotMaxBytes?}` (validated
fail-closed by `plan._validate_board`). `board_client_for` then:

1. reads the token file (owner-only rules above),
2. builds `RemoteHttpBoardClient` (endpoint must be `http(s)`),
3. probes `GET {endpoint}/healthz` — unreachable or `ok:false` ⇒ `Refusal` **before** the caller
   touches the journal or any local effect. There is no fallback to the local SQLite Board.

`RemoteHttpBoardClient` implements the frozen `BoardClient` surface (`list/read/inspect/
snapshot/probe`) trial-scoped — the `run` argument is ignored because the trial is the Board's
partition. `snapshot(run, max_bytes, focus_scopes?, now?)` returns the server-compiled text;
the effective cap is the *tighter* of the caller's `max_bytes` and the plan's `snapshotMaxBytes`
— a caller can shrink but never grow past the plan. `probe()` is the healthz check used by
`board_client_for` and by `swarm-board healthz`.

`RemoteBoardTransport` re-validates every caller-controlled value client-side before it reaches
the wire (trial id, `post_NNNNNN` refs, idempotency keys, tags, query, focus scopes, head sha,
post title/body) — violations refuse `peer_board_request_invalid` without a packet leaving the
process. The host-path gate mirrors the server's: an absolute POSIX path, drive path or UNC share
inside *any* caller text (post body, search query, scope, tag, idempotency key) is refused
client-side, so a 422-worthy payload is never transmitted in the first place. Detection is
delimiter-anchored on both sides — Markdown backticks/brackets/quotes, `<…>`, `,;|{}` and
whitespace all count as boundaries, and the path body may contain non-ASCII characters
(`/资料/…` is a host path), while `:` and `#` deliberately do not count so `http://…` URLs and
`#/anchor` fragments, plus ordinary relative paths (`./out`, `../x`, `~/x`,
`src/资料/x.py`), still pass.

Retries: bounded exponential backoff (`0.25 s × 2^n`, default 3 retries) only for connect
errors, timeouts and `408/425/429/5xx`; `POST` always carries `Idempotency-Key` (client-generated
`post_<uuid>` when the caller does not supply one) so a retried write replays instead of
duplicating. 4xx never retries.

## 6. `swarm-board` CLI

`swarm/swarm_board.py` is an executable (`chmod +x`, `#!/usr/bin/env python3`) thin entry over
`peer_swarm.board_remote.cli_main`. Deployments expose it to Workers as `swarm-board` — e.g. a
`ln -s …/swarm_board.py <bin>/swarm-board` or a packaged script alias; the module docstring is the
contract. It speaks only the public HTTP surface — no control-plane paths, no DB credentials, no
`orcad` concepts.

```bash
swarm-board --endpoint https://board.example.com/v1 \
            --token-file /etc/swarm/board-token --trial trial-xyz \
            post --title "claim parser" --tag claim \
                 --body $'scope=src/parser/\nttl=1800\n\nworking on it' \
                 --idempotency-key claim-parser-1
swarm-board … list [--tag claim] [--scope-prefix src/] [--since-seq N] [--limit N]
swarm-board … read post_000123
swarm-board … search "anchor text" [--scope-prefix src/]
swarm-board … healthz
```

Config resolution: `--endpoint/--token-file/--trial` flags, falling back to
`SWARM_BOARD_ENDPOINT` / `SWARM_BOARD_TOKEN_FILE` / `SWARM_BOARD_TRIAL_ID`. There are no defaults
that could silently point at the wrong service; a missing piece is a usage error, not a guess.
`post` prints the created wire post as JSON; `list`/`read`/`search` print the endpoint payload.

## 7. Failure posture

* Service down at client build ⇒ `peer_board_unreachable` at `board_client_for`, before journal.
* Service down mid-run ⇒ `peer_board_unreachable`/`peer_board_refused` Refusals; callers treat a
  Board read failure as a gap (`cold_start_board_gap`), never as an empty Board.
* Malformed post ⇒ 422 `board_post_malformed` with the classifier's `problems`; the post is not
  stored and cannot be promoted later.
* Host-absolute paths (`/…`, `C:\…`, `\\host\…`) in title/body/field text ⇒ 422
  `board_host_path_leak` — the §4.2 gate applies to embedded text, not only anchored values.
  The match is delimiter-anchored (Markdown backticks/brackets/quotes, `<…>`, `,;|{}` and
  whitespace all count as boundaries; the path body accepts non-ASCII), and `:`/`#` are
  excluded so `http://…` URLs and `#/anchor` links survive on both client and server.
* Every authenticated request is audited; `claims/expire` is idempotent (`UNIQUE(trial_id, ref)`
  on expirations) so sweeps can run on any cadence.
* Audit write failure ⇒ 503 `board_audit_unavailable` (fail-closed, never an unaudited read);
  `/healthz` probes the store (`SELECT 1`) and answers 503 `board_store_unavailable` when it is
  down, so `board_client_for`'s probe refuses a board that cannot serve.
* Malformed HTTP framing — non-numeric or negative `Content-Length`, bodies over 1 MiB — is
  rejected at the transport (`400 board_request_invalid` / `413 board_request_too_large`) with
  the connection closed; handler exceptions surface as `500 board_internal_error`, not a drop.
* Unknown POST fields are refused without echoing their names (`fieldCount` only); the search
  query is filtered server-side, host-path-gated, and never echoed.
* Audit rows store **normalized** data: `path` is the canonical route template
  (`/v1/trials/{trialId}/posts/{ref}`, `/v1/{unmatched}`), `trial_id`/`post_ref` only when they
  pass the logical-id charsets — a refused request carrying `bad%20trial` or a decoded `../etc`
  ref leaves no raw caller text in `board_audit`.

## 8. Tests

`tests/core/test_peer_remote_board.py` (40+ cases): shared contract parity vs `local_orca`
driven through *both real client adapters* (list/read/inspect/snapshot — vocabulary,
`evidence=` interception, TTL soft-expiry, `(xN)` anchor folding, UTF-8 byte bounds, hot-anchor
scale), endpoint/auth/scope/idempotency/pagination/filter/read/search/validation tests over real
HTTP, generation-scoped idempotency/retire isolation, claim lifecycle
(ttl/retire/merge_ok), cross-kind focus ordering and frequency-ranked global fails, fail-closed
audit/store/scan-limit/framing hardening, transport
retry/no-redirect/healthz tests, `board_client_for` seam tests, the §4.2 wire-payload gate over
recorded requests *and* responses plus both-dialect schema vocabulary, token-file permission
tests, the `mint-token` exclusive-`0600`/PG-driver-gate CLI tests, the Postgres dialect checks,
and the `swarm-board` CLI end-to-end. `tests/core/test_peer_multi_host_contract.py` pins the C0 plan
schema and the fail-closed selection seam (remote_http now selects the real backend).

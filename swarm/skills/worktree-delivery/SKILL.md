---
name: worktree-delivery
description: >-
  Verify and deliver completed Orca worktree changes: verification, integration into a
  confirmed target branch (with an independent review only when required), optional authorized
  deployment, and non-destructive cleanup by default (physical removal only on explicit request).
  Use for merge, delivery or worktree-cleanup requests; not for starting new work or automatic
  service operations.
---

# Worktree delivery

Read this skill in full for delivery tasks. Paths are relative to this file. A commit, integration,
push, deployment and deletion are separate outcomes and permissions. Do not infer permission for
all of them from “work is done”. Load the selected executable's version-matched Orca CLI guide
(`orca skills get orca-cli`; this checkout does not vendor `orca/skills/`) before Orca state
operations.
On access denial or connection failure, stop affected operations; do not automatically escalate,
switch runtimes or restart despite upstream discovery suggestions.

## 1. Establish the target and scope

Run the read-only preflight once before planning the merge; `data.ready == false` is fail-closed —
resolve every `data.reasons` entry (`data.notes` is non-blocking). It covers worktree identity,
cleanliness of the delivery worktree and primary checkout, the primary-checkout boundary and
optional base/remote facts:

```bash
python3 -B <swarm>/delivery_closeout.py preflight --repo <worktree> [--worktree <sel>] [--base <ref>] [--remote <name>]
```

Execution host, submodule-pointer review and the intended integration branch/method remain policy
judgements — the script reports facts, it does not choose them; “main branch” does not necessarily
mean a branch named `main`.

`worktree_dirty` has exactly one exception, and it is manual-only: a Task Workbench Deliver launch
whose instruction declares `commit authorized` **and** carries the provenance line `Commit
authorization provenance: the operator ticked the commit option in the manual Deliver
confirmation for this launch.` — both must be present (issue #728). The grant booleans alone do
not qualify: an automatic launch's policy grant can print an identical `commit authorized` fact,
so only the provenance marker separates the operator's tick from it. Even with both, the agent
must finish the review and verification steps first, commit and push only what that declaration
covers, and re-run `preflight` before integrating. Every other `worktree_dirty` result —
including any automatic delivery, ticked or not — stays fail-closed: report it and stop.

- Detached HEAD is normal for pinned submodules. Before creating new commits, establish an approved
  branch or durable reference; do not imply existing detached commits immediately disappear.
- A changed submodule checkout is not automatically an error. Review the exact gitlink delta and
  ensure referenced objects are available on the intended remote before publishing the parent.
- Preserve unrelated changes and evidence. Do not automatically stash, reset, clean or delete.
- Follow task workspace-isolation policy; use explicit Orca IDs, not active/current targets.

## 2. Verify the change

Run relevant deterministic tests and adjacent suites; report commands, results and skipped coverage.
For `orca/` Vitest runs, target the exact affected test files or small feature directories
(`--maxWorkers=2`, `≤250` test files per batch; see
[orca test runs](../../docs/testing/orca-test-runs.md)) — never pass broad multi-feature trees
(such as all of `src/main/ipc` or `src/shared`) into one command, and do not truncate output behind
`tail` in a way that drops failing file names and forces a second full run.
For bug fixes, demonstrate the regression against the old baseline where practical in an isolated
fixture/checkout. Do not temporarily revert a live shared checkout or invalidate a running source pin.
Tests need not all fail on the old version to be useful.

A `verification.json` written by `delivery_closeout.py record` at the worktree's current HEAD can
stand in for re-running identical pre-merge commands. Check it read-only before deciding:

```bash
python3 -B <swarm>/delivery_closeout.py check --repo <worktree> --verification <path>
```

`data.reusable == true` means records are grouped by `(headSha, cwd, command)`, every group's
newest record by `finishedAt`/record order is bound to the current HEAD and passed, the tree is
clean and every cited log still hashes to its recorded digest; cite the covered commands
(`data.commands`) instead of repeating them, and `data.superseded` names failed records a later
same-key pass replaced. `reusable == false` is fail-closed — read `data.reasons` and re-run the
commands for real. Reuse is never allowed when the check refuses (HEAD drift, dirty tree, a
latest failed record, missing or tampered log), when review fixes changed the code, or when the
merged result needs post-integration verification.

Inspect actual dependencies and documented test environments before assuming packages are missing.
Do not download, install or replace dependency links silently. Reuse only verified compatible inputs.
Delivery does not add an external independent review by default: the verification above — the
actual diff plus a reusable `verification.json` check — is the review. Obtain an independent
review of the change only when the user or the task explicitly asks for one, or when review
credentials exist but HEAD has drifted: a delivery carrying a reviewed HEAD (`reviewedHead`) that
no longer matches the live HEAD owes a review of only the `reviewedHead..HEAD` increment before
integrating or merging. When neither the user nor the task names a reviewer, do not default to
spawning a bare `codex exec`: first run
the read-only `orca agent recommend --json` and pick a top-ranked candidate from `rankedCandidates`
that is `eligible: true` and can perform a read-only review, preferring a reviewer different from
the primary author when possible. Only when `orca agent recommend` is unavailable or returns no
eligible candidate may you fall back to another locally available read-only reviewer, and the
report must name the reviewer used and the basis for the choice (§6). Scope the
review to problems **introduced by this diff that affect correctness or safety in production**;
pre-existing issues, style and docs wording are non-blocking — report them, do not fix them
before merging. Run the review **once**: fix the blocking findings, then re-run the tests and
deliver without a second review round unless the fix itself is large or risky. Apply
[test-discipline](../test-discipline/SKILL.md) both during review **and whenever adding or updating
tests to fix review findings** (not as a one-off cleanup pass): check test proportionality
alongside coverage and remove or consolidate redundant tests (static tables/copy/pass-through glue,
mirrored suites, or cross-layer duplicate assertions) before landing — a ratio observation alone
does not block.

UI-level evidence is a separate contract, not a screenshot script: `tests/e2e` publishes it through
the shared capture helper (`captureEvidence` / `startScenarioEvidence`, enabled by
`ORCA_CAPTURE_EVIDENCE=1`, recording also needs `ORCA_E2E_EVIDENCE_RECORDING=1`), which writes
`pr-evidence/<slug>/` with a hashed manifest. A spec that builds its own evidence path, encoder
invocation or CDP screencast is rejected by `orca/config/scripts/pr-e2e-evidence-capture.test.mjs`;
read [the e2e evidence contract](../../docs/testing/e2e-evidence.md) before reporting what a run
proved.

### Reusing a prepared dependency tree

A fresh Orca worktree never contains `node_modules` (pnpm's virtual store and native builds are
untracked). Installing another copy is not the default: first reuse the prepared tree from a
checkout of the same repository, which is what this workspace already does on its build hosts.

Preconditions — all four, or report the gap instead of linking:

1. same execution host, OS and CPU architecture as the prepared checkout;
2. same Node ABI: compare `node -v` and the pnpm version from `packageManager`;
3. identical lockfile: compare `sha256sum pnpm-lock.yaml` in both trees;
4. the prepared tree's own native check passes before linking (see step 3).

Steps (repository-relative; adapt paths, never copy private host paths into a public repo):

```bash
# 1. confirm the source tree, then link the prepared tree into the new worktree
readlink -f <prepared>/node_modules && sha256sum <prepared>/pnpm-lock.yaml pnpm-lock.yaml
ln -s <prepared>/node_modules node_modules

# 2. prove the link resolves where the tools look (repo scripts resolve under projectDir)
ls -l node_modules/node-pty node_modules/electron

# 3. read-only native/runtime check BEFORE running any suite; it may want to rebuild
node config/scripts/ensure-native-runtime.mjs --check-only

# 4. verify, serially against the shared tree
corepack pnpm tc
corepack pnpm test <targeted paths>
```

Do not:

- let a check or test run a rebuild into the shared tree (`pnpm install`, `node-gyp`) without
  explicit authorization — if `--check-only` reports a rebuild is needed, stop and ask;
- run suites in two worktrees at once against the same `node_modules` (shared `.vite`/`.cache`);
- edit the prepared tree to make the link work; report the incompatibility instead.

Record as evidence: `readlink -f` result, both lockfile hashes, `node -v`, pnpm version and the
`--check-only` output. If linking is refused or the check fails, the fallback is a store-reusing
install (`corepack pnpm install --offline --frozen-lockfile`), which still needs authorization
because it writes into the worktree and may rebuild native modules.

## 3. Integrate with one writer

Use the repository's approved PR/MR, merge, fast-forward or squash workflow. Verify both source and
target revisions and worktree ownership before writing. Do not switch to a branch checked out in
another worktree. Rebase is not a default: never rewrite shared or pinned history without permission.
Resolve conflicts explicitly, then run tests on the integrated result rather than relying only on
branch tests. Publish only to the authorized remote/branch.

For submodules, verify the submodule commit is remotely available before pushing its parent pointer.
Landing on the submodule default branch is required only when the repository's delivery policy says
so; remote availability and merge completion are different checks.

### Merge-train staged delivery (Auto Evolve `mergeTrain` policy)

When the delivery instruction says the **peer merge train owns the merge**, this flow ends at an
open, verified pull request: create or update the PR so its head is the reviewed HEAD, confirm it
is open and mergeable, report the merge as pending the merge train, and stop. Do **not** run
`gh pr merge`, do not close the issue, do not run `record-merge`, do not mark the workspace
completed and do not archive or register the evidence archive — the train merges the PR on the
hosted platform, writes the real merge SHA back, and the post-merge closeout performs every
remaining step. A merge-train delivery that merged, closed or archived by hand has written around
the queue's fencing; report it instead of repeating it.

## 4. Deploy only if authorized

Read the target deployment runbook. Inventory live terminals, Workers, pending operations and jobs;
resolve unsafe/unknown activity before restart. Build with the supported reproducible build process
and lockfile versions, preserving all required artifacts and integrity metadata.

Stage a new validated artifact, keep the previous artifact and configuration, and record a rollback
procedure. Run preflight/smoke checks before switching the service. Do not replace only one bundled
file when the deployment contract requires a coherent artifact set.

After an authorized restart, verify native readiness, actual artifact identity, the original behavior
and an unchanged adjacent case. A down service is a diagnostic checkpoint, not automatic permission
to force-start it. Follow the runbook's recovery and rollback gates. Mirror private deployment-script
changes in the private source, never in public examples.

## 5. Cleanup is non-destructive by default

“Clean up” in a delivery request means non-destructive cleanup: settle only the workers that are
proven finished, then archive the workspace with `worktree archive`, and report it as retained;
leave it in place when no cleanup was asked for. Archiving keeps the checkout, Git worktree
registration, metadata, terminals and recorded trace on disk, and `worktree unarchive` restores the
row. It does not stop terminals or delete the branch; use workspace Sleep when sessions should
hibernate and resume. The same action is in the workspace context menu, and Restore is in the
worktree visibility dialog. Do not simulate an archive by editing metadata or running raw Git.

### Two different archives: the workspace row and the evidence directory

`worktree archive` is metadata only: it sets `isArchived` and records no path, no time and no file.
The **evidence archive directory** `<archive root>/<name>/` is the other thing; archiving the
workspace proves nothing about it — a delivery can report success and never create the directory
(issue #109). Which case applies is a decision this delivery states:

The verify → archive → read-back sequence is one entry point:
[`delivery_closeout.py`](../../delivery_closeout.py): `record` writes the verification record,
`closeout` validates it against the worktree's current HEAD, archives it with the logs its
records cite (`log.path` rewritten to the sealed copies) and re-reads it
(`--dry-run` plans first), and returns the comment value — writing it with `orca worktree set
--comment` and reading it back stays a delivery step; `none` declarations and lookup stay on
`delivery_archive.py`. `receipt` is the standalone read-back — archive revalidation plus the
terminal `totalCount` proof — run once after the archive (or `none`) declaration and the session
decision; `data.verified == true` is the only pass and `data.reasons` lists every failure:

```bash
python3 -B <swarm>/delivery_closeout.py receipt --root <archive root> --issue <n> [--head <sha>] [--orca <cli> --terminal-worktree <sel>] [--terminals-json <file>] [--retain-sessions "<why>"]
```

- **The archive root is deployment input**, never guessed from a parent directory, a sibling
  checkout or a same-named directory. The task supplies it; this repository states only the rule.
- **The name is mechanical**, produced by `delivery_archive.py` (`issue-<number>-<title slug>`;
  a Peer trial uses `trial-<id>-<slug>`; a UTC stamp on collision) — do not invent a name per
  session. Seven naming styles in one root is what makes the directory unfindable.
- **It is registered in two places from one decision**: `create` appends the index line and
  returns the comment value `archived: <absolute dir> at <timestamp>`; `<archive root>/index.jsonl`
  is append-only (one JSON line per decision) — the index is the registration and outlives a
  removed workspace, the comment is the pointer. The caller writes it with `orca worktree set
  --comment` and reads it back: a forgotten write is the silent gap this section exists to close.
  - **Coexistence with a `delivered:` completion line**: when delivery also records a
    `delivered: PR #<n> ...` status line in the workspace comment (for example, Task Workbench
    Deliver Step 7), put the `archived: ...` declaration on its **own separate line** (`\n` after
    `delivered: ...`), never after `;` on the same line — `delivery_archive.parse_comment` matches
    `^archived: ...$` per line (`re.MULTILINE`), so same-line text makes the pointer unparsable.
- **Two-phase handoff and missing archive root**: an earlier Coordinator Run that already wrote a
  report and evidence into a Run subdirectory without registering in `<archive root>/index.jsonl`
  is still registered at delivery — run `delivery_archive.py create` (or `delivery_closeout.py
  closeout`) against `<archive root>` with the final report and evidence files. If the launch
  supplies **no** `<archive root>`, do not guess one from disk, do not present `worktree archive`
  (`isArchived`) as an evidence archive, preserve any existing `archived: ...` comment line, and
  report the gap under `Unfinished`.
- **No evidence archive is a value, not a default.** When the task genuinely produces none, record
  it: `python3 <swarm>/delivery_archive.py none --root <archive root> --issue <n> --worktree
  <repoId>::<path> --reason "<why>"` appends `kind: "none"` and returns `archived: none (<why>)`
  for the comment. An empty field or a silent omission is not a declaration.
- **Reverse lookup is by index, never by directory name**:
  `python3 <swarm>/delivery_archive.py lookup --root <archive root> --issue <n>` (or
  `--worktree <repoId>::<path>`, or `--trial <trial id>`; exactly one) returns `archived`
  (directory, manifest and digest verify), `none` (declared absent, with its reason),
  `unverified` (registered but no longer matching, or a crash-fragment index tail) or `unknown`
  (nothing was ever declared). `unverified` is not `none`, and `unknown` is not "no archive": it
  is "no step was responsible", the failure this section exists to prevent; the index is
  append-only, so a disappeared directory becomes `archived: unverified (<reason>)` in the
  comment — never a rewritten or deleted index line.

A Task Workbench delivery instruction that was launched with `archiveAfter` owns a different order:
send the delivery report first, then archive once as the last step, and if that archive fails report
the failure without changing the delivery verdict (`swarm/docs/design/task-workbench/README.md` §7.12.3).
However, `archiveAfter` runs **only** when every authorized step succeeded, Step 7 marked the
workspace completed, and no stop condition was triggered. If delivery fails or stops early for any
reason — such as verification failure, a PR merge conflict (`CONFLICTING`), failing checks, missing
approval, or an unfinished authorized step — or when integration is still pending (`noPullRequest`
or `mergeTrain`), you **must skip** `worktree archive`, keep the workspace visible for conflict
resolution or follow-up, and explain in the delivery report why archiving was skipped. When merging
was not authorized (`mergePullRequest: false`, PR left open for review), leaving the PR unmerged is
expected rather than a stop condition, so `archiveAfter` still applies only after PR creation/update
and all other authorized steps succeed. This exception is scoped to that instruction; every other
delivery still archives when cleanup is requested, and reports it as retained.

### Remote compute sessions are reclaimed before the workspace is put away

A delivery that used `orca compute` may still hold live remote GPU sessions; they bill until
released and survive `worktree archive` (which is metadata only). Before archiving or removing
the workspace — and at Run retirement — run the ownership sweep:

```bash
python3 -B <swarm>/compute_lifecycle.py reclaim --run <run_id> --worktree <repoId>::<path>
```

It resolves the caller's owner context (`ORCA_WORKTREE_ID`, the bound Run via
`orchestration run-current`, `ORCA_TASK_ID`/`ORCA_RUN_ID`), lists live sessions from
`orca compute list` merged with `~/.orca/compute/ownership.json`, and calls `compute down` on
every owned session **not** marked `keepAlive`. `keepAlive` sessions are reported, never
released. Exit `1` means at least one session is not confirmed released — that is a blocking
prompt, not a warning to skip: resolve it (retry `down`, or confirm the provider already
reclaimed it) before continuing. `--dry-run` prints the plan without releasing, and `owned`
lists the matches read-only. Sessions whose owner was never recorded cannot be found this way —
that is why `compute up` auto-injects `ORCA_WORKTREE_ID`/bound-Run context and the compute-gpu
skill requires an explicit `owner`.

### The sessions outlive the archive, so delivery states what happened to them

`worktree archive` is metadata only: it stops no terminal, and a PTY held by the agent daemon has no
idle timeout, so a delivered-and-archived workspace can keep an agent TUI resident for hours at 0.0%
CPU (issue #208). The resource manager now lists those rows under their own `Archived workspaces`
heading with the memory they still hold, which makes the residue visible but does not reclaim it.
Reclaiming is this delivery's decision, stated once, in the report:

- **Nothing in that workspace must stay resumable** → release its sessions:
  `orca terminal close --worktree id:<repoId>::<path> --all --json`, then prove it through `receipt`
  (`--orca <cli> --terminal-worktree ...`): `data.sessions.total_count` must be `0`
  (`sessions_remaining` means the release did not take), and a claimed process stop still needs a
  host-process check under that path. Report
  `released sessions: N` with the bulk receipt's `stopped` count and its `retiredSurfaces` fact, plus
  the `ptyStopVerdict` / `ptyStopReason` pair when it says the stop could not be proven — `ptyKilled`
  belongs to a single-terminal close, not this bulk result. A stop the receipt did not confirm stays
  `unknown`, never `released`.
- **The trace must stay resumable** — an unfinished branch of the work may be picked up from that
  workspace, or that issue tab must keep offering its resume entry → retain it and report
  `retained sessions: N (<why>)`, the same reason declared to `receipt` as `--retain-sessions`.
  Never release and then describe the workspace as resumable.
- One of those two lines belongs in every delivery report (§6), including deliveries that released
  nothing. An omitted line is the silent gap this rule closes: it is how a finished workspace comes
  to sit in the process tree with nobody having decided that it should.

Sequence the closeout so a terminal close can never truncate it: finish the evidence archive,
write the workspace comment back (`delivered:` and `archived:` on their own lines), run
`worktree archive`, and only then release sessions, run `receipt` and write the report. When the
delivery itself runs inside the workspace it closes, keep the delivery terminal alive —
`orca terminal close --worktree id:<repoId>::<path> --all --exclude-self --json` skips the caller's
own terminal (read from `ORCA_TERMINAL_HANDLE`) — and declare the survivor to `receipt` as
`--retain-sessions "<why>"`: `data.sessions.total_count` then counts that one retained session,
which is a declared value, not a `sessions_remaining` failure. Report it as `retained sessions: 1
(delivery terminal …)`. `--exclude-self` is rejected without `--all` or outside an Orca terminal;
a plain `--all` issued from another workspace is unchanged.

Make that decision knowing what a release costs: `terminal close --worktree <sel> --all` durably
removes that workspace's terminal tabs, layouts and agent-resume records, and nothing restores its
`terminal-history` entries (see below). Archiving keeps its existing meaning — this step neither
widens nor redefines it, and “the workspace is archived” is never evidence that its sessions were
stopped.

The resource manager's own `Archived workspaces` section exists for the case where the workspace must
stay wakable but its memory should come back: its release action sleeps the sessions (the PTY
processes stop; tab records, layouts and scrollback stay), which is not the same as the `close`
above. A delivery that used it reports `retained sessions: N (<why>)` with the reason
`asleep, still resumable` — the tab records still exist, so calling that `released` would overstate
what happened.

Physical removal (`worktree rm`) is a separate, destructive outcome that needs an explicit
instruction naming the workspace, or an explicit “delete it / reclaim the disk”. Do not infer it
from “done”, “clean up”, “ship it” or a merged PR. Removal deletes the checkout, its retained agent
rows and the terminal scrollback a recorded trace points at (issue #31); archiving is what keeps
that record while taking the row out of the active list. Never substitute `worktree rm` for an
archive.

Before **physical** removal, verify:

- the history decision is made and recorded before terminals are closed or the workspace is removed:
  whether this task's workspace identity, agent sessions and resume entries must stay reachable from
  its issue tab — if they must, this is an archive, not a removal (see below);
- the authorized integration/publication is complete (for squash, use the accepted review and
  integrated diff/tests rather than only ancestry);
- no uncommitted/untracked work, private evidence or unpushed commits would be lost;
- no live or unresolved Agent/Worker/job, pending request, worktree child or deployment depends on it;
- evidence and usage have been preserved and remaining resources have owners;
- deletion is within the user's scope and explicitly requested.

Use the selected runtime's supported worktree removal procedure with the exact ID, without default
`--force`. Never remove a main checkout. Use safe branch deletion only after verifying it is no longer
needed or checked out. On refusal preserve and report; do not switch to raw Git removal, `-D`, force,
or lock deletion to bypass native safety. Keep rollback artifacts according to retention policy.
Worker settlement/release and strict retirement remain Coordinator-owned under the native protocol;
worktree deletion is not a substitute.

### Removal also destroys history, which no file check sees

A workspace is more than a checkout. The issue binding lives in that workspace's metadata
(`linkedTaskSourceContext`), and its agent rows, terminal layouts and resume entry points are resolved
through the workspace itself. A clean, merged, fully pushed workspace can therefore be removed with
every artifact check above green and still take its history with it. Decide explicitly, before
cleanup, which case holds:

- **The history must stay reachable** → archive or Sleep, as at the top of this section; do not remove.
  The archived row leaves the active list for `Show archived` and takes no part in
  `Needs you` / `Working`, so it cannot make a finished task look active again
  (`swarm/docs/design/task-workbench/README.md` §7.2, §7.10).
- **The history is not needed, but a record is** → land the report and its pointers (session id,
  resume command) in the task's private archive first. A public repository gets a sanitized summary
  only, with no real session or terminal identifiers, private paths or resume parameters.
- **Neither** → removal is allowed, subject to the checks above.

Two losses are irreversible and are not covered by “the branch is merged and pushed”:

- `worktree rm` deletes the checkout, so the workspace, its agent rows and its resume entry go with it.
  `taskRunHistory` keeps a `deleted` identity row only — repo, item, number, worktree id, path, branch
  when known, state, timestamps, no run snapshot (issue #31 S2) — so the tab shows a `deleted` trace
  strip with agents, wall clock and tokens unknown, instead of a workspace. Data older than that
  mapping falls back to the “never started” empty tab, which is what the incident behind this section
  hit.
- `terminal close --worktree <sel> --all` *durably removes that workspace's terminal tabs, layouts and
  resume records* (`orca terminal close --help`). Nothing restores its `terminal-history` entries.

What survives is the transcript on disk and the session-search index with its resume command, and AI
Vault still lists the session — mapped to `unavailable` rather than to a workspace — and may still offer
a resume into another workspace on the same host. The loss is the workspace-scoped route: the issue
tab's workspace, its agents, its terminal layouts and its resume entry point.

**If it already happened**, recovery is cheap but partial: recreate the worktree at the *same* canonical
path, on the same host and in the same repo registration — the workspace ID is `<repoId>::<path>`, so
only an exact repoId and path reproduce it; read the returned ID back rather than assuming it. Then
resume the original session from the recorded session id or resume command, and re-link the task with
`orca worktree set --worktree id:<repoId>::<path> --issue <n>` (or `--linear-issue` when that is the
tracker). The workspace returns to that issue's tab; the removed terminal layouts, `terminal-history`
entries and deleted session records do not come back. Prefer an archive over this repair.

### Reconcile ambiguous lifecycle results

A transport result is not always the operation result. In particular, a slow filesystem or initialized
submodules can let create/remove continue after the CLI reports `runtime_unavailable`, or can leave an
initializing worktree locked. Do not immediately replay the mutation, restart the runtime, or infer
success/failure from that transport error.

- Preserve the error and timestamps, then use bounded, read-only checks against the same runtime and
  exact ID. Reconcile runtime identity, native `worktree list`/`show`, terminal inventory, the canonical
  path, `git worktree list`, local/remote refs, status, and host processes whose cwd is under the path.
- An empty terminal list does not prove every PTY or Agent exited after
  `terminal_stop_unverifiable`. Do not delete until process ownership and exit are proven. Any direct
  host process intervention requires explicit authorization; prefer graceful termination and never
  describe a missing terminal surface as a stopped process.
- A create that timed out may still own a live `git worktree add` and show `locked initializing`.
  Do not launch a duplicate create, unlock it, or remove underneath the creator. Wait boundedly; if
  the creator remains live or is blocked in uninterruptible I/O, preserve it and report the blocker.
- A list omitting the target does not prove its catalog record is gone. After removal, query the exact
  ID: if the filesystem and Git worktree/ref cleanup are complete but exact `worktree show` still
  returns stale metadata, repeat the same supported native removal without force only after the prior
  operation has settled. Require an affirmative removal receipt, then `selector_not_found` for the
  exact ID. Never edit the runtime catalog directly.
- Verify deletion separately in all relevant planes: native catalog/display, terminals/processes,
  filesystem and Git worktree metadata, local branch, and any authorized remote branch. Refresh the
  native list after the exact-ID check so the user-facing view observes the new catalog generation.

### Verify the client-facing projection after removal

Native removal notifies clients; a removal performed outside Orca — for example an explicitly
authorized `git worktree remove` after the native entry refused — emits no such event. Verify the
projection, not just Git:

- The filesystem, `git worktree list`, the local branch, the exact-ID lookup and the repo-scoped
  listing must all be clean, as above.
- Then check what a client would render. A row left in runtime metadata does not by itself create a
  workspace: the list is built from the Git listing and metadata only overlays it. It re-projects
  only when that listing fails, so a leftover row is inert, not an active workspace.
- A user-facing list that still shows the workspace after the checks above is a stale client view.
  Trigger one supported catalog refresh for that repository (a metadata write such as `worktree set`
  with its existing value notifies clients), then re-check the same view.
- Do not edit the runtime database, reset the profile, or restart the runtime to clear a cache. If
  the entry survives a refresh and a client reopen, report it as an unresolved projection defect
  with the exact IDs rather than working around it.

## 6. Report distinct outcomes

Report reviewed and integrated commits, the review status (§2) — citing existing clearance (a
Mentor Pre-Delivery go or an Auto Evolve `deliveryReceipt`), `independent review: not requested`,
or the independent reviewer chosen and the basis for it when a review ran — target
branch/remote, push status, post-integration tests,
deployed version (if any), live checks, rollback reference, cleanup performed — retained by default,
removed only when explicitly requested — including whether the client-facing projection was verified
or is still stale, resources retained and coverage gaps. Name the terminal sessions explicitly with
`released sessions: N` or `retained sessions: N (<why>)` (§5): the workspace's archive state says
nothing about them. If blocked, name the last proven step and
next owner. Do not call “committed” merged, “deployed” accepted, or an absent terminal exited.

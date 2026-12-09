---
name: test-discipline
description: >-
  Write and review high-signal tests without test bloat: plan behavioral invariants before coding,
  avoid testing static tables/copy/pass-through glue, test each invariant once at its owning layer,
  use shared contract suites for parallel implementations, and apply the reviewer deletion rubric.
  Use when adding new test files, extending parallel providers/handlers/panes, or reviewing a diff
  with substantial test changes.
---

# Test discipline

Write tests that catch real regressions that neither the typechecker nor adjacent tests catch.
More test lines are not more safety: redundant, mirrored, or implementation-mirroring tests slow
suites down, inflate review cost, and break on harmless refactors.

This skill governs **test design and proportionality** for both TypeScript/vitest (`orca/`) and
Python/unittest (`swarm/`). It complements — and never replaces or weakens —
[reliability](../../docs/testing/reliability.md), [strategy](../../docs/testing/strategy.md), and
[e2e evidence](../../docs/testing/e2e-evidence.md).

## 1. Plan behavioral invariants before writing tests

Do not default to "one new test file per modified production file". Before writing tests, list the
concrete **behavioral invariants** that could fail silently if broken (typically 3–10 items for a
feature change), and assign each invariant to **one owning layer**:

- What real failure mode does this case prevent?
- Why will neither static types (`pnpm tc` / type checks) nor an existing suite catch it?
- Which single layer is the narrowest place that proves this invariant end-to-end?

If a task spans multiple subsystems (UI + multiple new backends + docs), split the work or keep
each phase's invariant list explicit so later layers do not re-test what an earlier layer already
pinned.

**Do not pause for human sign-off on this list by default.** In autonomous or Swarm work, write
the list internally, prune anything forbidden by §2, and proceed (include the short list in your
report or commit summary for review). Only surface it for approval when the task is already in a
human-reviewed planning step or requires heavy new test infrastructure with unclear boundaries.

## 2. What NOT to test (negative rules)

Do not add dedicated unit tests for:

1. **Static declarations, lookup tables, copy, or display order**
   - Plain `Record<K, V>` / dictionary additions, search keyword lists, i18n copy strings, or
     documented tab/menu order.
   - Enforce exhaustiveness at compile time instead (for example `satisfies Record<ProviderId, ...>`
     in TypeScript) rather than writing 50+ lines of fixture scaffolding to assert a dictionary hit.
2. **Pure pass-through glue**
   - Thin IPC forwarders, preload channel bridges, or trivial store getters/setters that contain no
     branching, normalization, or authorization logic. Let types plus one integration/contract check
     cover the wiring.
3. **Cross-layer duplicates of the same invariant**
   - Test each invariant **once** at the layer that owns it.
   - Example: if a scanner/provider test already proves WAL visibility, corrupt-input fallback, and
     unpriced-cost handling, do not re-assert those same scenarios in the low-level DB reader, the
     store wrapper, and every UI pane. Keep low-level tests strictly for pure parsing/codec edge
     cases, and UI tests strictly for rendering states and race guards.
4. **Defensive "prove nothing regressed" copy-paste**
   - Adding a new enum member, field, or provider does not justify duplicating existing provider or
     consumer tests just to assert older providers kept working or to re-test the same pass-through
     flag on another provider; existing tests already pin that shared path.
   - This rule holds across **every follow-up and review-fix commit**, not only the initial PR or a
     one-off cleanup pass — fixing review findings is not a license to re-bloat tests.

## 3. Keep test code compact and structural

- **Shared contract suites over mirrored files**: when multiple implementations share an interface
  (usage providers, detail panes, stores, adapters), test shared behavior once with parameterized
  cases (`describe.each` in vitest, `subTest` in unittest) and add separate tests only for genuinely
  implementation-specific behavior.
- **Tiny `overrides`-based factories**: reuse or extract minimal helper builders instead of
  repeating 80–120 lines of mock state or object literals at the top of each test file.
- **Avoid heavy synthetic self-encoders**: do not build hundreds of lines of custom encoder logic
  solely to feed your own decoder without real-format grounding — self-written encoders can share
  the same wire assumptions as the decoder. Prefer small, sanitized real-derived fixtures plus
  targeted raw-byte edge cases (truncation, unknown tags, malformed varints).
- **Targeted runs without blind truncation**: run only the affected test files or small feature
  batches (`≤250` test files with `--maxWorkers=2` for Vitest; see
  [orca test runs](../../docs/testing/orca-test-runs.md)) instead of sweeping broad top-level
  directories, and keep failing file names visible (do not hide them behind `| tail -20` and force
  a duplicate multi-minute re-run).

## 4. Reviewer deletion rubric

During independent review, evaluate **test proportionality** alongside correctness and coverage.
Treat the following as scrutiny triggers (not blind bans):

- Added test lines exceed roughly **0.6×** added production lines (excluding pure parser/protocol
  changes where high test density is expected);
- A new test file is disproportionately larger than the production delta it covers (e.g. a 1-line
  copy or lookup-table edit backed by a 50+ line test file);
- Two or more new test files mirror the same structure and test titles with only names swapped;
- The same failure mode or pricing/state rule is asserted across three or more layers.

Apply the **deletion test** to every flagged case or file:

> *"If this test is deleted, what concrete bug escapes both the typechecker and every other test?"*

If no concrete bug can be named, request deletion or consolidation into a shared contract suite.
Implementation Workers should expect redundant tests to be rejected in review rather than rewarded.

## 5. What this skill never weakens

High-signal tests remain mandatory for:

- Binary/wire/log parsers, codecs, and malformed-input resilience;
- Incremental resume, WAL/append/truncation handling, idempotency, and deduplication;
- Accounting, billing, aggregation, and "unknown vs zero" invariants;
- Concurrency, stale-response/generation drops, and state-machine transitions;
- Security boundaries, pin/hash checks, refusal codes, and authorization gates;
- Isolated regression reproductions for real bugs.

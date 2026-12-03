import { afterEach, describe, expect, it } from 'vitest'
import type { OrchestrationDb } from '../orchestration-db'
import {
  assertBoardMember,
  assertObserver,
  resolveBoardCaller,
  type BoardCallerProof,
  type BoardCallerRuntime
} from './board-member'
import {
  createBoardTestRun,
  createBoardlessTestRun,
  insertBoardDispatch,
  insertStrictCoordinator,
  openMemoryBoardDatabase,
  refusalOf
} from './board-test-fixture'

const PANE = 'tab_w:11111111-1111-4111-8111-111111111111'
const OTHER_PANE = 'tab_w:22222222-2222-4222-8222-222222222222'
const HANDLE = 'term_w'
const TOKEN = 'launch-token-w'
const INCARNATION = 'pty_w:1'
const HOST_SCOPE = { kind: 'local', hostId: 'local' }

type LiveAuthority = {
  terminalHandle: string
  paneKey: string | null
  launchTokenHash: string | null
  processIncarnation: string | null
  hostScope: unknown
}

function liveAuthority(overrides: Partial<LiveAuthority> = {}): LiveAuthority {
  return {
    terminalHandle: HANDLE,
    paneKey: PANE,
    launchTokenHash: TOKEN,
    processIncarnation: INCARNATION,
    hostScope: HOST_SCOPE,
    ...overrides
  }
}

/** The proof `verifyOrchestrationCompatibilityCaller` would freeze for that live terminal. */
function proofOf(live: LiveAuthority): BoardCallerProof {
  return {
    terminalHandle: live.terminalHandle,
    paneKey: live.paneKey ?? '',
    launchTokenHash: live.launchTokenHash ?? '',
    processIncarnation: live.processIncarnation ?? '',
    hostScope: live.hostScope as BoardCallerProof['hostScope']
  }
}

function runtimeOf(live: LiveAuthority | null): BoardCallerRuntime {
  return { getOrchestrationDispatchAuthority: () => live }
}

describe('Board member resolution', () => {
  let db: OrchestrationDb | undefined

  afterEach(() => {
    db?.close()
    db = undefined
  })

  function open(): OrchestrationDb {
    db = openMemoryBoardDatabase()
    return db
  }

  it('resolves the matching active Dispatch of the Run as the member', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const dispatchId = insertBoardDispatch(database, {
      runId,
      handle: HANDLE,
      paneKey: PANE,
      launchTokenHash: TOKEN,
      processIncarnation: INCARNATION
    })

    const role = resolveBoardCaller(
      runtimeOf(liveAuthority()),
      database,
      runId,
      proofOf(liveAuthority())
    )
    expect(role).toEqual({ role: 'member', dispatchId, terminalId: HANDLE })
    expect(assertBoardMember(role)).toEqual(role)
    expect(refusalOf(() => assertObserver(role))).toMatchObject({
      code: 'board_observer_required',
      data: { dispatchId }
    })
  })

  it('resolves a changed pane key, incarnation or launch token as the observer', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    insertBoardDispatch(database, {
      runId,
      handle: HANDLE,
      paneKey: PANE,
      launchTokenHash: TOKEN,
      processIncarnation: INCARNATION
    })

    // A reminted pane is a different live identity, and equivalence is by leaf id, not by prefix.
    for (const live of [
      liveAuthority({ paneKey: OTHER_PANE }),
      liveAuthority({ processIncarnation: 'pty_w:2' }),
      liveAuthority({ launchTokenHash: 'launch-token-other' }),
      liveAuthority({ hostScope: { kind: 'local', hostId: 'other-host' } })
    ]) {
      expect(resolveBoardCaller(runtimeOf(live), database, runId, proofOf(live))).toEqual({
        role: 'observer'
      })
    }

    // A proof whose pane no longer matches the live terminal is not a proof of that terminal.
    expect(
      resolveBoardCaller(
        runtimeOf(liveAuthority()),
        database,
        runId,
        proofOf(liveAuthority({ paneKey: OTHER_PANE }))
      )
    ).toEqual({ role: 'observer' })
  })

  it('does not inherit membership from a released terminal or a settled Dispatch', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    insertBoardDispatch(database, {
      runId,
      handle: HANDLE,
      paneKey: PANE,
      launchTokenHash: TOKEN,
      processIncarnation: INCARNATION,
      status: 'completed'
    })

    expect(resolveBoardCaller(runtimeOf(null), database, runId, proofOf(liveAuthority()))).toEqual({
      role: 'observer'
    })
    expect(
      resolveBoardCaller(runtimeOf(liveAuthority()), database, runId, proofOf(liveAuthority()))
    ).toEqual({ role: 'observer' })
  })

  it('refuses a revoked member even while the Dispatch is still dispatched', () => {
    const database = open()
    const runId = createBoardTestRun(database).runId
    const dispatchId = insertBoardDispatch(database, {
      runId,
      handle: HANDLE,
      paneKey: PANE,
      launchTokenHash: TOKEN,
      processIncarnation: INCARNATION
    })
    database.db
      .prepare(
        `INSERT INTO orchestration_board_member_revocations (
           run_id, dispatch_id, revoked_at, authority_json, reason
         ) VALUES (?, ?, datetime('now'), '{}', 'roster cut')`
      )
      .run(runId, dispatchId)

    expect(
      refusalOf(() =>
        resolveBoardCaller(runtimeOf(liveAuthority()), database, runId, proofOf(liveAuthority()))
      )
    ).toMatchObject({ code: 'board_member_revoked', data: { runId, dispatchId } })
  })

  it('reports board_run_mismatch when the evidence points at another Run', () => {
    const database = open()
    const first = createBoardTestRun(database, { objective: 'first' }).runId
    const second = createBoardTestRun(database, { objective: 'second' }).runId
    const dispatchId = insertBoardDispatch(database, {
      runId: second,
      handle: HANDLE,
      paneKey: PANE,
      launchTokenHash: TOKEN,
      processIncarnation: INCARNATION
    })

    // The caller is a member of `second` and asks about `first`: that is a mismatch, not an observer.
    expect(
      refusalOf(() =>
        resolveBoardCaller(runtimeOf(liveAuthority()), database, first, proofOf(liveAuthority()))
      )
    ).toMatchObject({
      code: 'board_run_mismatch',
      data: { runId: first, dispatchRunId: second, dispatchId }
    })
  })

  it('fences a revoked member whose live identity changed instead of falling through to observer', () => {
    // Review P2-3: the terminal restarted, so no candidate matches the live identity — the revoked
    // Dispatch is still `dispatched` in stop grace, and §5.2 says no later admission succeeds.
    const database = open()
    const runId = createBoardTestRun(database).runId
    const dispatchId = insertBoardDispatch(database, {
      runId,
      handle: HANDLE,
      paneKey: PANE,
      launchTokenHash: TOKEN,
      processIncarnation: INCARNATION
    })
    database.db
      .prepare(
        `INSERT INTO orchestration_board_member_revocations (
           run_id, dispatch_id, revoked_at, authority_json, reason
         ) VALUES (?, ?, datetime('now'), '{}', 'roster cut')`
      )
      .run(runId, dispatchId)

    const restarted = liveAuthority({ launchTokenHash: 'new-token', processIncarnation: 'pty_w:9' })
    expect(
      refusalOf(() => resolveBoardCaller(runtimeOf(restarted), database, runId, proofOf(restarted)))
    ).toMatchObject({ code: 'board_member_revoked', data: { runId, dispatchId } })
  })

  it('judges a new Dispatch on a reused terminal by its own identity, not by the old one', () => {
    // §3.4 / issue acceptance 1: a released terminal inherits nothing. The old Dispatch is settled and
    // revoked, the new Dispatch on the same handle has its own live identity — and the old audit
    // identity must not be attributed to it.
    const database = open()
    const runId = createBoardTestRun(database).runId
    const oldDispatch = insertBoardDispatch(database, {
      runId,
      handle: HANDLE,
      paneKey: PANE,
      launchTokenHash: TOKEN,
      processIncarnation: INCARNATION,
      status: 'completed'
    })
    database.db
      .prepare(
        `INSERT INTO orchestration_board_member_revocations (
           run_id, dispatch_id, revoked_at, authority_json, reason
         ) VALUES (?, ?, datetime('now'), '{}', 'old roster')`
      )
      .run(runId, oldDispatch)

    const reusedPane = OTHER_PANE
    const newDispatch = insertBoardDispatch(database, {
      runId,
      handle: HANDLE,
      paneKey: reusedPane,
      launchTokenHash: 'second-token',
      processIncarnation: 'pty_w:2'
    })
    expect(newDispatch).not.toBe(oldDispatch)

    const live = liveAuthority({
      paneKey: reusedPane,
      launchTokenHash: 'second-token',
      processIncarnation: 'pty_w:2'
    })
    expect(resolveBoardCaller(runtimeOf(live), database, runId, proofOf(live))).toEqual({
      role: 'member',
      dispatchId: newDispatch,
      terminalId: HANDLE
    })

    // The old identity is settled, so it inherits nothing: it resolves as the observer §5.4 documents
    // (the same-UID caveat — a process can drop its evidence). What the predicate must not do is
    // attribute the new Dispatch's membership, or the old Dispatch's revocation, to it.
    const oldLive = liveAuthority()
    expect(resolveBoardCaller(runtimeOf(oldLive), database, runId, proofOf(oldLive))).toEqual({
      role: 'observer'
    })
  })

  it('never treats the pinned controller pane as a member', () => {
    const database = open()
    const run = createBoardTestRun(database)
    insertStrictCoordinator(database, run.runId, {
      terminalHandle: 'term_coordinator',
      paneKey: PANE,
      processIncarnation: INCARNATION,
      launchTokenHash: TOKEN,
      hostScope: HOST_SCOPE
    })
    insertBoardDispatch(database, {
      runId: run.runId,
      handle: HANDLE,
      paneKey: PANE,
      launchTokenHash: TOKEN,
      processIncarnation: INCARNATION
    })

    expect(
      resolveBoardCaller(runtimeOf(liveAuthority()), database, run.runId, proofOf(liveAuthority()))
    ).toEqual({ role: 'observer' })
  })

  it('refuses a Run without an enabled Board before resolving any role', () => {
    const database = open()
    const runId = createBoardlessTestRun(database)
    expect(
      refusalOf(() =>
        resolveBoardCaller(runtimeOf(liveAuthority()), database, runId, proofOf(liveAuthority()))
      )
    ).toMatchObject({ code: 'board_disabled', data: { runId } })
  })

  it('refuses an observer that calls a member method', () => {
    expect(refusalOf(() => assertBoardMember({ role: 'observer' }))).toMatchObject({
      code: 'board_observer_required',
      data: { resolved: 'observer' }
    })
    expect(assertObserver({ role: 'observer' })).toEqual({ role: 'observer' })
  })
})

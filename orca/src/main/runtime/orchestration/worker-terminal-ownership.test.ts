import { describe, expect, it } from 'vitest'
import {
  adjudicateWorkerTerminalClaim,
  decideWorkerTerminalRelease,
  resolveWorkerTerminalUserInputClaim,
  takeoverClaimIsUserReachable,
  takeoverRetainedReason,
  workerTerminalSurfaceFromEffects,
  type WorkerTerminalResourceRow
} from './worker-terminal-ownership'

const HANDLE = 'term_worker'
// A handle whose pane is still backed by a live PTY, which is what a phone's claim is resolved through.
const LIVE_HANDLE = 'term_live'

function effects(...entries: unknown[]): string {
  return JSON.stringify(entries)
}

function createdTerminal(extra: Record<string, unknown>): unknown {
  return { kind: 'terminal', role: 'agent', action: 'created', id: HANDLE, ...extra }
}

function undiscoverable(extra: Record<string, unknown> = {}): unknown {
  return createdTerminal({
    surface: 'background',
    warning: `Terminal ${HANDLE} is running, but Orca could not make it discoverable.`,
    discovery: {
      discoverable: false,
      reason: 'no_renderer',
      closeCommand: `orca terminal close --terminal ${HANDLE}`
    },
    ...extra
  })
}

function resource(
  overrides: Partial<
    Pick<WorkerTerminalResourceRow, 'ownership_state' | 'release_state' | 'retained_reason'>
  >
): Pick<WorkerTerminalResourceRow, 'ownership_state' | 'release_state' | 'retained_reason'> {
  return {
    ownership_state: 'owned',
    release_state: 'not_requested',
    retained_reason: null,
    ...overrides
  }
}

// Issue #69: the release receipt called a background surface `user_takeover`, which is the one
// reason that fences a terminal forever. The surface is recorded at worker-start, so it is read
// from there instead of inferred.
describe('workerTerminalSurfaceFromEffects', () => {
  it.each([
    ['visible', createdTerminal({ surface: 'visible' })],
    ['background', createdTerminal({ surface: 'background' })],
    ['undiscoverable', undiscoverable()]
  ] as const)('reads %s from the creation effect', (expected, effect) => {
    expect(workerTerminalSurfaceFromEffects(effects(effect), HANDLE)).toBe(expected)
  })

  // This is the contract R2 asked for: the machine-readable field decides, not the sentence next to
  // it. `worker-topology` writes `discovery` only when no renderer could adopt the terminal, so its
  // absence means "adopted", and a writer is free to reword the prose without changing a verdict.
  it('reads the structured discovery field rather than the reveal warning', () => {
    expect(
      workerTerminalSurfaceFromEffects(
        effects(
          createdTerminal({
            surface: 'visible',
            discovery: { discoverable: false, reason: 'renderer_rejected' }
          })
        ),
        HANDLE
      )
    ).toBe('undiscoverable')
  })

  it('treats an adopted terminal as no discovery record at all', () => {
    expect(
      workerTerminalSurfaceFromEffects(
        effects(createdTerminal({ surface: 'background', discovery: { discoverable: true } })),
        HANDLE
      )
    ).toBe('background')
  })

  it('ignores the reveal warning when the structured field is present', () => {
    // The writer owns the sentence and may reword it; the durable field decides. A verdict that
    // depended on the wording would decay silently the day it changed — which is what R2 asked to
    // remove, and what `worker-topology`'s `discovery` block exists for.
    expect(
      workerTerminalSurfaceFromEffects(
        effects(
          createdTerminal({
            surface: 'background',
            warning: `Terminal ${HANDLE} is running, but Orca could not make it discoverable.`,
            discovery: { discoverable: true }
          })
        ),
        HANDLE
      )
    ).toBe('background')
  })

  it('keeps the legacy bridge for rows written before the structured field', () => {
    // Why this one still reads prose: those rows are frozen JSON written by the build that predates
    // `discovery` (89 of them in the Run that filed issue #69), so the sentence in them can never be
    // reworded — and the request-stage correction that re-opens their close reads this verdict.
    // Dropping the bridge would leave every historical row permanently fenced. It retires itself as
    // those rows are released: a current writer always records the field.
    expect(
      workerTerminalSurfaceFromEffects(
        effects(
          createdTerminal({
            surface: 'background',
            warning: `Terminal ${HANDLE} is running, but Orca could not make it discoverable.`
          })
        ),
        HANDLE
      )
    ).toBe('undiscoverable')
  })

  it('does not let the legacy sentence downgrade a surface a renderer adopted', () => {
    // Guard for the combination no writer produces today (R6 §4 / W15 NIT-2): `warning` is an open
    // string on the create contract, so a row can carry both a `visible` surface and a reveal
    // sentence. Adoption is first-hand evidence and prose is not, so the bridge above may only
    // downgrade rows that recorded no adoption — the same precedence `user_takeover_adopted` applies
    // one layer up. Without that order a stray sentence would turn a presented pane into
    // `undiscoverable` and hand it back to the request-stage correction.
    expect(
      workerTerminalSurfaceFromEffects(
        effects(
          createdTerminal({
            surface: 'visible',
            warning: `Terminal ${HANDLE} is running, but Orca could not make it discoverable.`
          })
        ),
        HANDLE
      )
    ).toBe('visible')
  })

  it.each([
    ['no effects at all', undefined],
    ['empty list', '[]'],
    ['null', null],
    ['unparsable json', '{not json'],
    ['not a list', '{"kind":"terminal","id":"term_worker","surface":"visible"}'],
    ['another terminal', effects(createdTerminal({ surface: 'visible' }))]
  ])('degrades to unknown for %s', (_label, raw) => {
    const json = raw === undefined || raw === null ? raw : raw.replace(HANDLE, 'term_other')
    expect(workerTerminalSurfaceFromEffects(json, HANDLE)).toBe('unknown')
  })

  it('ignores a non-terminal effect that happens to share the handle', () => {
    expect(
      workerTerminalSurfaceFromEffects(
        effects({ kind: 'worktree', action: 'created', id: HANDLE, surface: 'visible' }),
        HANDLE
      )
    ).toBe('unknown')
  })
})

describe('takeoverClaimIsUserReachable', () => {
  it('reports whether the creation snapshot admits a pane at all', () => {
    expect(takeoverClaimIsUserReachable('visible')).toBe(true)
    expect(takeoverClaimIsUserReachable('background')).toBe(true)
    expect(takeoverClaimIsUserReachable('unknown')).toBe(true)
    expect(takeoverClaimIsUserReachable('undiscoverable')).toBe(false)
  })
})

// R2 必改 1: the claim's provenance has to take part in the decision. A pane key the renderer named
// is first-hand evidence that a pane is mounted, so it outranks a creation snapshot taken minutes
// earlier; a pane key main reverse-resolved from the public terminal handle is not that evidence.
describe('adjudicateWorkerTerminalClaim', () => {
  it('honours a claim that names a mounted pane, even over an undiscoverable snapshot', () => {
    expect(
      adjudicateWorkerTerminalClaim({ surface: 'undiscoverable', claimSource: 'renderer_pane' })
    ).toBe('takeover')
  })

  it('discounts a claim addressed only by the public terminal handle', () => {
    expect(
      adjudicateWorkerTerminalClaim({ surface: 'undiscoverable', claimSource: 'terminal_handle' })
    ).toBe('background_surface')
    // A caller that names no provenance is not first-hand evidence either.
    expect(adjudicateWorkerTerminalClaim({ surface: 'undiscoverable' })).toBe('background_surface')
    expect(
      adjudicateWorkerTerminalClaim({ surface: 'undiscoverable', claimSource: 'unknown' })
    ).toBe('background_surface')
  })

  it('honours a phone report that main tied to a live pane', () => {
    expect(
      adjudicateWorkerTerminalClaim({ surface: 'undiscoverable', claimSource: 'mobile_pane' })
    ).toBe('takeover')
  })

  it.each(['visible', 'background', 'unknown'] as const)(
    'honours every claim on a %s surface',
    (surface) => {
      for (const claimSource of [
        'renderer_pane',
        'mobile_pane',
        'terminal_handle',
        'unknown',
        undefined
      ] as const) {
        expect(adjudicateWorkerTerminalClaim({ surface, claimSource })).toBe('takeover')
      }
    }
  )
})

describe('takeoverRetainedReason', () => {
  it('records the surface fact on the row when the claim beat the snapshot', () => {
    expect(takeoverRetainedReason('undiscoverable')).toBe('user_takeover_adopted')
  })

  it('keeps the ordinary label for every other surface', () => {
    expect(takeoverRetainedReason('visible')).toBe('user_takeover')
    expect(takeoverRetainedReason('background')).toBe('user_takeover')
    expect(takeoverRetainedReason('unknown')).toBe('user_takeover')
  })
})

// The half of 必改 1 that lives in the RPC handler: it is the only place that knows whether the pane
// key came from the renderer or from a reverse lookup of a public handle.
describe('resolveWorkerTerminalUserInputClaim', () => {
  const runtime = {
    getStructuredWorkerPaneKeyForSession: (sessionId: string) =>
      sessionId === 'session_worker' ? 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : null,
    getTerminalPaneKey: (handle: string) =>
      handle === HANDLE || handle === LIVE_HANDLE
        ? 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
        : null,
    // Deliberately narrower than the non-live lookup: a closed pane answers nothing here, which is
    // the constraint a phone's claim lives under.
    getLiveTerminalPaneKey: (handle: string) =>
      handle === LIVE_HANDLE ? 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : null
  }

  it('takes a renderer-supplied pane key as first-hand evidence', () => {
    expect(
      resolveWorkerTerminalUserInputClaim(
        { paneKey: 'tab_renderer:cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
        runtime
      )
    ).toEqual({
      paneKey: 'tab_renderer:cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      claimSource: 'renderer_pane'
    })
  })

  it('treats a structured session the renderer named as first-hand evidence too', () => {
    expect(resolveWorkerTerminalUserInputClaim({ sessionId: 'session_worker' }, runtime)).toEqual({
      paneKey: 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      claimSource: 'renderer_pane'
    })
    // Unresolvable session: no pane to address, so no claim at all.
    expect(resolveWorkerTerminalUserInputClaim({ sessionId: 'session_other' }, runtime)).toBeNull()
  })

  it('marks a claim resolved from the public terminal handle as a reverse lookup', () => {
    expect(resolveWorkerTerminalUserInputClaim({ terminal: HANDLE }, runtime)).toEqual({
      paneKey: 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      claimSource: 'terminal_handle'
    })
    expect(resolveWorkerTerminalUserInputClaim({ terminal: 'term_unknown' }, runtime)).toBeNull()
    expect(resolveWorkerTerminalUserInputClaim({}, runtime)).toBeNull()
  })

  // R5 M1: the phone has a keystroke to show and no pane key to show it with, so the provenance has
  // to come from the authenticated connection the report arrived on.
  it('treats a paired phone report on a live pane as first-hand evidence', () => {
    expect(
      resolveWorkerTerminalUserInputClaim({ terminal: LIVE_HANDLE }, runtime, {
        mobileClient: true
      })
    ).toEqual({
      paneKey: 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      claimSource: 'mobile_pane'
    })
  })

  it('requires a live pane for the phone, not just a resolvable handle', () => {
    // The same handle resolves through the non-live lookup and not through the live one, so the
    // claim keeps the discounted shape instead of fencing a row nobody is typing in.
    expect(
      resolveWorkerTerminalUserInputClaim({ terminal: HANDLE }, runtime, { mobileClient: true })
    ).toEqual({
      paneKey: 'tab_worker:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      claimSource: 'terminal_handle'
    })
    expect(
      resolveWorkerTerminalUserInputClaim({ terminal: LIVE_HANDLE }, runtime, {
        mobileClient: false
      })?.claimSource
    ).toBe('terminal_handle')
  })
})

describe('decideWorkerTerminalRelease reasons', () => {
  it('still fences a real user takeover', () => {
    expect(
      decideWorkerTerminalRelease(
        resource({ ownership_state: 'user_owned', retained_reason: 'user_takeover' })
      )
    ).toEqual({ action: 'retained', reason: 'user_takeover' })
  })

  it('reports a takeover that overtook an undiscoverable snapshot as such', () => {
    expect(
      decideWorkerTerminalRelease(
        resource({ ownership_state: 'user_owned', retained_reason: 'user_takeover_adopted' })
      )
    ).toEqual({ action: 'retained', reason: 'user_takeover_adopted' })
  })

  it('never lets a hand-repaired user_owned + background_surface row promise a close', () => {
    // No writer produces this pair (see the arm's comment). Reading it as `background_surface`
    // would answer "retry worker-release to close it" for a row release can never close.
    expect(
      decideWorkerTerminalRelease(
        resource({ ownership_state: 'user_owned', retained_reason: 'background_surface' })
      )
    ).toEqual({ action: 'retained', reason: 'user_takeover' })
  })

  it('reads the recorded external reason instead of inventing one', () => {
    expect(
      decideWorkerTerminalRelease(resource({ ownership_state: 'external', retained_reason: null }))
    ).toEqual({ action: 'retained', reason: 'external_terminal' })
    expect(
      decideWorkerTerminalRelease(
        resource({ ownership_state: 'external', retained_reason: 'legacy_ambiguous' })
      )
    ).toEqual({ action: 'retained', reason: 'legacy_ambiguous' })
  })

  it('keeps the rest of the table unchanged', () => {
    expect(decideWorkerTerminalRelease(resource({ release_state: 'released' }))).toEqual({
      action: 'already_released'
    })
    expect(decideWorkerTerminalRelease(resource({ ownership_state: 'transferred' }))).toEqual({
      action: 'retained',
      reason: 'ownership_transferred'
    })
    expect(decideWorkerTerminalRelease(resource({}))).toEqual({ action: 'proceed' })
  })
})

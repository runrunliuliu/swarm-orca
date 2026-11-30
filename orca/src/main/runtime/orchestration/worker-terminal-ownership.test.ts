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
// from there instead of inferred — and every rule below is one row, because the decision is a table.
const WARNING = `Terminal ${HANDLE} is running, but Orca could not make it discoverable.`
const reported = (extra: Record<string, unknown> = {}) =>
  effects(createdTerminal({ surface: 'visible', ...extra }))
const offscreen = (extra: Record<string, unknown> = {}) =>
  effects(createdTerminal({ surface: 'background', ...extra }))
const ADOPTED = { discovery: { discoverable: true } }

const SURFACE_CASES: readonly (readonly [string, string | null | undefined, string])[] = [
  ['a reported surface', reported(), 'visible'],
  ['an off-screen surface', offscreen(), 'background'],
  ['an undiscoverable surface', effects(undiscoverable()), 'undiscoverable'],
  // R2's contract: the machine-readable field decides, not the sentence next to it.
  [
    'a no-renderer record on a reported surface',
    reported({ discovery: { discoverable: false, reason: 'renderer_rejected' } }),
    'undiscoverable'
  ],
  // `worker-topology` writes `discovery` only when no renderer could adopt the terminal, so an
  // adopted record is what wins when the writer's prose sits next to it.
  ['an adopted record with no prose', offscreen(ADOPTED), 'background'],
  [
    'an adopted record next to reveal prose',
    offscreen({ ...ADOPTED, warning: WARNING }),
    'background'
  ],
  // The only record the 89 rows behind issue #69 carry: frozen JSON written before `discovery`
  // existed, so its sentence can never be reworded and the prose bridge has to stay for them.
  ['the pre-`discovery` sentence alone', offscreen({ warning: WARNING }), 'undiscoverable'],
  // Guard for the shape no writer produces today but the contract allows (R6 §4 / W15 NIT-2):
  // adoption is first-hand evidence, prose is not, so the bridge may only downgrade non-adoptions.
  ['reveal prose next to a reported surface', reported({ warning: WARNING }), 'visible'],
  ['no effects at all', undefined, 'unknown'],
  ['an empty list', '[]', 'unknown'],
  ['null', null, 'unknown'],
  ['unparsable json', '{not json', 'unknown'],
  [
    'an object that is not a list',
    '{"kind":"terminal","id":"term_worker","surface":"visible"}',
    'unknown'
  ],
  ['a list naming another terminal', reported({ id: 'term_other' }), 'unknown'],
  [
    'a non-terminal effect sharing the handle',
    effects({ kind: 'worktree', action: 'created', id: HANDLE, surface: 'visible' }),
    'unknown'
  ]
]

describe('workerTerminalSurfaceFromEffects', () => {
  it.each(SURFACE_CASES)('reads %s as %s', (_label, raw, expected) => {
    expect(workerTerminalSurfaceFromEffects(raw, HANDLE)).toBe(expected)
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
  it.each(['renderer_pane', 'mobile_pane'] as const)(
    'honours a %s claim even over an undiscoverable snapshot',
    (claimSource) => {
      expect(adjudicateWorkerTerminalClaim({ surface: 'undiscoverable', claimSource })).toBe(
        'takeover'
      )
    }
  )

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

  it('honours every claim on a surface a user could reach', () => {
    for (const surface of ['visible', 'background', 'unknown'] as const) {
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
  })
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
  it.each(['user_takeover', 'user_takeover_adopted'] as const)(
    'still fences a %s record',
    (retainedReason) => {
      expect(
        decideWorkerTerminalRelease(
          resource({ ownership_state: 'user_owned', retained_reason: retainedReason })
        )
      ).toEqual({ action: 'retained', reason: retainedReason })
    }
  )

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

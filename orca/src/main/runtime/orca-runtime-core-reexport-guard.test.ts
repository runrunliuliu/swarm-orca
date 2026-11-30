// Why this file exists: `orca-runtime-core.ts` starts with `// @ts-nocheck`, so the re-export block
// that keeps the reveal-recovery facade at its old import path is not type-checked at all. Renaming
// or deleting a symbol in `orca-runtime-terminal-reveal-recovery.ts` without editing that block
// therefore emits no diagnostic from the facade side, and the 46 importers of the facade read a
// degraded symbol instead (issue #69 review, NIT-3). This file is the guard: it is an ordinary
// checked module, so the mismatch becomes a `tsc` error.
//
// Why the expected types are written out here instead of `typeof impl.someSymbol`: a swallowed
// unresolved re-export inside the nocheck file does not surface as a type that any predicate can
// see — the degraded symbol still accepts every assignment and every argument list, so an assertion
// that pits the facade against the implementation compares the two through a relation that treats
// the degradation as identical (measured: with `createTerminalRevealWarning` renamed in the
// implementation, a paired `Equal<typeof core.…, typeof impl.…>` assertion stayed green while every
// consumer read the broken symbol). Comparing against a concrete literal type is what makes a
// wrong-symbol facade a diagnostic, and the `impl.` references below are what make a rename or a
// deletion in that module one.
import { describe, expect, it } from 'vitest'
import * as core from './orca-runtime-core'
import * as impl from './orca-runtime-terminal-reveal-recovery'

// Why the identity test and not `const f: T = core.f`: assignability is one-way and a degraded
// symbol satisfies every target type, so an annotation accepts exactly the state being guarded.
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Assert<T extends true> = T

// The facade contract, spelled out. These are the only places that need editing when the
// reveal-recovery surface legitimately changes; a reconciliation that forgets the facade fails here.
type ExpectedReason =
  | 'no_renderer'
  | 'renderer_unavailable'
  | 'renderer_timeout'
  | 'renderer_rejected'
type ExpectedDescription = {
  reason: ExpectedReason
  rendererRecoverable: boolean
  commands: { list: string; focus: string; close: string }
}

export type ReasonCodePrefixReexported = Assert<
  Equal<typeof core.TERMINAL_REVEAL_REASON_CODE_PREFIX, 'Reason code:'>
>
export type ClassifierReexported = Assert<
  Equal<typeof core.classifyTerminalRevealFailure, (error?: unknown) => ExpectedReason>
>
export type RecoveryDescriptionReexported = Assert<
  Equal<
    typeof core.describeTerminalRevealRecovery,
    (handle: string, error?: unknown) => ExpectedDescription
  >
>
export type WarningBuilderReexported = Assert<
  Equal<typeof core.createTerminalRevealWarning, (handle: string, error?: unknown) => string>
>
export type FailureReasonReexported = Assert<
  Equal<core.TerminalRevealFailureReason, ExpectedReason>
>

describe('orca-runtime-core facade for the reveal-recovery surface', () => {
  // Why a runtime assertion as well: `tsc` is not run by every local workflow, while this file is
  // always collected. A facade pointing at a symbol that does not exist throws at ESM
  // instantiation; if it resolved to something else instead, this names it.
  it('re-exports the implementation bindings themselves, not copies', () => {
    expect(core.TERMINAL_REVEAL_REASON_CODE_PREFIX).toBe(impl.TERMINAL_REVEAL_REASON_CODE_PREFIX)
    expect(core.classifyTerminalRevealFailure).toBe(impl.classifyTerminalRevealFailure)
    expect(core.describeTerminalRevealRecovery).toBe(impl.describeTerminalRevealRecovery)
    expect(core.createTerminalRevealWarning).toBe(impl.createTerminalRevealWarning)
  })

  // Why: the guard is only worth its import while the facade is still the path production takes. If
  // the real import moves off the facade, everything above keeps passing while covering nothing.
  it('is still the path the production consumer imports from', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const dependencies = readFileSync(
      join(import.meta.dirname, 'orca-runtime-create-terminal-dependencies.ts'),
      'utf8'
    )
    expect(dependencies).toMatch(/from '\.\/orca-runtime-core'/)
    expect(dependencies).toMatch(/\bcreateTerminalRevealWarning\b/)
  })
})

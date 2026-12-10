import { describe, expect, it } from 'vitest'
import {
  formatBlockedMessage,
  isCommandLineToolsOnly,
  isSingleArchRequested,
  SINGLE_ARCH_ENV,
  universalBuildBlockers
} from './macos-build-preflight.mjs'

describe('macOS build preflight', () => {
  it('reads the single-arch env switch', () => {
    expect(isSingleArchRequested({ [SINGLE_ARCH_ENV]: '1' })).toBe(true)
    expect(isSingleArchRequested({ [SINGLE_ARCH_ENV]: '0' })).toBe(false)
    expect(isSingleArchRequested({})).toBe(false)
  })

  it('distinguishes a CLT-only toolchain from full Xcode', () => {
    expect(isCommandLineToolsOnly('/Library/Developer/CommandLineTools')).toBe(true)
    expect(
      isCommandLineToolsOnly('/Applications/Xcode.app/Contents/Developer')
    ).toBe(false)
    expect(isCommandLineToolsOnly('')).toBe(false)
  })

  it('reports the CLT runtime and missing variants as separate universal blockers', () => {
    const blockers = universalBuildBlockers({
      xcodeSelectPath: '/Library/Developer/CommandLineTools',
      missingVariants: ['sherpa-onnx-darwin-x64']
    })
    expect(blockers).toHaveLength(2)
    expect(blockers[0]).toMatch(/Command Line Tools/)
    expect(blockers[0]).toMatch(/host architecture/)
    expect(blockers[1]).toMatch(/sherpa-onnx-darwin-x64/)
  })

  it('blocks when no toolchain is selected', () => {
    expect(
      universalBuildBlockers({ xcodeSelectPath: '', missingVariants: [] })[0]
    ).toMatch(/xcode-select -p/)
  })

  it('does not block a universal build on full Xcode with both variant sets', () => {
    expect(
      universalBuildBlockers({
        xcodeSelectPath: '/Applications/Xcode.app/Contents/Developer',
        missingVariants: []
      })
    ).toEqual([])
  })

  it('names both exits in the refusal message', () => {
    const message = formatBlockedMessage({
      hostArch: 'arm64',
      blockers: ['Only Command Line Tools are selected.'],
      singleArchScript: 'pnpm run build:mac:single'
    })
    expect(message).toContain('pnpm run build:mac:single')
    expect(message).toContain('pnpm install:release')
    expect(message).toContain('universal (x64 + arm64)')
  })
})

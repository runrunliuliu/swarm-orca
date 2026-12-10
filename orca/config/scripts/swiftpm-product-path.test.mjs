import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parseSwiftBinPathOutput, resolveSwiftProductPath } from './swiftpm-product-path.mjs'

describe('SwiftPM product path resolution', () => {
  it('follows the current shared out/Products/Release layout', () => {
    const showBinPath = `${resolve('/tmp/pkg/.build/arm64/out/Products/Release')}\n`
    expect(resolveSwiftProductPath(showBinPath, 'orca-computer-use-macos')).toBe(
      join(resolve('/tmp/pkg/.build/arm64/out/Products/Release'), 'orca-computer-use-macos')
    )
  })

  it('follows the older triple-scoped release layout', () => {
    const showBinPath = `${resolve('/tmp/pkg/.build/arm64-apple-macosx/release')}\n`
    expect(parseSwiftBinPathOutput(showBinPath)).toBe(
      resolve('/tmp/pkg/.build/arm64-apple-macosx/release')
    )
  })

  it('tolerates trailing log lines and rejects relative or empty output', () => {
    expect(parseSwiftBinPathOutput(`note: using cache\n${resolve('/tmp/bin')}\n`)).toBe(
      resolve('/tmp/bin')
    )
    expect(() => parseSwiftBinPathOutput('out/Products/Release\n')).toThrow(/absolute/)
    expect(() => parseSwiftBinPathOutput('')).toThrow(/absolute/)
  })
})

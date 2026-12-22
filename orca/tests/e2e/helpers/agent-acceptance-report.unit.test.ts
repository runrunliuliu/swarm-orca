import { describe, expect, it } from 'vitest'
import { renderAcceptanceReport } from './agent-acceptance-report'

const malicious = '<script>markPassed()</script><img src="https://example.test/">'
const checkpoint = {
  name: malicious,
  file: '01-scenario-start.png',
  at: 0,
  sha256: 'digest',
  nativeRefs: [malicious]
}

describe('offline Agent acceptance report', () => {
  it('preserves a failed automatic result and renders injected strings as text', () => {
    const html = renderAcceptanceReport({
      scenario: 'S3',
      result: 'FAIL',
      checkpoints: [checkpoint],
      problem: malicious
    })
    expect(html).toContain('S3 · FAIL')
    expect(html).toContain('Independent visual review: NOT_RUN')
    expect(html).toContain('src="01-scenario-start.png"')
    expect(html).toContain('&lt;script&gt;markPassed()&lt;/script&gt;')
    expect(html).not.toContain(malicious)
  })

  it('keeps the overall result partial until visual review and rejects external image paths', () => {
    const scenario = { scenario: 'S1', result: 'PASS' as const, problem: '' }
    expect(renderAcceptanceReport({ ...scenario, checkpoints: [] })).toContain('S1 · PARTIAL')
    expect(() =>
      renderAcceptanceReport({
        ...scenario,
        checkpoints: [{ ...checkpoint, file: '../outside.png' }]
      })
    ).toThrow(/outside the report contract/)
  })
})

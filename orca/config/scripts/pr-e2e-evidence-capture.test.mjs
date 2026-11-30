import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ALLOWED_SELF_BUILT_CAPTURE,
  auditSpecs,
  findSelfBuiltCapture,
  specFilesOnDisk,
  stripDocBlocks
} from './pr-e2e-evidence-capture.mjs'

const projectDir = resolve(import.meta.dirname, '../..')

const ROUTED_SPEC = `
import { startScenarioEvidence } from './helpers/evidence-capture'
const evidence = await startScenarioEvidence({ page, electronApp, slug: 'issue-99' })
await evidence.capture('01-scenario-form.png', 'the form')
await evidence.finish({ slug: 'issue-99', issue: 99, command: 'pnpm e2e', notCaptured: [] })
`

describe('self-built capture pipeline', () => {
  it('accepts a spec that publishes through the shared helper', () => {
    expect(findSelfBuiltCapture(ROUTED_SPEC)).toEqual([])
  })

  it('rejects a spec that writes its own evidence path', () => {
    // Why: issue #99's first spec did exactly this, so its "screenshots" were not a lane-B package.
    expect(
      findSelfBuiltCapture(`const dir = path.join(process.cwd(), 'pr-evidence/issue-99')`)
    ).toEqual([expect.objectContaining({ rule: 'own-evidence-path' })])
  })

  it('rejects a spec that invokes its own encoder', () => {
    for (const source of [
      `spawn(ffmpeg, ['-f', 'x11grab', '-i', ':97'])`,
      `spawn(ffmpeg, ['-c:v', 'libx264', 'out.mp4'])`,
      `spawn(ffmpeg, ['-vf', 'fps=15', 'out.mp4'])`
    ]) {
      expect(findSelfBuiltCapture(source)).toEqual([
        expect.objectContaining({ rule: 'own-encoder' })
      ])
    }
  })

  it('does not confuse a quoted flag with an invocation', () => {
    // Why: #99's spec explains the measured X11 result and the switch behind it in plain words; the
    // guard must not force that sentence out of the file.
    const explanation = `
      const notCaptured = ['an external x11grab of :97 recorded 15 fps with a mapped window']
    `
    expect(findSelfBuiltCapture(explanation)).toEqual([])
  })

  it('rejects a spec that starts its own screencast', () => {
    expect(
      findSelfBuiltCapture(`void cdp.send('Page.startScreencast', { format: 'png' })`)
    ).toEqual([expect.objectContaining({ rule: 'own-screencast' })])
  })

  it('rejects the Playwright recordVideo option', () => {
    expect(findSelfBuiltCapture(`test.use({ recordVideo: { dir: outDir } })`)).toEqual([
      expect.objectContaining({ rule: 'playwright-record-video' })
    ])
  })

  it('ignores a doc block that names the rules', () => {
    // Why: the committed #99 spec names the helper's package shape and a measured X11 switch in
    // comments; a guard that flagged those would push the explanation out of the file.
    const prose = `
      /**
       * The package is pr-evidence/<slug>/manifest.json; an external x11grab of :97 was measured at
       * 15 fps with a mapped window. Do not call Page.startScreencast here.
       */
      export const nothing = true
    `
    expect(findSelfBuiltCapture(prose)).toEqual([])
    expect(stripDocBlocks(prose)).not.toContain('pr-evidence')
  })
})

describe('every spec on disk', () => {
  it('builds no capture pipeline of its own', () => {
    // Why exact and whole-tree: a new recorder cannot be added silently, and the message names the
    // helper rather than the rule, because the fix is always "publish through the helper".
    expect(auditSpecs(projectDir)).toEqual([])
  })

  it('keeps the allowlist exact: real files, and each entry actually needed', () => {
    for (const [spec, allowed] of Object.entries(ALLOWED_SELF_BUILT_CAPTURE)) {
      expect(existsSync(join(projectDir, spec)), `${spec} is allowlisted but absent`).toBe(true)
      expect(specFilesOnDisk(projectDir), `${spec} must be an e2e spec`).toContain(spec)
      // Reading the same bytes the audit reads keeps the exception tied to the file, not to a
      // remembered reason.
      const found = findSelfBuiltCapture(readFileSync(join(projectDir, spec), 'utf8'))
      expect(
        found.map((violation) => violation.rule),
        `${spec} no longer needs its exception (${allowed.reason})`
      ).toContain(allowed.rule)
    }
  })
})

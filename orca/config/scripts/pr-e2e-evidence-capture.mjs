import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Does a spec build its own capture pipeline instead of using the shared evidence helper?
 *
 * Why this exists: issue #99's first E2E spec wrote its own PNGs into `pr-evidence/`, and a
 * throwaway companion spec collected CDP frames and assembled them with a hand-picked ffmpeg —
 * while `tests/e2e/helpers/evidence-capture.ts` already published lane-B packages (stills + clip +
 * hashed manifest) and `helpers/electron-screencast.ts` recorded through the main process. The run
 * report then called the result "this host cannot record", which is a claim about the repository
 * that the repository contradicts. This guard makes that shape visible at review time instead of
 * in a report nobody cross-checked.
 *
 * Why not "no `page.screenshot()` in a spec": 95 specs take screenshots for attachments or visual
 * comparison, and that is not the failure being pinned. The failure is *building a recorder*, so
 * the rules below are about evidence ownership, encoder invocations, screencast loops and the
 * Electron `recordVideo` option.
 *
 * Why the prose is not the target: the committed #99 spec states the measured X11 result inside a
 * `notCaptured` string, and a reviewer needs that sentence. Comments are stripped, and each rule is
 * keyed on a call shape or on the helper import rather than on a bare keyword, so explaining a
 * measurement never trips the guard.
 */

/** Allowlisted by exact file + rule, each with the reason a reviewer can check. */
export const ALLOWED_SELF_BUILT_CAPTURE = {
  'tests/e2e/terminal-codex-cursor-jitter-repro.spec.ts': {
    rule: 'own-screencast',
    reason:
      'Cursor-jitter instrument: samples screencast frames in memory to count painted cursor cells and writes samples into its own .tmp/cursor-jitter-repro scratch dir. It publishes no evidence package and produces no clip, so the shared recorder would change what it measures.'
  }
}

/** Remove block and line comments, keeping code and string literals. */
export function stripComments(source) {
  let out = ''
  let index = 0
  while (index < source.length) {
    const char = source[index]
    const next = source[index + 1]
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 2
      out += ' '
      continue
    }
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index)
      index = end === -1 ? source.length : end
      continue
    }
    if (char === "'" || char === '"' || char === '`') {
      const quote = char
      out += char
      index += 1
      while (index < source.length) {
        const current = source[index]
        out += current
        index += 1
        if (current === '\\') {
          if (index < source.length) {
            out += source[index]
            index += 1
          }
          continue
        }
        if (current === quote) {
          break
        }
      }
      continue
    }
    out += char
    index += 1
  }
  return out
}

const HELPER_IMPORT = /from ['"]\.\/helpers\/evidence-capture['"]/
const EVIDENCE_DIR = /pr-evidence/
const SPAWNS_PROCESS = /\b(?:spawn|spawnSync|execFile|execFileSync|execSync|runFile)\s*\(/
const ENCODER_TOKEN = /\bx11grab\b|\blibx264\b|['"]-c:v['"]|['"]-vf['"]|['"]-fps_mode['"]/
const SCREENCAST_CALL = /['"]Page\.startScreencast['"]/
const RECORD_VIDEO_OPTION = /\brecordVideo\s*:/

const RULES = [
  {
    id: 'own-evidence-path',
    fires: (code) => EVIDENCE_DIR.test(code) && !HELPER_IMPORT.test(code),
    message:
      'touches pr-evidence without importing the evidence helper; use captureEvidence()/startScenarioEvidence() so the package carries a manifest'
  },
  {
    id: 'own-encoder',
    // Both halves are required: quoting an encoder flag to explain a measurement is not the same
    // act as invoking one, and only the invocation can produce a file nobody hashed.
    fires: (code) => ENCODER_TOKEN.test(code) && SPAWNS_PROCESS.test(code),
    message:
      'spawns its own encoder; the recorder owns discovery, encoding and its capture deadline'
  },
  {
    id: 'own-screencast',
    fires: (code) => SCREENCAST_CALL.test(code),
    message:
      'starts a CDP screencast itself; startScenarioEvidence()/startElectronRecording() already record the page'
  },
  {
    id: 'playwright-record-video',
    // Documented as unusable for Electron (helpers/sim-remote/README.md), so a spec that sets it is
    // dead code that looks like recording.
    fires: (code) => RECORD_VIDEO_OPTION.test(code),
    message:
      'requests the Playwright recordVideo option, which never reaches domcontentloaded for Electron; use the Electron recorder'
  }
]

/** Rule violations found in one spec's source, ignoring comments. */
export function findSelfBuiltCapture(source) {
  const code = stripComments(source)
  return RULES.filter((rule) => rule.fires(code)).map((rule) => ({
    rule: rule.id,
    message: rule.message
  }))
}

/** Every `tests/e2e/**\/*.spec.ts` as a repository-relative path. */
export function specFilesOnDisk(projectDir) {
  const specs = []
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(fullPath)
      } else if (entry.isFile() && entry.name.endsWith('.spec.ts')) {
        specs.push(fullPath.slice(projectDir.length + 1).replaceAll('\\', '/'))
      }
    }
  }
  walk(join(projectDir, 'tests/e2e'))
  return specs.sort()
}

/** Violations for the whole tree, with allowlisted entries removed. */
export function auditSpecs(projectDir) {
  const violations = []
  for (const spec of specFilesOnDisk(projectDir)) {
    const found = findSelfBuiltCapture(readFileSync(join(projectDir, spec), 'utf8'))
    for (const violation of found) {
      const allowed = ALLOWED_SELF_BUILT_CAPTURE[spec]
      if (allowed && allowed.rule === violation.rule) {
        continue
      }
      violations.push({ spec, ...violation })
    }
  }
  return violations
}

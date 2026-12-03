import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  OXLINT_SCANS,
  collectAddedLineRanges,
  diagnosticTouchesAddedLines,
  isAntiSlopDirectiveUnusedWarning,
  isMovedCode,
  isRootCodeQualityPath,
  overlapsAddedLines,
  parseAddedLineRanges
} from './check-changed-code-quality.mjs'

const orcaRoot = path.resolve(import.meta.dirname, '..', '..')
const gateScript = path.join(orcaRoot, 'config', 'scripts', 'check-changed-code-quality.mjs')

describe('changed-code quality line matching', () => {
  it('parses added and replaced hunk ranges while ignoring deletions', () => {
    const ranges = parseAddedLineRanges(
      ['@@ -10,2 +10,3 @@', '@@ -20 +21 @@', '@@ -40,4 +42,0 @@', '@@ -50 +48,2 @@'].join('\n')
    )

    expect(ranges).toEqual([
      { start: 10, end: 12 },
      { start: 21, end: 21 },
      { start: 48, end: 49 }
    ])
  })

  it('matches diagnostics that overlap any added line', () => {
    const ranges = [
      { start: 5, end: 7 },
      { start: 12, end: 12 }
    ]

    expect(overlapsAddedLines(3, 5, ranges)).toBe(true)
    expect(overlapsAddedLines(8, 11, ranges)).toBe(false)
    expect(overlapsAddedLines(12, 14, ranges)).toBe(true)
  })

  it('normalizes absolute diagnostic paths before matching', () => {
    const root = process.cwd()
    const file = 'config/scripts/check-changed-code-quality.test.mjs'
    const diagnostic = {
      filename: `${root}/${file}`,
      labels: [{ span: { line: 24 } }]
    }

    expect(
      diagnosticTouchesAddedLines(diagnostic, new Map([[file, [{ start: 24, end: 24 }]]]), root)
    ).toBe(true)
  })

  // Why: pinning --config disables nested-config discovery, so root rules that
  // mobile/.oxlintrc.json turns off would fail the gate on mobile files.
  it('lets the untyped scan discover nested configs instead of pinning the root config', () => {
    const scan = OXLINT_SCANS.find((candidate) => candidate.label === 'code quality')

    expect(scan.args).not.toContain('--config')
    expect(scan.args).not.toContain('--disable-nested-config')
  })

  // Why: import/no-duplicates was reachable only through the repo-wide CI audit, so it first
  // surfaced after push. The cycle rule stays out because CI's audit runs before the mobile install.
  it('runs the focused plugin config the repo-wide audit enforces, minus the cycle rule', () => {
    const scan = OXLINT_SCANS.find((candidate) => candidate.label === 'focused plugins')

    expect(scan.args).toContain('config/oxlint-code-quality-native-plugins.json')
    expect(scan.args).toContain('import/no-cycle')
    expect(scan.args[scan.args.indexOf('import/no-cycle') - 1]).toBe('--allow')
  })

  it('leaves Cloud source to the independent Cloud quality checks', () => {
    expect(isRootCodeQualityPath('cloud/apps/relay/src/index.ts')).toBe(false)
    expect(isRootCodeQualityPath('src/main/index.ts')).toBe(true)
  })
})

describe('moved-code exemption', () => {
  it('treats a verbatim contiguous block from the base as moved', () => {
    const base = [['const a = 1', 'items.map((item, index) => (', 'key={index}', '))']]
    expect(isMovedCode(['items.map((item, index) => (', 'key={index}', '))'], base)).toBe(true)
  })

  it('ignores indentation and whitespace changes from the move', () => {
    const base = [['    items.map((item, index) => (', '      key={index}']]
    expect(isMovedCode(['items.map((item, index) => (', 'key={index}'], base)).toBe(true)
  })

  it('does not exempt a genuinely new violation', () => {
    const base = [['const a = 1', 'const b = 2']]
    expect(isMovedCode(['rows.map((row, i) => <td key={i} />)'], base)).toBe(false)
  })

  it('does not exempt a block that is only partly present in the base', () => {
    const base = [['doThing()', 'unrelated()']]
    expect(isMovedCode(['doThing()', 'newlyAddedSideEffect()'], base)).toBe(false)
  })

  it('tolerates a few lines appended inside the moved block', () => {
    // A split commonly grows a hook dependency array when closure variables
    // become props; the moved body around it is still moved.
    const body = Array.from({ length: 20 }, (_, i) => `line${i}()`)
    const base = [body]
    const moved = [...body.slice(0, 19), 'newDep,', body[19]]
    expect(isMovedCode(moved, base)).toBe(true)
  })

  it('does not exempt when the anchor line is absent from the base', () => {
    const base = [['doThing()', 'filler()', 'other()']]
    expect(isMovedCode(['brandNewCall()', 'doThing()', 'other()'], base)).toBe(false)
  })

  it('does not exempt when most of the block is absent from the base', () => {
    const base = [['keep0()', 'keep1()', 'unrelated()']]
    const mostlyNew = ['keep0()', ...Array.from({ length: 18 }, (_, i) => `fresh${i}()`)]
    expect(isMovedCode(mostlyNew, base)).toBe(false)
  })

  it('ignores blank lines when matching', () => {
    const base = [['a()', 'b()']]
    expect(isMovedCode(['a()', '', 'b()'], base)).toBe(true)
  })

  it('never exempts an empty highlight', () => {
    expect(isMovedCode(['', '   '], [['a()']])).toBe(false)
  })
})

describe('anti-slop directive unused warning', () => {
  const root = path.resolve(import.meta.dirname, '..', '..')
  // Assembled so no line here is itself a directive the gate would scan.
  const directive = (rule) => `/* oxlint-disable ${rule} -- reason */`

  const withFixture = (firstLine, assert) => {
    const directory = mkdtempSync(path.join(root, 'config', 'anti-slop-directive-test-'))
    try {
      const file = path.join(directory, 'fixture.ts')
      writeFileSync(file, [firstLine, 'export const value = 1', ''].join('\n'))
      assert({
        message: 'Unused oxlint-disable directive (no problems were reported).',
        filename: file,
        labels: [{ span: { line: 1 } }]
      })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }

  it('exempts a suppression the root scan cannot resolve', () => {
    withFixture(directive('anti-slop/no-module-mocking'), (diagnostic) => {
      expect(isAntiSlopDirectiveUnusedWarning(diagnostic, root)).toBe(true)
    })
  })

  it('still reports an unused directive for a rule the root scan does load', () => {
    withFixture(directive('unicorn/no-array-reduce'), (diagnostic) => {
      expect(isAntiSlopDirectiveUnusedWarning(diagnostic, root)).toBe(false)
    })
  })

  it('ignores diagnostics that are not unused-directive warnings', () => {
    withFixture(directive('anti-slop/no-module-mocking'), (diagnostic) => {
      expect(
        isAntiSlopDirectiveUnusedWarning({ ...diagnostic, message: 'Unexpected any.' }, root)
      ).toBe(false)
    })
  })
})

// Why String.raw: the stub is JavaScript source, so its `\r?\n` and `\.tsx?$` regexes must stay
// backslash-escaped; a plain template literal would turn `\r`/`\n` into real characters.
const STUB_OXLINT_SOURCE = String.raw`
const { readFileSync } = require('node:fs')
const diagnostics = []
for (const file of process.argv.slice(2).filter((argument) => /\.tsx?$/.test(argument))) {
  readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .forEach((line, index) => {
      if (line.includes('gateFixtureFinding()')) {
        diagnostics.push({
          code: 'fixture/rule',
          message: 'fixture finding',
          filename: file,
          labels: [{ span: { line: index + 1 } }]
        })
      }
    })
}
process.stdout.write(JSON.stringify({ diagnostics }))
`

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function commitAll(gitRoot, message) {
  git(gitRoot, ['add', '-A'])
  git(gitRoot, [
    '-c',
    'user.name=fixture',
    '-c',
    'user.email=fixture@example.com',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--quiet',
    '-m',
    message
  ])
}

// Why this shape: orca/ inside swarm-orca is a package directory that is a plain subdirectory of
// the git root, and that is the only layout where a repo-relative diff path is not a
// package-relative one. The fixture reproduces it in isolation, or standalone with `nested: false`.
function createCheckout({ nested }) {
  const gitRoot = mkdtempSync(path.join(orcaRoot, 'config', 'changed-quality-checkout-'))
  const packageRoot = nested ? path.join(gitRoot, 'pkg') : gitRoot
  mkdirSync(path.join(packageRoot, 'src'), { recursive: true })
  // The scans resolve oxlint through a package.json, and main() refuses a root without one.
  writeFileSync(path.join(packageRoot, 'package.json'), '{"name":"fixture-checkout"}\n')
  writeFileSync(path.join(packageRoot, '.gitignore'), 'node_modules/\n')
  writeFileSync(path.join(packageRoot, 'src', 'fixture.ts'), 'export const value = 1\n')
  git(gitRoot, ['init', '--quiet'])
  commitAll(gitRoot, 'baseline')
  return { gitRoot, packageRoot }
}

// Why a stub: the finding has to come from a linter process the gate spawns, so this pins the path
// resolution and the exit classification. The real binary's rule semantics are already pinned by
// casting-code-quality.test.mjs, and stubbing keeps this test free of a prepared node_modules.
function createStubOxlint(packageRoot) {
  const stubDirectory = path.join(packageRoot, 'node_modules', 'oxlint')
  mkdirSync(path.join(stubDirectory, 'bin'), { recursive: true })
  writeFileSync(
    path.join(stubDirectory, 'package.json'),
    JSON.stringify({ name: 'oxlint', version: '0.0.0', bin: { oxlint: 'bin/oxlint.js' } })
  )
  writeFileSync(path.join(stubDirectory, 'bin', 'oxlint.js'), STUB_OXLINT_SOURCE)
}

function runGate(packageRoot) {
  return spawnSync(process.execPath, [gateScript, 'HEAD'], {
    cwd: packageRoot,
    encoding: 'utf8',
    // Why pin: on a pull_request event the gate takes its base from HEAD^1, and the fixture has
    // one commit.
    env: { ...process.env, GITHUB_EVENT_NAME: 'push', ORCA_CODE_QUALITY_BASE: '' }
  })
}

describe('changed-code quality across package and git roots', () => {
  it('resolves diff and untracked paths against the package root', () => {
    const { gitRoot, packageRoot } = createCheckout({ nested: true })
    try {
      writeFileSync(
        path.join(packageRoot, 'src', 'fixture.ts'),
        'export const value = 1\nexport const added = 2\n'
      )
      writeFileSync(path.join(packageRoot, 'src', 'untracked.ts'), 'export const untracked = 1\n')
      mkdirSync(path.join(gitRoot, 'elsewhere'), { recursive: true })
      writeFileSync(
        path.join(gitRoot, 'elsewhere', 'outside.ts'),
        'export const outside = 1\n'
      )

      const collected = collectAddedLineRanges(packageRoot, 'HEAD')

      expect(collected.gitRoot).not.toBe(packageRoot)
      expect([...collected.rangesByFile.keys()].sort()).toEqual([
        'src/fixture.ts',
        'src/untracked.ts'
      ])
      expect(collected.rangesByFile.get('src/fixture.ts')).toEqual([{ start: 2, end: 2 }])
      expect(collected.changedSourceFiles).toBe(2)
      expect(collected.unresolvedFiles).toEqual([])
    } finally {
      rmSync(gitRoot, { recursive: true, force: true })
    }
  })

  it('keeps package-relative keys when the package root is the git root', () => {
    const { gitRoot, packageRoot } = createCheckout({ nested: false })
    try {
      writeFileSync(
        path.join(packageRoot, 'src', 'fixture.ts'),
        'export const value = 1\nexport const added = 2\n'
      )
      const collected = collectAddedLineRanges(packageRoot, 'HEAD')

      expect(collected.gitRoot).toBe(packageRoot)
      expect([...collected.rangesByFile.keys()]).toEqual(['src/fixture.ts'])
      expect(collected.rangesByFile.get('src/fixture.ts')).toEqual([{ start: 2, end: 2 }])
    } finally {
      rmSync(gitRoot, { recursive: true, force: true })
    }
  })

  it('fails on a finding in an added line and names the file', () => {
    const { gitRoot, packageRoot } = createCheckout({ nested: true })
    try {
      createStubOxlint(packageRoot)
      writeFileSync(
        path.join(packageRoot, 'src', 'fixture.ts'),
        'export const value = 1\nexport const next = 2\ngateFixtureFinding()\n'
      )

      const result = runGate(packageRoot)

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('src/fixture.ts:3')
      expect(result.stdout).toContain('across 1 changed file(s)')
    } finally {
      rmSync(gitRoot, { recursive: true, force: true })
    }
  })

  it('passes and reports the file count when there is no new finding', () => {
    const { gitRoot, packageRoot } = createCheckout({ nested: true })
    try {
      createStubOxlint(packageRoot)
      writeFileSync(
        path.join(packageRoot, 'src', 'fixture.ts'),
        'export const value = 1\nexport const added = 2\n'
      )

      const result = runGate(packageRoot)

      expect(result.status).toBe(0)
      expect(result.stdout).toContain('across 1 changed file(s)')
      expect(result.stdout).not.toContain('no changed JavaScript or TypeScript')
    } finally {
      rmSync(gitRoot, { recursive: true, force: true })
    }
  })

  it('refuses to pass when a diff path does not resolve under the package root', () => {
    const { gitRoot, packageRoot } = createCheckout({ nested: true })
    try {
      // A dangling symlink is listed by git but not readable as a file: the answer is "cannot
      // tell", never "no changed files".
      symlinkSync('missing-target.ts', path.join(packageRoot, 'src', 'dangling.ts'))

      const result = runGate(packageRoot)

      expect(result.status).toBe(2)
      expect(result.stderr).toContain('src/dangling.ts')
      expect(result.stderr).toContain(`git root:     ${gitRoot}`)
    } finally {
      rmSync(gitRoot, { recursive: true, force: true })
    }
  })

  it('refuses a root that is not a package root', () => {
    const { gitRoot } = createCheckout({ nested: true })
    try {
      const result = runGate(gitRoot)

      expect(result.status).toBe(2)
      expect(result.stderr).toContain('is not an Orca package root')
    } finally {
      rmSync(gitRoot, { recursive: true, force: true })
    }
  })
})

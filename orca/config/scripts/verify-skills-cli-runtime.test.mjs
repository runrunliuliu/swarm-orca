import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)
const {
  assertUnpackCoverage,
  collectRuntimeClosure,
  runCli,
  unpackCoverageGaps,
  verifySkillsCliRuntime
} = require('./verify-skills-cli-runtime.cjs')

async function writeSkillsCliFixture(outDir, handlerSource) {
  const cliDir = join(outDir, 'cli')
  const handlerDir = join(cliDir, 'handlers')
  await mkdir(handlerDir, { recursive: true })
  await writeFile(join(cliDir, 'index.js'), "require('./handlers/skills')\n", 'utf8')
  await writeFile(join(handlerDir, 'skills.js'), handlerSource, 'utf8')
}

// Why: electron-vite empties out/main, and the CLI's tsc step is what writes the
// main-process modules the CLI requires back into it. Running the CLI first
// leaves those imports missing from the packaged artifact.
const CLI_BUILD_CHAINS = [
  { script: 'build:desktop', electronVite: 'build:electron-vite' },
  { script: 'build:release', electronVite: 'build:electron-vite' },
  { script: 'build:release:parallel', electronVite: 'build:electron-vite:parallel' },
  { script: 'test:repro:skills-cli-runtime', electronVite: 'build:electron-vite' }
]

describe('skills CLI runtime closure', () => {
  it('compiles the CLI after Electron empties out/main, then verifies it', async () => {
    const packageJson = JSON.parse(
      await readFile(new URL('../../package.json', import.meta.url), 'utf8')
    )
    for (const { script, electronVite } of CLI_BUILD_CHAINS) {
      const steps = packageJson.scripts[script].split('&&').map((step) => step.trim())
      const electronViteStep = steps.indexOf(`pnpm run ${electronVite}`)
      const cliStep = steps.indexOf('pnpm run build:cli')
      const verifyStep = steps.indexOf('pnpm run verify:built-skills-cli')

      expect(electronViteStep, `${script} must run ${electronVite}`).toBeGreaterThanOrEqual(0)
      expect(cliStep, `${script} must run build:cli after ${electronVite}`).toBeGreaterThan(
        electronViteStep
      )
      expect(verifyStep, `${script} must verify the CLI after build:cli`).toBeGreaterThan(cliStep)
    }
  })

  it('reports the missing final-artifact import and its owner', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      await writeSkillsCliFixture(root, "require('../../main/codex-cli/command')\n")

      expect(() => collectRuntimeClosure(root)).toThrow(
        /missing runtime import "\.\.\/\.\.\/main\/codex-cli\/command" from cli\/handlers\/skills\.js/
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('walks static and dynamic relative imports', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      const sharedDir = join(root, 'shared')
      await mkdir(sharedDir, { recursive: true })
      await writeSkillsCliFixture(
        root,
        "require('../../shared/first.js'); import('../../shared/second.js')\n"
      )
      await writeFile(join(sharedDir, 'first.js'), '', 'utf8')
      await writeFile(join(sharedDir, 'second.js'), '', 'utf8')

      expect(
        collectRuntimeClosure(root)
          .map((file) => relative(realpathSync(root), file))
          .sort()
      ).toEqual(['cli/handlers/skills.js', 'cli/index.js', 'shared/first.js', 'shared/second.js'])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('ignores import-shaped text in comments and strings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      await writeSkillsCliFixture(
        root,
        [
          "// require('../../missing-comment.js')",
          'const message = "import(\'../../missing-string.js\')"',
          "const template = `require.resolve('../../missing-template.js')`"
        ].join('\n')
      )

      expect(collectRuntimeClosure(root)).toHaveLength(2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('can inspect a cross-arch artifact without executing it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      await writeSkillsCliFixture(root, '')

      expect(verifySkillsCliRuntime(root, undefined, { executeCommands: false })).toEqual({
        closureFiles: 2,
        commands: 0
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('bounds command execution time', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      await writeSkillsCliFixture(root, 'setInterval(() => {}, 1_000)\n')

      expect(() => runCli(root, [], 50)).toThrow(/ETIMEDOUT|terminated by SIGKILL/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reports every closure file no asarUnpack pattern extracts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      const mainDir = join(root, 'main')
      await mkdir(mainDir, { recursive: true })
      await writeSkillsCliFixture(root, "require('../../main/reached')\n")
      await writeFile(join(mainDir, 'reached.js'), '', 'utf8')

      expect(unpackCoverageGaps(root, ['out/cli/**', 'out/shared/**'])).toEqual([
        'out/main/reached.js'
      ])
      // Why: the incident modules and the hook-provider directories are extracted by a prefix
      // pattern, so a directory entry has to satisfy the same check as an exact path.
      expect(unpackCoverageGaps(root, ['out/cli/**', 'out/main/**'])).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('names the uncovered files and where to fix the pattern list', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      const observabilityDir = join(root, 'main', 'observability')
      await mkdir(observabilityDir, { recursive: true })
      await writeSkillsCliFixture(root, "require('../../main/observability/redactor')\n")
      await writeFile(join(observabilityDir, 'redactor.js'), '', 'utf8')

      expect(() => assertUnpackCoverage(root, ['out/cli/**'])).toThrow(
        /out\/main\/observability\/redactor\.js[\s\S]*asarUnpack/
      )
      expect(() =>
        assertUnpackCoverage(root, ['out/cli/**', 'out/main/observability/**'])
      ).not.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('refuses an asarUnpack shape it cannot interpret', () => {
    expect(() => unpackCoverageGaps(tmpdir(), ['out/main/*.js'])).toThrow(
      /neither an exact path nor/
    )
  })

  it('rejects bare imports resolved outside the artifact', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      const artifactRoot = join(root, 'artifact')
      const outDir = join(artifactRoot, 'out')
      const externalPackageDir = join(root, 'node_modules', 'external-package')
      await mkdir(externalPackageDir, { recursive: true })
      await writeSkillsCliFixture(outDir, "require('external-package')\n")
      await writeFile(
        join(externalPackageDir, 'package.json'),
        JSON.stringify({ main: 'index.js' }),
        'utf8'
      )
      await writeFile(join(externalPackageDir, 'index.js'), '', 'utf8')

      expect(() => collectRuntimeClosure(outDir, artifactRoot)).toThrow(
        /external-package.*resolved outside/s
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects package dependencies resolved outside the artifact', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      const artifactRoot = join(root, 'artifact')
      const outDir = join(artifactRoot, 'out')
      const packageDir = join(artifactRoot, 'node_modules', 'inside-package')
      const externalPackageDir = join(root, 'node_modules', 'ancestor-dependency')
      await writeSkillsCliFixture(outDir, "require('inside-package')\n")
      await mkdir(packageDir, { recursive: true })
      await mkdir(externalPackageDir, { recursive: true })
      await writeFile(
        join(packageDir, 'package.json'),
        JSON.stringify({ main: 'index.js' }),
        'utf8'
      )
      await writeFile(join(packageDir, 'index.js'), "require('ancestor-dependency')\n", 'utf8')
      await writeFile(
        join(externalPackageDir, 'package.json'),
        JSON.stringify({ main: 'index.js' }),
        'utf8'
      )
      await writeFile(join(externalPackageDir, 'index.js'), '', 'utf8')

      expect(() => collectRuntimeClosure(outDir, artifactRoot)).toThrow(
        /ancestor-dependency.*resolved outside/s
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('allows absent dependencies declared optional by their package', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      const artifactRoot = join(root, 'artifact')
      const outDir = join(artifactRoot, 'out')
      const packageDir = join(artifactRoot, 'node_modules', 'inside-package')
      await writeSkillsCliFixture(outDir, "require('inside-package')\n")
      await mkdir(packageDir, { recursive: true })
      await writeFile(
        join(packageDir, 'package.json'),
        JSON.stringify({
          main: 'index.js',
          peerDependencies: { 'optional-native': '*' },
          peerDependenciesMeta: { 'optional-native': { optional: true } }
        }),
        'utf8'
      )
      await writeFile(
        join(packageDir, 'index.js'),
        "try { require('optional-native') } catch {}\n",
        'utf8'
      )

      expect(collectRuntimeClosure(outDir, artifactRoot)).toHaveLength(3)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects optional dependencies resolved only outside the artifact', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-closure-'))
    try {
      const artifactRoot = join(root, 'artifact')
      const outDir = join(artifactRoot, 'out')
      const packageDir = join(artifactRoot, 'node_modules', 'inside-package')
      const externalPackageDir = join(root, 'node_modules', 'optional-native')
      await writeSkillsCliFixture(outDir, "require('inside-package')\n")
      await mkdir(packageDir, { recursive: true })
      await mkdir(externalPackageDir, { recursive: true })
      await writeFile(
        join(packageDir, 'package.json'),
        JSON.stringify({
          main: 'index.js',
          optionalDependencies: { 'optional-native': '*' }
        }),
        'utf8'
      )
      await writeFile(join(packageDir, 'index.js'), "require('optional-native')\n", 'utf8')
      await writeFile(
        join(externalPackageDir, 'package.json'),
        JSON.stringify({ main: 'index.js' }),
        'utf8'
      )
      await writeFile(join(externalPackageDir, 'index.js'), '', 'utf8')

      expect(() => collectRuntimeClosure(outDir, artifactRoot)).toThrow(
        /optional-native.*resolved outside/s
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('skills CLI command probes', () => {
  // Why: `incident list` is the probe that would have caught #132 — the closure walk proved the
  // files existed while the packaged CLI died with MODULE_NOT_FOUND the moment a user ran it. The
  // fixture fails loudly when the probe is not handed an isolated, empty user-data directory, so a
  // regression in that plumbing cannot silently read or write a real incident store.
  const PROBE_SCRIPT = [
    "const { existsSync, readdirSync } = require('node:fs')",
    "const args = process.argv.slice(2).join(' ')",
    'const write = (value) => process.stdout.write(JSON.stringify(value))',
    "if (args === 'incident list --json') {",
    "  const userDataPath = process.env.ORCA_USER_DATA_PATH || ''",
    '  if (!existsSync(userDataPath) || readdirSync(userDataPath).length !== 0) {',
    "    process.stderr.write('incident probe needs an empty ORCA_USER_DATA_PATH, got ' + userDataPath + '\\n')",
    '    process.exit(4)',
    '  }',
    '  write({ incidents: [], total: 0, coverage: { userDataPath } })',
    "} else if (args === 'skills list --json') {",
    "  write({ topics: [{ name: 'orca-cli' }, { name: 'computer-use' }] })",
    "} else if (args.startsWith('skills install ') || args.startsWith('skills update ')) {",
    '  write({ executed: false })',
    "} else if (args.startsWith('skills get ')) {",
    "  process.stdout.write('name: ' + args.slice('skills get '.length) + '\\n')",
    '} else {',
    '  process.exit(3)',
    '}'
  ].join('\n')

  async function writeProbeFixture(root) {
    await mkdir(join(root, 'cli'), { recursive: true })
    await writeFile(join(root, 'cli', 'index.js'), PROBE_SCRIPT, 'utf8')
  }

  it('executes one probe per CLI surface, including the incident store path', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-probe-'))
    try {
      await writeProbeFixture(root)

      expect(verifySkillsCliRuntime(root)).toEqual({ closureFiles: 1, commands: 6 })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('rejects an incident probe that answers with an error envelope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'orca-skills-cli-probe-'))
    try {
      await writeSkillsCliFixture(
        root,
        "process.stdout.write(JSON.stringify({ ok: false, error: { code: 'runtime_error' } }))\n"
      )

      expect(() => verifySkillsCliRuntime(root)).toThrow(
        /incident list did not return a store listing/
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

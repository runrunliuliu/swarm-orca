const { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } = require('node:fs')
const { builtinModules, createRequire, isBuiltin } = require('node:module')
const { tmpdir } = require('node:os')
const { dirname, isAbsolute, join, relative, resolve, sep } = require('node:path')
const { spawnSync } = require('node:child_process')
const ts = require('typescript-api')

const BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]))
const CLI_COMMAND_TIMEOUT_MS = 30_000

function artifactPath(outDir, file) {
  return relative(outDir, file).split(sep).join('/')
}

function runtimeImportSpecifiers(source, file) {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    false,
    ts.ScriptKind.JS
  )
  const specifiers = []

  function visit(node) {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const [argument] = node.arguments
      const expression = node.expression
      const isRequire = ts.isIdentifier(expression) && expression.text === 'require'
      const isRequireResolve =
        ts.isPropertyAccessExpression(expression) &&
        ts.isIdentifier(expression.expression) &&
        expression.expression.text === 'require' &&
        expression.name.text === 'resolve'
      const isDynamicImport = expression.kind === ts.SyntaxKind.ImportKeyword

      if ((isRequire || isRequireResolve || isDynamicImport) && ts.isStringLiteralLike(argument)) {
        specifiers.push(argument.text)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return specifiers
}

function isOutsideRoot(root, target) {
  const pathFromRoot = relative(root, target)
  return isAbsolute(pathFromRoot) || pathFromRoot === '..' || pathFromRoot.startsWith(`..${sep}`)
}

function isOptionalPackageImport(artifactRoot, importer, specifier) {
  if (specifier.startsWith('.') || isAbsolute(specifier)) {
    return false
  }
  const segments = specifier.split('/')
  const packageName = specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0]
  let directory = realpathSync(dirname(importer))

  while (!isOutsideRoot(artifactRoot, directory)) {
    const packageJson = join(directory, 'package.json')
    if (existsSync(packageJson)) {
      try {
        const manifest = JSON.parse(readFileSync(packageJson, 'utf8'))
        return (
          Object.hasOwn(manifest.optionalDependencies ?? {}, packageName) ||
          manifest.peerDependenciesMeta?.[packageName]?.optional === true
        )
      } catch {
        return false
      }
    }
    if (directory === artifactRoot) {
      break
    }
    directory = dirname(directory)
  }
  return false
}

function resolveRuntimeImport(outDir, artifactRoot, importer, specifier) {
  if (BUILTINS.has(specifier) || isBuiltin(specifier)) {
    return null
  }
  let resolved
  try {
    resolved = createRequire(importer).resolve(specifier)
  } catch (error) {
    if (isOptionalPackageImport(artifactRoot, importer, specifier)) {
      return null
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `[verify-skills-cli-runtime] missing runtime import "${specifier}" from ` +
        `${artifactPath(outDir, importer)}: ${detail}`
    )
  }
  if (isOutsideRoot(artifactRoot, resolved)) {
    throw new Error(
      `[verify-skills-cli-runtime] import "${specifier}" from ` +
        `${artifactPath(outDir, importer)} resolved outside ${artifactRoot}: ${resolved}`
    )
  }
  return resolved
}

function collectRuntimeClosure(outDir, artifactRoot = dirname(outDir)) {
  outDir = realpathSync(outDir)
  artifactRoot = realpathSync(artifactRoot)
  if (isOutsideRoot(artifactRoot, outDir)) {
    throw new Error(`[verify-skills-cli-runtime] ${outDir} is outside ${artifactRoot}`)
  }
  const entry = resolve(outDir, 'cli', 'index.js')
  if (!existsSync(entry)) {
    throw new Error(`[verify-skills-cli-runtime] missing entry ${entry}`)
  }
  const pending = [entry]
  const visited = new Set()

  while (pending.length > 0) {
    const file = pending.pop()
    if (!file || visited.has(file)) {
      continue
    }
    visited.add(file)
    const source = readFileSync(file, 'utf8')
    for (const specifier of runtimeImportSpecifiers(source, file)) {
      const resolved = resolveRuntimeImport(outDir, artifactRoot, file, specifier)
      if (resolved && !isOutsideRoot(artifactRoot, resolved) && /\.(?:c|m)?js$/.test(resolved)) {
        pending.push(resolved)
      }
    }
  }

  return [...visited].sort()
}

function runCli(outDir, args, timeoutMs = CLI_COMMAND_TIMEOUT_MS, extraEnv = {}) {
  const entry = resolve(outDir, 'cli', 'index.js')
  const env = { ...process.env, ...extraEnv, NODE_PATH: '' }
  delete env.ORCA_CLI_CWD
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: dirname(outDir),
    encoding: 'utf8',
    env,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    timeout: timeoutMs
  })
  if (result.error || result.signal || result.status !== 0) {
    const detail = [
      result.error?.message,
      result.signal ? `terminated by ${result.signal}` : null,
      result.stdout,
      result.stderr
    ]
      .filter(Boolean)
      .join('\n')
    throw new Error(
      `[verify-skills-cli-runtime] ${args.join(' ')} exited ${String(result.status)}\n${detail}`
    )
  }
  return result.stdout
}

function parseJson(label, output) {
  try {
    return JSON.parse(output)
  } catch {
    throw new Error(`[verify-skills-cli-runtime] ${label} emitted invalid JSON:\n${output}`)
  }
}

// Why a hand-written matcher rather than app-builder-lib's FileMatcher: this runs from
// `verify:built-skills-cli` on every build, so it must not depend on a transitively hoisted
// electron-builder package. Every asarUnpack entry today is either an exact path or a
// `prefix/**` directory, and any other shape fails loudly here instead of matching nothing.
function asarUnpackPatternMatcher(pattern) {
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -'/**'.length)
    return (candidate) => candidate === prefix || candidate.startsWith(`${prefix}/`)
  }
  if (pattern.includes('*')) {
    throw new Error(
      `[verify-skills-cli-runtime] asarUnpack pattern "${pattern}" is neither an exact path nor ` +
        'a "<dir>/**" prefix. Teach asarUnpackPatternMatcher this shape so the unpack coverage ' +
        'check keeps matching what electron-builder actually extracts.'
    )
  }
  return (candidate) => candidate === pattern
}

/**
 * Artifact-relative paths the packaged CLI would require that `asarUnpack` leaves inside app.asar.
 *
 * Only `out/` is examined: bare requires resolve to packaged node_modules, whose closure the
 * afterPack runtime-deps checks own. Without this pre-pack check the same omission only surfaced
 * once a package had been built, as a MODULE_NOT_FOUND inside afterPack (#132).
 * @param outDir - Built `out/` directory.
 * @param asarUnpack - electron-builder `asarUnpack` patterns.
 * @returns Sorted artifact paths, `out/…` relative, that no pattern extracts.
 */
function unpackCoverageGaps(outDir, asarUnpack) {
  const root = realpathSync(outDir)
  const matchers = asarUnpack.map(asarUnpackPatternMatcher)
  return (
    collectRuntimeClosure(root)
      // Why only out/: packaged node_modules are copied and pruned by
      // packaged-runtime-node-modules.cjs and checked by verifyPackagedMainRuntimeDeps, so comparing
      // this checkout's node_modules against asarUnpack would report a layout that never ships.
      .filter((file) => !isOutsideRoot(root, file))
      .map((file) => `out/${relative(root, file).split(sep).join('/')}`)
      .filter((artifactFile) => !matchers.some((matches) => matches(artifactFile)))
      .sort()
  )
}

function assertUnpackCoverage(outDir, asarUnpack) {
  const gaps = unpackCoverageGaps(outDir, asarUnpack)
  if (gaps.length === 0) {
    return
  }
  throw new Error(
    `[verify-skills-cli-runtime] asarUnpack does not extract ${gaps.length} file(s) the packaged ` +
      `CLI requires from app.asar.unpacked/, so requiring them fails with MODULE_NOT_FOUND:\n` +
      `${gaps.map((file) => `  ${file}`).join('\n')}\n` +
      'Add them to `asarUnpack` in config/electron-builder.config.cjs (or unpack their directory).'
  )
}

function verifySkillsCliRuntime(outDir, artifactRoot = dirname(outDir), options = {}) {
  const absoluteOutDir = resolve(outDir)
  const closure = collectRuntimeClosure(absoluteOutDir, resolve(artifactRoot))
  if (options.executeCommands === false) {
    return { closureFiles: closure.length, commands: 0 }
  }
  // Why: the closure walk proves every file exists, not that the command a user runs *loads*
  // them, and a path that is only reached by one handler is exactly what a whole-artifact check
  // misses. `incident list` is the cheapest probe of that family — it is local-only, read-only and
  // needs no running runtime. The temp user-data dir keeps it on the "no store on this host yet"
  // path, so it neither reads nor creates the packaging machine's real incident store.
  const emptyUserDataDir = mkdtempSync(join(tmpdir(), 'orca-skills-cli-incident-'))
  let incidents
  try {
    incidents = parseJson(
      'incident list',
      runCli(absoluteOutDir, ['incident', 'list', '--json'], CLI_COMMAND_TIMEOUT_MS, {
        ORCA_USER_DATA_PATH: emptyUserDataDir
      })
    )
  } finally {
    rmSync(emptyUserDataDir, { recursive: true, force: true })
  }
  if (!Array.isArray(incidents.incidents) || typeof incidents.total !== 'number') {
    throw new Error(
      `[verify-skills-cli-runtime] incident list did not return a store listing:\n${JSON.stringify(
        incidents,
        null,
        2
      )}`
    )
  }

  const list = parseJson('skills list', runCli(absoluteOutDir, ['skills', 'list', '--json']))
  const topicNames = new Set(list.topics?.map((topic) => topic.name))
  for (const topic of ['orca-cli', 'computer-use']) {
    if (!topicNames.has(topic)) {
      throw new Error(`[verify-skills-cli-runtime] skills list omitted ${topic}`)
    }
    const guide = runCli(absoluteOutDir, ['skills', 'get', topic])
    if (!guide.includes(`name: ${topic}`)) {
      throw new Error(`[verify-skills-cli-runtime] skills get ${topic} returned the wrong guide`)
    }
  }

  const install = parseJson(
    'skills install --dry-run',
    runCli(absoluteOutDir, [
      'skills',
      'install',
      '--skill',
      'orca-cli',
      '--agent',
      'codex',
      '--dry-run',
      '--json'
    ])
  )
  const update = parseJson(
    'skills update --dry-run',
    runCli(absoluteOutDir, ['skills', 'update', '--skill', 'orca-cli', '--dry-run', '--json'])
  )
  if (install.executed !== false || update.executed !== false) {
    throw new Error('[verify-skills-cli-runtime] a dry-run reported execution')
  }

  return { closureFiles: closure.length, commands: 6 }
}

// Why the exports are assigned before the entry block: when this file runs as the packaging script it
// requires electron-builder.config.cjs, which requires this module back and destructures
// `verifySkillsCliRuntime` at that moment. Node reports a circular-dependency warning (and hands out
// an undefined function) unless the exports already exist when that second require runs.
module.exports = {
  assertUnpackCoverage,
  collectRuntimeClosure,
  runCli,
  unpackCoverageGaps,
  verifySkillsCliRuntime
}

if (require.main === module) {
  const outDir = process.argv[2] ?? 'out'
  try {
    // Why here and not in afterPack: at this point `out/` is the tree the packager will read, so the
    // closure can be compared against asarUnpack seconds after the build instead of after a full
    // package has been produced. Every packaging entry point in package.json runs
    // `verify:built-skills-cli` (via build:desktop/build:release) before electron-builder.
    const { asarUnpack } = require('../electron-builder.config.cjs')
    assertUnpackCoverage(outDir, asarUnpack)
    const result = verifySkillsCliRuntime(outDir)
    console.log(
      `[verify-skills-cli-runtime] ${result.closureFiles} closure files, ` +
        `${result.commands} commands and asarUnpack coverage passed`
    )
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}

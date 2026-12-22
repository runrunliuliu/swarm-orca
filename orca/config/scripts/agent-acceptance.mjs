import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const project = path.resolve(import.meta.dirname, '../..')
const evidenceRoot = path.join(project, 'pr-evidence')
const attemptPattern = /^agent-acceptance-s[13]-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

const images = new Set([
  '01-scenario-start.png',
  '02-scenario-working-alpha.png',
  '03-scenario-working-beta.png',
  '04-scenario-result-alpha.png',
  '05-scenario-result-beta.png',
  '06-scenario-summary.png',
  '07-scenario-failure.png'
])

function requireLocalPath(file, isDirectory) {
  const stat = lstatSync(file)
  if (stat.isSymbolicLink() || (isDirectory ? !stat.isDirectory() : !stat.isFile())) {
    throw new Error('Evidence path must be a local file or directory')
  }
  return stat
}

export function readCheckpoint(root, attempt, file) {
  if (!attemptPattern.test(attempt) || !images.has(file)) {
    throw new Error('Unknown attempt or checkpoint')
  }
  const directory = path.join(realpathSync(root), attempt)
  requireLocalPath(root, true)
  requireLocalPath(directory, true)
  const read = (name) => {
    const candidate = path.join(directory, name)
    if (requireLocalPath(candidate, false).size > 16 * 1024 * 1024) {
      throw new Error('Evidence file exceeds the inspection size limit')
    }
    return readFileSync(candidate)
  }
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
  const manifest = JSON.parse(read('manifest.json'))
  const entries = manifest.screenshots?.filter((entry) => entry.file === file)
  if (manifest.slug !== attempt || entries?.length !== 1) {
    throw new Error('Checkpoint does not belong to this attempt')
  }
  const factsBytes = read('facts.json')
  const factsEntry = manifest.artefacts?.find((entry) => entry.path === 'facts.json')
  if (factsEntry?.sha256 !== digest(factsBytes)) {
    throw new Error('Runtime facts digest is invalid')
  }
  const facts = JSON.parse(factsBytes)
  const checkpoints = facts.checkpoints?.filter((entry) => entry.file === file)
  if (
    facts.attempt !== attempt ||
    checkpoints?.length !== 1 ||
    checkpoints[0].sha256 !== entries[0].sha256 ||
    (file !== '07-scenario-failure.png' && !checkpoints[0].nativeRefs?.includes(facts.runId))
  ) {
    throw new Error('Checkpoint is not linked to this attempt and Run')
  }
  const bytes = read(file)
  if (
    bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
    digest(bytes) !== entries[0].sha256
  ) {
    throw new Error('Checkpoint image or digest is invalid')
  }
  return bytes
}

function runScenario(scenario) {
  if (!['S1', 'S3'].includes(scenario) || process.platform === 'win32') {
    throw new Error('Choose S1 or S3 on a supported POSIX host')
  }
  const attempt = `agent-acceptance-${scenario.toLowerCase()}-${randomUUID()}`
  const output = path.join(project, 'test-results', attempt)
  mkdirSync(path.dirname(output), { recursive: true })
  mkdirSync(output, { mode: 0o700 })
  const startedAt = Date.now()
  const result = spawnSync(
    process.execPath,
    [
      path.join(project, 'node_modules', 'playwright', 'cli.js'),
      'test',
      'tests/e2e/agent-acceptance.spec.ts',
      '--config',
      'tests/agent-acceptance.config.ts',
      '--project',
      'electron-headless',
      '--grep',
      `${scenario} scripted Worker acceptance$`,
      '--output',
      path.join(output, 'playwright')
    ],
    {
      cwd: project,
      env: {
        ...process.env,
        ORCA_BACKGROUND_LAUNCH: '1',
        ORCA_CAPTURE_EVIDENCE: '1',
        ORCA_ACCEPTANCE_ATTEMPT: attempt
      },
      stdio: 'inherit'
    }
  )
  const manifest = path.join(evidenceRoot, attempt, 'manifest.json')
  const hasManifest = existsSync(manifest)
  const exitCode = result.status === 0 && !hasManifest ? 1 : (result.status ?? 1)
  const receipt = {
    attempt,
    scenario,
    startedAt,
    finishedAt: Date.now(),
    exitCode,
    manifest: hasManifest ? manifest : null,
    outcome: hasManifest ? 'recorded' : 'BLOCKED',
    diagnostics:
      result.error?.message ??
      result.signal ??
      (hasManifest ? null : 'No scenario manifest was published')
  }
  writeFileSync(path.join(output, 'invocation.json'), `${JSON.stringify(receipt, null, 2)}\n`, {
    flag: 'wx'
  })
  process.stdout.write(`${JSON.stringify(receipt)}\n`)
  return exitCode
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const [action, first, second, ...extra] = process.argv.slice(2)
  try {
    if (action === 'run' && first && second === undefined) {
      process.exitCode = runScenario(first)
    } else if (action === 'image' && first && second && extra.length === 0) {
      process.stdout.write(readCheckpoint(evidenceRoot, first, second))
    } else {
      throw new Error('Usage: agent-acceptance.mjs run S1|S3 or image <attempt> <checkpoint.png>')
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}

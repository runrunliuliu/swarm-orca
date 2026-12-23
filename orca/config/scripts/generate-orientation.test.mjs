import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { afterEach, expect, it } from 'vitest'

const project = resolve(import.meta.dirname, '../..')
const script = 'config/scripts/generate-orientation.mjs'
const map = 'ORIENTATION.md'
const cli = 'src/cli/index.ts'
let fixture

function run(root, flag) {
  const result = spawnSync(process.execPath, [join(root, script), flag], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true
  })
  return { status: result.status, stderr: result.stderr }
}

function makeFixture() {
  fixture = mkdtempSync(join(project, '.orientation-test-'))
  const root = join(fixture, 'orca')
  const references = Array.from(
    readFileSync(join(project, map), 'utf8').matchAll(/\]\(([^)#]+)/g),
    ([, path]) => path
  )
  for (const path of new Set([
    ...references,
    script,
    'package.json',
    'config/vitest.config.ts',
    'config/scripts/ensure-native-runtime.mjs'
  ])) {
    const source = join(project, path)
    const destination = join(root, path)
    if (statSync(source).isDirectory()) {
      mkdirSync(destination, { recursive: true })
    } else {
      mkdirSync(dirname(destination), { recursive: true })
      copyFileSync(source, destination)
    }
  }
  const result = run(root, '--write')
  expect(result.status, result.stderr).toBe(0)
  return root
}

afterEach(() => {
  if (fixture) {
    rmSync(fixture, { recursive: true, force: true })
    fixture = undefined
  }
})

it('keeps the checked-in map in sync', () => {
  const result = run(project, '--check')
  expect(result.status, result.stderr).toBe(0)
})

it('regenerates moved anchors and checks without rewriting a stale map', () => {
  const root = makeFixture()
  const before = readFileSync(join(root, map), 'utf8')
  const source = join(root, cli)
  const [, line] = before.match(/src\/cli\/index\.ts#L(\d+)/)
  writeFileSync(source, `\n${readFileSync(source, 'utf8')}`)

  expect(run(root, '--check')).toMatchObject({
    status: 1,
    stderr: expect.stringContaining('stale')
  })
  expect(readFileSync(join(root, map), 'utf8')).toBe(before)
  const result = run(root, '--write')
  expect(result.status, result.stderr).toBe(0)
  expect(readFileSync(join(root, map), 'utf8')).toContain(`${cli}#L${Number(line) + 1})`)
  expect(run(root, '--check').status).toBe(0)
})

it.each([
  ['source path', (path) => rmSync(path), 'Expected file'],
  [
    'declaration',
    (path) => writeFileSync(path, '// main\nexport function mainOther() {}\n'),
    'declaration of main'
  ]
])('fails closed when a referenced %s is missing', (_label, change, message) => {
  const root = makeFixture()
  change(join(root, cli))
  const result = run(root, '--check')
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(message)
  expect(result.stderr).toContain(cli)
})

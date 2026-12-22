import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { selectPrE2eSpecs } from './pr-e2e-source-routing.mjs'
import { readCheckpoint } from './agent-acceptance.mjs'

const attempt = 'agent-acceptance-s1-00000000-0000-0000-0000-000000000000'
const file = '01-scenario-start.png'
const bytes = Buffer.from('89504e470d0a1a0a', 'hex')
const digest = (content) => createHash('sha256').update(content).digest('hex')

function fixture(runId = 'run_fixture', image = bytes) {
  const root = mkdtempSync(join(tmpdir(), 'agent-acceptance-evidence-'))
  const directory = join(root, attempt)
  mkdirSync(directory)
  const facts = JSON.stringify({
    attempt,
    runId,
    checkpoints: [{ file, sha256: digest(bytes), nativeRefs: ['run_fixture'] }]
  })
  writeFileSync(
    join(directory, 'manifest.json'),
    JSON.stringify({
      slug: attempt,
      screenshots: [{ file, sha256: digest(bytes) }],
      artefacts: [{ path: 'facts.json', sha256: digest(facts) }]
    })
  )
  writeFileSync(join(directory, 'facts.json'), facts)
  writeFileSync(join(directory, file), image)
  return root
}

describe('bounded Agent acceptance image access', () => {
  it('returns only an indexed image whose bytes and Run association agree', () => {
    const root = fixture()
    try {
      expect(readCheckpoint(root, attempt, file)).toEqual(bytes)
      expect(() => readCheckpoint(root, attempt, '06-scenario-summary.png')).toThrow(
        /does not belong/
      )
      expect(() => readCheckpoint(root, attempt, '../manifest.json')).toThrow(/Unknown/)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })

  it.each([
    { runId: 'run_elsewhere', image: bytes, error: /not linked/ },
    { runId: 'run_fixture', image: Buffer.concat([bytes, bytes]), error: /digest is invalid/ }
  ])('rejects inconsistent evidence ($error)', ({ runId, image, error }) => {
    const root = fixture(runId, image)
    try {
      expect(() => readCheckpoint(root, attempt, file)).toThrow(error)
    } finally {
      rmSync(root, { force: true, recursive: true })
    }
  })
})

describe('scripted Agent acceptance routing', () => {
  const spec = 'tests/e2e/agent-acceptance.spec.ts'

  it('selects the pilot for native Worker lifecycle or message changes', () => {
    expect(
      selectPrE2eSpecs([
        'src/main/runtime/rpc/methods/orchestration/worker/worker-release.ts',
        'src/main/runtime/rpc/methods/orchestration/messaging/check-run.ts'
      ])
    ).toContain(spec)
  })

  it('keeps unrelated renderer edits and Worker unit tests out of the pilot', () => {
    expect(
      selectPrE2eSpecs([
        'src/renderer/src/components/SettingsView.tsx',
        'src/main/runtime/rpc/methods/orchestration/worker/worker-release.test.ts'
      ])
    ).not.toContain(spec)
  })
})

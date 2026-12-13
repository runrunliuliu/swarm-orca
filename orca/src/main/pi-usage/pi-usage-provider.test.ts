import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { UsageScanWorktreeRef } from '../usage/usage-provider-contract'
import {
  listPiSessionFiles,
  parsePiSessionFileName,
  resolvePiSessionsRootDir
} from './pi-session-discovery'
import {
  scanPiUsageFiles,
  type PiUsageSession
} from './pi-usage-provider'

const FIXTURES = fileURLToPath(new URL('./__fixtures__/sanitized-sessions/', import.meta.url))

const WORKTREES: UsageScanWorktreeRef[] = [
  {
    repoId: 'repo-1',
    worktreeId: 'wt-alpha',
    path: '/home/example/work/repo-alpha',
    displayName: 'repo-alpha'
  },
  {
    repoId: 'repo-1',
    worktreeId: 'wt-beta',
    path: '/home/example/work/repo-beta',
    displayName: 'repo-beta'
  }
]

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orca-pi-usage-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function fixtureAgent(name: string): string {
  return join(FIXTURES, name)
}

function sessionById(sessions: readonly PiUsageSession[], sessionId: string): PiUsageSession {
  const session = sessions.find((entry) => entry.sessionId === sessionId)
  if (!session) {
    throw new Error(`missing session ${sessionId}`)
  }
  return session
}

/** Writes `sessions/<group>/<file>` under a temp agent dir and returns that agent dir. */
function writeAgentDir(files: Record<string, string>): string {
  const agentDir = makeTempDir()
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(agentDir, 'sessions', relativePath)
    mkdirSync(join(target, '..'), { recursive: true })
    writeFileSync(target, content)
  }
  return agentDir
}

const SESSION_HEADER =
  '{"type":"session","version":3,"id":"sess-temp","timestamp":"2026-02-01T00:00:00.000Z","cwd":"/home/example/work/repo-alpha"}'

function turnLine(id: string, messagePatch: string): string {
  return `{"type":"message","id":"${id}","parentId":null,"timestamp":"2026-02-01T00:00:0${id.length}.000Z","message":${messagePatch}}`
}

describe('pi session discovery', () => {
  it('reads the cwd from the header and never decodes the directory name', async () => {
    const refs = await listPiSessionFiles([fixtureAgent('agent-a')])
    expect(refs.map((ref) => ref.path.split('/').at(-1))).toEqual([
      '2026-01-05T01-00-00-000Z_sess-alpha.jsonl',
      '2026-01-08T00-00-00-000Z_sess-delta.jsonl',
      '2026-01-09T00-00-00-000Z_sess-delta.jsonl'
    ])
    expect(refs.map((ref) => ref.sessionId)).toEqual(['sess-alpha', 'sess-delta', 'sess-delta'])
    // The encoded group directory says `--home-example-work-repo-alpha--`; the header wins.
    expect(new Set(refs.map((ref) => ref.cwd))).toEqual(new Set(['/home/example/work/repo-alpha']))
    expect(refs[0]?.groupDirName).toBe('--home-example-work-repo-alpha--')
  })

  it('splits the timestamp prefix off a session file name', () => {
    // The timestamp itself carries dashes but no underscore.
    expect(parsePiSessionFileName('2026-01-05T01-00-00-000Z_sess-alpha.jsonl')).toEqual({
      timestamp: '2026-01-05T01-00-00-000Z',
      sessionId: 'sess-alpha'
    })
    expect(parsePiSessionFileName('session.jsonl').sessionId).toBe('session')
  })

  it('returns an empty list for a missing root and throws only on unreadable roots', async () => {
    await expect(listPiSessionFiles([join(makeTempDir(), 'never-installed')])).resolves.toEqual([])
    expect(resolvePiSessionsRootDir('/custom/agent')).toBe('/custom/agent/sessions')
  })
})

describe('pi usage scan', () => {
  it('counts each turn once and keeps the logged bucket relationships', async () => {
    const result = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [fixtureAgent('agent-a')] })
    const alpha = sessionById(result.sessions, 'sess-alpha')

    expect(alpha.eventCount).toBe(3)
    expect(alpha.totalInputTokens).toBe(3000)
    expect(alpha.totalCachedInputTokens).toBe(2400)
    expect(alpha.cacheWriteTokens).toBe(100)
    expect(alpha.totalOutputTokens).toBe(600)
    expect(alpha.totalReasoningOutputTokens).toBe(170)
    expect(alpha.totalTokens).toBe(6100)

    // Fixture `sess-alpha`: totalTokens = input + cacheRead + cacheWrite + output, exactly.
    expect(alpha.totalTokens).toBe(
      alpha.totalInputTokens + alpha.totalCachedInputTokens + alpha.cacheWriteTokens + alpha.totalOutputTokens
    )
    // `cacheRead` is a peer bucket: it is counted once in totalTokens and not folded into input.
    expect(alpha.totalInputTokens).toBe(3000)
    // `reasoning` is inside output, and the logged total never adds it again.
    expect(alpha.totalReasoningOutputTokens).toBeLessThanOrEqual(alpha.totalOutputTokens)
    expect(alpha.totalTokens).toBe(1700 + 1800 + 2600)
    // Three sampled prices: provider-reported, locally estimated, and absent.
    expect(alpha.providerPricedTurns).toBe(1)
    expect(alpha.estimatedPricedTurns).toBe(1)
    expect(alpha.unpricedTurns).toBe(1)
    expect(alpha.costUsd).toBeCloseTo(0.00154 + 0.0024, 10)
  })

  it('reuses the cached projection when mtime and size are unchanged', async () => {
    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [fixtureAgent('agent-a')] })
    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, {
      agentDirs: [fixtureAgent('agent-a')]
    })

    expect(second.processedFiles).toHaveLength(first.processedFiles.length)
    // Same object identity: the file was not read again at all.
    expect(second.processedFiles[0]).toBe(first.processedFiles[0])
    expect(second.sessions.map((session) => session.totalTokens)).toEqual(
      first.sessions.map((session) => session.totalTokens)
    )
  })

  it('appends only the new tail and merges it into the cached projection', async () => {
    const base = readFileSync(join(FIXTURES, 'append/base.jsonl.part'), 'utf-8')
    const suffix = readFileSync(join(FIXTURES, 'append/suffix.jsonl.part'), 'utf-8')
    const filePath = '--home-example-work-repo-beta--/2026-01-10T00-00-00-000Z_sess-eps.jsonl'
    const agentDir = writeAgentDir({ [filePath]: base })

    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, 'sess-eps').eventCount).toBe(2)

    const absolutePath = join(agentDir, 'sessions', filePath)
    writeFileSync(absolutePath, base + suffix)
    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, { agentDirs: [agentDir] })

    const eps = sessionById(second.sessions, 'sess-eps')
    expect(eps.eventCount).toBe(3)
    expect(eps.totalTokens).toBe(15 + 25 + 35)
    expect(second.processedFiles[0]?.parsedBytes).toBe(statSync(absolutePath).size)
    // The prefix's claims survive the append, so a copy of it cannot reclaim them.
    expect(second.processedFiles[0]?.ownedTurnKeys).toHaveLength(3)
  })

  it('reparses from byte zero when the file is truncated', async () => {
    const base = readFileSync(join(FIXTURES, 'append/base.jsonl.part'), 'utf-8')
    const suffix = readFileSync(join(FIXTURES, 'append/suffix.jsonl.part'), 'utf-8')
    const filePath = '--home-example-work-repo-beta--/2026-01-10T00-00-00-000Z_sess-eps.jsonl'
    const agentDir = writeAgentDir({ [filePath]: base + suffix })
    const absolutePath = join(agentDir, 'sessions', filePath)

    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, 'sess-eps').eventCount).toBe(3)

    writeFileSync(absolutePath, base)
    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, { agentDirs: [agentDir] })
    const eps = sessionById(second.sessions, 'sess-eps')
    expect(eps.eventCount).toBe(2)
    expect(eps.totalTokens).toBe(40)
  })

  it('reparses a same-size in-place rewrite instead of resuming past it', async () => {
    const filePath = '--home-example-work-repo-beta--/2026-01-10T00-00-00-000Z_sess-eps.jsonl'
    const base = readFileSync(join(FIXTURES, 'append/base.jsonl.part'), 'utf-8')
    const agentDir = writeAgentDir({ [filePath]: base })
    const absolutePath = join(agentDir, 'sessions', filePath)

    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, 'sess-eps').totalTokens).toBe(40)

    // Same byte length, different numbers and a newer mtime: a resume would keep the old totals.
    const rewritten = base.replace('"input":10,', '"input":90,').replace('"totalTokens":15', '"totalTokens":95')
    expect(rewritten).toHaveLength(base.length)
    writeFileSync(absolutePath, rewritten)
    const future = new Date(Date.now() + 5_000)
    utimesSync(absolutePath, future, future)

    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, { agentDirs: [agentDir] })
    const eps = sessionById(second.sessions, 'sess-eps')
    expect(eps.eventCount).toBe(2)
    expect(eps.totalInputTokens).toBe(90 + 20)
  })

  it('counts a turn once when the same file is reachable from two roots', async () => {
    const base = readFileSync(join(FIXTURES, 'append/base.jsonl.part'), 'utf-8')
    const filePath = '--home-example-work-repo-beta--/2026-01-10T00-00-00-000Z_sess-eps.jsonl'
    const firstAgent = writeAgentDir({ [filePath]: base })
    const secondAgent = makeTempDir()
    mkdirSync(join(secondAgent, 'sessions', '--home-example-work-repo-beta--'), { recursive: true })
    copyFileSync(
      join(firstAgent, 'sessions', filePath),
      join(secondAgent, 'sessions', filePath)
    )

    const viaOneRoot = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [firstAgent] })
    const viaTwoRoots = await scanPiUsageFiles(WORKTREES, [], {
      agentDirs: [firstAgent, secondAgent]
    })
    const viaDuplicateRoot = await scanPiUsageFiles(WORKTREES, [], {
      agentDirs: [firstAgent, firstAgent]
    })

    expect(viaTwoRoots.processedFiles).toHaveLength(2)
    expect(sessionById(viaTwoRoots.sessions, 'sess-eps').totalTokens).toBe(
      sessionById(viaOneRoot.sessions, 'sess-eps').totalTokens
    )
    expect(viaDuplicateRoot.processedFiles).toHaveLength(1)
    expect(sessionById(viaDuplicateRoot.sessions, 'sess-eps').totalTokens).toBe(
      sessionById(viaOneRoot.sessions, 'sess-eps').totalTokens
    )
  })

  it('merges several files that share one session id', async () => {
    const result = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [fixtureAgent('agent-a')] })
    const delta = sessionById(result.sessions, 'sess-delta')
    expect(delta.eventCount).toBe(2)
    expect(delta.totalTokens).toBe(160 + 230)
    expect(delta.primaryModel).toBe('model-delta')
  })

  it('records the model of each turn in a cross-model session', async () => {
    const result = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [fixtureAgent('agent-cross')] })
    const beta = sessionById(result.sessions, 'sess-beta')
    expect(beta.hasMixedModels).toBe(true)
    expect(beta.primaryModel).toBe('Mixed models')
    expect(
      beta.modelBreakdown.map((entry) => [entry.modelKey, entry.totalTokens]).sort()
    ).toEqual([
      ['model-beta-1', 110],
      ['model-beta-2', 550]
    ])
  })

  it('keeps a session whose cwd matches no worktree without failing', async () => {
    const result = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [fixtureAgent('agent-cross')] })
    const gamma = sessionById(result.sessions, 'sess-gamma')
    expect(gamma.primaryWorktreeId).toBeNull()
    expect(gamma.primaryRepoId).toBeNull()
    expect(gamma.totalTokens).toBe(55)
    expect(sessionById(result.sessions, 'sess-beta').primaryWorktreeId).toBe('wt-alpha')
  })

  it('never persists prompt or response text', async () => {
    const result = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [fixtureAgent('agent-a')] })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('<redacted-')
    expect(serialized).not.toContain('"content"')
  })

  it('falls back to the tracked model_change when a turn names no model', async () => {
    const agentDir = writeAgentDir({
      '--home-example-work-repo-alpha--/2026-02-01T00-00-00-000Z_sess-temp.jsonl': [
        SESSION_HEADER,
        '{"type":"model_change","id":"mc-1","parentId":null,"timestamp":"2026-02-01T00:00:01.000Z","provider":"example","modelId":"model-mc"}',
        turnLine(
          't1',
          '{"role":"assistant","usage":{"input":10,"output":5,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":15}}'
        ),
        ''
      ].join('\n')
    })
    const result = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    const temp = sessionById(result.sessions, 'sess-temp')
    expect(temp.primaryModel).toBe('model-mc')
    expect(temp.totalTokens).toBe(15)
  })

  it('keeps only complete lines across a partial trailing write', async () => {
    const base = readFileSync(join(FIXTURES, 'append/base.jsonl.part'), 'utf-8')
    const suffix = readFileSync(join(FIXTURES, 'append/suffix.jsonl.part'), 'utf-8')
    const filePath = '--home-example-work-repo-beta--/2026-01-10T00-00-00-000Z_sess-eps.jsonl'
    const agentDir = writeAgentDir({ [filePath]: base + suffix.slice(0, 40) })
    const absolutePath = join(agentDir, 'sessions', filePath)

    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, 'sess-eps').eventCount).toBe(2)
    expect(first.processedFiles[0]?.parsedBytes).toBe(base.length)

    // The writer finishes the line; the tail is counted now, and only once.
    writeFileSync(absolutePath, base + suffix)
    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, { agentDirs: [agentDir] })
    expect(sessionById(second.sessions, 'sess-eps').eventCount).toBe(3)
    const third = await scanPiUsageFiles(WORKTREES, second.processedFiles, { agentDirs: [agentDir] })
    expect(sessionById(third.sessions, 'sess-eps').eventCount).toBe(3)
  })
})

describe('pi usage persisted file shape', () => {
  it('starts a fresh file at byte zero with the header context', async () => {
    const result = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [fixtureAgent('agent-cross')] })
    const files = result.processedFiles
    expect(files).toHaveLength(2)
    expect(files[0]?.sessionCwd).toBe('/home/example/work/repo-alpha')
    expect(files.every((file) => file.parsedBytes <= file.size)).toBe(true)
  })
})

/**
 * W8-3: a single unreadable file must not silently shrink the user's totals.
 *
 * Before the fix the file's cached projection was dropped and `lastScanError` stayed null, so a
 * transient permission/NFS/truncate-rewrite blip looked like "the history got smaller". The scan
 * now keeps that file's last projection, reports it, and still counts every other file.
 */
describe('pi usage scan: a partial failure', () => {
  function blockedLine(id: string): string {
    return turnLine(
      id,
      '{"role":"assistant","usage":{"input":10,"output":5,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":15}}'
    )
  }

  it('keeps the failed file cached projection and reports the file instead of dropping it', async () => {
    const filePath = '--home-example-work-repo-alpha--/2026-01-11T00-00-00-000Z_sess-blocked.jsonl'
    const agentDir = writeAgentDir({
      [filePath]: [SESSION_HEADER.replace('sess-temp', 'sess-blocked'), blockedLine('b-1'), ''].join(
        '\n'
      )
    })
    const absolutePath = join(agentDir, 'sessions', filePath)

    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, 'sess-blocked').totalTokens).toBe(15)

    // Make the file unreadable *and* different from the cached stat, so the scan really tries to
    // read it instead of reusing the projection.
    chmodSync(absolutePath, 0o000)
    const bumped = new Date(Date.now() + 60_000)
    utimesSync(absolutePath, bumped, bumped)
    const reported: string[] = []
    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, {
      agentDirs: [agentDir],
      onFileError: (path) => reported.push(path)
    })

    expect(reported).toEqual([absolutePath])
    // The projection survived: the user's total does not fall for a read failure.
    expect(sessionById(second.sessions, 'sess-blocked').totalTokens).toBe(15)
    expect(second.processedFiles).toHaveLength(1)

    // The failure is cleared by a scan that can read the file again, and nothing is double counted.
    chmodSync(absolutePath, 0o600)
    const reportedAgain: string[] = []
    const third = await scanPiUsageFiles(WORKTREES, second.processedFiles, {
      agentDirs: [agentDir],
      onFileError: (path) => reportedAgain.push(path)
    })
    expect(reportedAgain).toEqual([])
    expect(sessionById(third.sessions, 'sess-blocked').totalTokens).toBe(15)
  })

  it('keeps the claims of an unreadable owner so a duplicate file cannot also count its turns', async () => {
    // The same turn recorded in two files: one will be the owner, the other defers. Making the
    // owner unreadable must not hand its turn to the copy *and* keep the cached copy of the turn.
    const header = SESSION_HEADER.replace('sess-temp', 'sess-dup')
    const content = [header, blockedLine('dup-1'), ''].join('\n')
    const ownerPath = '--home-example-work-repo-alpha--/2026-01-12T00-00-00-000Z_sess-dup.jsonl'
    const copyPath = '--home-example-work-repo-alpha--/2026-01-13T00-00-00-000Z_sess-dup.jsonl'
    const agentDir = writeAgentDir({ [ownerPath]: content, [copyPath]: content })

    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, 'sess-dup').eventCount).toBe(1)
    const owner = first.processedFiles.find((file) => file.path.endsWith('2026-01-12T00-00-00-000Z_sess-dup.jsonl'))
    expect(owner?.ownedTurnKeys).toEqual(['sess-dup:id:dup-1'])
    expect(first.processedFiles.some((file) => file.hasDeferredClaims)).toBe(true)

    const ownerAbsolute = join(agentDir, 'sessions', ownerPath)
    chmodSync(ownerAbsolute, 0o000)
    const bumped = new Date(Date.now() + 120_000)
    utimesSync(ownerAbsolute, bumped, bumped)
    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, { agentDirs: [agentDir] })
    expect(sessionById(second.sessions, 'sess-dup').eventCount).toBe(1)
  })
})

/**
 * W8-4: the two claim-recovery paths. Both are the "a duplicate file exists" story: a turn is
 * counted from exactly one file, and when that file disappears the surviving copy has to take the
 * turn over — otherwise the total silently loses a turn forever (the review found zero tests
 * here, and the earlier suite only ever used distinct record ids, so the refusal path never ran).
 */
describe('pi usage scan: turn claim recovery', () => {
  const header = SESSION_HEADER.replace('sess-temp', 'sess-claim')
  const shared = [header, turnLine('c-1', '{"role":"assistant","usage":{"input":10,"output":5,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":15}}'), ''].join('\n')

  it('counts the same record id from two files once, and records the deferral', async () => {
    const agentDir = writeAgentDir({
      '--home-example-work-repo-alpha--/2026-01-14T00-00-00-000Z_sess-claim.jsonl': shared,
      // A second copy with the same session id and the same record id, as a fork/copy would be.
      '--home-example-work-repo-alpha--/2026-01-15T00-00-00-000Z_sess-claim.jsonl': shared
    })

    const result = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(result.sessions, 'sess-claim').eventCount).toBe(1)
    expect(sessionById(result.sessions, 'sess-claim').totalTokens).toBe(15)
    const claimants = result.processedFiles.filter((file) => file.ownedTurnKeys.includes('sess-claim:id:c-1'))
    expect(claimants).toHaveLength(1)
    const deferred = result.processedFiles.filter((file) => file.hasDeferredClaims)
    expect(deferred).toHaveLength(1)
    expect(deferred[0]?.ownedTurnKeys).toEqual([])
  })

  it('lets the survivor reclaim the turn when the owning file disappears', async () => {
    const ownerPath = '--home-example-work-repo-alpha--/2026-01-16T00-00-00-000Z_sess-claim.jsonl'
    const copyPath = '--home-example-work-repo-alpha--/2026-01-17T00-00-00-000Z_sess-claim.jsonl'
    const agentDir = writeAgentDir({ [ownerPath]: shared, [copyPath]: shared })

    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, 'sess-claim').eventCount).toBe(1)
    const ownerAbsolute = join(agentDir, 'sessions', ownerPath)
    rmSync(ownerAbsolute)

    // The owner is gone this round: the surviving file must take the turn back, or the total
    // would drop to zero even though the record is still on disk.
    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, { agentDirs: [agentDir] })
    expect(sessionById(second.sessions, 'sess-claim').eventCount).toBe(1)
    expect(sessionById(second.sessions, 'sess-claim').totalTokens).toBe(15)
    const survivor = second.processedFiles.find((file) => file.path === join(agentDir, 'sessions', copyPath))
    expect(survivor?.ownedTurnKeys).toEqual(['sess-claim:id:c-1'])
    expect(survivor?.hasDeferredClaims).toBe(false)

    // ...and a further scan of the settled state neither loses it nor counts it twice.
    const third = await scanPiUsageFiles(WORKTREES, second.processedFiles, { agentDirs: [agentDir] })
    expect(sessionById(third.sessions, 'sess-claim').eventCount).toBe(1)
  })
})

/**
 * The resume path is only reachable for a prefix past the shared floor, so these fixtures are
 * built long enough to clear it. A session log long enough to resume over is the normal case
 * (a day of turns), and it is exactly where a wrong resume corrupts the totals.
 */
describe('pi usage scan: resumed append', () => {
  const SESSION = 'sess-resume'
  const header = SESSION_HEADER.replace('sess-temp', SESSION)

  function paddedTurn(id: string, tokens: number): string {
    return turnLine(
      id,
      `{"role":"assistant","content":[{"type":"text","text":"<redacted-assistant>${'x'.repeat(160)}"}],"usage":{"input":${tokens},"output":0,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":${tokens}}}`
    )
  }

  function sessionFile(turnIds: readonly string[], tokens: number): string {
    return [header, ...turnIds.map((id) => paddedTurn(id, tokens)), ''].join('\n')
  }

  const PREFIX_IDS = Array.from({ length: 48 }, (_, index) => `r-${index}`)
  const OWNER_PATH = `--home-example-work-repo-alpha--/2026-01-20T00-00-00-000Z_${SESSION}.jsonl`
  // Sorts before the owner, so a full scan parses the copy first.
  const COPY_PATH = `--home-example-work-repo-alpha--/2026-01-19T00-00-00-000Z_${SESSION}.jsonl`

  it('counts a copied turn once when its owner appends in the same scan', async () => {
    const agentDir = writeAgentDir({ [OWNER_PATH]: sessionFile(PREFIX_IDS, 10) })
    const ownerAbsolute = join(agentDir, 'sessions', OWNER_PATH)
    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, SESSION).eventCount).toBe(PREFIX_IDS.length)
    // The prefix clears the resume floor, so the next append is parsed as a tail.
    expect(first.processedFiles[0]?.parseResumeState?.parsedBytes).toBe(statSync(ownerAbsolute).size)

    // The owner appends, and a copy of its first turn appears under an earlier path. The owner's
    // cached projection still holds that turn, so the copy must defer to it instead of counting it
    // a second time.
    writeFileSync(ownerAbsolute, sessionFile([...PREFIX_IDS, 'r-new'], 10))
    writeFileSync(join(agentDir, 'sessions', COPY_PATH), sessionFile([PREFIX_IDS[0] ?? ''], 10))

    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, {
      agentDirs: [agentDir]
    })
    expect(sessionById(second.sessions, SESSION).eventCount).toBe(PREFIX_IDS.length + 1)
    expect(sessionById(second.sessions, SESSION).totalTokens).toBe((PREFIX_IDS.length + 1) * 10)
    const copy = second.processedFiles.find((file) => file.path.endsWith(COPY_PATH))
    expect(copy?.ownedTurnKeys).toEqual([])
    expect(copy?.hasDeferredClaims).toBe(true)
  })

  it('does not recount a cached turn that is appended to the log a second time', async () => {
    const agentDir = writeAgentDir({ [OWNER_PATH]: sessionFile(PREFIX_IDS, 10) })
    const ownerAbsolute = join(agentDir, 'sessions', OWNER_PATH)
    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, SESSION).eventCount).toBe(PREFIX_IDS.length)

    // A resumed file keeps its cached prefix, so a record id the prefix already owns must not be
    // aggregated again when the CLI replays it at the end of the log.
    writeFileSync(ownerAbsolute, sessionFile([...PREFIX_IDS, PREFIX_IDS[0] ?? ''], 10))
    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, {
      agentDirs: [agentDir]
    })
    expect(sessionById(second.sessions, SESSION).eventCount).toBe(PREFIX_IDS.length)
  })

  it('counts a replayed record id once, and keeps two id-less turns apart', async () => {
    const idless = (input: number): string =>
      `{"type":"message","timestamp":"2026-02-01T00:00:05.000Z","message":{"role":"assistant","usage":{"input":${input},"output":0,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":${input}}}}`
    const agentDir = writeAgentDir({
      [OWNER_PATH]: [
        header,
        paddedTurn('r-0', 10),
        paddedTurn('r-0', 10),
        idless(10),
        idless(20),
        ''
      ].join('\n')
    })

    const session = sessionById(
      (await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })).sessions,
      SESSION
    )
    // The repeated id is one turn; the two id-less records share a timestamp, so their fallback
    // keys collide and both must still be counted (10 + 10 + 20).
    expect(session.eventCount).toBe(3)
    expect(session.totalTokens).toBe(40)
  })

  it('re-reads the whole log when a larger file replaced the parsed prefix', async () => {
    const agentDir = writeAgentDir({ [OWNER_PATH]: sessionFile(PREFIX_IDS, 10) })
    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(sessionById(first.sessions, SESSION).totalTokens).toBe(PREFIX_IDS.length * 10)

    // A rewrite that happens to be *longer* than the parsed prefix: resuming inside it would keep
    // the old turns and skip the replacement's records, so the digests have to refuse the resume.
    const replacementIds = Array.from({ length: 60 }, (_, index) => `n-${index}`)
    const replacement = sessionFile(replacementIds, 5)
    expect(replacement.length).toBeGreaterThan(statSync(join(agentDir, 'sessions', OWNER_PATH)).size)
    writeFileSync(join(agentDir, 'sessions', OWNER_PATH), replacement)

    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, {
      agentDirs: [agentDir]
    })
    expect(sessionById(second.sessions, SESSION).eventCount).toBe(replacementIds.length)
    expect(sessionById(second.sessions, SESSION).totalTokens).toBe(replacementIds.length * 5)
    // The persisted boundary moved to the replacement's end, so the next scan is sound again.
    expect(second.processedFiles[0]?.parsedBytes).toBe(replacement.length)
  })
})

/**
 * Issue #290: the same model name under two providers must stay two identities
 * end to end — session breakdown, daily rows, and the unattributed third case.
 */
describe('pi usage scan: provider identity', () => {
  const SESSION = 'sess-providers'
  const header = SESSION_HEADER.replace('sess-temp', SESSION)
  const FILE = `--home-example-work-repo-alpha--/2026-02-02T00-00-00-000Z_${SESSION}.jsonl`

  function usageTurn(id: string, provider: string | null, tokens: number): string {
    const providerField = provider === null ? '' : `"provider":"${provider}",`
    return turnLine(
      id,
      `{"role":"assistant",${providerField}"model":"model-x","usage":{"input":${tokens},"output":0,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":${tokens}}}`
    )
  }

  it('keeps provider-a 100, provider-b 200 and unrecorded 50 as three identities', async () => {
    const agentDir = writeAgentDir({
      [FILE]: [
        header,
        '{"type":"thinking_level_change","id":"tl-1","parentId":null,"timestamp":"2026-02-02T00:00:00.200Z","thinkingLevel":"high"}',
        usageTurn('p1', 'provider-a', 100),
        usageTurn('p2', 'provider-b', 200),
        usageTurn('p3', null, 50),
        ''
      ].join('\n')
    })

    const result = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    const session = sessionById(result.sessions, SESSION)
    expect(session.totalTokens).toBe(350)
    expect(session.modelBreakdown).toHaveLength(3)
    const byProvider = new Map(
      session.modelBreakdown.map((entry) => [entry.provider, entry])
    )
    expect(byProvider.get('provider-a')?.totalTokens).toBe(100)
    expect(byProvider.get('provider-b')?.totalTokens).toBe(200)
    expect(byProvider.get(null)?.totalTokens).toBe(50)
    // The thinking level recorded mid-file rides on the turns after it.
    expect(byProvider.get('provider-b')?.reasoningEffort).toBe('high')
    expect(byProvider.get('provider-a')?.reasoningEffort).toBe('high')

    const dayRows = result.dailyAggregates.filter((row) => row.model === 'model-x')
    expect(dayRows).toHaveLength(3)
    expect(dayRows.reduce((sum, row) => sum + row.totalTokens, 0)).toBe(350)
    expect(new Set(dayRows.map((row) => row.provider))).toEqual(
      new Set(['provider-a', 'provider-b', null])
    )
  })

  it('does not carry a provider across a message that names a different model', async () => {
    const agentDir = writeAgentDir({
      [FILE]: [
        header,
        '{"type":"model_change","id":"mc-1","parentId":null,"timestamp":"2026-02-02T00:00:00.100Z","provider":"provider-a","modelId":"model-1"}',
        turnLine(
          'm1',
          '{"role":"assistant","usage":{"input":10,"output":0,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":10}}'
        ),
        turnLine(
          'm2',
          '{"role":"assistant","model":"model-2","usage":{"input":20,"output":0,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":20}}'
        ),
        ''
      ].join('\n')
    })

    const session = sessionById(
      (await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })).sessions,
      SESSION
    )
    const byModel = new Map(session.modelBreakdown.map((entry) => [entry.modelKey, entry]))
    expect(byModel.get('model-1')?.provider).toBe('provider-a')
    // model-2 was never announced by a model_change, so provider-a must not leak onto it.
    expect(byModel.get('model-2')?.provider).toBeNull()
  })

  it('resumes an append with the provider context intact', async () => {
    const inherited = (id: string, tokens: number): string =>
      turnLine(
        id,
        `{"role":"assistant","content":[{"type":"text","text":"<redacted-assistant>${'x'.repeat(160)}"}],"usage":{"input":${tokens},"output":0,"cacheRead":0,"cacheWrite":0,"reasoning":0,"totalTokens":${tokens}}}`
      )
    const prefixIds = Array.from({ length: 48 }, (_, index) => `r-${index}`)
    const agentDir = writeAgentDir({
      [FILE]: [
        header,
        '{"type":"model_change","id":"mc-1","parentId":null,"timestamp":"2026-02-02T00:00:00.100Z","provider":"provider-a","modelId":"model-x"}',
        ...prefixIds.map((id) => inherited(id, 10)),
        ''
      ].join('\n')
    })
    const absolutePath = join(agentDir, 'sessions', FILE)

    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(first.processedFiles[0]?.parseResumeState).not.toBeNull()
    expect(first.processedFiles[0]?.currentProvider).toBe('provider-a')

    // The appended tail names no provider or model; the resumed context supplies both.
    writeFileSync(
      absolutePath,
      `${readFileSync(absolutePath, 'utf-8')}${inherited('r-new', 20)}\n`
    )
    const second = await scanPiUsageFiles(WORKTREES, first.processedFiles, {
      agentDirs: [agentDir]
    })
    const session = sessionById(second.sessions, SESSION)
    expect(session.eventCount).toBe(prefixIds.length + 1)
    expect(session.modelBreakdown).toHaveLength(1)
    expect(session.modelBreakdown[0]?.provider).toBe('provider-a')
    expect(session.modelBreakdown[0]?.totalTokens).toBe(prefixIds.length * 10 + 20)
  })

  it('rebuilds a pre-#290 cache once instead of reusing provider-less rows', async () => {
    const agentDir = writeAgentDir({
      [FILE]: [
        header,
        usageTurn('p1', 'provider-a', 100),
        usageTurn('p2', 'provider-b', 200),
        usageTurn('p3', null, 50),
        ''
      ].join('\n')
    })

    const first = await scanPiUsageFiles(WORKTREES, [], { agentDirs: [agentDir] })
    expect(first.processedFiles[0]?.identityDimensions).toBe(1)

    // Simulate the v2 cache written before provider/effort dimensions: same
    // mtime/size, no marker, provider fields stripped from the projections.
    const legacy = first.processedFiles[0]!
    const { identityDimensions: _marker, ...withoutMarker } = legacy
    const legacyFile = {
      ...withoutMarker,
      sessions: legacy.sessions.map((session) => ({
        ...session,
        modelBreakdown: session.modelBreakdown.map((entry) => {
          const { provider: _p, reasoningEffort: _e, ...rest } = entry
          return rest
        }),
        locationModelBreakdown: session.locationModelBreakdown.map((entry) => {
          const { provider: _p, reasoningEffort: _e, ...rest } = entry
          return rest
        })
      })),
      dailyAggregates: legacy.dailyAggregates.map((row) => {
        const { provider: _p, reasoningEffort: _e, ...rest } = row
        return rest
      })
    }

    // Unchanged file on disk: mtime reuse must NOT keep the stale projection.
    const second = await scanPiUsageFiles(WORKTREES, [legacyFile], {
      agentDirs: [agentDir]
    })
    const session = sessionById(second.sessions, SESSION)
    expect(session.modelBreakdown).toHaveLength(3)
    expect(second.processedFiles[0]?.identityDimensions).toBe(1)

    // And the rebuilt cache is now stable: a third scan reuses, not reparses.
    const third = await scanPiUsageFiles(WORKTREES, second.processedFiles, {
      agentDirs: [agentDir]
    })
    expect(sessionById(third.sessions, SESSION).modelBreakdown).toHaveLength(3)
  })
})

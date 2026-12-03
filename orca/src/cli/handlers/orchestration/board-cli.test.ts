import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const callMock = vi.fn()
const originalExitCode = process.exitCode

vi.mock('../../format', () => ({ printResult: vi.fn() }))

import { ORCHESTRATION_HANDLERS } from '../orchestration'
import { ORCHESTRATION_COMMAND_SPECS } from '../../specs/orchestration'
import { RuntimeClientError } from '../../runtime-client'
import { BOARD_CONFIG_QUOTAS } from '../../../shared/orchestration-board-quotas'
import { RPC_PARAMS_BY_METHOD } from '../../../shared/rpc-contract/rpc-params-catalog.generated'

/**
 * The Native Board CLI verbs (issue #138 / D3): wire shape, refusal order and the version gap.
 *
 * These are the checks the design makes a CLI claim about — body/body-file exclusivity, an audited
 * read carrying a durable request id, observer verbs not fabricating a caller, and an old runtime
 * being refused by capability instead of silently degrading.
 */
describe('orchestration board CLI', () => {
  let bodyDir: string

  beforeEach(() => {
    callMock.mockReset().mockResolvedValue({ result: { changed: true } })
    process.exitCode = undefined
    bodyDir = mkdtempSync(join(tmpdir(), 'board-cli-'))
  })

  afterEach(() => {
    rmSync(bodyDir, { recursive: true, force: true })
    process.exitCode = originalExitCode
  })

  const invoke = (command: string, flags: Map<string, string | boolean>, json = true) => {
    const context = { flags, client: { call: callMock }, cwd: '/tmp', json }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handler reads only flags, client.call and json from this context.
    return ORCHESTRATION_HANDLERS[`orchestration ${command}`](context as never)
  }

  const spec = (command: string) =>
    ORCHESTRATION_COMMAND_SPECS.find((entry) => entry.path.join(' ') === `orchestration ${command}`)

  it('declares every Board verb, and posts accept exactly one body source', () => {
    for (const command of [
      'board-post',
      'board-list',
      'board-read',
      'board-inspect',
      'board-export',
      'board-close',
      'board-revoke-member'
    ]) {
      const entry = spec(command)
      expect(entry, command).toBeDefined()
      // Every verb takes --run and a caller flag it classifies as the caller.
      expect(entry?.allowedFlags).toContain('run')
      expect(entry?.identityFlagRoles?.from).toBe('caller')
    }
    const post = spec('board-post')
    expect(post?.allowedFlags).toEqual(expect.arrayContaining(['body', 'body-file']))
    expect(post?.repeatableFlags).toContain('tag')
    expect(post?.usage).toContain('--body <text> | --body-file <path>')
  })

  it('has a registered RPC method behind every verb, so both entry points serve it', () => {
    // The params catalog is generated from `defineMethod` registrations; desktop IPC and headless
    // RPC dispatch the same registry, so a verb whose method is absent is a CLI that cannot work on
    // either transport. This pins the CLI surface to the server surface in one place.
    const methods = [
      'orchestration.boardPost',
      'orchestration.boardList',
      'orchestration.boardRead',
      'orchestration.boardInspect',
      'orchestration.boardExport',
      'orchestration.boardClose',
      'orchestration.boardRevokeMember'
    ]
    for (const method of methods) {
      expect(RPC_PARAMS_BY_METHOD, method).toHaveProperty(method)
    }
  })

  it('posts a member body with the caller and optional tags', async () => {
    await invoke(
      'board-post',
      new Map([
        ['run', 'run_1'],
        ['title', 'wave 2'],
        ['body', 'the body'],
        ['tag', 'notes'],
        ['from', 'term_worker']
      ])
    )
    expect(callMock).toHaveBeenCalledWith('orchestration.boardPost', {
      run: 'run_1',
      title: 'wave 2',
      body: 'the body',
      from: 'term_worker',
      tag: ['notes']
    })
  })

  it('reads --body-file locally and sends it as the body, so a remote runtime never opens our path', async () => {
    const path = join(bodyDir, 'post.md')
    writeFileSync(path, 'from a file')
    await invoke(
      'board-post',
      new Map([
        ['run', 'run_1'],
        ['title', 't'],
        ['body-file', path],
        ['from', 'term_worker']
      ])
    )
    expect(callMock).toHaveBeenCalledWith(
      'orchestration.boardPost',
      expect.objectContaining({ body: 'from a file' })
    )
    expect(callMock.mock.calls[0]![1]).not.toHaveProperty('bodyFile')
  })

  it('refuses both or neither body source before any RPC', async () => {
    await expect(
      invoke(
        'board-post',
        new Map([
          ['run', 'run_1'],
          ['title', 't'],
          ['body', 'b'],
          ['body-file', '/tmp/x']
        ])
      )
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    await expect(
      invoke(
        'board-post',
        new Map([
          ['run', 'run_1'],
          ['title', 't']
        ])
      )
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    expect(callMock).not.toHaveBeenCalled()
  })

  it('refuses an oversized --body-file from the frozen bound instead of buffering it', async () => {
    const path = join(bodyDir, 'big.md')
    writeFileSync(path, 'x'.repeat(BOARD_CONFIG_QUOTAS.bodyMaxBytes + 1))
    await expect(
      invoke(
        'board-post',
        new Map([
          ['run', 'run_1'],
          ['title', 't'],
          ['body-file', path],
          ['from', 'term_worker']
        ])
      )
    ).rejects.toMatchObject({ code: 'board_quota_exceeded' })
    expect(callMock).not.toHaveBeenCalled()
  })

  it('sends the list page flags and keeps a retry identity when one is given', async () => {
    await invoke(
      'board-list',
      new Map([
        ['run', 'run_1'],
        ['since', '7'],
        ['limit', '20'],
        ['tag', 'notes'],
        ['author', 'ctx_1'],
        ['from', 'term_worker'],
        ['retry-request', '11111111-1111-4111-8111-111111111111']
      ])
    )
    expect(callMock).toHaveBeenCalledWith(
      'orchestration.boardList',
      {
        run: 'run_1',
        from: 'term_worker',
        since: 7,
        limit: 20,
        tag: 'notes',
        author: 'ctx_1'
      },
      { orchestrationRequestId: '11111111-1111-4111-8111-111111111111' }
    )
  })

  it('reads one post with its access reference', async () => {
    await invoke(
      'board-read',
      new Map([
        ['run', 'run_1'],
        ['post', 'bpost_1'],
        ['from', 'term_worker']
      ])
    )
    expect(callMock).toHaveBeenCalledWith('orchestration.boardRead', {
      run: 'run_1',
      post: 'bpost_1',
      from: 'term_worker'
    })
  })

  it('never fabricates a caller for the observer verbs', async () => {
    await invoke('board-inspect', new Map([['run', 'run_1']]))
    await invoke('board-export', new Map([['run', 'run_1'], ['kind', 'posts']]))
    expect(callMock).toHaveBeenNthCalledWith(1, 'orchestration.boardInspect', { run: 'run_1' })
    expect(callMock).toHaveBeenNthCalledWith(2, 'orchestration.boardExport', {
      run: 'run_1',
      kind: 'posts'
    })
    // No terminal resolution either: every call is the board method itself.
    expect(callMock.mock.calls.map(([method]) => method)).toEqual([
      'orchestration.boardInspect',
      'orchestration.boardExport'
    ])
  })

  it('passes an explicit observer --from and the access paging flags through', async () => {
    await invoke(
      'board-inspect',
      new Map([
        ['run', 'run_1'],
        ['from', 'term_operator'],
        ['cursor', '3'],
        ['limit', '10'],
        ['post', 'bpost_1'],
        ['access-cursor', '2'],
        ['access-limit', '5']
      ])
    )
    expect(callMock).toHaveBeenCalledWith('orchestration.boardInspect', {
      run: 'run_1',
      from: 'term_operator',
      cursor: 3,
      limit: 10,
      post: 'bpost_1',
      accessCursor: 2,
      accessLimit: 5
    })
  })

  it('rejects an unknown export kind before any RPC', async () => {
    await expect(
      invoke('board-export', new Map([['run', 'run_1'], ['kind', 'everything']]))
    ).rejects.toMatchObject({ code: 'invalid_argument' })
    expect(callMock).not.toHaveBeenCalled()
  })

  it.each(['board-close', 'board-revoke-member'])(
    'routes %s to the owner mutation',
    async (command) => {
      const flags =
        command === 'board-close'
          ? new Map([['run', 'run_1'], ['from', 'term_coord']])
          : new Map([
              ['run', 'run_1'],
              ['dispatch', 'ctx_1'],
              ['reason', 'cutoff'],
              ['from', 'term_coord']
            ])
      await invoke(command, flags)
      expect(callMock).toHaveBeenCalledTimes(1)
    }
  )

  it('names the capability when the runtime predates the Board, instead of falling back', async () => {
    callMock.mockRejectedValue(
      new RuntimeClientError('method_not_found', 'Unknown method: orchestration.boardList')
    )
    await expect(
      invoke('board-list', new Map([['run', 'run_1'], ['from', 'term_worker']]))
    ).rejects.toMatchObject({
      code: 'board_capability_missing',
      message: expect.stringContaining('no shared-file or mailbox fallback')
    })
    // A version gap is not retried: one call, no second attempt with another method.
    expect(callMock).toHaveBeenCalledTimes(1)
  })

  it('passes a structured refusal through untouched', async () => {
    callMock.mockRejectedValue(
      new RuntimeClientError('board_rate_limited', 'slow down', { retryAt: '2026-01-01T00:00:01Z' })
    )
    await expect(
      invoke('board-list', new Map([['run', 'run_1'], ['from', 'term_worker']]))
    ).rejects.toMatchObject({ code: 'board_rate_limited' })
  })
})

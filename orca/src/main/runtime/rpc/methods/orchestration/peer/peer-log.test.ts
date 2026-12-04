import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PEER_SCHEDULER_LOG_TAIL_BYTES, readPeerSchedulerRefusal } from './peer-log'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function stateDirWithLog(content: string): string {
  const root = mkdtempSync(join(tmpdir(), 'orca-peer-log-'))
  roots.push(root)
  writeFileSync(join(root, 'scheduler.log'), content)
  return root
}

describe('scheduler log reading', () => {
  it('reports the refusal the Runner printed immediately before exiting', () => {
    const stateDir = stateDirWithLog(
      `${JSON.stringify({ ok: false, error: 'peer_archive_unconfigured' })}\n`
    )
    expect(readPeerSchedulerRefusal(stateDir)).toEqual({
      code: 'peer_archive_unconfigured',
      detail: ''
    })
  })

  it('folds the allowlisted structured details into one bounded line', () => {
    const stateDir = stateDirWithLog(
      `${JSON.stringify({
        ok: false,
        error: 'peer_plan_invalid',
        details: {
          field: 'evaluator.configSha256',
          reason: 'config_changed',
          // Over-length and over-shaped: it is an allowlisted field, but the value is no token.
          computed: 'a'.repeat(600)
        }
      })}\n`
    )
    const refusal = readPeerSchedulerRefusal(stateDir)
    expect(refusal?.code).toBe('peer_plan_invalid')
    expect(refusal?.detail).toBe('field=evaluator.configSha256 reason=config_changed')
  })

  it('projects nothing from a bare string details payload', () => {
    // Why: a string has no field to allowlist, and the Runner's free text is exactly what can quote
    // an argument value or a path.
    const stateDir = stateDirWithLog(
      `${JSON.stringify({
        ok: false,
        error: 'peer_argv_invalid',
        details: 'unrecognized arguments: --api-key FAKE_DIAGNOSTIC_SECRET'
      })}\n`
    )
    expect(readPeerSchedulerRefusal(stateDir)).toEqual({
      code: 'peer_argv_invalid',
      detail: ''
    })
  })

  it('drops every field outside the safe set, whatever the key is called', () => {
    const stateDir = stateDirWithLog(
      `${JSON.stringify({
        ok: false,
        error: 'peer_plan_invalid',
        details: {
          reason: 'pin_changed',
          bearerFile: '/srv/private/bearer',
          authToken: 'plain-secret-value',
          apiKey: 'FAKE_DIAGNOSTIC_SECRET',
          detail: "[Errno 2] No such file or directory: '/srv/work/plan.v1.json'",
          path: 'relative/but-not-allowlisted',
          reason2: 'not_json'
        }
      })}\n`
    )
    expect(readPeerSchedulerRefusal(stateDir)?.detail).toBe('reason=pin_changed')
  })

  it('keeps a free-text reason out of the projection', () => {
    const stateDir = stateDirWithLog(
      `${JSON.stringify({
        ok: false,
        error: 'peer_argv_invalid',
        details: { reason: 'unrecognized arguments: --api-key FAKE_DIAGNOSTIC_SECRET' },
        diagnostic: 'unrecognized arguments: --api-key FAKE_DIAGNOSTIC_SECRET'
      })}\n`
    )
    // `reason` is allowlisted but its value is a sentence; the raw text sits under `diagnostic`,
    // which the projection does not read at all.
    expect(readPeerSchedulerRefusal(stateDir)).toEqual({
      code: 'peer_argv_invalid',
      detail: ''
    })
  })

  it('does not treat an arbitrary text line as a refusal code', () => {
    const stateDir = stateDirWithLog(
      `${JSON.stringify({ ok: false, error: 'Traceback (most recent call last):' })}\n`
    )
    expect(readPeerSchedulerRefusal(stateDir)).toBeNull()
  })

  it('reads only the last record, so a recovered refusal is not this one', () => {
    const lines = [
      JSON.stringify({ ok: false, error: 'peer_scheduler_exists' }),
      JSON.stringify({ state: 'running' })
    ]
    const stateDir = stateDirWithLog(`${lines.join('\n')}\n`)
    expect(readPeerSchedulerRefusal(stateDir)).toBeNull()
  })

  it('reports nothing for a missing, empty or non-refusal log', () => {
    expect(readPeerSchedulerRefusal(null)).toBeNull()
    expect(readPeerSchedulerRefusal(join(tmpdir(), 'orca-peer-absent-log-dir'))).toBeNull()
    expect(readPeerSchedulerRefusal(stateDirWithLog(''))).toBeNull()
    expect(
      readPeerSchedulerRefusal(stateDirWithLog('Traceback (most recent call last):\n'))
    ).toBeNull()
  })

  it('finds the refusal in a log larger than the tail it reads', () => {
    // The tail starts mid-line: the partial line is dropped rather than parsed as a record.
    const noise = `${'x'.repeat(PEER_SCHEDULER_LOG_TAIL_BYTES)}\n`
    const stateDir = stateDirWithLog(
      `${noise}${JSON.stringify({ ok: false, error: 'peer_input_unreadable' })}\n`
    )
    expect(readPeerSchedulerRefusal(stateDir)).toEqual({
      code: 'peer_input_unreadable',
      detail: ''
    })
  })
})

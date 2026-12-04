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

  it('folds structured details into one bounded line', () => {
    const stateDir = stateDirWithLog(
      `${JSON.stringify({
        ok: false,
        error: 'peer_plan_invalid',
        details: {
          field: 'evaluator.configSha256',
          reason: 'config_changed',
          computed: 'a'.repeat(600)
        }
      })}\n`
    )
    const refusal = readPeerSchedulerRefusal(stateDir)
    expect(refusal?.code).toBe('peer_plan_invalid')
    expect(refusal?.detail).toContain('field=evaluator.configSha256')
    expect(refusal?.detail).toContain('reason=config_changed')
    expect(refusal?.detail.length).toBeLessThanOrEqual(401)
    expect(refusal?.detail.includes('\n')).toBe(false)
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

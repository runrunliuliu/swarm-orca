import { describe, expect, it } from 'vitest'
import type { RuntimeMentoredPair } from '@/lib/mentor-pair-persistence'
import {
  mailboxMessageViews,
  parseRunMailboxMessages,
  summarizeMailboxCheckpoints
} from './run-mailbox-messages'

const RUN_ID = 'run-mentored-1'

function rawMessage(
  id: string,
  sequence: number,
  fromHandle: string,
  toHandle: string,
  subject: string,
  body: string,
  runId = RUN_ID
): unknown {
  return {
    id,
    run_id: runId,
    from_handle: fromHandle,
    to_handle: toHandle,
    type: 'status',
    subject,
    body,
    created_at: `2026-01-01T00:00:${String(sequence).padStart(2, '0')}Z`,
    sequence,
    thread_id: null
  }
}

const PAIR: RuntimeMentoredPair = {
  worktreeId: 'wt-1',
  runId: RUN_ID,
  worker: {
    handle: 'term-worker',
    ptyId: 'pty-worker',
    incarnationId: null,
    executionHostId: null
  },
  mentor: {
    handle: 'term-mentor',
    ptyId: 'pty-mentor',
    incarnationId: null,
    executionHostId: null
  },
  workerAgent: 'claude',
  mentorAgent: 'claude',
  mentorModel: null,
  layout: 'split',
  status: 'active',
  source: 'ui',
  releasedAt: null,
  lastTurnCount: null,
  barDismissed: false,
  createdAt: 1,
  updatedAt: 1
}

describe('run mailbox messages', () => {
  it('parses checkpoint and verdict headers only at line start and summarizes gates', () => {
    const messages = parseRunMailboxMessages(
      {
        messages: [
          rawMessage(
            'm2',
            2,
            'term-mentor',
            'run:run-mentored-1',
            'Re: checkpoint:plan-gate',
            'verdict: go\ncheckpoint: plan-gate\n\nPlan accepted.'
          ),
          rawMessage(
            'm1',
            1,
            'term-worker',
            'term-mentor',
            'checkpoint:plan-gate',
            'checkpoint: plan-gate\n\nPlan is minimal and renderer-only.'
          ),
          rawMessage(
            'm3',
            3,
            'term-worker',
            'term-mentor',
            'checkpoint:milestone',
            'checkpoint: milestone\n\nParser and UI compile clean.'
          ),
          rawMessage(
            'm4',
            4,
            'term-worker',
            'term-mentor',
            'note',
            'please note: checkpoint: plan-gate is not a header'
          ),
          rawMessage(
            'm5',
            5,
            'term-worker',
            'term-mentor',
            'checkpoint:bogus',
            'checkpoint: bogus\n\nUnknown gate stays unclassified.'
          )
        ]
      },
      RUN_ID
    )

    expect(messages.map((message) => message.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
    const views = mailboxMessageViews(messages, PAIR, RUN_ID)
    expect(views[0]).toMatchObject({
      role: 'worker',
      checkpoint: 'plan-gate',
      verdict: null,
      round: 1,
      headline: 'Plan is minimal and renderer-only.'
    })
    expect(views[1]).toMatchObject({
      role: 'mentor',
      checkpoint: 'plan-gate',
      verdict: 'go',
      round: 1,
      headline: 'Plan accepted.'
    })
    expect(views[2]).toMatchObject({ checkpoint: 'milestone', round: 1, verdict: null })
    expect(views[3].checkpoint).toBeNull()
    expect(views[4].checkpoint).toBeNull()

    const progress = summarizeMailboxCheckpoints(messages, PAIR, RUN_ID)
    expect(progress.passed).toBe(1)
    expect(progress.total).toBe(4)
    expect(
      progress.summaries.map((summary) => [summary.name, summary.status, summary.rounds])
    ).toEqual([
      ['plan-gate', 'go', 1],
      ['milestone', 'pending', 1],
      ['stuck-scope', 'not-triggered', 0],
      ['pre-delivery', 'not-triggered', 0]
    ])
  })

  it('marks a checkpoint pending again when a revise round is followed by a new request', () => {
    const messages = parseRunMailboxMessages(
      {
        messages: [
          rawMessage(
            'r1',
            1,
            'term-worker',
            'term-mentor',
            'checkpoint:plan-gate',
            'checkpoint: plan-gate\n\nRound one.'
          ),
          rawMessage(
            'v1',
            2,
            'term-mentor',
            'run:run-mentored-1',
            'Re: checkpoint:plan-gate',
            'verdict: revise\ncheckpoint: plan-gate\n\nTighten scope.'
          ),
          rawMessage(
            'r2',
            3,
            'term-worker',
            'term-mentor',
            'checkpoint:plan-gate',
            'checkpoint: plan-gate\n\nRound two.'
          )
        ]
      },
      RUN_ID
    )
    const progress = summarizeMailboxCheckpoints(messages, PAIR, RUN_ID)
    expect(progress.reviseCount).toBe(1)
    expect(progress.summaries[0]).toMatchObject({ status: 'pending', rounds: 2, verdict: 'revise' })
    expect(mailboxMessageViews(messages, PAIR, RUN_ID)[2].round).toBe(2)
  })

  it('keeps short multi-line bodies visible and marks release notices as compact events', () => {
    const messages = parseRunMailboxMessages(
      {
        messages: [
          rawMessage(
            'rel',
            1,
            'term-mentor',
            'run:run-mentored-1',
            'Mentor released',
            'Pair released for delivery.'
          ),
          rawMessage(
            'plain',
            2,
            'term-worker',
            'term-mentor',
            'note',
            'First line\nSecond line\nThird line'
          )
        ]
      },
      RUN_ID
    )
    const views = mailboxMessageViews(messages, PAIR, RUN_ID)
    expect(views[0]).toMatchObject({
      releaseNotice: true,
      headline: 'Mentor released',
      detailRest: '',
      checkpoint: null,
      verdict: null
    })
    expect(views[1]).toMatchObject({
      releaseNotice: false,
      headline: 'First line',
      detailRest: 'Second line\nThird line',
      checkpoint: null,
      verdict: null
    })
  })

  it('drops malformed rows and messages from another Run', () => {
    const messages = parseRunMailboxMessages(
      {
        messages: [
          { id: 'bad' },
          rawMessage(
            'other',
            1,
            'term-worker',
            'term-mentor',
            'checkpoint:plan-gate',
            'checkpoint: plan-gate\n\nOther run.',
            'run-other'
          ),
          rawMessage(
            'mine',
            2,
            'term-worker',
            'term-mentor',
            'checkpoint:plan-gate',
            'checkpoint: plan-gate\n\nMine.'
          )
        ]
      },
      RUN_ID
    )
    expect(messages.map((message) => message.id)).toEqual(['mine'])
  })
})

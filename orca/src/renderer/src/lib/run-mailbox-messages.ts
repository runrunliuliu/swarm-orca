import {
  isMentoredPairReleaseNotice,
  parseMentoredPairHistoryMessage,
  type MentoredPairHistoryMessage
} from '@/lib/mentor-pair-activity'
import type { RuntimeMentoredPair } from '@/lib/mentor-pair-persistence'

export type MailboxCheckpointName = 'plan-gate' | 'milestone' | 'stuck-scope' | 'pre-delivery'
export type MailboxVerdict = 'go' | 'revise' | 'stop' | 'escalate'
export type MailboxRole = 'worker' | 'mentor' | 'run' | 'unknown'
export type MailboxCheckpointStatus = MailboxVerdict | 'pending' | 'not-triggered'

export type MailboxMessageView = {
  message: MentoredPairHistoryMessage
  role: MailboxRole
  authorLabel: string
  recipientLabel: string
  checkpoint: MailboxCheckpointName | null
  verdict: MailboxVerdict | null
  round: number | null
  headline: string
  detailRest: string
  payload: string
  payloadBytes: number
  collapsePayload: boolean
  releaseNotice: boolean
}

export type MailboxCheckpointSummary = {
  name: MailboxCheckpointName
  ordinal: number
  status: MailboxCheckpointStatus
  rounds: number
  verdict: MailboxVerdict | null
}

export type MailboxCheckpointProgress = {
  passed: number
  total: number
  reviseCount: number
  summaries: MailboxCheckpointSummary[]
}

const CHECKPOINT_ORDER = ['plan-gate', 'milestone', 'stuck-scope', 'pre-delivery'] as const
const VERDICT_ORDER = ['go', 'revise', 'stop', 'escalate'] as const
const CHECKPOINT_HEADER = /^checkpoint\s*:\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/i
const VERDICT_HEADER = /^verdict\s*:\s*([A-Za-z]+)\s*$/i

function nonEmptyLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function checkpointHeader(line: string | undefined): MailboxCheckpointName | null {
  if (!line) {
    return null
  }
  const match = CHECKPOINT_HEADER.exec(line)
  return match ? checkpointName(match[1]) : null
}

function verdictHeader(line: string | undefined): MailboxVerdict | null {
  if (!line) {
    return null
  }
  const match = VERDICT_HEADER.exec(line)
  return match ? verdictName(match[1]) : null
}

function checkpointName(value: string | undefined): MailboxCheckpointName | null {
  const name = value?.toLowerCase()
  return CHECKPOINT_ORDER.find((checkpoint) => checkpoint === name) ?? null
}

function verdictName(value: string | undefined): MailboxVerdict | null {
  const name = value?.toLowerCase()
  return VERDICT_ORDER.find((verdict) => verdict === name) ?? null
}

function headersFor(message: MentoredPairHistoryMessage): {
  checkpoint: MailboxCheckpointName | null
  verdict: MailboxVerdict | null
} {
  const lines = nonEmptyLines(message.body)
  if (lines.length >= 2 && VERDICT_HEADER.test(lines[0]) && CHECKPOINT_HEADER.test(lines[1])) {
    const verdict = verdictHeader(lines[0])
    const checkpoint = checkpointHeader(lines[1])
    if (verdict && checkpoint) {
      return { checkpoint, verdict }
    }
    return { checkpoint: null, verdict: null }
  }
  const checkpoint = checkpointHeader(lines[0]) ?? checkpointHeader(message.subject.trim())
  return { checkpoint, verdict: null }
}

function payloadWithoutLeadingHeaders(body: string): string {
  const lines = body.split(/\r?\n/)
  let index = 0
  let headers = 0
  while (index < lines.length && headers < 4) {
    const line = lines[index].trim()
    if (!line) {
      index += 1
      continue
    }
    if (CHECKPOINT_HEADER.test(line) || VERDICT_HEADER.test(line)) {
      headers += 1
      index += 1
      continue
    }
    break
  }
  return lines.slice(index).join('\n').trim()
}

function detailLines(message: MentoredPairHistoryMessage): string[] {
  const detail = payloadWithoutLeadingHeaders(message.body).trim() || message.subject.trim()
  return detail
    ? detail
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : []
}

function headlineAndRest(message: MentoredPairHistoryMessage): {
  headline: string
  detailRest: string
} {
  if (isMentoredPairReleaseNotice(message.subject)) {
    return { headline: message.subject, detailRest: '' }
  }
  const lines = detailLines(message)
  const first = lines[0] ?? ''
  const subject = message.subject.trim()
  const headline =
    first || (CHECKPOINT_HEADER.test(subject) ? '' : subject) || message.type || 'Mailbox message'
  return {
    headline: headline.length > 180 ? `${headline.slice(0, 177)}…` : headline,
    detailRest: lines.slice(1).join('\n')
  }
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

function collapsePayload(payload: string): boolean {
  const lines = payload.split(/\r?\n/).filter((line) => line.trim()).length
  return byteLength(payload) > 360 || lines > 6
}

function handleRole(handle: string, pair: RuntimeMentoredPair | null, runId: string): MailboxRole {
  if (pair) {
    if (handle === pair.worker.handle) {
      return 'worker'
    }
    if (handle === pair.mentor.handle) {
      return 'mentor'
    }
  }
  if (handle === `run:${pair?.runId ?? runId}` || handle === `run:${runId}`) {
    return 'run'
  }
  return 'unknown'
}

function partyLabel(handle: string, role: MailboxRole): string {
  if (role === 'worker') {
    return 'Worker'
  }
  if (role === 'mentor') {
    return 'Mentor'
  }
  if (role === 'run') {
    return 'Run'
  }
  return handle || 'unknown'
}

export function parseRunMailboxMessages(
  result: { messages?: unknown } | null | undefined,
  runId: string
): MentoredPairHistoryMessage[] {
  const rows = Array.isArray(result?.messages) ? result.messages : []
  return rows
    .map((row) => parseMentoredPairHistoryMessage(row))
    .filter((message): message is MentoredPairHistoryMessage => message !== null)
    .filter((message) => message.runId === runId)
    .sort((a, b) => a.sequence - b.sequence || a.createdAt.localeCompare(b.createdAt))
}

export function mailboxMessageViews(
  messages: MentoredPairHistoryMessage[],
  pair: RuntimeMentoredPair | null,
  runId: string
): MailboxMessageView[] {
  const requests = new Map<MailboxCheckpointName, number>()
  return messages.map((message) => {
    const { checkpoint, verdict } = headersFor(message)
    let round: number | null = null
    if (checkpoint) {
      const used = requests.get(checkpoint) ?? 0
      if (verdict) {
        round = used > 0 ? used : null
      } else {
        round = used + 1
        requests.set(checkpoint, round)
      }
    }
    const role = handleRole(message.fromHandle, pair, runId)
    const payload = message.body || message.subject
    const { headline, detailRest } = headlineAndRest(message)
    return {
      message,
      role,
      authorLabel: partyLabel(message.fromHandle, role),
      recipientLabel: partyLabel(message.toHandle, handleRole(message.toHandle, pair, runId)),
      checkpoint,
      verdict,
      round,
      headline,
      detailRest,
      payload,
      payloadBytes: byteLength(payload),
      collapsePayload: collapsePayload(payload),
      releaseNotice: isMentoredPairReleaseNotice(message.subject)
    }
  })
}

export function summarizeMailboxCheckpoints(
  messages: MentoredPairHistoryMessage[],
  pair: RuntimeMentoredPair | null,
  runId: string
): MailboxCheckpointProgress {
  const views = mailboxMessageViews(messages, pair, runId)
  const state = new Map<
    MailboxCheckpointName,
    { requests: number; verdict: MailboxVerdict | null; pendingAfterVerdict: boolean }
  >()
  let reviseCount = 0
  for (const view of views) {
    if (view.verdict === 'revise') {
      reviseCount += 1
    }
    if (!view.checkpoint) {
      continue
    }
    const entry = state.get(view.checkpoint) ?? {
      requests: 0,
      verdict: null,
      pendingAfterVerdict: false
    }
    if (view.verdict) {
      entry.verdict = view.verdict
      entry.pendingAfterVerdict = false
    } else {
      entry.requests += 1
      entry.pendingAfterVerdict = entry.verdict !== null
    }
    state.set(view.checkpoint, entry)
  }
  const summaries = CHECKPOINT_ORDER.map((name, index) => {
    const entry = state.get(name)
    const status: MailboxCheckpointStatus = !entry
      ? 'not-triggered'
      : entry.pendingAfterVerdict || entry.verdict === null
        ? 'pending'
        : entry.verdict
    return {
      name,
      ordinal: index + 1,
      status,
      rounds: entry?.requests ?? 0,
      verdict: entry?.verdict ?? null
    }
  })
  return {
    passed: summaries.filter((summary) => summary.status === 'go').length,
    total: CHECKPOINT_ORDER.length,
    reviseCount,
    summaries
  }
}

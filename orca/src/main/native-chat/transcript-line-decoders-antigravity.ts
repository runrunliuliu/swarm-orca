import { extractAntigravityUserRequest } from '../../shared/agent-hook-listener/transcript-lines'
import type { NativeChatBlock, NativeChatMessage } from '../../shared/native-chat-types'
import {
  asRecord,
  extractString,
  parseJsonObject,
  timestampMs
} from '../ai-vault/session-scanner-values'

export function decodeAntigravityTranscriptLine(
  line: string,
  fallbackId: string
): NativeChatMessage | null {
  const record = parseJsonObject(line)
  if (!record) {
    return null
  }
  const time = timestampMs(record.created_at)
  const base = {
    id: fallbackId,
    timestamp: Number.isFinite(time) ? time : null,
    source: 'transcript' as const
  }
  const content = typeof record.content === 'string' ? record.content : ''
  switch (record.type) {
    case 'USER_INPUT':
    case 'REQUEST': {
      if (record.source != null && record.source !== 'USER_EXPLICIT' && record.source !== 'USER') {
        return null
      }
      const text = extractAntigravityUserRequest(content)
      return text ? { ...base, role: 'user', blocks: [{ type: 'text', text }] } : null
    }
    case 'PLANNER_RESPONSE': {
      if (record.source != null && record.source !== 'MODEL') {
        return null
      }
      // Only visible response text may supply an actionable BOT proposal.
      const blocks: NativeChatBlock[] = content.trim() ? [{ type: 'text', text: content }] : []
      if (Array.isArray(record.tool_calls)) {
        for (const item of record.tool_calls) {
          const call = asRecord(item)
          const fn = asRecord(call?.function) ?? call
          const name = extractString(fn?.name) ?? extractString(fn?.tool_name)
          if (!fn || !name) {
            continue
          }
          const args = fn.args ?? fn.arguments ?? fn.input
          const input = typeof args === 'string' ? (parseJsonObject(args) ?? args) : args
          blocks.push({ type: 'tool-call', name, input })
        }
      }
      return blocks.length ? { ...base, role: 'assistant', blocks } : null
    }
    case 'GENERIC': {
      const isError =
        (typeof record.exit_code === 'number' && record.exit_code !== 0) ||
        record.status === 'ERROR' ||
        record.status === 'FAILED'
      if (!content.trim() && !isError) {
        return null
      }
      return {
        ...base,
        role: 'tool',
        blocks: [{ type: 'tool-result', output: content, ...(isError ? { isError } : {}) }]
      }
    }
    default:
      return null
  }
}

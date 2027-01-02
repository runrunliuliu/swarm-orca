import { describe, expect, it } from 'vitest'
import { deriveNativeChatRowContent } from '../../shared/native-chat-row-content'
import { decodeAntigravityTranscriptLine as decode } from './transcript-line-decoders'
import { nativeChatLineDecoderForAgent } from './transcript-tail-reader'

describe('Antigravity transcript', () => {
  it('unwraps user requests and preserves the live reader position and time', () => {
    const line = JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: '2026-07-15T11:39:10Z',
      content:
        '<USER_REQUEST> Fix login </USER_REQUEST><ADDITIONAL_METADATA>internal</ADDITIONAL_METADATA>'
    })
    expect(nativeChatLineDecoderForAgent('antigravity')?.(line, 'offset')).toEqual({
      id: 'offset',
      source: 'transcript',
      role: 'user',
      timestamp: Date.parse('2026-07-15T11:39:10Z'),
      blocks: [{ type: 'text', text: 'Fix login' }]
    })
  })

  it('keeps calls foldable even without prose and ignores malformed calls and thinking', () => {
    const line = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      thinking: 'internal',
      tool_calls: [
        null,
        {},
        { name: 'read', args: '{"path":"file"}' },
        { function: { name: 'run', arguments: 'partial' } }
      ]
    })
    expect(decode(line, 'id')).toMatchObject({
      role: 'assistant',
      timestamp: null,
      blocks: [
        { type: 'tool-call', name: 'read', input: { path: 'file' } },
        { type: 'tool-call', name: 'run', input: 'partial' }
      ]
    })
  })

  it.each([
    { kind: 'save-task', title: 'Fix login', goal: 'Unify OIDC' },
    { kind: 'new-tab', topic: 'Migration', boundTask: 'Billing docs' },
    { kind: 'dispatch-worktree', repo: 'project', brief: 'Fix login' }
  ])('separates $kind from assistant markdown and tools', (proposal) => {
    const content = ['Ready.', '```bot-proposal', JSON.stringify(proposal), '```'].join('\n')
    const line = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      content,
      tool_calls: [{ name: 'read', args: {} }]
    })
    const message = decode(line, 'id')
    expect(message?.role).toBe('assistant')
    expect(deriveNativeChatRowContent(message!.blocks)).toMatchObject({
      markdown: 'Ready.',
      botProposal: proposal,
      tools: [{ type: 'tool-call', name: 'read' }]
    })
  })

  it('keeps failed command output out of assistant prose', () => {
    expect(decode('{"type":"GENERIC","exit_code":1,"content":"failed"}', 'id')).toMatchObject({
      role: 'tool',
      blocks: [{ type: 'tool-result', output: 'failed', isError: true }]
    })
  })

  it.each([
    '{',
    'null',
    '{"type":"NEW"}',
    '{"type":"USER_INPUT","source":"SYSTEM","content":"hidden"}',
    '{"type":"PLANNER_RESPONSE","content":{},"tool_calls":42}'
  ])('skips %s', (line) => {
    expect(decode(line, 'id')).toBeNull()
  })
})

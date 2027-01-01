import { describe, expect, it } from 'vitest'
import type { NativeChatBlock } from './native-chat-types'
import { extractBotProposal } from './native-chat-bot-proposal'
import {
  deriveNativeChatRowContent,
  nativeChatRowRendersContent
} from './native-chat-row-content'

const SAVE_FENCE = '```bot-proposal\n{"kind":"save-task","title":"Fix login","goal":"Unify OIDC"}\n```'
const TAB_FENCE =
  '```bot-proposal\n{"kind":"new-tab","topic":"Migration plan","boundTask":"Billing docs"}\n```'

describe('extractBotProposal', () => {
  it('returns null when no fence is present', () => {
    expect(extractBotProposal('just prose').proposal).toBeNull()
    expect(extractBotProposal('```json\n{"kind":"save-task"}\n```').proposal).toBeNull()
  })

  it('parses a save-task proposal and strips the fence', () => {
    const { text, proposal } = extractBotProposal(`Here is my answer.\n\n${SAVE_FENCE}`)
    expect(proposal).toEqual({
      kind: 'save-task',
      title: 'Fix login',
      goal: 'Unify OIDC'
    })
    expect(text).toBe('Here is my answer.')
  })

  it('parses a new-tab proposal', () => {
    const { proposal } = extractBotProposal(`Answer first.\n\n${TAB_FENCE}`)
    expect(proposal).toEqual({
      kind: 'new-tab',
      topic: 'Migration plan',
      boundTask: 'Billing docs'
    })
  })

  it('keeps invalid fences visible and returns the last valid proposal', () => {
    const invalid = '```bot-proposal\nnot json\n```'
    const { text, proposal } = extractBotProposal(
      `${SAVE_FENCE}\n\nmiddle\n\n${invalid}\n\n${TAB_FENCE}`
    )
    expect(proposal?.kind).toBe('new-tab')
    expect(text).toContain('middle')
    expect(text).toContain(invalid)
    expect(text).not.toContain('save-task')
  })
})

describe('deriveNativeChatRowContent bot proposals', () => {
  it('surfaces the proposal and keeps it out of the markdown', () => {
    const blocks: NativeChatBlock[] = [
      { type: 'text', text: `Prose before.\n\n${SAVE_FENCE}` }
    ]
    const content = deriveNativeChatRowContent(blocks)
    expect(content.botProposal?.kind).toBe('save-task')
    expect(content.markdown).toBe('Prose before.')
    expect(content.markdown).not.toContain('bot-proposal')
  })

  it('counts a proposal-only message as renderable content', () => {
    const blocks: NativeChatBlock[] = [{ type: 'text', text: SAVE_FENCE }]
    expect(nativeChatRowRendersContent(blocks)).toBe(true)
    const content = deriveNativeChatRowContent(blocks)
    expect(content.markdown).toBe('')
    expect(content.botProposal?.kind).toBe('save-task')
  })
})

it('only strips well-formed dispatch proposals and refuses injected launch fields', () => {
  const valid = {
    kind: 'dispatch-worktree',
    repo: 'project',
    brief: 'Fix login',
    branch: 'fix/login',
    issue: 'https://github.com/org/project/issues/42'
  }
  const parse = (patch: object) =>
    extractBotProposal(`\`\`\`bot-proposal\n${JSON.stringify({ ...valid, ...patch })}\n\`\`\``)
  expect(parse({}).proposal).toEqual(valid)
  for (const patch of [
    { repo: ' ' },
    { issue: '#0' },
    { issue: 'javascript:alert(1)' },
    { brief: '' },
    { branch: '../escape' },
    { cwd: '/tmp' }
  ]) {
    expect(parse(patch).proposal).toBeNull()
  }
})

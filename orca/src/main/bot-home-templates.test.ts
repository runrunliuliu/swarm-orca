import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractBotProposal } from '../shared/native-chat-bot-proposal'
import { ensureBotHomeTemplates } from './bot-home-templates'

let home: string | null = null

afterEach(async () => {
  if (home) {
    await rm(home, { recursive: true, force: true })
    home = null
  }
})

describe('BOT AGENTS.md proposal rules', () => {
  it('documents all proposal kinds in the fence format the renderer parses', async () => {
    home = await mkdtemp(join(tmpdir(), 'bot-home-templates-'))
    await ensureBotHomeTemplates(home)
    const agents = await readFile(join(home, 'AGENTS.md'), 'utf8')

    // Template fences sit inside list items, so they carry indentation.
    const fences = agents.match(/```bot-proposal[\s\S]*?```/g) ?? []
    expect(fences).toHaveLength(3)
    expect(fences[0]).toContain('"kind":"save-task"')
    expect(fences[1]).toContain('"kind":"new-tab"')

    // The exact fence shape agents will copy must round-trip through the parser.
    expect(extractBotProposal(fences[0]!).proposal?.kind).toBe('save-task')
    expect(extractBotProposal(fences[1]!).proposal?.kind).toBe('new-tab')
    expect(extractBotProposal(agents).proposal?.kind).toBe('dispatch-worktree')
  })
})

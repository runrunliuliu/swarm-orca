import { describe, expect, it } from 'vitest'
import {
  BOARD_USAGE_PROMPT_BLOCK,
  BOARD_USAGE_PROMPT_BLOCK_V2_COLLAB,
  BOARD_USAGE_PROMPT_COLLAB_SECTION,
  BOARD_USAGE_PROMPT_SEPARATOR,
  appendBoardUsagePromptBlock,
  appendBoardUsagePromptBlockV2Collab,
  hasBoardUsagePromptBlock,
  hasBoardUsagePromptBlockV2Collab,
  removeBoardUsagePromptBlock,
  removeBoardUsagePromptBlockV2Collab
} from './board-usage-prompt'

// The v2-collab variant (issue #607) is v1 plus one section; the helpers must keep the two
// versions from double-appending or half-removing each other.
describe('board-usage-prompt v2-collab', () => {
  it('composes v2 as v1 plus the collaboration section', () => {
    expect(BOARD_USAGE_PROMPT_BLOCK_V2_COLLAB).toBe(
      BOARD_USAGE_PROMPT_BLOCK +
        BOARD_USAGE_PROMPT_SEPARATOR +
        BOARD_USAGE_PROMPT_COLLAB_SECTION
    )
    expect(BOARD_USAGE_PROMPT_COLLAB_SECTION).toContain('LONG-HORIZON COLLABORATION')
    expect(BOARD_USAGE_PROMPT_COLLAB_SECTION).toContain('suggestion_reply')
  })

  it('detects v1 inside a v2 prompt but only v2 as the collab variant', () => {
    const prompt = `task${BOARD_USAGE_PROMPT_SEPARATOR}${BOARD_USAGE_PROMPT_BLOCK_V2_COLLAB}`
    expect(hasBoardUsagePromptBlock(prompt)).toBe(true)
    expect(hasBoardUsagePromptBlockV2Collab(prompt)).toBe(true)
    const v1Only = `task${BOARD_USAGE_PROMPT_SEPARATOR}${BOARD_USAGE_PROMPT_BLOCK}`
    expect(hasBoardUsagePromptBlockV2Collab(v1Only)).toBe(false)
  })

  it('appends v2 once and upgrades a v1 prompt in place', () => {
    const bare = 'do the thing'
    const withV2 = appendBoardUsagePromptBlockV2Collab(bare)
    expect(withV2).toBe(
      `do the thing${BOARD_USAGE_PROMPT_SEPARATOR}${BOARD_USAGE_PROMPT_BLOCK_V2_COLLAB}`
    )
    expect(appendBoardUsagePromptBlockV2Collab(withV2)).toBe(withV2)

    const withV1 = appendBoardUsagePromptBlock(bare)
    const upgraded = appendBoardUsagePromptBlockV2Collab(withV1)
    expect(upgraded).toBe(
      `do the thing${BOARD_USAGE_PROMPT_SEPARATOR}${BOARD_USAGE_PROMPT_BLOCK_V2_COLLAB}`
    )
    expect(upgraded.match(/SHARED BOARD/g)).toHaveLength(1)
  })

  it('removes the whole v2 block, and v1 removal cannot strand the section', () => {
    const withV2 = appendBoardUsagePromptBlockV2Collab('task')
    expect(removeBoardUsagePromptBlockV2Collab(withV2)).toBe('task')
    // The v1 remover must strip the full v2 block rather than leave the collab section behind.
    expect(removeBoardUsagePromptBlock(withV2)).toBe('task')
    // A v1-only prompt is untouched by the v2 remover.
    const withV1 = appendBoardUsagePromptBlock('task')
    expect(removeBoardUsagePromptBlockV2Collab(withV1)).toBe(withV1)
    expect(removeBoardUsagePromptBlock(withV1)).toBe('task')
  })

  it('returns an empty prompt unchanged', () => {
    expect(appendBoardUsagePromptBlockV2Collab('   ')).toBe('   ')
  })
})

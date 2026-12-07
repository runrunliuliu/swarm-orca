import React from 'react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import {
  appendBoardUsagePromptBlock,
  hasBoardUsagePromptBlock,
  removeBoardUsagePromptBlock
} from '../../../../shared/board-usage-prompt'

/**
 * The explicit Board-guidance action beside the composer's Board switch (issue #193).
 *
 * The Board is shared once it is ON, but nothing tells a Worker how to use it: this writes the fixed
 * block into the task text the user can see, so the existing draft and plan hashing covers exactly
 * what the user approved. It is a click, never a side effect — Board ON does not edit the prompt, and
 * Board OFF neither strips an existing block nor re-adds one; when the text still carries it the user
 * is told and offered removal.
 */
export function NewWorkspaceComposerPeerBoardGuidance({
  boardEnabled,
  prompt,
  setPrompt
}: {
  boardEnabled: boolean
  prompt: string
  setPrompt: (next: string) => void
}): React.JSX.Element | null {
  const present = hasBoardUsagePromptBlock(prompt)

  if (boardEnabled) {
    return (
      <div className="flex flex-wrap items-center gap-1.5" data-peer-board-guidance>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={prompt.trim().length === 0 || present}
          onClick={() => setPrompt(appendBoardUsagePromptBlock(prompt))}
        >
          {translate(
            'components.new.workspace.peer.boardGuidanceAdd',
            'Add Board usage instructions'
          )}
        </Button>
        <span className="text-[11px] text-muted-foreground">
          {present
            ? translate(
                'components.new.workspace.peer.boardGuidancePresent',
                'The task text already contains the Board instructions.'
              )
            : translate(
                'components.new.workspace.peer.boardGuidanceHint',
                'Appends the fixed Board usage block to the task text, so every Peer can find its Run and the Board.'
              )}
        </span>
      </div>
    )
  }

  if (!present) {
    return null
  }

  return (
    <div className="flex flex-wrap items-center gap-1.5" data-peer-board-guidance-off>
      <span className="text-[11px] text-muted-foreground">
        {translate(
          'components.new.workspace.peer.boardGuidanceOff',
          'Board is off, but the task text still contains the Board instructions.'
        )}
      </span>
      <Button
        type="button"
        variant="link"
        size="xs"
        onClick={() => setPrompt(removeBoardUsagePromptBlock(prompt))}
      >
        {translate('components.new.workspace.peer.boardGuidanceRemove', 'Remove them')}
      </Button>
    </div>
  )
}

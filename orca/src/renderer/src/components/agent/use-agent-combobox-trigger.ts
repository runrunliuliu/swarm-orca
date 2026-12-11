import { useCallback, type KeyboardEvent } from 'react'

type UseAgentComboboxTriggerArgs = {
  open: boolean
  value: string
  onOpen: (commandValue: string, query: string) => void
  onTriggerEnter?: () => void
}

// Why: mirror RepoCombobox's trigger-keydown handling — the button-style
// trigger treats the current value as a confirmed selection. Plain focus does
// not open the dropdown. Only explicit intent opens: Arrow keys open without
// filtering; a printable non-whitespace char opens AND seeds the search
// query (treating the keystroke as the start of a new search).
export function useAgentComboboxTrigger({
  open,
  value,
  onOpen,
  onTriggerEnter
}: UseAgentComboboxTriggerArgs): (event: KeyboardEvent<HTMLButtonElement>) => void {
  return useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (open) {
        return
      }
      if (
        event.key === 'Enter' &&
        onTriggerEnter &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        event.preventDefault()
        onTriggerEnter()
        return
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        onOpen(value, '')
        return
      }
      if (event.metaKey || event.ctrlKey || event.altKey) {
        return
      }
      if (event.key.length === 1 && /\S/.test(event.key)) {
        event.preventDefault()
        onOpen(value, event.key)
      }
    },
    [onOpen, onTriggerEnter, open, value]
  )
}

import { useState } from 'react'
import { Check, Sparkles, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import type { BotProposal } from '../../../../shared/native-chat-bot-proposal'
import { BotDispatchCard } from './BotDispatchCard'
import { createBotTab } from './bot-tab-actions'

type Resolution = 'saved' | 'opened' | 'dismissed' | null

/** Inline card for the agent's `bot-proposal` fence: one click confirms the
 *  suggestion instead of asking the user to type "存"/"新开 Tab". Rendered at
 *  the end of the assistant row that carried the fence. */
export function BotProposalCard({
  proposal,
  tabId
}: {
  proposal: BotProposal
  tabId: string
}): React.JSX.Element {
  if (proposal.kind === 'dispatch-worktree') {
    return (
      <BotDispatchCard key={JSON.stringify([tabId, proposal])} proposal={proposal} tabId={tabId} />
    )
  }
  return <TaskProposalCard proposal={proposal} tabId={tabId} />
}

function TaskProposalCard({
  proposal,
  tabId
}: {
  proposal: Exclude<BotProposal, { kind: 'dispatch-worktree' }>
  tabId: string
}): React.JSX.Element {
  const [resolution, setResolution] = useState<Resolution>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  async function accept(): Promise<void> {
    setBusy(true)
    setError('')
    try {
      if (proposal.kind === 'save-task') {
        const result = await window.api?.app?.botContext?.(tabId, {
          kind: 'create',
          title: proposal.title,
          ...(proposal.goal ? { goal: proposal.goal } : {})
        })
        if (!result) {
          setError(translate('bot.proposal.unavailable', 'Task storage is unavailable.'))
          return
        }
        setResolution('saved')
      } else {
        const result = await createBotTab(
          proposal.topic ? { prompt: proposal.topic } : undefined
        )
        if (result.status !== 'created') {
          setError(translate('bot.proposal.noAgent', 'No agent could launch a new tab.'))
          return
        }
        setResolution('opened')
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }

  if (resolution !== null) {
    const note =
      resolution === 'saved'
        ? translate('bot.proposal.saved', 'Saved as task — the header pill updates.')
        : resolution === 'opened'
          ? translate('bot.proposal.opened', 'Opened a clean tab for the new topic.')
          : translate('bot.proposal.dismissed', 'Suggestion dismissed.')
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {resolution === 'dismissed' ? null : <Check className="size-3" aria-hidden />}
        {note}
      </p>
    )
  }

  const isSave = proposal.kind === 'save-task'
  return (
    <div
      data-bot-proposal-card={proposal.kind}
      className={cn(
        'w-full max-w-xl rounded-lg border border-border/60 border-l-2 bg-card px-3 py-2.5 text-xs shadow-xs',
        isSave ? 'border-l-ai-action-accent' : 'border-l-status-warning'
      )}
    >
      <div className="flex items-center gap-1.5">
        <Sparkles
          className={cn('size-3.5', isSave ? 'text-ai-action-accent' : 'text-status-warning')}
          aria-hidden
        />
        <span
          className={cn(
            'text-[11px] font-semibold tracking-wide uppercase',
            isSave ? 'text-ai-action-accent' : 'text-status-warning'
          )}
        >
          {isSave
            ? translate('bot.proposal.saveLabel', 'Task suggestion')
            : translate('bot.proposal.newTabLabel', 'Avoid cross-talk')}
        </span>
      </div>
      {isSave ? (
        <div className="mt-1.5 flex flex-col gap-0.5">
          <p className="break-words font-medium text-foreground">{proposal.title}</p>
          {proposal.goal ? (
            <p className="break-words text-muted-foreground">{proposal.goal}</p>
          ) : null}
        </div>
      ) : (
        <div className="mt-1.5 flex flex-col gap-0.5">
          <p className="break-words text-foreground">
            {proposal.boundTask
              ? translate(
                  'bot.proposal.boundNote',
                  'This tab is bound to “{{task}}”.',
                  { task: proposal.boundTask }
                )
              : translate(
                  'bot.proposal.boundGeneric',
                  'This tab is bound to a task.'
                )}
          </p>
          {proposal.topic ? (
            <p className="break-words text-muted-foreground">{proposal.topic}</p>
          ) : null}
        </div>
      )}
      {error ? (
        <p role="alert" className="mt-1.5 break-words text-destructive">
          {error}
        </p>
      ) : null}
      <div className="mt-2 flex items-center gap-1.5">
        <Button size="xs" disabled={busy} onClick={() => void accept()}>
          {isSave
            ? translate('bot.proposal.save', 'Save as task')
            : translate('bot.proposal.openTab', 'Open clean tab')}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          disabled={busy}
          onClick={() => setResolution('dismissed')}
        >
          <X className="size-3" aria-hidden />
          {isSave
            ? translate('bot.proposal.notNow', 'Not now')
            : translate('bot.proposal.justAnswer', 'Just answer here')}
        </Button>
      </div>
    </div>
  )
}

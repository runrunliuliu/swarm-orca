import React, { useCallback, useEffect, useRef, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import type { BotContext, BotContextAction, BotTask } from '../../../../shared/bot-context'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { pasteTerminalText } from '../terminal-pane/terminal-bracketed-paste'
import { botTerminal, terminalExcerpt } from './use-bot-memory'
import { BotLinkedWorktreesBar } from './BotLinkedWorktreesBar'
import { BotTaskChoices, type DuplicateChoice } from './BotTaskChoices'
import { botMemoryDraft } from './bot-memory-draft'

function formatSyncAgo(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000))
  if (seconds < 60) {
    return translate('bot.tasks.syncedNow', 'Synced just now')
  }
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) {
    return translate('bot.tasks.syncedMinutes', 'Synced {{count}}m ago', { count: minutes })
  }
  const hours = Math.floor(minutes / 60)
  if (hours < 24) {
    return translate('bot.tasks.syncedHours', 'Synced {{count}}h ago', { count: hours })
  }
  return translate('bot.tasks.syncedDays', 'Synced {{count}}d ago', {
    count: Math.floor(hours / 24)
  })
}

export function BotTasks({
  tabId,
  defaultTitle,
  createRef,
  onConflict
}: {
  tabId: string
  createRef?: React.Ref<() => void>
  onConflict?: (conflict: boolean) => void
  defaultTitle: string
}): React.JSX.Element | null {
  const request = window.api?.app?.botContext
  const [open, setOpen] = useState(false)
  const [context, setContext] = useState<BotContext>()
  const [now, setNow] = useState(Date.now)
  const [tasks, setTasks] = useState<BotTask[]>([])
  const [title, setTitle] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [duplicate, setDuplicate] = useState<DuplicateChoice>()
  const writing = useRef(false)
  const sequence = useRef(0)
  const run = useCallback(
    async (action: BotContextAction, bindFirst = false) => {
      if (!request) {
        return
      }
      if (writing.current) {
        return
      }
      const token = ++sequence.current
      // Broadcast-driven refreshes must not disable the popover or wipe typed input.
      const readOnly = action.kind === 'status' || action.kind === 'list'
      const clearsTitle =
        action.kind === 'create' || (action.kind === 'update' && action.patch.title !== undefined)
      if (!readOnly) {
        writing.current = true
        setBusy(true)
      }
      try {
        if ((action.kind === 'archive' || action.kind === 'update') && bindFirst) {
          setContext(await request(tabId, { kind: 'bind', taskId: action.taskId }))
        }
        const result = await request(tabId, action)
        if (token !== sequence.current) {
          return
        }
        setNow(Date.now())
        setContext(result)
        if (result.tasks) {
          setTasks(result.tasks)
        }
        if (!readOnly) {
          setError('')
          if (action.kind === 'create' && result.duplicateCandidates?.length) {
            setOpen(true)
            setDuplicate({ action, candidates: result.duplicateCandidates })
            return
          }
          setDuplicate(undefined)
        }
        if (clearsTitle || action.kind === 'bind') {
          setTitle('')
        }
      } catch (e) {
        if (token === sequence.current) {
          if (action.kind === 'create') {
            setOpen(true)
          }
          setError(String(e))
        }
      } finally {
        if (token === sequence.current) {
          writing.current = false
          setBusy(false)
        }
      }
    },
    [request, tabId]
  )
  useEffect(() => {
    void run({ kind: 'status' })
  }, [run])
  // CLI/RPC writes land in the same main-process store; its change broadcast is
  // the refresh trigger so the pill never waits out the 5s poll.
  useEffect(() => {
    const subscribe = window.api?.app?.onBotContextChanged
    if (!subscribe) {
      return
    }
    return subscribe((event) => {
      void run({ kind: event.tabId === tabId ? 'status' : 'list' })
    })
  }, [run, tabId])
  const current = context?.current
  useEffect(() => onConflict?.(!!context?.conflict), [onConflict, context?.conflict])
  useEffect(() => {
    if (!current || busy) {
      return
    }
    const timer = window.setInterval(() => void run({ kind: 'status' }), 5000)
    return () => window.clearInterval(timer)
  }, [current, busy, run])

  React.useImperativeHandle(createRef, () => () => create(false))
  if (!request) {
    return null
  }
  function create(save: boolean): void {
    const conversation = save ? terminalExcerpt(tabId) : undefined
    if (save && !conversation) {
      setError(translate('bot.tasks.noText', 'No terminal text available to save.'))
      return
    }
    void run({
      kind: 'create',
      title: title.trim() || defaultTitle.trim().slice(0, 160) || 'BOT',
      conversation
    })
  }

  return (
    <Popover
      open={open}
      onOpenChange={(open) => {
        setOpen(open)
        if (open) {
          void run({ kind: 'list' })
        }
      }}
    >
      {/* Raw button: the bound state is a status pill, which Button variants
          cannot express (shadcn/no-restyle). */}
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            'inline-flex h-6 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md px-2 text-xs font-medium whitespace-nowrap transition-all outline-none hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50',
            current &&
              'rounded-full border border-status-success-border bg-status-success-background text-status-success hover:bg-status-success-background'
          )}
        >
          <span
            className={
              current
                ? 'size-1.5 rounded-full bg-status-success'
                : 'size-1.5 rounded-full bg-muted-foreground/50'
            }
          />
          {translate('bot.tasks.label', 'Tasks')}
          {context === undefined ? null : current ? (
            <>
              <span className="text-muted-foreground">·</span>
              <span className="max-w-28 truncate">{current.title}</span>
              {context.lastSnapshotAt ? (
                <span className="text-[10px] opacity-80">
                  {formatSyncAgo(context.lastSnapshotAt)}
                </span>
              ) : null}
            </>
          ) : (
            <>
              <span className="text-muted-foreground">·</span>
              <span className="text-muted-foreground">
                {translate('bot.tasks.unboundShort', 'Unbound')}
              </span>
            </>
          )}
          {(error || context?.conflict) && (
            <TriangleAlert
              className="text-status-warning"
              aria-label={translate('bot.tasks.warning', 'Review task memory')}
            />
          )}
        </button>
      </PopoverTrigger>
      {current && (current.linkedWorktrees?.length || current.linkedIssues?.length) ? (
        <BotLinkedWorktreesBar task={current} onJump={() => setOpen(false)} />
      ) : null}
      <PopoverContent align="end" className="w-80">
        <fieldset
          disabled={busy}
          className="scrollbar-sleek flex max-h-[70vh] min-w-0 flex-col gap-2 overflow-y-auto p-3 text-xs"
        >
          {error && (
            <p role="alert" className="break-words text-destructive">
              {error}
            </p>
          )}
          {current ? (
            <>
              <strong className="break-words">{current.title}</strong>
              <BotLinkedWorktreesBar
                key={current.taskId}
                task={current}
                run={run}
                onJump={() => setOpen(false)}
              />
              <code className="select-text break-all text-muted-foreground">
                ~/.orca/bot/tasks/{current.taskId}/
              </code>
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  const terminal = botTerminal(tabId)
                  if (!terminal) {
                    setError(translate('bot.tasks.noTerminal', 'No active terminal.'))
                    return
                  }
                  pasteTerminalText(terminal, botMemoryDraft(current.taskId))
                }}
              >
                {translate('bot.tasks.draft', 'Paste recovery draft into terminal')}
              </Button>
              <p>
                {translate('bot.tasks.snapshot', 'Last snapshot')} ·{' '}
                {context.lastSnapshotAt && new Date(context.lastSnapshotAt).toLocaleString()}
              </p>
              {context.conflict && context.revision && (
                <div role="alert" className="text-status-warning">
                  {translate(
                    'bot.tasks.conflict',
                    'Memory changed on disk. Check for edits from another tab before writing.'
                  )}
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() =>
                      void run({
                        kind: 'review',
                        taskId: current.taskId,
                        revision: context.revision ?? ''
                      })
                    }
                  >
                    {translate('bot.tasks.review', 'Accept disk version')}
                  </Button>
                </div>
              )}
              <div className="flex flex-wrap gap-1">
                <Button variant="outline" size="xs" onClick={() => void run({ kind: 'snapshot' })}>
                  {translate('bot.tasks.save', 'Snapshot')}
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    void run({
                      kind: 'update',
                      taskId: current.taskId,
                      patch: { status: current.status === 'active' ? 'paused' : 'active' }
                    })
                  }
                >
                  {current.status === 'active'
                    ? translate('bot.tasks.pause', 'Pause')
                    : translate('bot.tasks.resume', 'Resume')}
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={context.conflict}
                  onClick={() => void run({ kind: 'archive', taskId: current.taskId })}
                >
                  {translate('bot.tasks.archive', 'Finish & archive')}
                </Button>
              </div>
            </>
          ) : (
            <p className="text-status-warning">
              {translate('bot.tasks.unbound', 'No task bound. This conversation is unsaved.')}
            </p>
          )}
          <Input
            aria-label={translate('bot.tasks.title', 'Task title')}
            placeholder={defaultTitle}
            maxLength={160}
            value={title}
            onChange={(e) => {
              setDuplicate(undefined)
              setTitle(e.target.value)
            }}
          />
          <div className="flex flex-wrap gap-1">
            <Button size="xs" onClick={() => create(false)}>
              {translate('bot.tasks.new', 'New task')}
            </Button>
            <Button variant="outline" size="xs" onClick={() => create(true)}>
              {translate('bot.tasks.capture', 'Save chat as task')}
            </Button>
            {current && title.trim() && (
              <Button
                size="xs"
                variant="ghost"
                onClick={() =>
                  void run({ kind: 'update', taskId: current.taskId, patch: { title } })
                }
              >
                {translate('bot.tasks.rename', 'Rename')}
              </Button>
            )}
          </div>
          <BotTaskChoices
            duplicate={duplicate}
            tasks={tasks}
            current={current}
            now={now}
            conflict={context?.conflict}
            run={run}
          />
        </fieldset>
      </PopoverContent>
    </Popover>
  )
}

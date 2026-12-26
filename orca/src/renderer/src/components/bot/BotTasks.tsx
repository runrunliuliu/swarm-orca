import React, { useCallback, useEffect, useRef, useState } from 'react'
import { TriangleAlert } from 'lucide-react'
import type { BotContext, BotContextAction, BotTask } from '../../../../shared/bot-context'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { translate } from '@/i18n/i18n'
import { findRegisteredTerminalTab } from '@/runtime/sync-runtime-graph/graph-state'
import { pasteTerminalText } from '../terminal-pane/terminal-bracketed-paste'
import { botMemoryDraft } from './bot-memory-draft'

function botTerminal(tabId: string) {
  const manager = findRegisteredTerminalTab(tabId, BOT_WORKTREE_ID)?.tab.getManager()
  return (manager?.getActivePane() ?? manager?.getPanes()[0])?.terminal
}

function terminalExcerpt(tabId: string): string {
  const buffer = botTerminal(tabId)?.buffer.active
  if (!buffer) {
    return ''
  }
  const lines: string[] = []
  for (let i = Math.max(0, buffer.length - 1000); i < buffer.length; i++) {
    lines.push(buffer.getLine(i)?.translateToString(true) ?? '')
  }
  return lines.join('\n').trim().slice(-64000)
}

export function BotTasks({
  tabId,
  defaultTitle
}: {
  tabId: string
  defaultTitle: string
}): React.JSX.Element | null {
  const request = window.api?.app?.botContext
  const [context, setContext] = useState<BotContext>()
  const [tasks, setTasks] = useState<BotTask[]>([])
  const [title, setTitle] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const sequence = useRef(0)
  const run = useCallback(
    async (action: BotContextAction) => {
      if (!request) {
        return
      }
      const token = ++sequence.current
      if (action.kind !== 'status') {
        setBusy(true)
      }
      try {
        const result = await request(tabId, action)
        if (token !== sequence.current) {
          return
        }
        setContext(result)
        if (result.tasks) {
          setTasks(result.tasks)
        }
        if (action.kind !== 'status') {
          setError('')
          setTitle('')
        }
      } catch (e) {
        if (token === sequence.current) {
          setError(String(e))
        }
      } finally {
        if (token === sequence.current) {
          setBusy(false)
        }
      }
    },
    [request, tabId]
  )
  useEffect(() => {
    void run({ kind: 'status' })
  }, [run])
  const current = context?.current
  useEffect(() => {
    if (!current || busy) {
      return
    }
    const timer = window.setInterval(() => void run({ kind: 'status' }), 5000)
    return () => window.clearInterval(timer)
  }, [current, busy, run])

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
      onOpenChange={(open) => {
        if (open) {
          void run({ kind: 'list' })
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="ghost" size="xs">
          {translate('bot.tasks.label', 'Tasks')}
          {current && <span className="max-w-28 truncate">{current.title}</span>}
          {(error || context?.conflict) && (
            <TriangleAlert
              className="text-status-warning"
              aria-label={translate('bot.tasks.warning', 'Review task memory')}
            />
          )}
        </Button>
      </PopoverTrigger>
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
            onChange={(e) => setTitle(e.target.value)}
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
          <p className="text-muted-foreground">
            {translate(
              'bot.tasks.scope',
              'Save chat copies recent terminal text. Snapshots only save task files.'
            )}
          </p>
          <div className="scrollbar-sleek flex max-h-40 flex-col items-start overflow-auto">
            {tasks
              .filter((task) => task.taskId !== current?.taskId)
              .map((task) => (
                <Button
                  key={task.taskId}
                  variant="ghost"
                  size="xs"
                  title={task.taskId}
                  onClick={() => void run({ kind: 'bind', taskId: task.taskId })}
                >
                  <span className="max-w-48 truncate">{task.title}</span> · {task.status}
                </Button>
              ))}
          </div>
        </fieldset>
      </PopoverContent>
    </Popover>
  )
}

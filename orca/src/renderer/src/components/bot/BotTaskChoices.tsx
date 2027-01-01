import type { BotContextAction, BotTask } from '../../../../shared/bot-context'
import { Button } from '@/components/ui/button'
import { translate } from '@/i18n/i18n'

export type DuplicateChoice = {
  action: Extract<BotContextAction, { kind: 'create' }>
  candidates: BotTask[]
}

export function BotTaskChoices({
  duplicate,
  tasks,
  current,
  now,
  conflict,
  run
}: {
  duplicate?: DuplicateChoice
  tasks: BotTask[]
  current?: BotTask | null
  now: number
  conflict?: boolean
  run: (action: BotContextAction, bindFirst?: boolean) => Promise<void>
}) {
  const others = tasks.filter((task) => task.taskId !== current?.taskId)
  const cutoff = now - 7 * 86400000
  const isStale = (task: BotTask) => task.status === 'active' && task.updatedAt < cutoff
  const stale = others.filter(isStale)
  return (
    <>
      {duplicate && (
        <div className="flex flex-col gap-2 rounded-md border border-status-warning-border bg-status-warning-background p-2">
          <strong>{translate('bot.tasks.matches', 'Existing tasks with this name')}</strong>
          {duplicate.candidates.map((task) => (
            <div key={task.taskId} className="flex flex-col gap-1">
              <span className="break-words">
                {task.title} · {task.status}
              </span>
              <code className="break-all text-muted-foreground">{task.taskId}</code>
              <Button size="xs" onClick={() => void run({ kind: 'bind', taskId: task.taskId })}>
                {translate('bot.tasks.bind', 'Bind existing task')}
              </Button>
            </div>
          ))}
          <Button
            size="xs"
            variant="outline"
            onClick={() => void run({ ...duplicate.action, allowDuplicate: true })}
          >
            {translate('bot.tasks.independent', 'Create a separate task')}
          </Button>
        </div>
      )}
      <p className="text-muted-foreground">
        {translate(
          'bot.tasks.scope',
          'Save chat copies recent terminal text. Snapshots only save task files.'
        )}
      </p>
      <div className="scrollbar-sleek flex max-h-40 flex-col items-start overflow-auto">
        {others
          .filter((task) => !isStale(task))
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
      {stale.length > 0 && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">
            {translate('bot.tasks.stale', 'Stale')} ({stale.length})
          </summary>
          {stale.map(({ taskId, title }) => (
            <div key={taskId} className="mt-2 flex flex-col items-start gap-1 border-t pt-2">
              <Button
                title={taskId}
                variant="ghost"
                size="xs"
                onClick={() => void run({ kind: 'bind', taskId })}
              >
                <span className="max-w-48 truncate">{title}</span>
              </Button>
              <div className="flex flex-wrap gap-1">
                <Button
                  disabled={conflict}
                  variant="outline"
                  size="xs"
                  onClick={() =>
                    void run({ kind: 'update', taskId, patch: { status: 'paused' } }, true)
                  }
                >
                  {translate('bot.tasks.bindPause', 'Bind & pause')}
                </Button>
                <Button
                  disabled={conflict}
                  variant="outline"
                  size="xs"
                  onClick={() => void run({ kind: 'archive', taskId }, true)}
                >
                  {translate('bot.tasks.bindArchive', 'Bind & archive')}
                </Button>
              </div>
            </div>
          ))}
        </details>
      )}
    </>
  )
}

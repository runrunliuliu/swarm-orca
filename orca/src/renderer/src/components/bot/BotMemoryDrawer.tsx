import { useEffect, useState, useMemo } from 'react'
import { diffLines } from 'diff'
import type {
  BotMemoryDoc,
  BotDocKind,
  BotSnapshotContent,
  BotSnapshotEntry,
  BotTask
} from '../../../../shared/bot-context'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { translate } from '@/i18n/i18n'
import { pasteTerminalText } from '../terminal-pane/terminal-bracketed-paste'
import { botTerminal } from './use-bot-memory'

type Draft = { content: string; revision: string }
type Memory = {
  task: BotTask | null
  docs: Partial<Record<BotDocKind, BotMemoryDoc>>
  snapshots: BotSnapshotEntry[]
  snapshot?: BotSnapshotContent
}
const taskKinds = ['goal', 'context'] as const

function LineDiff({ before, after }: { before: string; after: string }) {
  const changes = useMemo(
    () =>
      before.length + after.length > 512000
        ? undefined
        : diffLines(before, after, { timeout: 100, maxEditLength: 2000 }),
    [before, after]
  )
  if (before === after) {
    return <p className="text-muted-foreground">{translate('bot.memory.same', 'No changes')}</p>
  }
  if (!changes) {
    return <p>{translate('bot.memory.large', 'Diff too large to display')}</p>
  }
  return (
    <pre className="scrollbar-sleek max-h-64 select-text overflow-auto rounded-md border bg-muted/30 p-2 whitespace-pre-wrap wrap-anywhere">
      {changes.map(({ value, added, removed }, i) => (
        <span
          key={i}
          className={
            added
              ? 'bg-status-success-background text-status-success'
              : removed
                ? 'bg-destructive/10 text-destructive'
                : 'text-muted-foreground'
          }
        >
          {value.replace(/^(?=.|\n)/gm, added ? '+ ' : removed ? '- ' : '  ')}
          {!value.endsWith('\n') ? '\n' : ''}
        </span>
      ))}
    </pre>
  )
}

export function BotMemoryDrawer({
  tabId,
  open,
  onCreate
}: {
  tabId: string
  open: boolean
  onCreate: () => void
}) {
  const [page, setPage] = useState('task')
  const [memory, setMemory] = useState<Memory>()
  const [drafts, setDrafts] = useState<Record<string, Draft | undefined>>({})
  const [selected, setSelected] = useState<string>()
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [version, refresh] = useState(0)
  const request = window.api?.app?.botContext
  useEffect(() => {
    if (!open) {
      setMemory(undefined)
      setConfirm(false)
      return
    }
    if (!request || busy) {
      return
    }
    let live = true
    const load = async () => {
      const { current } = await request(tabId, { kind: 'status' })
      const docs: Memory['docs'] = {}
      const kinds: BotDocKind[] = page === 'profile' ? ['profile'] : current ? [...taskKinds] : []
      for (const docKind of kinds) {
        const result = await request(tabId, { kind: 'read-doc', docKind })
        if (!live || result.current?.taskId !== current?.taskId) {
          return
        }
        docs[docKind] = result.doc
      }
      const next: Memory = { task: current, docs, snapshots: [] }
      if (current && page === 'history') {
        const list = await request(tabId, { kind: 'list-snapshots' })
        if (!live || list.current?.taskId !== current.taskId) {
          return
        }
        next.snapshots = list.snapshots ?? []
        if (selected && next.snapshots.some((s) => s.snapshotId === selected)) {
          const result = await request(tabId, { kind: 'list-snapshots', snapshotId: selected })
          if (result.current?.taskId !== current.taskId) {
            return
          }
          next.snapshot = result.snapshot
        }
      }
      if (live) {
        setMemory(next)
      }
    }
    void load().catch((e) => {
      if (live) {
        setError(String(e))
      }
    })
    const unsubscribe = window.api.app.onBotContextChanged?.((event) => {
      live = false
      setMemory((old) =>
        event.tabId === tabId && old?.task ? { ...old, snapshot: undefined } : old
      )
      setConfirm(false)
      refresh((n) => n + 1)
    })
    return () => {
      live = false
      unsubscribe?.()
    }
  }, [request, tabId, open, busy, page, selected, version])

  if (!open || !request) {
    return null
  }
  const task = memory?.task
  const snapshot = memory?.snapshot
  const keyFor = (kind: BotDocKind) => (kind === 'profile' ? kind : `${task?.taskId}:${kind}`)
  function edit(key: string, draft?: Draft) {
    setDrafts((old) => ({ ...old, [key]: draft }))
  }
  const mutate = async (action: () => Promise<void>, global = false) => {
    setBusy(true)
    setError('')
    try {
      if (!global) {
        const status = await request(tabId, { kind: 'status' })
        if (!task || status.current?.taskId !== task.taskId) {
          throw new Error(
            translate('bot.memory.binding', 'Task binding changed. Check the current task.')
          )
        }
      }
      await action()
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
      setConfirm(false)
      refresh((n) => n + 1)
    }
  }
  const editor = (kind: BotDocKind) => {
    const doc = memory?.docs[kind]
    if (!doc) {
      return null
    }
    const key = keyFor(kind)
    const draft = drafts[key]
    const conflict = draft && draft.revision !== doc.revision
    const name = `${kind.toUpperCase()}.md`
    return (
      <section key={key} className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <strong>{name}</strong>
          <Button
            size="xs"
            disabled={!draft || !!conflict || busy}
            onClick={() =>
              draft &&
              void mutate(async () => {
                const result = await request(tabId, {
                  kind: 'write-doc',
                  docKind: kind,
                  expectedRevision: draft.revision,
                  content: draft.content
                })
                if (result.docConflict) {
                  setMemory(
                    (old) => old && { ...old, docs: { ...old.docs, [kind]: result.docConflict } }
                  )
                } else if (result.doc) {
                  edit(key)
                  setMemory((old) => old && { ...old, docs: { ...old.docs, [kind]: result.doc } })
                }
              }, kind === 'profile')
            }
          >
            {translate('bot.memory.save', 'Save')}
          </Button>
        </div>
        {conflict && (
          <div
            role="alert"
            className="flex flex-col gap-2 rounded-md border border-status-warning-border bg-status-warning-background p-2"
          >
            <p className="text-status-warning">
              {translate('bot.memory.changed', 'Agent updated memory on disk.')}
            </p>
            <details>
              <summary className="cursor-pointer">
                {translate('bot.memory.compare', 'View diff (draft → disk)')}
              </summary>
              <LineDiff before={draft.content} after={doc.content} />
            </details>
            <Button size="xs" variant="outline" onClick={() => edit(key)}>
              {translate('bot.memory.reload', 'Load latest and discard draft')}
            </Button>
          </div>
        )}
        <Textarea
          variant="code"
          rows={kind === 'profile' ? 14 : 8}
          aria-label={name}
          disabled={busy}
          value={draft?.content ?? doc.content}
          onChange={(e) => {
            const content = e.target.value
            edit(
              key,
              content === doc.content
                ? undefined
                : { content, revision: draft?.revision ?? doc.revision }
            )
          }}
        />
      </section>
    )
  }
  const empty = (
    <Button size="xs" variant="outline" onClick={onCreate}>
      {translate('bot.memory.create', 'Create a task')}
    </Button>
  )
  return (
    <aside className="scrollbar-sleek w-96 max-w-[50%] shrink-0 overflow-auto border-l bg-card p-3 text-xs">
      <Tabs
        value={page}
        onValueChange={(value) => {
          setPage(value)
          setMemory(undefined)
          setConfirm(false)
          setError('')
        }}
      >
        <TabsList className="w-full">
          <TabsTrigger value="task">{translate('bot.memory.task', 'Task')}</TabsTrigger>
          <TabsTrigger value="history">{translate('bot.memory.history', 'History')}</TabsTrigger>
          <TabsTrigger value="profile">{translate('bot.memory.profile', 'Profile')}</TabsTrigger>
        </TabsList>
        {error && (
          <p role="alert" className="break-words text-destructive">
            {error}
          </p>
        )}
        {page !== 'profile' && task && (
          <p className="truncate text-muted-foreground" title={task.taskId}>
            {task.title}
          </p>
        )}
        <TabsContent value="task" className="space-y-4">
          {memory && (task ? taskKinds.map(editor) : empty)}
        </TabsContent>
        <TabsContent value="history" className="space-y-3">
          {memory &&
            (!task ? (
              empty
            ) : (
              <>
                <div className="scrollbar-sleek flex max-h-36 flex-col gap-1 overflow-auto">
                  {!memory.snapshots.length && (
                    <p>{translate('bot.memory.none', 'No snapshots yet')}</p>
                  )}
                  {memory.snapshots.map((s) => (
                    <Button
                      key={s.snapshotId}
                      size="xs"
                      variant={selected === s.snapshotId ? 'secondary' : 'ghost'}
                      disabled={busy}
                      onClick={() => {
                        setConfirm(false)
                        setSelected(s.snapshotId)
                        setError('')
                      }}
                    >
                      {new Date(s.createdAt).toLocaleString()} · {s.bytes} B
                    </Button>
                  ))}
                </div>
                {snapshot && snapshot.snapshotId === selected && (
                  <>
                    <p className="text-muted-foreground">
                      {translate('bot.memory.direction', 'Current → snapshot')}
                    </p>
                    {taskKinds.map((kind) => (
                      <section className="space-y-1" key={kind}>
                        <strong>{kind.toUpperCase()}.md</strong>
                        <LineDiff
                          before={memory.docs[kind]?.content ?? ''}
                          after={snapshot[kind]}
                        />
                      </section>
                    ))}
                    {confirm ? (
                      <div className="space-y-2" role="alertdialog">
                        <p>
                          {translate(
                            'bot.memory.confirm',
                            'Replace both task files with this snapshot?'
                          )}
                        </p>
                        <Button
                          size="xs"
                          variant="destructive"
                          disabled={busy}
                          onClick={() =>
                            void mutate(async () => {
                              await request(tabId, {
                                kind: 'restore-snapshot',
                                snapshotId: snapshot.snapshotId
                              })
                              setSelected(undefined)
                              setMemory(undefined)
                            })
                          }
                        >
                          {translate('bot.memory.restoreNow', 'Confirm restore')}
                        </Button>
                        <Button size="xs" variant="ghost" onClick={() => setConfirm(false)}>
                          {translate('bot.memory.cancel', 'Cancel')}
                        </Button>
                      </div>
                    ) : (
                      <Button size="xs" variant="outline" onClick={() => setConfirm(true)}>
                        {translate('bot.memory.restore', 'Restore this snapshot')}
                      </Button>
                    )}
                  </>
                )}
              </>
            ))}
        </TabsContent>
        <TabsContent value="profile" className="space-y-3">
          {editor('profile')}
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              const terminal = botTerminal(tabId)
              if (!terminal) {
                setError(translate('bot.tasks.noTerminal', 'No active terminal.'))
                return
              }
              pasteTerminalText(
                terminal,
                'Propose lasting preferences from this conversation for language, style and engineering constraints. Exclude secrets and task-specific details. Show the proposed PROFILE.md changes and wait for my explicit confirmation before writing any file.'
              )
            }}
          >
            {translate('bot.memory.extract', 'Draft preferences from this chat')}
          </Button>
        </TabsContent>
      </Tabs>
    </aside>
  )
}

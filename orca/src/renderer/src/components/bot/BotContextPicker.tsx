import React, { useMemo, useState } from 'react'
import { AtSign, Plus } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store'
import { getIndexedAllWorktrees } from '@/store/worktree-repo-index'
import { deliverBotDraftText } from '@/lib/send-to-bot'
import { BOT_WORKTREE_ID } from '../../../../shared/constants'
import { createBotTab } from './bot-tab-actions'
import { getBotTabLaunchInfo } from './bot-tab-launch-info'

type BotContextOption = {
  id: string
  path: string
  label: string
  detail: string
  kind: 'repo' | 'worktree'
}

function contextPrompt(path: string): string {
  return translate('bot.context.prompt', 'Use {{path}} as BOT context.', { path })
}

async function reportBotDelivery(promise: Promise<{ status: string }>): Promise<void> {
  const result = await promise
  if (result.status === 'failed') {
    toast.error(translate('bot.context.failed', 'Could not deliver context to BOT.'))
  }
}

export function BotContextPicker(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const repos = useAppStore((state) => state.repos)
  const worktreesByRepo = useAppStore((state) => state.worktreesByRepo)

  const options = useMemo<BotContextOption[]>(() => {
    const isLocalRepo = (repo: (typeof repos)[number]): boolean =>
      !repo.connectionId && (!repo.executionHostId || repo.executionHostId === 'local')
    const repoById = new Map(repos.filter(isLocalRepo).map((repo) => [repo.id, repo]))
    const repoOptions = repos.filter(isLocalRepo).map((repo) => ({
      id: `repo:${repo.id}`,
      path: repo.path,
      label: repo.displayName || repo.path,
      detail: repo.path,
      kind: 'repo' as const
    }))
    const worktreeOptions = getIndexedAllWorktrees(worktreesByRepo)
      .filter(
        (worktree) =>
          !worktree.isArchived &&
          worktree.id !== BOT_WORKTREE_ID &&
          (!worktree.hostId || worktree.hostId === 'local') &&
          repoById.has(worktree.repoId)
      )
      .map((worktree) => {
        const repo = repoById.get(worktree.repoId)
        return {
          id: `worktree:${worktree.id}`,
          path: worktree.path,
          label: worktree.displayName || worktree.path,
          detail: [repo?.displayName, worktree.branch].filter(Boolean).join(' · ') || worktree.path,
          kind: 'worktree' as const
        }
      })
    return [...repoOptions, ...worktreeOptions].sort((a, b) => a.label.localeCompare(b.label))
  }, [repos, worktreesByRepo])

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (!needle) {
      return options
    }
    return options.filter((option) =>
      `${option.label} ${option.detail} ${option.path}`.toLowerCase().includes(needle)
    )
  }, [options, query])

  const insertContext = (path: string): void => {
    setOpen(false)
    setQuery('')
    void reportBotDelivery(deliverBotDraftText(`@${path}`))
  }

  const createContextTab = (path: string): void => {
    setOpen(false)
    setQuery('')
    const prompt = contextPrompt(path)
    void createBotTab({ prompt, cwd: path }).then(async (created) => {
      if (created.status === 'unavailable') {
        toast.error(translate('bot.context.failed', 'Could not deliver context to BOT.'))
        return
      }
      const agent = created.tab.launchAgent ?? getBotTabLaunchInfo(created.tab.id)?.agent ?? null
      if (!agent) {
        await reportBotDelivery(deliverBotDraftText(prompt))
      }
    })
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          aria-label={translate('bot.context.label', 'Choose BOT context')}
          title={translate('bot.context.label', 'Choose BOT context')}
        >
          <AtSign />
          {translate('bot.context.short', '@ Context')}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80" data-testid="bot-context-picker">
        <div className="flex flex-col gap-2 p-2">
          <Input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={translate('bot.context.search', 'Search repos and worktrees')}
            aria-label={translate('bot.context.search', 'Search repos and worktrees')}
            className="h-8"
          />
          <div className="max-h-72 overflow-y-auto scrollbar-sleek">
            {filtered.length === 0 ? (
              <div className="px-2 py-3 text-xs text-muted-foreground">
                {translate('bot.context.empty', 'No matching context')}
              </div>
            ) : (
              filtered.map((option) => (
                <div
                  key={option.id}
                  className="flex items-center gap-1 rounded-sm px-1 py-1 hover:bg-accent"
                >
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left"
                    onClick={() => insertContext(option.path)}
                  >
                    <div className="truncate text-xs font-medium text-foreground">
                      {option.label}
                    </div>
                    <div className="truncate text-[11px] text-muted-foreground">
                      {option.detail}
                    </div>
                  </button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={translate('bot.context.newTab', 'New BOT tab at {{path}}', {
                      path: option.path
                    })}
                    title={translate('bot.context.newTab', 'New BOT tab at {{path}}', {
                      path: option.path
                    })}
                    onClick={() => createContextTab(option.path)}
                  >
                    <Plus />
                  </Button>
                </div>
              ))
            )}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

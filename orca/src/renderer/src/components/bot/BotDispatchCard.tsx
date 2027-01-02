import {
  filterEnabledTuiAgents,
  TUI_AGENT_AUTO_PICK_ORDER
} from '../../../../shared/tui-agent-selection'
import { isTuiAgent } from '../../../../shared/tui-agent-config'
import type { TuiAgent } from '../../../../shared/tui-agent'
import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem
} from '@/components/ui/select'
import { useAppStore } from '@/store'
import { callRuntimeRpc } from '@/runtime/runtime-rpc-client'
import { translate } from '@/i18n/i18n'
import {
  canDispatch,
  resolveBotRepo,
  dispatchBotWorktree,
  type DispatchProposal
} from '../../../../shared/bot-dispatch'
import type { AgentLaunchResult } from '../../../../shared/agent-launch-intent'
import { callHostBotProposalConfirm, isRemoteBotSession } from './bot-remote-client'

export function BotDispatchCard({
  proposal,
  tabId
}: {
  proposal: DispatchProposal
  tabId: string
}): React.JSX.Element {
  const repos = useAppStore((s) => s.repos)
  const [repoId, setRepoId] = useState<string>()
  const repo = repoId
    ? repos.find((item) => item.id === repoId && canDispatch(item))
    : resolveBotRepo(repos, proposal.repo)
  const disabled = useAppStore((s) => s.settings?.disabledTuiAgents)
  const agents = filterEnabledTuiAgents(TUI_AGENT_AUTO_PICK_ORDER, disabled)
  const [agent, setAgent] = useState<TuiAgent | undefined>(() =>
    agents.includes('codex') ? 'codex' : agents[0]
  )
  const enabled = agent && agents.some((id) => id === agent)

  const [model, setModel] = useState('')
  const [link, setLink] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<AgentLaunchResult>()
  const [dismissed, setDismissed] = useState(false)

  async function confirm(): Promise<void> {
    const request = window.api?.app?.botContext
    if (!repo || busy || !enabled) {
      return
    }
    setBusy(true)
    setError('')
    try {
      if (isRemoteBotSession()) {
        // The host resolves the repo, binds the task and launches through its
        // own agent.launch; this client only supplies the proposal payload.
        const outcome = await callHostBotProposalConfirm(tabId, proposal, {
          agent,
          repoId: repo.id,
          ...(model.trim() ? { model: model.trim() } : {}),
          link
        })
        if (outcome.kind === 'dispatch-worktree') {
          setResult(outcome.result)
        } else {
          setError(translate('bot.dispatch.failed', 'The host could not dispatch the worktree.'))
        }
        return
      }
      if (!request) {
        setError(translate('bot.dispatch.unavailable', 'BOT storage unavailable.'))
        return
      }
      const outcome = await dispatchBotWorktree(
        proposal,
        { agent, model: model.trim() || undefined, link },
        {
          repo,
          context: (action) => request(tabId, action),
          launch: (params) =>
            callRuntimeRpc<AgentLaunchResult>({ kind: 'local' }, 'agent.launch', params)
        }
      )
      setResult(outcome)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  if (dismissed) {
    return <p>{translate('bot.proposal.dismissed', 'Suggestion dismissed.')}</p>
  }
  if (result) {
    return (
      <div role="status" className="break-all text-xs">
        {translate('bot.dispatch.created', 'Created worktree')} · {result.worktreeId}
        {result.warning && (
          <p role="alert" className="text-status-warning">
            {result.warning}
          </p>
        )}
      </div>
    )
  }
  return (
    <fieldset
      disabled={busy}
      data-bot-proposal-card={proposal.kind}
      className="flex w-full max-w-xl min-w-0 flex-col gap-2 rounded-lg border bg-card p-3 text-xs"
    >
      <strong>{translate('bot.dispatch.title', 'Dispatch to a new Git worktree')}</strong>
      <p className="break-words whitespace-pre-wrap">{proposal.brief}</p>
      <p className="break-all text-muted-foreground">
        {[proposal.repo, proposal.issue, proposal.branch].filter(Boolean).join(' · ')}
      </p>
      {!repo && (
        <p role="alert" className="text-destructive">
          {translate(
            'bot.dispatch.unknown',
            'Unknown or ambiguous repository. Select a registered Git repository.'
          )}
        </p>
      )}
      <Select value={repo?.id ?? ''} onValueChange={setRepoId} disabled={busy}>
        <SelectTrigger size="sm" aria-label={translate('bot.dispatch.repo', 'Repository')}>
          <SelectValue placeholder={translate('bot.dispatch.choose', 'Choose repository')} />
        </SelectTrigger>
        <SelectContent>
          {repos.filter(canDispatch).map((item) => (
            <SelectItem key={item.id} value={item.id}>
              {item.displayName} · {item.connectionId ? `${item.connectionId} · ` : ''}
              {item.path}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <div className="flex items-center gap-2">
        <Select
          value={enabled ? agent : ''}
          onValueChange={(value) => {
            if (isTuiAgent(value)) {
              setAgent(value)
            }
            setModel('')
          }}
          disabled={busy}
        >
          <SelectTrigger size="sm" aria-label="Agent">
            <SelectValue placeholder={translate('bot.dispatch.agent', 'Choose enabled agent')} />
          </SelectTrigger>
          <SelectContent>
            {agents.map((id) => (
              <SelectItem key={id} value={id}>
                {id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          aria-label={translate('bot.dispatch.model', 'Model')}
          placeholder={translate('bot.dispatch.defaultModel', 'Default model')}
          value={model}
          onChange={(e) => setModel(e.target.value)}
        />
      </div>
      <label className="flex items-center gap-2">
        <Checkbox checked={link} onCheckedChange={(v) => setLink(v === true)} />
        {translate('bot.dispatch.link', 'Include task title and link task (create if unbound)')}
      </label>
      {error && (
        <p role="alert" className="break-words text-destructive">
          {error}
        </p>
      )}
      <div className="flex gap-2">
        <Button size="xs" disabled={!repo || busy || !enabled} onClick={() => void confirm()}>
          {busy
            ? translate('bot.dispatch.busy', 'Creating…')
            : translate('bot.dispatch.confirm', 'Create worktree & dispatch')}
        </Button>
        <Button size="xs" variant="ghost" onClick={() => setDismissed(true)}>
          {translate('bot.proposal.notNow', 'Not now')}
        </Button>
      </div>
    </fieldset>
  )
}

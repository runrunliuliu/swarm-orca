import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/store'
import type {
  AutoEvolveLiveConfig,
  AutoEvolveLiveCostKind,
  AutoEvolveLiveNewCost,
  AutoEvolveLiveSnapshot
} from '../../../../shared/auto-evolve-center-types'
import type { AutoEvolveLiveConfigModel } from './use-auto-evolve-live-config'
import {
  agentDisplayName,
  authorizationPill,
  cloneConfig,
  formatExpiry,
  formatRunAge,
  grossThreshold
} from './discovery-config-model'
import { useAutoEvolveReviewerOptions } from './use-auto-evolve-reviewer-options'

function liveText(key: string, fallback: string): string {
  return translate(`auto.components.auto-evolve-center.live.${key}`, fallback)
}

type ModalKind = 'reset' | 'renew' | 'run' | 'plan' | 'roots' | null

function Toggle({
  checked,
  onChange,
  label,
  disabled
}: {
  checked: boolean
  onChange: () => void
  label: string
  disabled?: boolean
}): React.JSX.Element {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="ae-toggle"
      disabled={disabled}
      onClick={onChange}
    />
  )
}

function FieldSelect({
  value,
  onChange,
  options,
  label,
  disabled,
  className
}: {
  value: string
  onChange: (value: string) => void
  options: readonly { id: string; label: string }[]
  label: string
  disabled?: boolean
  className?: string
}): React.JSX.Element {
  const present = options.some((option) => option.id === value)
  const merged = present ? options : [{ id: value, label: value || '—' }, ...options]
  return (
    <span className={cn('ae-select-wrap', className)}>
      <select
        aria-label={label}
        className="ae-field w-full"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {merged.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
      <span className="ae-caret" aria-hidden="true">
        ▾
      </span>
    </span>
  )
}

function Panel({
  title,
  sub,
  children
}: {
  title: string
  sub?: string
  children: React.ReactNode
}): React.JSX.Element {
  return (
    <section className="ae-panel">
      <div className="ae-panel-head">
        <span>{title}</span>
        {sub ? <span className="ae-sub">{sub}</span> : null}
      </div>
      <div className="ae-panel-body">{children}</div>
    </section>
  )
}

function Modal({
  title,
  children,
  onClose
}: {
  title: string
  children: React.ReactNode
  onClose: () => void
}): React.JSX.Element {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div
      className="ae-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose()
        }
      }}
    >
      <div className="ae-modal" role="dialog" aria-modal="true" aria-label={title}>
        <div className="ae-modal-title">{title}</div>
        {children}
      </div>
    </div>
  )
}

function sourceStatusText(
  source: AutoEvolveLiveSnapshot['meta']['sources'][number]
): { dirs: string; pill: string; tone: 'success' | 'warning' | 'neutral' } {
  const dirs = source.effective.length > 0 ? source.effective.join(' · ') : '—'
  if (source.status === 'ok') {
    return { dirs, pill: `${source.sessionCount} sessions`, tone: 'success' }
  }
  if (source.status === 'partial') {
    return { dirs, pill: 'Missing dir · default range', tone: 'warning' }
  }
  if (source.status === 'missing') {
    return { dirs, pill: 'Not found · default discovery', tone: 'warning' }
  }
  return { dirs, pill: 'Not configured', tone: 'neutral' }
}

function runAgentSummary(agent: AutoEvolveLiveSnapshot['recent']['runs'][number]['agents'][number]): string {
  if (agent.status === 'no_input') {
    return agent.note || 'No input (collection gap, not a no-hit run)'
  }
  if (agent.status === 'insufficient_evidence') {
    return agent.note || 'Insufficient evidence'
  }
  if (agent.status === 'failed') {
    return agent.note || 'Execution failed'
  }
  const parts: string[] = []
  if (agent.sessions !== undefined) {
    parts.push(`sessions ${agent.sessions}`)
  }
  if (agent.observedOnly) {
    parts.push(`observed only ${agent.observedOnly}`)
  }
  if (agent.ledgerLinked !== undefined) {
    parts.push(`ledger-linked ${agent.ledgerLinked}`)
  }
  parts.push(`hits ${agent.hits ?? 0}`)
  const refusals = (agent.refusals ?? []).map((item) => `${item.reason} ${item.count}`)
  if (refusals.length > 0) {
    parts.push(`refused: ${refusals.join(', ')}`)
  }
  return parts.join(' · ')
}

/**
 * Auto discovery & issue filing configuration (#341, design-06 mockup).
 * Left column edits the host-private `live` node; the right rail mirrors
 * authorization, latest run and read-only validation results. Every write
 * goes through the backend authorization boundary; this view never grants
 * or extends a grant on open/save/reset.
 */
export function DiscoveryConfigPage({
  model
}: {
  model: AutoEvolveLiveConfigModel
}): React.JSX.Element {
  const openAutomationsPage = useAppStore((state) => state.openAutomationsPage)
  const snapshot = model.snapshot
  const [draft, setDraft] = useState<AutoEvolveLiveConfig | null>(() => {
    if (!snapshot) {
      return null
    }
    const initial = cloneConfig(snapshot.config)
    if (!initial.authorization.repo) {
      initial.authorization.repo = snapshot.meta.repo
      initial.github.repo = snapshot.meta.repo
    }
    return initial
  })
  const [dirty, setDirty] = useState(false)
  const [modal, setModal] = useState<ModalKind>(null)
  const [runConfirm, setRunConfirm] = useState(false)
  const [planText, setPlanText] = useState('')
  const [rootsText, setRootsText] = useState<Record<string, string>>({})
  const reviewerSelection = useAutoEvolveReviewerOptions()

  useEffect(() => {
    if (snapshot && !dirty) {
      const next = cloneConfig(snapshot.config)
      if (!next.authorization.repo) {
        next.authorization.repo = snapshot.meta.repo
      }
      if (!next.github.repo) {
        next.github.repo = snapshot.meta.repo
      }
      setDraft(next)
    }
  }, [snapshot, dirty])

  const mutate = (change: (next: AutoEvolveLiveConfig) => void): void => {
    setDraft((previous) => {
      if (!previous) {
        return previous
      }
      const next = cloneConfig(previous)
      change(next)
      return next
    })
    setDirty(true)
  }

  if (model.status === 'unconfigured') {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
        {liveText('unconfigured', 'Auto Evolve is not configured on this host.')}
      </div>
    )
  }
  if (!snapshot || !draft) {
    return (
      <div className="flex flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
        {model.status === 'error'
          ? (model.error ?? liveText('loadError', 'Failed to load live configuration.'))
          : liveText('loading', 'Loading discovery configuration…')}
      </div>
    )
  }

  const auth = snapshot.meta.authorization
  const authPill = authorizationPill(snapshot)
  const pillClass =
    authPill.tone === 'green'
      ? 'ae-pill--success'
      : authPill.tone === 'amber'
        ? 'ae-pill--warning'
        : authPill.tone === 'red'
          ? 'ae-pill--danger'
          : 'ae-pill--neutral'
  const usage = snapshot.meta.usage
  const latest = snapshot.recent.latest
  const threshold = grossThreshold(draft)
  const pending = model.pending
  const reviewerModelOptions = [
    { id: '__agent_default__', label: liveText('reviewer.modelDefault', 'Follow agent default') },
    ...reviewerSelection.modelsFor(draft.reviewer.agent)
  ]
  const reviewerEffortOptions = reviewerSelection.effortsFor(
    draft.reviewer.agent,
    draft.reviewer.model
  )
  const modelUnsupported =
    draft.reviewer.model !== null &&
    !reviewerSelection
      .modelsFor(draft.reviewer.agent)
      .some((option) => option.id === draft.reviewer.model)
  const effortUnsupported = !reviewerEffortOptions.some(
    (option) => option.id === draft.reviewer.reasoningEffort
  )
  const agentOptions = reviewerSelection.agents.some(
    (option) => option.id === draft.reviewer.agent
  )
    ? reviewerSelection.agents
    : [
        ...reviewerSelection.agents,
        { id: draft.reviewer.agent, label: agentDisplayName(draft.reviewer.agent) }
      ]
  const targetRepo = draft.authorization.repo || snapshot.meta.repo || ''
  const latestAgentAge = latest ? formatRunAge(latest.at, model.now) : liveText('never', 'Never')
  const validation = model.validation
  const blockedCount = validation?.blockers.length ?? 0
  const warningCount = validation?.warnings.length ?? 0
  const failedKinds = (['failure', 'efficiency'] as const).filter(
    (kind) => !draft.authorization.kinds[kind]
  )

  const onSave = async (): Promise<void> => {
    const ok = await model.save(draft)
    if (ok) {
      setDirty(false)
      toast.success(liveText('saved', 'Live configuration saved and read back.'))
    }
  }
  const onPauseToggle = async (): Promise<void> => {
    const paused = snapshot.meta.authorization.state === 'paused' || draft.paused
    const ok = paused ? await model.resume() : await model.pause()
    if (ok) {
      setDraft((previous) =>
        previous
          ? {
              ...previous,
              paused: !paused,
              authorization: { ...previous.authorization, paused: !paused }
            }
          : previous
      )
    }
  }
  const onConfirmReset = async (): Promise<void> => {
    const ok = await model.reset()
    setModal(null)
    if (ok) {
      setDirty(false)
      toast.success(liveText('resetDone', 'Live defaults restored. Publishing authorization was not granted.'))
    }
  }
  const onConfirmRenew = async (): Promise<void> => {
    const ok = await model.renew()
    setModal(null)
    if (ok) {
      setDirty(false)
      toast.success(liveText('renewed', 'Publishing authorization renewed for 90 days.'))
    }
  }
  const onValidate = async (): Promise<void> => {
    if (dirty) {
      toast.message(liveText('validateDirty', 'Validating the saved configuration; unsaved edits are excluded.'))
    }
    await model.validate()
  }
  const onRun = async (mode: 'dry-run' | 'execute'): Promise<void> => {
    const ok = await model.run(mode, mode === 'execute')
    setModal(null)
    setRunConfirm(false)
    if (ok) {
      toast.success(
        mode === 'execute'
          ? liveText('runExecuteRecorded', 'Controlled filing run recorded — see Recent runs.')
          : liveText('runDryRecorded', 'Read-only discovery run recorded — see Recent runs.')
      )
    }
  }
  const openPlan = (): void => {
    setPlanText(draft.efficiency.qualityRisk.verificationPlan.join('\n'))
    setModal('plan')
  }
  const savePlan = (): void => {
    mutate((next) => {
      next.efficiency.qualityRisk.verificationPlan = planText.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
    })
    setModal(null)
  }
  const openRoots = (): void => {
    const roots = draft.sources.sessionRoots
    const map: Record<string, string> = {}
    for (const agent of new Set([
      ...Object.keys(roots),
      ...snapshot.meta.sources.map((source) => source.agent)
    ])) {
      map[agent] = (roots[agent] ?? []).join('\n')
    }
    setRootsText(map)
    setModal('roots')
  }
  const saveRoots = (): void => {
    mutate((next) => {
      const nextRoots: Record<string, string[]> = {}
      for (const [agent, text] of Object.entries(rootsText)) {
        const dirs = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
        nextRoots[agent] = [...new Set(dirs)]
      }
      next.sources.sessionRoots = nextRoots
    })
    setModal(null)
  }
  const toggleCheck = (key: keyof AutoEvolveLiveConfig['efficiency']['qualityRisk']['checks']): void => {
    mutate((next) => {
      next.efficiency.qualityRisk.checks[key] = !next.efficiency.qualityRisk.checks[key]
    })
  }
  const costValue = (entry: AutoEvolveLiveNewCost): string =>
    entry === 'unknown' ? '' : String(entry.value)
  const costNumber = (entry: AutoEvolveLiveNewCost): string =>
    entry === 'unknown' ? 'unknown' : String(entry.value)
  const onCostChange = (kind: AutoEvolveLiveCostKind, raw: string): void => {
    mutate((next) => {
      if (raw.trim() === '') {
        next.efficiency.newCosts[kind] = 'unknown'
        return
      }
      const parsed = Number(raw)
      next.efficiency.newCosts[kind] =
        Number.isFinite(parsed) && parsed > 0
          ? { value: parsed, unit: next.efficiency.policy.unit, basis: 'estimate' }
          : 'unknown'
    })
  }
  const quotaPercent = usage.cap > 0 ? Math.min(100, Math.round((usage.used / usage.cap) * 100)) : 100
  const periodLabel = (period: string): string =>
    period === '1d' ? '1 day' : period === '30d' ? '30 days' : period === '7d' ? '7 days' : period

  return (
    <div className="ae-discovery" data-testid="auto-evolve-discovery">
      <div className="ae-discovery-header">
        <div className="ae-discovery-title">
          <span>{liveText('title', 'Auto discovery & issue filing')}</span>
          <span className={cn('ae-pill ae-pill--sm', pillClass)}>{authPill.label}</span>
        </div>
        <span className="ae-discovery-reason">
          {liveText(
            'source',
            'Source: host-private auto-evolve-host.json · live node · same contract as the #339 runner'
          )}
        </span>
        <div className="ae-discovery-stats">
          <span className={auth.effective ? 'ae-ok' : undefined}>
            {liveText('stats.today', 'Today')}
            <b>
              {usage.used} / {usage.cap}
            </b>
          </span>
          <span>
            {liveText('stats.expires', 'Expires')}
            <b>{formatExpiry(auth.expiresAt)}</b>
          </span>
          <span className={effortUnsupported || modelUnsupported ? 'ae-warn' : undefined}>
            {liveText('stats.reviewer', 'Reviewer')}
            <b>
              {effortUnsupported || modelUnsupported
                ? liveText('stats.reviewerWarning', '1 check')
                : draft.reviewer.agent}
            </b>
          </span>
        </div>
        <div className="ae-discovery-actions">
          <button
            type="button"
            className="ae-btn-sm"
            disabled={pending.has('export')}
            onClick={() => void model.exportSnapshot()}
          >
            {liveText('action.export', 'Export read-only snapshot')}
          </button>
          <button
            type="button"
            className="ae-btn-sm"
            disabled={pending.has('reset')}
            onClick={() => setModal('reset')}
          >
            {liveText('action.reset', 'Reset defaults')}
          </button>
          <button
            type="button"
            className="ae-btn-sm"
            disabled={pending.has('validate')}
            onClick={() => void onValidate()}
          >
            {liveText('action.validate', 'Validate config')}
          </button>
          <button
            type="button"
            className="ae-btn-sm ae-btn-sm--primary"
            disabled={!dirty || pending.has('save')}
            onClick={() => void onSave()}
          >
            {liveText('action.save', 'Save config')}
          </button>
        </div>
      </div>

      <div className="ae-disc-grid">
        <div className="scrollbar-sleek ae-disc-col">
          <Panel
            title={liveText('auth.title', 'Authorization & master switch')}
            sub={liveText(
              'auth.sub',
              'Issue-filing authorization is independent of auto-development authorization · renewal is explicit'
            )}
          >
            <div className="ae-disc-row">
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('auth.repo', 'Target repository')}
                  <span className="ae-hint">
                    {liveText('auth.repoHint', 'Issues may only be filed in this whitelisted repository')}
                  </span>
                </div>
              </div>
              <input
                aria-label={liveText('auth.repo', 'Target repository')}
                className="ae-field ae-field-mono"
                style={{ width: 230 }}
                placeholder="owner/repo"
                value={draft.authorization.repo}
                onChange={(event) =>
                  mutate((next) => {
                    const repo = event.target.value.trim()
                    next.authorization.repo = repo
                    next.github.repo = repo
                    if (repo && !next.sources.allowedRepos.includes(repo)) {
                      next.sources.allowedRepos = [repo, ...next.sources.allowedRepos]
                    }
                  })
                }
              />
            </div>
            <div className="ae-divider" />
            <div className="ae-disc-row">
              <Toggle
                checked={draft.authorization.enabled}
                label={liveText('auth.enable', 'Auto-publish master switch')}
                onChange={() =>
                  mutate((next) => {
                    next.authorization.enabled = !next.authorization.enabled
                  })
                }
              />
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('auth.enable', 'Auto-publish master switch')}
                  <span className="ae-hint">
                    {liveText(
                      'auth.enableHint',
                      'When off, discovery runs read-only (--dry-run) and writes nothing externally'
                    )}
                  </span>
                </div>
              </div>
              <span
                className={cn(
                  'ae-pill ae-pill--sm',
                  draft.authorization.enabled ? 'ae-pill--success' : 'ae-pill--neutral'
                )}
              >
                {draft.authorization.enabled
                  ? auth.authorizedAt === null
                    ? liveText('auth.firstGrant', 'Enabled · first grant 90 days')
                    : liveText('auth.enabled', 'Enabled')
                  : liveText('auth.disabled', 'Disabled')}
              </span>
            </div>
            <div className="ae-disc-row">
              <Toggle
                checked={auth.state === 'paused' || draft.authorization.paused}
                label={liveText('auth.pause', 'Global pause')}
                disabled={pending.has('pause') || pending.has('resume')}
                onChange={() => void onPauseToggle()}
              />
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('auth.pause', 'Global pause')}
                  <span className="ae-hint">
                    {liveText(
                      'auth.pauseHint',
                      'Paused or expired authorization blocks new filing; resuming never backfills missed issues'
                    )}
                  </span>
                </div>
              </div>
              <span
                className={cn(
                  'ae-pill ae-pill--sm',
                  draft.authorization.paused || auth.state === 'paused'
                    ? 'ae-pill--warning'
                    : 'ae-pill--neutral'
                )}
              >
                {draft.authorization.paused || auth.state === 'paused'
                  ? liveText('auth.paused', 'Paused')
                  : liveText('auth.notPaused', 'Not paused')}
              </span>
            </div>
            <div className="ae-divider" />
            <div className="ae-disc-row">
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('auth.validity', 'Authorization validity')}
                  <span className="ae-hint">
                    {auth.expiresAt
                      ? `${liveText('auth.expiresAt', 'Expires')} ${formatExpiry(auth.expiresAt)} · ${liveText(
                          'auth.validityHint',
                          'opening the page, saving unrelated fields and resetting defaults never extend it'
                        )}`
                      : liveText(
                          'auth.validityHint',
                          'opening the page, saving unrelated fields and resetting defaults never extend it'
                        )}
                  </span>
                </div>
              </div>
              <span
                className={cn(
                  'ae-field',
                  auth.state === 'expired' || auth.state === 'paused' ? 'ae-field-amber' : ''
                )}
              >
                {auth.expiresAt === null
                  ? liveText('auth.notGranted', 'Not granted')
                  : auth.state === 'expired'
                    ? liveText('auth.expired', 'Expired')
                    : liveText('auth.remaining', `${auth.remainingDays} day(s) remaining`)}
              </span>
              <button
                type="button"
                className="ae-btn-xs ae-btn-xs--amber"
                disabled={auth.authorizedAt === null && auth.expiresAt === null}
                onClick={() => setModal('renew')}
              >
                {liveText('auth.renew', 'Renew authorization…')}
              </button>
            </div>
            <div className="ae-disc-row">
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('auth.quota', "Today's shared quota")}
                  <span className="ae-hint">
                    {liveText(
                      'auth.quotaHint',
                      'Failure and efficiency share the cap · resets at UTC midnight · failure takes priority'
                    )}
                  </span>
                </div>
              </div>
              <div style={{ width: 120 }}>
                <div className="ae-bar">
                  <i style={{ width: `${quotaPercent}%` }} />
                </div>
              </div>
              <span className="ae-pill ae-pill--info ae-pill--sm tnum">
                {usage.used} / {usage.cap}
              </span>
            </div>
          </Panel>

          <Panel
            title={liveText('kinds.title', 'Discovery types & limits')}
            sub={liveText(
              'kinds.sub',
              'Both switches share the daily cap · new issues always carry needs-triage'
            )}
          >
            <div className="ae-disc-row">
              <Toggle
                checked={draft.authorization.kinds.failure}
                label={liveText('kinds.failure', 'Failure analysis (AE-13)')}
                onChange={() =>
                  mutate((next) => {
                    next.authorization.kinds.failure = !next.authorization.kinds.failure
                  })
                }
              />
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('kinds.failure', 'Failure analysis (AE-13)')}
                  <span className="ae-hint">
                    {liveText(
                      'kinds.failureHint',
                      'Trace & ledger clustering → redacted draft → two-round independent review → controlled filing'
                    )}
                  </span>
                </div>
              </div>
              <span className="ae-field">
                {liveText('kinds.lastRun', 'Last run')} {latestAgentAge}
              </span>
            </div>
            <div className="ae-disc-row">
              <Toggle
                checked={draft.authorization.kinds.efficiency}
                label={liveText('kinds.efficiency', 'Efficiency gains (AE-16)')}
                onChange={() =>
                  mutate((next) => {
                    next.authorization.kinds.efficiency = !next.authorization.kinds.efficiency
                  })
                }
              />
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('kinds.efficiency', 'Efficiency gains (AE-16)')}
                  <span className="ae-hint">
                    {liveText(
                      'kinds.efficiencyHint',
                      'Pure observers report only; filing detectors must pass the net-benefit floor'
                    )}
                  </span>
                </div>
              </div>
              <span className="ae-field">
                {liveText('kinds.lastRun', 'Last run')} {latestAgentAge}
              </span>
            </div>
            <div className="ae-disc-row">
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('kinds.cap', 'Combined daily limit')}
                  <span className="ae-hint">
                    {liveText('kinds.capHint', 'Shared by both kinds; failure takes priority')}
                  </span>
                </div>
              </div>
              <FieldSelect
                label={liveText('kinds.cap', 'Combined daily limit')}
                value={String(draft.authorization.dailyCap)}
                onChange={(value) =>
                  mutate((next) => {
                    next.authorization.dailyCap = Math.max(0, Math.min(1000, Number(value)))
                  })
                }
                options={Array.from(
                  new Set([
                    ...Array.from({ length: 10 }, (_, index) => String(index + 1)),
                    String(draft.authorization.dailyCap)
                  ])
                ).map((value) => ({ id: value, label: `${value} / day` }))}
                className="w-[92px]"
              />
            </div>
            {failedKinds.length > 0 ? (
              <div className="ae-note">
                {liveText('kinds.disabledNote', 'Disabled kinds will be refused by the execution side:')}{' '}
                <b>{failedKinds.join(', ')}</b>
              </div>
            ) : null}
          </Panel>

          <Panel
            title={liveText('reviewer.title', 'Independent reviewer')}
            sub={liveText(
              'reviewer.sub',
              'Options come from this host’s quota-routing candidates (heavy-tier, verified launch agents) · follows #339 JSON I/O and version binding'
            )}
          >
            <div className="ae-disc-grid-3">
              <div className="ae-fitem">
                <span className="ae-k">{liveText('reviewer.agent', 'Agent')}</span>
                <FieldSelect
                  label={liveText('reviewer.agent', 'Agent')}
                  value={draft.reviewer.agent}
                  onChange={(value) =>
                    mutate((next) => {
                      next.reviewer.agent = value
                    })
                  }
                  options={agentOptions}
                />
              </div>
              <div className="ae-fitem">
                <span className="ae-k">{liveText('reviewer.model', 'Model')}</span>
                <FieldSelect
                  label={liveText('reviewer.model', 'Model')}
                  value={draft.reviewer.model ?? '__agent_default__'}
                  onChange={(value) =>
                    mutate((next) => {
                      next.reviewer.model = value === '__agent_default__' ? null : value
                    })
                  }
                  options={reviewerModelOptions}
                />
              </div>
              <div className="ae-fitem">
                <span className="ae-k">{liveText('reviewer.effort', 'Reasoning effort')}</span>
                <FieldSelect
                  label={liveText('reviewer.effort', 'Reasoning effort')}
                  value={draft.reviewer.reasoningEffort}
                  onChange={(value) =>
                    mutate((next) => {
                      next.reviewer.reasoningEffort = value
                    })
                  }
                  options={reviewerEffortOptions}
                />
              </div>
            </div>
            {modelUnsupported || effortUnsupported ? (
              <div className="ae-note" data-testid="reviewer-unsupported">
                <span className="ae-pill ae-pill--warning ae-pill--sm">
                  {liveText('reviewer.unavailable', 'Unavailable selection')}
                </span>{' '}
                {modelUnsupported
                  ? liveText(
                      'reviewer.modelUnavailable',
                      `Model ${draft.reviewer.model} is not offered for ${agentDisplayName(draft.reviewer.agent)}.`
                    )
                  : liveText(
                      'reviewer.effortUnavailable',
                      `Reasoning effort ${draft.reviewer.reasoningEffort} is not available for this agent/model.`
                    )}
              </div>
            ) : null}
            <div className="ae-disc-grid-3">
              <div className="ae-fitem">
                <span className="ae-k">{liveText('reviewer.timeout', 'Round timeout')}</span>
                <input
                  aria-label={liveText('reviewer.timeout', 'Round timeout')}
                  type="number"
                  min={1}
                  max={3600}
                  className="ae-field tnum"
                  value={draft.reviewer.timeoutSeconds}
                  onChange={(event) =>
                    mutate((next) => {
                      const value = Number(event.target.value)
                      next.reviewer.timeoutSeconds = Number.isFinite(value)
                        ? Math.max(1, Math.min(3600, Math.trunc(value)))
                        : 300
                    })
                  }
                />
              </div>
              <div className="ae-fitem">
                <span className="ae-k">{liveText('reviewer.rounds', 'Review rounds')}</span>
                <span className="ae-field tnum">{liveText('reviewer.fixedTwo', 'Fixed 2 rounds')}</span>
              </div>
              <div className="ae-fitem">
                <span className="ae-k">{liveText('reviewer.revisions', 'Max revisions')}</span>
                <FieldSelect
                  label={liveText('reviewer.revisions', 'Max revisions')}
                  value={String(draft.reviewer.maxRevisions)}
                  onChange={(value) =>
                    mutate((next) => {
                      next.reviewer.maxRevisions = Number(value)
                    })
                  }
                  options={[0, 1, 2].map((value) => ({
                    id: String(value),
                    label: `${value} · re-review each time`
                  }))}
                />
              </div>
            </div>
            <div className="ae-note">
              {liveText('reviewer.note', 'round1 only receives the task requirement and verifiable evidence (no draft body, author or score); round2 binds')}{' '}
              <span className="font-mono">draftDigest + evidenceVersion + baselineSha</span>.{' '}
              {liveText(
                'reviewer.note2',
                'Timeout, invalid output or stale evidence always goes to manual_pending and never publishes.'
              )}
            </div>
          </Panel>

          <Panel
            title={liveText('efficiency.title', 'Efficiency gain policy')}
            sub={liveText(
              'efficiency.sub',
              'Versioned policy · enforced by the runner · unknown costs are never zero'
            )}
          >
            <div className="ae-disc-grid-3">
              <div className="ae-fitem">
                <span className="ae-k">{liveText('efficiency.period', 'Evaluation period')}</span>
                <FieldSelect
                  label={liveText('efficiency.period', 'Evaluation period')}
                  value={draft.efficiency.policy.period}
                  onChange={(value) =>
                    mutate((next) => {
                      next.efficiency.policy.period = value
                    })
                  }
                  options={['1d', '7d', '30d'].map((value) => ({
                    id: value,
                    label: periodLabel(value)
                  }))}
                />
              </div>
              <div className="ae-fitem">
                <span className="ae-k">{liveText('efficiency.metric', 'Primary metric')}</span>
                <FieldSelect
                  label={liveText('efficiency.metric', 'Primary metric')}
                  value={draft.efficiency.policy.primaryMetric}
                  onChange={(value) =>
                    mutate((next) => {
                      next.efficiency.policy.primaryMetric = value as 'time' | 'tokens' | 'amount'
                    })
                  }
                  options={[
                    { id: 'time', label: 'Time' },
                    { id: 'tokens', label: 'Tokens' },
                    { id: 'amount', label: 'Amount' }
                  ]}
                />
              </div>
              <div className="ae-fitem">
                <span className="ae-k">{liveText('efficiency.floor', 'Minimum weekly net gain')}</span>
                <input
                  aria-label={liveText('efficiency.floor', 'Minimum weekly net gain')}
                  type="number"
                  min={1}
                  className="ae-field tnum"
                  value={draft.efficiency.policy.floor}
                  onChange={(event) =>
                    mutate((next) => {
                      const value = Number(event.target.value)
                      next.efficiency.policy.floor = Number.isFinite(value) && value > 0 ? value : 1
                    })
                  }
                />
              </div>
            </div>
            <div className="ae-cost-grid">
              {(
                [
                  ['development', 'Development / item', draft.efficiency.policy.unit],
                  ['analysis', 'Analysis / item', draft.efficiency.policy.unit],
                  ['review', 'Review / item', draft.efficiency.policy.unit],
                  ['maintenance', 'Maintenance', `${draft.efficiency.policy.unit}/week`]
                ] as const
              ).map(([kind, label, unit]) => (
                <div className="ae-cost-cell" key={kind}>
                  <span className="ae-ck">{liveText(`efficiency.cost.${kind}`, label)}</span>
                  <span className="flex items-baseline">
                    <input
                      aria-label={liveText(`efficiency.cost.${kind}`, label)}
                      type="number"
                      min={0}
                      step="any"
                      placeholder={liveText('efficiency.unknown', 'Unknown')}
                      className="ae-cv tnum"
                      value={costValue(draft.efficiency.newCosts[kind])}
                      onChange={(event) => onCostChange(kind, event.target.value)}
                    />
                    <span className="ae-unit">{unit}</span>
                  </span>
                </div>
              ))}
            </div>
            <div className="ae-note">
              {liveText(
                'efficiency.note',
                'Net gain = verified time saved in the period − (development + analysis + review + maintenance). Occurrences in the period need evidence; historical hits are not treated as weekly frequency.'
              )}
              <br />
              {threshold === null ? (
                <span className="ae-calc ae-calc-amber">
                  {liveText(
                    'efficiency.thresholdUnknown',
                    'Unknown cost estimate — required gross benefit cannot be computed and is never treated as zero'
                  )}
                </span>
              ) : (
                <span className="ae-calc">
                  {liveText(
                    'efficiency.threshold',
                    `Required gross benefit >= ${draft.efficiency.policy.floor} + (${costNumber(draft.efficiency.newCosts.development)} + ${costNumber(draft.efficiency.newCosts.analysis)} + ${costNumber(draft.efficiency.newCosts.review)} + ${costNumber(draft.efficiency.newCosts.maintenance)}) = ${threshold} ${draft.efficiency.policy.unit}/period (current estimates)`
                  )}
                </span>
              )}
            </div>
          </Panel>

          <Panel
            title={liveText('quality.title', 'Quality verification & triage')}
            sub={liveText('quality.sub', 'Mandatory before filing · no auto-development before triage')}
          >
            <div className="ae-check-list">
              {(
                [
                  ['acceptanceCriteria', 'Meets candidate acceptance criteria'],
                  ['relatedRegression', 'Related regression tests pass'],
                  ['noQualityDecline', 'Quality metrics do not decline']
                ] as const
              ).map(([key, label]) => {
                const checked = draft.efficiency.qualityRisk.checks[key]
                return (
                  <div className="ae-check-item" key={key}>
                    <button
                      type="button"
                      className="ae-check-box"
                      aria-pressed={checked}
                      aria-label={liveText(`quality.${key}`, label)}
                      onClick={() => toggleCheck(key)}
                    >
                      ✓
                    </button>
                    {liveText(`quality.${key}`, label)}
                  </div>
                )
              })}
            </div>
            <div className="ae-disc-row">
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('quality.plan', 'Verification plan')}
                  <span className="ae-hint">
                    {liveText('quality.planHint', 'Editable · submitted with the issue draft for review')}
                  </span>
                </div>
              </div>
              <button type="button" className="ae-btn-xs" onClick={openPlan}>
                {liveText('quality.editPlan', 'Edit verification plan…')}
              </button>
            </div>
            {draft.efficiency.qualityRisk.verificationPlan.join('\n').trim() ? (
              <div className="ae-note" data-testid="verification-plan">
                <b>{liveText('quality.planSaved', 'Plan:')}</b> {draft.efficiency.qualityRisk.verificationPlan.join('\n').slice(0, 160)}
                {draft.efficiency.qualityRisk.verificationPlan.join('\n').length > 160 ? '…' : ''}
              </div>
            ) : null}
            <div className="ae-divider" />
            <div className="ae-disc-row">
              <div className="ae-grow">
                <div className="ae-disc-label">
                  {liveText('quality.triage', 'New issue labels & triage')}
                  <span className="ae-hint">
                    {liveText(
                      'quality.triageHint',
                      'Hard-excluded by the scheduler until a human adds triaged; never starts auto-development'
                    )}
                  </span>
                </div>
              </div>
              <span className="ae-field ae-field-mono">auto-discovered</span>
              <span className="ae-field ae-field-mono">needs-triage</span>
            </div>
          </Panel>

          <Panel
            title={liveText('sources.title', 'Advanced · session discovery scope')}
            sub={liveText(
              'sources.sub',
              'live.sources.sessionRoots · preserves unknown fields and other host config · atomic write + readback'
            )}
          >
            {snapshot.meta.sources.map((source) => {
              const status = sourceStatusText(source)
              return (
                <div className="ae-sess-row" key={source.agent}>
                  <span className="ae-agent">{source.agent}</span>
                  <span className={cn('ae-dirs', status.tone !== 'success' && 'ae-miss')}>
                    {status.dirs}
                  </span>
                  <span
                    className={cn(
                      'ae-pill ae-pill--sm',
                      status.tone === 'success'
                        ? 'ae-pill--success'
                        : status.tone === 'warning'
                          ? 'ae-pill--warning'
                          : 'ae-pill--neutral'
                    )}
                  >
                    {status.pill}
                  </span>
                </div>
              )
            })}
            <div className="ae-disc-row">
              <div className="ae-grow ae-note">
                {liveText(
                  'sources.note',
                  'Each agent supports multiple directories; missing directories are prompts, not errors. Private paths and real sessions never enter the public repository.'
                )}
              </div>
              <button type="button" className="ae-btn-xs" onClick={openRoots}>
                {liveText('sources.edit', 'Edit roots…')}
              </button>
            </div>
          </Panel>

          <section className="ae-panel">
            <div className="ae-panel-body" style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="ae-btn-sm"
                disabled={pending.has('validate')}
                onClick={() => void onValidate()}
              >
                {liveText('actions.validate', 'Validate config (read-only)')}
              </button>
              <button
                type="button"
                className="ae-btn-sm ae-btn-sm--amber"
                disabled={pending.has('run')}
                onClick={() => {
                  setRunConfirm(false)
                  setModal('run')
                }}
              >
                {liveText('actions.run', 'Run now…')}
              </button>
              <button
                type="button"
                className="ae-btn-sm"
                onClick={() => openAutomationsPage?.()}
              >
                {liveText('actions.automation', 'Scheduled tasks ↗ Automations')}
              </button>
              <div className="ae-note" style={{ marginLeft: 'auto' }}>
                {liveText(
                  'actions.note',
                  'Run now shows the target repository and whether a real issue may be created · all #339 gates apply · no production schedule is created by default'
                )}
              </div>
            </div>
          </section>
        </div>

        <aside className="scrollbar-sleek ae-disc-rail">
          <div className="ae-rail-card">
            <div className="ae-rail-head">
              <span>{liveText('rail.auth', 'Authorization status')}</span>
              <span className={cn('ae-pill ae-pill--sm', pillClass)}>
                {auth.state === 'active'
                  ? liveText('rail.valid', 'Valid')
                  : auth.state === 'paused'
                    ? liveText('rail.paused', 'Paused')
                    : auth.state === 'expired'
                      ? liveText('rail.expired', 'Expired')
                      : liveText('rail.off', 'Off')}
              </span>
            </div>
            <div className="ae-kv">
              <span className="ae-k">{liveText('rail.repo', 'Target repository')}</span>
              <span className="ae-v ae-field-mono">{targetRepo || '—'}</span>
            </div>
            <div className="ae-kv">
              <span className="ae-k">{liveText('rail.expires', 'Authorization expiry')}</span>
              <span className="ae-v">
                {formatExpiry(auth.expiresAt)}
                {auth.expiresAt ? ` · ${auth.remainingDays}d` : ''}
              </span>
            </div>
            <div className="ae-kv">
              <span className="ae-k">{liveText('rail.scope', 'Scope')}</span>
              <span className="ae-v">{liveText('rail.scopeValue', 'Issue filing (≠ auto development)')}</span>
            </div>
            <div className="ae-kv">
              <span className="ae-k">{liveText('rail.pause', 'Global pause')}</span>
              <span
                className={cn(
                  'ae-v',
                  auth.state === 'paused' ? 'ae-warn' : 'ae-ok'
                )}
              >
                {auth.state === 'paused'
                  ? liveText('rail.pausedValue', 'Paused')
                  : liveText('rail.notPausedValue', 'Not paused')}
              </span>
            </div>
            <div className="ae-kv">
              <span className="ae-k">{liveText('rail.quota', "Today's shared quota")}</span>
              <span className="ae-v">
                {usage.used} / {usage.cap} ({liveText('rail.priority', 'failure first')})
              </span>
            </div>
          </div>

          <div className="ae-rail-card">
            <div className="ae-rail-head">
              <span>{liveText('rail.recent', 'Recent run (read-only discovery + controlled filing)')}</span>
              <span className="ae-pill ae-pill--neutral ae-pill--sm">
                {latest ? formatRunAge(latest.at, model.now) : liveText('rail.noRuns', 'No runs')}
              </span>
            </div>
            {latest && latest.agents.length > 0 ? (
              latest.agents.map((agent) => (
                <div className="ae-run-row" key={agent.agent}>
                  <span className="ae-agent">{agent.agent}</span>
                  <span className="ae-what" title={runAgentSummary(agent)}>
                    {runAgentSummary(agent)}
                  </span>
                  <span className="ae-num">{agent.hits ?? '—'}</span>
                </div>
              ))
            ) : latest ? (
              <div className="ae-run-row">
                <span className="ae-agent">{latest.mode}</span>
                <span className="ae-what">
                  {latest.outcome === 'refused'
                    ? `Refused: ${latest.refusalReasons.join(', ')}`
                    : latest.outcome === 'failed'
                      ? `Failed: ${latest.failureReason ?? 'unknown'}`
                      : latest.outcome}
                </span>
                <span className="ae-num">—</span>
              </div>
            ) : (
              <div className="ae-note">
                {liveText('rail.noRunsNote', 'No run recorded yet. Run the read-only check to populate this list.')}
              </div>
            )}
            {latest && latest.outcome !== 'ok' ? (
              <div className="ae-kv">
                <span className="ae-k">{liveText('rail.outcome', 'Last outcome')}</span>
                <span className="ae-v ae-warn">
                  {latest.outcome}
                  {latest.refusalReasons.length > 0
                    ? ` · ${latest.refusalReasons.join(', ')}`
                    : latest.failureReason
                      ? ` · ${latest.failureReason}`
                      : ''}
                </span>
              </div>
            ) : null}
            <div className="ae-divider" />
            <div className="ae-kv">
              <span className="ae-k">{liveText('rail.pendingManual', 'Manual pending')}</span>
              <span className={cn('ae-v', (latest?.pendingManual ?? 0) > 0 && 'ae-warn')}>
                {latest?.pendingManual ?? 0} {liveText('rail.manualPending', 'manual_pending')}
              </span>
            </div>
            <div className="ae-kv">
              <span className="ae-k">{liveText('rail.receipts', 'Receipt reconciliation')}</span>
              <span className={cn('ae-v', (latest?.receiptUnknown ?? 0) > 0 ? 'ae-warn' : 'ae-ok')}>
                receipt_unknown {latest?.receiptUnknown ?? 0} · {liveText('rail.recovered', 'recovered')}{' '}
                {latest?.recovered ?? 0}
              </span>
            </div>
            <div className="ae-kv">
              <span className="ae-k">{liveText('rail.issues', 'New issues')}</span>
              <span className="ae-v">
                {latest && latest.issues.length > 0
                  ? latest.issues.map((issue, index) => (
                      <span key={issue.number}>
                        {index > 0 ? ' · ' : ''}
                        <a
                          className="ae-issue-link"
                          href={issue.url}
                          target="_blank"
                          rel="noreferrer"
                        >
                          #{issue.number}
                        </a>
                      </span>
                    ))
                  : '—'}
              </span>
            </div>
          </div>

          <div className="ae-rail-card">
            <div className="ae-rail-head">
              <span>{liveText('rail.validation', 'Validate config (read-only checks)')}</span>
              {validation ? (
                <span
                  className={cn(
                    'ae-pill ae-pill--sm',
                    blockedCount > 0
                      ? 'ae-pill--danger'
                      : warningCount > 0
                        ? 'ae-pill--warning'
                        : 'ae-pill--success'
                  )}
                >
                  {blockedCount} {liveText('rail.blocked', 'blocked')} · {warningCount}{' '}
                  {liveText('rail.hints', 'hints')}
                </span>
              ) : (
                <span className="ae-pill ae-pill--neutral ae-pill--sm">
                  {liveText('rail.notChecked', 'Not checked')}
                </span>
              )}
            </div>
            {validation ? (
              validation.checks.map((check) => (
                <div className="ae-verify-item" key={check.id}>
                  <span
                    className={cn(
                      'ae-mark',
                      check.status === 'ok'
                        ? 'ae-ok'
                        : check.status === 'warn'
                          ? 'ae-warn'
                          : 'ae-bad'
                    )}
                  >
                    {check.status === 'ok' ? '✓' : check.status === 'warn' ? '!' : '✕'}
                  </span>
                  <span>
                    {check.title}
                    {check.detail ? <span className="ae-sub">{check.detail}</span> : null}
                  </span>
                </div>
              ))
            ) : (
              <div className="ae-note">
                {liveText(
                  'rail.validationNote',
                  'Run read-only validation to check session roots, ledger baseline, reviewer, authorization, GitHub permissions and labels.'
                )}
              </div>
            )}
          </div>
        </aside>
      </div>

      {modal === 'reset' ? (
        <Modal title={liveText('modal.resetTitle', 'Reset live settings to defaults?')} onClose={() => setModal(null)}>
          <div className="ae-modal-body">
            {liveText(
              'modal.resetBody',
              'Known live fields return to their first-use defaults and publishing authorization is cleared. This never grants or extends authorization. Other host configuration and unknown fields are preserved.'
            )}
          </div>
          <div className="ae-modal-actions">
            <button type="button" className="ae-btn-sm" onClick={() => setModal(null)}>
              {liveText('modal.cancel', 'Cancel')}
            </button>
            <button
              type="button"
              className="ae-btn-sm ae-btn-sm--primary"
              onClick={() => void onConfirmReset()}
            >
              {liveText('modal.resetConfirm', 'Reset defaults')}
            </button>
          </div>
        </Modal>
      ) : null}

      {modal === 'renew' ? (
        <Modal title={liveText('modal.renewTitle', 'Renew publishing authorization?')} onClose={() => setModal(null)}>
          <div className="ae-modal-body">
            {liveText(
              'modal.renewBody',
              'This explicitly extends issue-filing authorization by 90 days. Opening the page, saving unrelated fields or resetting defaults never does this.'
            )}
          </div>
          <div className="ae-modal-actions">
            <button type="button" className="ae-btn-sm" onClick={() => setModal(null)}>
              {liveText('modal.cancel', 'Cancel')}
            </button>
            <button
              type="button"
              className="ae-btn-sm ae-btn-sm--amber"
              onClick={() => void onConfirmRenew()}
            >
              {liveText('modal.renewConfirm', 'Renew 90 days')}
            </button>
          </div>
        </Modal>
      ) : null}

      {modal === 'run' ? (
        <Modal title={liveText('modal.runTitle', 'Run discovery now')} onClose={() => setModal(null)}>
          <div className="ae-modal-body">
            <div className="ae-kv">
              <span className="ae-k">{liveText('modal.runTarget', 'Target repository')}</span>
              <span className="ae-v">{targetRepo || liveText('modal.runNoRepo', 'Not configured')}</span>
            </div>
            <p className="mt-2">
              {liveText(
                'modal.runDryBody',
                'Dry-run performs read-only discovery and never writes to GitHub.'
              )}
            </p>
            <p className="mt-1">
              {liveText(
                'modal.runExecuteBody',
                'Execute may create real GitHub issues in the target repository if authorization, switches, quota, reviewer and policy gates all pass.'
              )}
            </p>
            {auth.state !== 'active' ? (
              <p className="ae-calc ae-calc-amber mt-2">
                {liveText(
                  'modal.runBlocked',
                  'Publishing is not currently effective (paused, disabled or expired); execute will be refused.'
                )}
              </p>
            ) : null}
            <label className="mt-2 flex items-center gap-2 text-[11.5px]">
              <input
                type="checkbox"
                checked={runConfirm}
                onChange={(event) => setRunConfirm(event.target.checked)}
              />
              {liveText(
                'modal.runConfirm',
                `I understand execute may create a real GitHub issue in ${targetRepo || 'the target repository'}.`
              )}
            </label>
          </div>
          <div className="ae-modal-actions">
            <button type="button" className="ae-btn-sm" onClick={() => setModal(null)}>
              {liveText('modal.cancel', 'Cancel')}
            </button>
            <button
              type="button"
              className="ae-btn-sm"
              disabled={pending.has('run')}
              onClick={() => void onRun('dry-run')}
            >
              {liveText('modal.runDry', 'Run dry-run (read-only)')}
            </button>
            <button
              type="button"
              className="ae-btn-sm ae-btn-sm--amber"
              disabled={pending.has('run') || !runConfirm}
              onClick={() => void onRun('execute')}
            >
              {liveText('modal.runExecute', 'Execute — may create real Issue')}
            </button>
          </div>
        </Modal>
      ) : null}

      {modal === 'plan' ? (
        <Modal title={liveText('modal.planTitle', 'Verification plan')} onClose={() => setModal(null)}>
          <div className="ae-modal-body">
            {liveText(
              'modal.planBody',
              'Describe the concrete verification steps; this plan is submitted with the issue draft for independent review.'
            )}
          </div>
          <textarea
            aria-label={liveText('modal.planTitle', 'Verification plan')}
            className="ae-modal-textarea"
            value={planText}
            onChange={(event) => setPlanText(event.target.value)}
          />
          <div className="ae-modal-actions">
            <button type="button" className="ae-btn-sm" onClick={() => setModal(null)}>
              {liveText('modal.cancel', 'Cancel')}
            </button>
            <button type="button" className="ae-btn-sm ae-btn-sm--primary" onClick={savePlan}>
              {liveText('modal.save', 'Save plan')}
            </button>
          </div>
        </Modal>
      ) : null}

      {modal === 'roots' ? (
        <Modal title={liveText('modal.rootsTitle', 'Session discovery roots')} onClose={() => setModal(null)}>
          <div className="ae-modal-body">
            {liveText(
              'modal.rootsBody',
              'One directory per line; leave empty to use that agent’s default discovery.'
            )}
          </div>
          <div className="ae-modal-field">
            <span>{liveText('modal.rootsScope', 'Session scope')}</span>
            <FieldSelect
              label={liveText('modal.rootsScope', 'Session scope')}
              value={draft.sources.sessionScope}
              onChange={(value) =>
                mutate((next) => {
                  next.sources.sessionScope = value as 'repository' | 'ledger'
                })
              }
              options={[
                { id: 'repository', label: 'Repository-scoped sessions' },
                { id: 'ledger', label: 'Ledger-linked sessions' }
              ]}
            />
          </div>
          <label className="flex items-center gap-2 text-[11.5px] text-[color:var(--ae-fg-soft)]">
            <input
              type="checkbox"
              checked={draft.sources.discoverSessions}
              onChange={() =>
                mutate((next) => {
                  next.sources.discoverSessions = !next.sources.discoverSessions
                })
              }
            />
            {liveText('modal.discoverSessions', 'Discover sessions from default roots')}
          </label>
          {Object.keys(rootsText).map((agent) => (
            <label className="ae-modal-field" key={agent}>
              <span>{agent}</span>
              <textarea
                aria-label={agent}
                className="ae-modal-textarea"
                style={{ minHeight: 54 }}
                value={rootsText[agent] ?? ''}
                onChange={(event) =>
                  setRootsText((previous) => ({ ...previous, [agent]: event.target.value }))
                }
              />
            </label>
          ))}
          <div className="ae-modal-actions">
            <button type="button" className="ae-btn-sm" onClick={() => setModal(null)}>
              {liveText('modal.cancel', 'Cancel')}
            </button>
            <button type="button" className="ae-btn-sm ae-btn-sm--primary" onClick={saveRoots}>
              {liveText('modal.saveRoots', 'Save roots')}
            </button>
          </div>
        </Modal>
      ) : null}
    </div>
  )
}

import type React from 'react'
import { useId, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Button } from '../ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible'
import { Input } from '../ui/input'
import { Label } from '../ui/label'
import { Textarea } from '../ui/textarea'
import { cn } from '@/lib/utils'
import {
  createEmptySwarmLaunchTerms,
  normalizeSwarmLaunchTerms,
  planSwarmLaunchTermsSettingsPatch,
  serializeSwarmLaunchTerms,
  toPickerValue,
  validateSwarmLaunchTerms,
  withDeviceOffset,
  type SwarmLaunchTerms,
  type SwarmLaunchTermsField,
  type SwarmLaunchTermsIssue,
  type SwarmTermGrant
} from '../../../../shared/swarm-launch-terms'
import {
  getSwarmLaunchTermsAttemptsHelp,
  getSwarmLaunchTermsAttemptsLabel,
  getSwarmLaunchTermsBudgetAmountLabel,
  getSwarmLaunchTermsBudgetHelp,
  getSwarmLaunchTermsBudgetLabel,
  getSwarmLaunchTermsBudgetUnlimited,
  getSwarmLaunchTermsBudgetUsdCap,
  getSwarmLaunchTermsClearLegacy,
  getSwarmLaunchTermsControlPlaneNote,
  getSwarmLaunchTermsDeadlineHelp,
  getSwarmLaunchTermsDeadlineLabel,
  getSwarmLaunchTermsDescription,
  getSwarmLaunchTermsGrantAllow,
  getSwarmLaunchTermsGrantForbid,
  getSwarmLaunchTermsGrantUnset,
  getSwarmLaunchTermsGroupBudget,
  getSwarmLaunchTermsGroupPermissions,
  getSwarmLaunchTermsGroupRoots,
  getSwarmLaunchTermsLegacyNote,
  getSwarmLaunchTermsLegacyPersistedNote,
  getSwarmLaunchTermsPermissionsHelp,
  getSwarmLaunchTermsPlaceholder,
  getSwarmLaunchTermsPreviewEmpty,
  getSwarmLaunchTermsPreviewTitle,
  getSwarmLaunchTermsRootDevWorktree,
  getSwarmLaunchTermsRootEvidenceArchive,
  getSwarmLaunchTermsRootExtra,
  getSwarmLaunchTermsRootLedger,
  getSwarmLaunchTermsRootsHelp,
  getSwarmLaunchTermsSupplementLabel,
  getSwarmLaunchTermsTitle,
  getSwarmLaunchTermsUnsavedNote
} from './swarm-launch-terms-copy'
import { getSwarmLaunchTermIssueMessage } from './swarm-launch-terms-issue-copy'
import { getSwarmLaunchTermPermissionLabel } from './swarm-launch-terms-permission-copy'
import {
  CONTROL_CLASS,
  Field,
  GRANT_FIELDS,
  Group,
  Help,
  readGrant,
  type SwarmTermGrantField
} from './swarm-launch-terms-form-parts'

export type SwarmLaunchTermsSavePatch = ReturnType<typeof planSwarmLaunchTermsSettingsPatch>

type SwarmLaunchTermsSettingProps = {
  /** The legacy free text (`swarmLaunchTerms`), kept as a compatibility entry point. */
  value: string
  /** The structured value, if the profile has one; anything malformed reads as absent. */
  structured: unknown
  onSave: (patch: SwarmLaunchTermsSavePatch) => void
  /** Removes the older free-text record once its text lives in the structured value. */
  onClearLegacy?: () => void
}

/**
 * The structured launch-terms form.
 *
 * The form is a *generator*: it validates what the user answered and then renders the same kind
 * of plain sentence the brief always carried (`serializeSwarmLaunchTerms`). The Run/grant
 * protocol is untouched, so nothing here can be mistaken for server-side enforcement — the
 * description says so explicitly, because a form full of limits reads like a sandbox.
 *
 * Two sources exist side by side on purpose. `swarmLaunchTerms` (the older free text) is not
 * parsed into fields: guessing a budget from a sentence would be an authorization the user never
 * confirmed. It is carried into the supplement verbatim instead, and the structured value takes
 * precedence from the first save.
 */
export function SwarmLaunchTermsSetting({
  value,
  structured,
  onSave,
  onClearLegacy
}: SwarmLaunchTermsSettingProps): React.JSX.Element {
  const persisted = normalizeSwarmLaunchTerms(structured)
  const legacyText = value ?? ''
  const initial = (): SwarmLaunchTerms =>
    persisted ?? createEmptySwarmLaunchTerms(legacyText.trim())
  const [draft, setDraft] = useState<SwarmLaunchTerms>(initial)
  const [persistedSnapshot, setPersistedSnapshot] = useState<string>(() =>
    JSON.stringify({ structured, legacyText })
  )
  const [issues, setIssues] = useState<SwarmLaunchTermsIssue[]>([])
  // Why collapsed by default: the preview restates the whole form, so it reads as the answer once
  // the fields are filled in — not as another thing to scroll past on the way to them.
  const [previewOpen, setPreviewOpen] = useState(false)

  // Why a snapshot instead of a deep compare: the store hands back a new object on every write,
  // and re-seeding the fields mid-typing would throw away an unfinished edit.
  const snapshot = JSON.stringify({ structured, legacyText })
  if (snapshot !== persistedSnapshot) {
    setPersistedSnapshot(snapshot)
    setDraft(persisted ?? createEmptySwarmLaunchTerms(legacyText.trim()))
    setIssues([])
  }

  const commit = (next: SwarmLaunchTerms): void => {
    setDraft(next)
    const found = validateSwarmLaunchTerms(next)
    setIssues(found)
    if (found.length > 0) {
      return
    }
    onSave(planSwarmLaunchTermsSettingsPatch(next, { legacyText }))
  }

  const patch = (changes: Partial<SwarmLaunchTerms>): void => commit({ ...draft, ...changes })
  const issueFor = (field: SwarmLaunchTermsField): string[] =>
    issues.filter((issue) => issue.field === field).map(getSwarmLaunchTermIssueMessage)
  const preview = serializeSwarmLaunchTerms(draft)
  const devWorktreeId = useId()
  const evidenceArchiveId = useId()
  const ledgerId = useId()
  const extraRootsId = useId()
  const budgetModeId = useId()
  const budgetAmountId = useId()
  const deadlineId = useId()
  const attemptsId = useId()
  const mergeTargetId = useId()
  const supplementId = useId()

  // Why explicit setters instead of a keyed loop: a computed key over a union of field names
  // widens the object type, and a cast would let a typo rename a permission field silently.
  const setRoot = (key: 'devWorktree' | 'evidenceArchive' | 'ledger', next: string): void => {
    patch({
      writableRoots:
        key === 'devWorktree'
          ? { ...draft.writableRoots, devWorktree: next }
          : key === 'evidenceArchive'
            ? { ...draft.writableRoots, evidenceArchive: next }
            : { ...draft.writableRoots, ledger: next }
    })
  }
  const setGrant = (key: SwarmTermGrantField, grant: SwarmTermGrant): void => {
    const permissions = { ...draft.permissions }
    switch (key) {
      case 'deliver':
        permissions.deliver = grant
        break
      case 'openPullRequest':
        permissions.openPullRequest = grant
        break
      case 'merge':
        permissions.merge = grant
        break
      case 'publishControlPlane':
        permissions.publishControlPlane = grant
        break
      case 'switchControlPlanePointer':
        permissions.switchControlPlanePointer = grant
        break
      case 'restartService':
        permissions.restartService = grant
        break
      case 'startIsolatedDevRuntime':
        permissions.startIsolatedDevRuntime = grant
        break
      case 'productionRuntimeContrast':
        permissions.productionRuntimeContrast = grant
        break
    }
    patch({ permissions })
  }

  return (
    <div className="space-y-4 py-3">
      <div className="space-y-1">
        <Label htmlFor={supplementId}>{getSwarmLaunchTermsTitle()}</Label>
        <p className="select-text text-xs text-muted-foreground">
          {getSwarmLaunchTermsDescription()}
        </p>
      </div>

      <Group title={getSwarmLaunchTermsGroupBudget()}>
        <Field label={getSwarmLaunchTermsBudgetLabel()} htmlFor={budgetModeId}>
          <div className="flex items-center gap-2">
            <select
              id={budgetModeId}
              className={CONTROL_CLASS}
              value={draft.budget.mode}
              onChange={(event) => {
                const mode = event.target.value
                patch({
                  budget:
                    mode === 'unlimited'
                      ? { mode: 'unlimited' }
                      : mode === 'usd'
                        ? { mode: 'usd', usd: draft.budget.mode === 'usd' ? draft.budget.usd : 0 }
                        : { mode: 'unset' }
                })
              }}
            >
              <option value="unset">{getSwarmLaunchTermsGrantUnset()}</option>
              <option value="unlimited">{getSwarmLaunchTermsBudgetUnlimited()}</option>
              <option value="usd">{getSwarmLaunchTermsBudgetUsdCap()}</option>
            </select>
            {draft.budget.mode === 'usd' ? (
              <Input
                id={budgetAmountId}
                aria-label={getSwarmLaunchTermsBudgetAmountLabel()}
                className="w-28 tabular-nums"
                inputMode="decimal"
                value={Number.isFinite(draft.budget.usd) ? String(draft.budget.usd) : ''}
                onChange={(event) => {
                  const parsed = event.target.value.trim()
                  const usd = parsed === '' ? 0 : Number(parsed)
                  patch({ budget: { mode: 'usd', usd } })
                }}
              />
            ) : null}
          </div>
        </Field>
        <Help text={getSwarmLaunchTermsBudgetHelp()} issues={issueFor('budget')} />

        <Field label={getSwarmLaunchTermsDeadlineLabel()} htmlFor={deadlineId}>
          <input
            id={deadlineId}
            type="datetime-local"
            className={CONTROL_CLASS}
            value={toPickerValue(draft.deadline)}
            onChange={(event) =>
              patch({ deadline: withDeviceOffset(event.target.value, draft.deadline) })
            }
          />
        </Field>
        <Help text={getSwarmLaunchTermsDeadlineHelp()} issues={issueFor('deadline')} />

        <Field label={getSwarmLaunchTermsAttemptsLabel()} htmlFor={attemptsId}>
          <Input
            id={attemptsId}
            aria-label={getSwarmLaunchTermsAttemptsLabel()}
            type="number"
            min={1}
            step={1}
            className="number-input-clean w-24 tabular-nums"
            value={draft.attemptsPerTask === null ? '' : String(draft.attemptsPerTask)}
            onChange={(event) => {
              const raw = event.target.value.trim()
              patch({ attemptsPerTask: raw === '' ? null : Number(raw) })
            }}
          />
        </Field>
        <Help text={getSwarmLaunchTermsAttemptsHelp()} issues={issueFor('attemptsPerTask')} />
      </Group>

      <Group title={getSwarmLaunchTermsGroupRoots()}>
        <Field label={getSwarmLaunchTermsRootDevWorktree()} htmlFor={devWorktreeId}>
          <Input
            id={devWorktreeId}
            aria-label={getSwarmLaunchTermsRootDevWorktree()}
            className="w-72 font-mono text-xs"
            spellCheck={false}
            value={draft.writableRoots.devWorktree}
            onChange={(event) => setRoot('devWorktree', event.target.value)}
          />
        </Field>
        <Field label={getSwarmLaunchTermsRootEvidenceArchive()} htmlFor={evidenceArchiveId}>
          <Input
            id={evidenceArchiveId}
            aria-label={getSwarmLaunchTermsRootEvidenceArchive()}
            className="w-72 font-mono text-xs"
            spellCheck={false}
            value={draft.writableRoots.evidenceArchive}
            onChange={(event) => setRoot('evidenceArchive', event.target.value)}
          />
        </Field>
        <Field label={getSwarmLaunchTermsRootLedger()} htmlFor={ledgerId}>
          <Input
            id={ledgerId}
            aria-label={getSwarmLaunchTermsRootLedger()}
            className="w-72 font-mono text-xs"
            spellCheck={false}
            value={draft.writableRoots.ledger}
            onChange={(event) => setRoot('ledger', event.target.value)}
          />
        </Field>
        <Field label={getSwarmLaunchTermsRootExtra()} htmlFor={extraRootsId}>
          <Textarea
            id={extraRootsId}
            aria-label={getSwarmLaunchTermsRootExtra()}
            className="w-72 font-mono"
            rows={2}
            spellCheck={false}
            value={draft.writableRoots.extra.join('\n')}
            onChange={(event) =>
              patch({
                writableRoots: {
                  ...draft.writableRoots,
                  extra: event.target.value.split('\n')
                }
              })
            }
          />
        </Field>
        <Help text={getSwarmLaunchTermsRootsHelp()} issues={issueFor('writableRoots')} />
      </Group>

      <Group title={getSwarmLaunchTermsGroupPermissions()}>
        {GRANT_FIELDS.map((key) => (
          <Field key={key} label={getSwarmLaunchTermPermissionLabel(key)} htmlFor={`${key}-grant`}>
            <select
              id={`${key}-grant`}
              aria-label={getSwarmLaunchTermPermissionLabel(key)}
              className={CONTROL_CLASS}
              value={draft.permissions[key]}
              onChange={(event) => setGrant(key, readGrant(event.target.value))}
            >
              <option value="unset">{getSwarmLaunchTermsGrantUnset()}</option>
              <option value="forbid">{getSwarmLaunchTermsGrantForbid()}</option>
              <option value="allow">{getSwarmLaunchTermsGrantAllow()}</option>
            </select>
          </Field>
        ))}
        {draft.permissions.merge === 'allow' ? (
          <Field
            label={getSwarmLaunchTermPermissionLabel('mergeTargetBranch')}
            htmlFor={mergeTargetId}
          >
            <Input
              id={mergeTargetId}
              aria-label={getSwarmLaunchTermPermissionLabel('mergeTargetBranch')}
              className="w-56 font-mono text-xs"
              spellCheck={false}
              value={draft.permissions.mergeTargetBranch}
              onChange={(event) =>
                patch({
                  permissions: { ...draft.permissions, mergeTargetBranch: event.target.value }
                })
              }
            />
          </Field>
        ) : null}
        <Help text={getSwarmLaunchTermsPermissionsHelp()} issues={issueFor('mergeTargetBranch')} />
        <p className="text-xs leading-relaxed text-muted-foreground/80">
          {getSwarmLaunchTermsControlPlaneNote()}
        </p>
      </Group>

      <div className="space-y-1">
        <Label htmlFor={supplementId}>{getSwarmLaunchTermsSupplementLabel()}</Label>
        <Textarea
          id={supplementId}
          aria-label={getSwarmLaunchTermsSupplementLabel()}
          className="text-xs"
          rows={4}
          spellCheck={false}
          placeholder={getSwarmLaunchTermsPlaceholder()}
          value={draft.supplement}
          onChange={(event) => setDraft({ ...draft, supplement: event.target.value })}
          onBlur={() => commit(draft)}
        />
        <Help text="" issues={issueFor('supplement')} />
        {legacyText.trim() ? (
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs text-muted-foreground/80">
              {persisted
                ? getSwarmLaunchTermsLegacyPersistedNote()
                : getSwarmLaunchTermsLegacyNote()}
            </p>
            {persisted && onClearLegacy ? (
              <Button variant="outline" size="sm" onClick={onClearLegacy}>
                {getSwarmLaunchTermsClearLegacy()}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      {issues.length > 0 ? (
        <p className="text-xs text-destructive">{getSwarmLaunchTermsUnsavedNote()}</p>
      ) : null}
      <Collapsible open={previewOpen} onOpenChange={setPreviewOpen}>
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" size="xs">
            {getSwarmLaunchTermsPreviewTitle()}
            <ChevronDown
              className={cn('size-3.5 transition-transform', previewOpen && 'rotate-180')}
            />
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          {preview ? (
            <pre
              data-swarm-launch-terms-preview=""
              className="mt-1 max-h-48 overflow-auto scrollbar-sleek whitespace-pre-wrap rounded-md border border-border/60 bg-muted/30 p-2 text-[11.5px] leading-relaxed"
            >
              {preview}
            </pre>
          ) : (
            <p className="mt-1 text-xs text-muted-foreground">
              {getSwarmLaunchTermsPreviewEmpty()}
            </p>
          )}
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

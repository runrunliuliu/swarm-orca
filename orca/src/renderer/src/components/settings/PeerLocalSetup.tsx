import { useState } from 'react'
import type {
  PeerLocalSetupInput,
  PeerLocalSetupOptions
} from '../../../../shared/peer-local-setup'
import { useAppStore } from '@/store'
import { translate } from '@/i18n/i18n'
import { Button } from '../ui/button'
import { Input } from '../ui/input'

export function PeerLocalSetup({
  onSaved,
  creatingTask = false
}: {
  onSaved: (repoId: string) => void
  creatingTask?: boolean
}): React.JSX.Element | null {
  const remote = useAppStore((state) => state.settings?.activeRuntimeEnvironmentId)
  if (remote || !window.api?.settings?.peerLocalOptions) return null
  return <LocalForm onSaved={onSaved} creatingTask={creatingTask} />
}

function LocalForm({
  onSaved,
  creatingTask
}: {
  onSaved: (repoId: string) => void
  creatingTask: boolean
}): React.JSX.Element {
  const [options, setOptions] = useState<PeerLocalSetupOptions | null>(null)
  const [form, setForm] = useState<PeerLocalSetupInput | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function open() {
    setBusy(true)
    setError('')
    try {
      const result = await window.api.settings.peerLocalOptions()
      const repoId = creatingTask ? (result.repos[0]?.id ?? '') : ''
      const sha = repoId ? await window.api.settings.peerLocalHead(repoId) : null
      setOptions(result)
      setForm({
        revision: result.revision,
        archiveRoot: result.archiveRoot,
        model: result.model,
        peers: result.peers,
        minutes: result.minutes,
        submissions: result.submissions,
        repoId,
        scaffoldSha: sha ?? ''
      })
    } catch (cause) {
      setError(String(cause))
    } finally {
      setBusy(false)
    }
  }
  async function selectRepo(repoId: string) {
    setBusy(true)
    setError('')
    setForm((old) => old && { ...old, repoId, scaffoldSha: '' })
    try {
      const sha = repoId ? await window.api.settings.peerLocalHead(repoId) : null
      setForm((old) => old && { ...old, scaffoldSha: sha ?? '' })
    } catch (cause) {
      setError(String(cause))
    } finally {
      setBusy(false)
    }
  }
  async function save() {
    if (!form) return
    setBusy(true)
    setError('')
    try {
      if (await window.api.settings.peerLocalSave(form)) {
        setForm(null)
        onSaved(form.repoId)
      }
    } catch (cause) {
      setError(String(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-2 text-xs">
      {options && form ? (
        <fieldset className="space-y-2" disabled={busy}>
          <label className="block">
            {translate('peerLocalSetup.archive', 'Archive directory')}
            <Input
              value={form.archiveRoot}
              onChange={(e) => setForm({ ...form, archiveRoot: e.target.value })}
            />
          </label>
          <label className="block">
            {translate('peerLocalSetup.model', 'Worker model')}
            <select
              className="block w-full rounded-md border border-border bg-background"
              value={form.model}
              onChange={(e) => setForm({ ...form, model: e.target.value })}
            >
              {options.models.map((model) => (
                <option key={model}>{model}</option>
              ))}
            </select>
          </label>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                ['peers', translate('peerLocalSetup.peers', 'Max peers'), 32],
                ['minutes', translate('peerLocalSetup.minutes', 'Max minutes'), 10080],
                ['submissions', translate('peerLocalSetup.submissions', 'Max submissions'), 100000]
              ] as const
            ).map(([key, label, max]) => (
              <label key={key}>
                {label}
                <Input
                  type="number"
                  min={1}
                  max={max}
                  value={form[key] || ''}
                  onChange={(e) => setForm({ ...form, [key]: Number(e.target.value) })}
                />
              </label>
            ))}
          </div>
          <label className="block">
            {translate('peerLocalSetup.repo', 'Repository')}
            <select
              className="block w-full rounded-md border border-border bg-background"
              value={form.repoId}
              onChange={(e) => void selectRepo(e.target.value)}
            >
              <option value="">{translate('peerLocalSetup.later', 'Choose when creating a task')}</option>
              {options.repos.map((repo) => (
                <option value={repo.id} key={repo.id}>
                  {repo.name}
                </option>
              ))}
            </select>
          </label>
          {form.repoId && (
            <label className="block">
              {translate('peerLocalSetup.commit', 'Approve starting commit')}
              <Input
                value={form.scaffoldSha}
                onChange={(e) => setForm({ ...form, scaffoldSha: e.target.value })}
              />
            </label>
          )}
          <Button
            type="button"
            size="sm"
            disabled={
              !form.model ||
              !form.archiveRoot ||
              (creatingTask && !form.repoId) ||
              (!!form.repoId && !/^[0-9a-f]{40}$/.test(form.scaffoldSha))
            }
            onClick={() => void save()}
          >
            {translate('peerLocalSetup.save', 'Review and save')}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setForm(null)}>
            {translate('peerLocalSetup.cancel', 'Cancel')}
          </Button>
        </fieldset>
      ) : (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => void open()}
        >
          {translate('peerLocalSetup.setup', 'Configure local Peer Swarm')}
        </Button>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

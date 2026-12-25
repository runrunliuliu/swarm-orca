import { useEffect, useState } from 'react'
import { LoaderCircle } from 'lucide-react'
import { toast } from 'sonner'
import type { GiteaAssignableUser, GiteaLabel } from '../../../../../shared/gitea-types'
import type { TaskPageComposerActionsModel } from '../../use-task-page-composer-actions'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { cn } from '@/lib/utils'

export function TaskPageGiteaCreateIssueDialog({
  model
}: {
  model: TaskPageComposerActionsModel
}): React.JSX.Element {
  const { giteaCreateOpen, setGiteaCreateOpen, selectedRepos, setGiteaRefreshNonce } = model
  const [targetRepoId, setTargetRepoId] = useState('')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [labels, setLabels] = useState<GiteaLabel[]>([])
  const [assignees, setAssignees] = useState<GiteaAssignableUser[]>([])
  const [selectedLabelIds, setSelectedLabelIds] = useState<number[]>([])
  const [selectedAssignees, setSelectedAssignees] = useState<string[]>([])
  const [submitting, setSubmitting] = useState(false)

  const targetRepo =
    selectedRepos.find((r) => r.id === targetRepoId) ?? selectedRepos[0] ?? null

  useEffect(() => {
    if (!giteaCreateOpen) {
      return
    }
    setTitle('')
    setBody('')
    setSelectedLabelIds([])
    setSelectedAssignees([])
    setTargetRepoId(selectedRepos[0]?.id ?? '')
  }, [giteaCreateOpen, selectedRepos])

  useEffect(() => {
    if (!giteaCreateOpen || !targetRepo) {
      return
    }
    let cancelled = false
    void Promise.all([
      window.api.gitea.listLabels({ repoPath: targetRepo.path, repoId: targetRepo.id }),
      window.api.gitea.listAssignableUsers({ repoPath: targetRepo.path, repoId: targetRepo.id })
    ]).then(([nextLabels, nextAssignees]) => {
      if (!cancelled) {
        setLabels(nextLabels)
        setAssignees(nextAssignees)
      }
    })
    return () => {
      cancelled = true
    }
  }, [giteaCreateOpen, targetRepo])

  const handleSubmit = async (): Promise<void> => {
    if (!targetRepo || !title.trim()) {
      return
    }
    setSubmitting(true)
    try {
      const result = await window.api.gitea.createIssue({
        repoPath: targetRepo.path,
        repoId: targetRepo.id,
        title: title.trim(),
        body: body.trim() || undefined,
        labels: selectedLabelIds.length > 0 ? selectedLabelIds : undefined,
        assignees: selectedAssignees.length > 0 ? selectedAssignees : undefined
      })
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      toast.success(`Created issue #${result.issue.number}`)
      setGiteaCreateOpen(false)
      setGiteaRefreshNonce((n) => n + 1)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={giteaCreateOpen} onOpenChange={(open) => !submitting && setGiteaCreateOpen(open)}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>New Gitea / Forgejo Issue</DialogTitle>
          <DialogDescription>
            Create an issue in {targetRepo?.displayName ?? 'the selected repository'}.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {selectedRepos.length > 1 ? (
            <div className="space-y-1">
              <Label className="text-xs">Repository</Label>
              <select
                value={targetRepo?.id ?? ''}
                onChange={(e) => setTargetRepoId(e.target.value)}
                className="h-8 w-full rounded-md border border-border bg-background px-2 text-xs"
              >
                {selectedRepos.map((repo) => (
                  <option key={repo.id} value={repo.id}>
                    {repo.displayName}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          <div className="space-y-1">
            <Label className="text-xs">Title</Label>
            <Input
              autoFocus
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Issue title"
              disabled={submitting}
            />
          </div>
          <div className="space-y-1">
            <Label className="text-xs">Description</Label>
            <Textarea
              rows={4}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Describe the issue..."
              disabled={submitting}
            />
          </div>
          {labels.length > 0 ? (
            <div className="space-y-1">
              <Label className="text-xs">Labels</Label>
              <div className="flex flex-wrap gap-1.5">
                {labels.map((label) => {
                  const selected = selectedLabelIds.includes(label.id)
                  return (
                    <button
                      key={label.id}
                      type="button"
                      onClick={() =>
                        setSelectedLabelIds((prev) =>
                          selected ? prev.filter((id) => id !== label.id) : [...prev, label.id]
                        )
                      }
                      className={cn(
                        'rounded border px-2 py-0.5 text-xs transition',
                        selected
                          ? 'border-foreground bg-foreground text-background'
                          : 'border-border bg-muted/50 text-foreground'
                      )}
                    >
                      {label.name}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
          {assignees.length > 0 ? (
            <div className="space-y-1">
              <Label className="text-xs">Assignees</Label>
              <div className="flex flex-wrap gap-1.5">
                {assignees.map((user) => {
                  const selected = selectedAssignees.includes(user.login)
                  return (
                    <button
                      key={user.login}
                      type="button"
                      onClick={() =>
                        setSelectedAssignees((prev) =>
                          selected
                            ? prev.filter((login) => login !== user.login)
                            : [...prev, user.login]
                        )
                      }
                      className={cn(
                        'rounded border px-2 py-0.5 text-xs transition',
                        selected
                          ? 'border-foreground bg-foreground text-background'
                          : 'border-border bg-muted/50 text-foreground'
                      )}
                    >
                      @{user.login}
                    </button>
                  )
                })}
              </div>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="ghost" disabled={submitting} onClick={() => setGiteaCreateOpen(false)}>
            Cancel
          </Button>
          <Button disabled={submitting || !title.trim() || !targetRepo} onClick={() => void handleSubmit()}>
            {submitting ? <LoaderCircle className="size-4 animate-spin mr-1" /> : null}
            Create issue
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

import { useCallback, useEffect, useState } from 'react'
import { ArrowRight, ExternalLink, LoaderCircle } from 'lucide-react'
import { toast } from 'sonner'
import type { GiteaIssueDetail } from '../../../../../shared/gitea-types'
import type { TaskPageComposerActionsModel } from '../../use-task-page-composer-actions'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { translate } from '@/i18n/i18n'

export function TaskPageGiteaIssueDialog({
  model
}: {
  model: TaskPageComposerActionsModel
}): React.JSX.Element {
  const {
    pageData,
    giteaDialogItem,
    setGiteaDialogItem,
    closeTaskDetailPage,
    repoMap,
    handleUseGiteaItem,
    setGiteaRefreshNonce
  } = model
  const repo = giteaDialogItem?.repoId ? repoMap.get(giteaDialogItem.repoId) : undefined
  const [detail, setDetail] = useState<GiteaIssueDetail | null>(null)
  const [loading, setLoading] = useState(false)
  const [editing, setEditing] = useState(false)
  const [titleDraft, setTitleDraft] = useState('')
  const [bodyDraft, setBodyDraft] = useState('')
  const [commentBody, setCommentBody] = useState('')
  const [submitting, setSubmitting] = useState(false)

  const loadDetail = useCallback(async () => {
    if (!giteaDialogItem || !repo) {
      setDetail(null)
      return
    }
    setLoading(true)
    try {
      const next = await window.api.gitea.issueDetails({
        repoPath: repo.path,
        repoId: repo.id,
        issueNumber: giteaDialogItem.number
      })
      setDetail(next)
      if (next) {
        setTitleDraft(next.title)
        setBodyDraft(next.body)
      }
    } finally {
      setLoading(false)
    }
  }, [giteaDialogItem, repo])

  useEffect(() => {
    setEditing(false)
    setCommentBody('')
    void loadDetail()
  }, [loadDetail])

  const activeIssue = detail ?? giteaDialogItem

  const handleSaveEdit = async (): Promise<void> => {
    if (!repo || !activeIssue || !titleDraft.trim()) {
      return
    }
    setSubmitting(true)
    try {
      const result = await window.api.gitea.updateIssue({
        repoPath: repo.path,
        repoId: repo.id,
        issueNumber: activeIssue.number,
        updates: { title: titleDraft.trim(), body: bodyDraft }
      })
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      setEditing(false)
      setGiteaRefreshNonce((n) => n + 1)
      await loadDetail()
    } finally {
      setSubmitting(false)
    }
  }

  const handleToggleState = async (): Promise<void> => {
    if (!repo || !activeIssue) {
      return
    }
    const nextState = activeIssue.state === 'open' ? 'closed' : 'open'
    setSubmitting(true)
    try {
      const result = await window.api.gitea.updateIssue({
        repoPath: repo.path,
        repoId: repo.id,
        issueNumber: activeIssue.number,
        updates: { state: nextState }
      })
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      setGiteaRefreshNonce((n) => n + 1)
      await loadDetail()
    } finally {
      setSubmitting(false)
    }
  }

  const handleAddComment = async (): Promise<void> => {
    if (!repo || !activeIssue || !commentBody.trim()) {
      return
    }
    setSubmitting(true)
    try {
      const result = await window.api.gitea.addIssueComment({
        repoPath: repo.path,
        repoId: repo.id,
        issueNumber: activeIssue.number,
        body: commentBody.trim()
      })
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      setCommentBody('')
      await loadDetail()
    } finally {
      setSubmitting(false)
    }
  }

  const handleCloseDialog = useCallback(() => {
    setGiteaDialogItem(null)
    if (pageData.openGiteaIssue) {
      closeTaskDetailPage()
    }
  }, [closeTaskDetailPage, pageData.openGiteaIssue, setGiteaDialogItem])

  return (
    <Dialog open={giteaDialogItem !== null} onOpenChange={(open) => !open && handleCloseDialog()}>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] flex flex-col">
        {activeIssue ? (
          <>
            <DialogHeader>
              <div className="flex items-center justify-between gap-2 pr-6">
                <DialogTitle className="truncate text-base">
                  #{activeIssue.number} {activeIssue.title}
                </DialogTitle>
                <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] uppercase text-muted-foreground">
                  {activeIssue.state}
                </span>
              </div>
              <DialogDescription className="flex flex-wrap items-center gap-2 text-xs">
                <span>@{activeIssue.author}</span>
                {activeIssue.assignees.length > 0 ? (
                  <span>· Assignees: {activeIssue.assignees.join(', ')}</span>
                ) : null}
                <button
                  type="button"
                  onClick={() => void window.api.shell.openUrl(activeIssue.url)}
                  className="inline-flex items-center gap-1 text-primary hover:underline"
                >
                  <ExternalLink className="size-3" />
                  {translate('auto.components.TaskPage.giteaOpenExternal', 'Open in Gitea / Forgejo')}
                </button>
              </DialogDescription>
            </DialogHeader>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                onClick={() => {
                  const target = giteaDialogItem
                  setGiteaDialogItem(null)
                  if (target) {
                    handleUseGiteaItem(target)
                  }
                }}
              >
                <ArrowRight className="size-3.5 mr-1" />
                {translate('auto.components.TaskPage.9497f2787c', 'Start workspace')}
              </Button>
              <Button size="sm" variant="outline" disabled={submitting} onClick={() => setEditing((v) => !v)}>
                {editing ? 'Cancel edit' : 'Edit'}
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={submitting}
                onClick={() => void handleToggleState()}
              >
                {activeIssue.state === 'open' ? 'Close issue' : 'Reopen issue'}
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto scrollbar-sleek space-y-4 pr-1">
              {loading && !detail ? (
                <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                  <LoaderCircle className="size-4 animate-spin" />
                  Loading issue details...
                </div>
              ) : editing ? (
                <div className="space-y-2">
                  <Input value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)} />
                  <Textarea
                    rows={5}
                    value={bodyDraft}
                    onChange={(e) => setBodyDraft(e.target.value)}
                  />
                  <Button size="sm" disabled={submitting} onClick={() => void handleSaveEdit()}>
                    Save changes
                  </Button>
                </div>
              ) : (
                <div className="rounded-md border border-border/50 bg-muted/30 p-3 text-sm whitespace-pre-wrap">
                  {detail?.body || 'No description provided.'}
                </div>
              )}

              <div className="space-y-2">
                <p className="text-xs font-medium text-muted-foreground">
                  Comments ({detail?.comments.length ?? 0})
                </p>
                {(detail?.comments ?? []).map((comment) => (
                  <div
                    key={comment.id}
                    className="rounded-md border border-border/50 bg-background p-2.5 text-xs space-y-1"
                  >
                    <div className="flex items-center justify-between text-muted-foreground">
                      <span className="font-medium text-foreground">@{comment.author}</span>
                      <span>
                        {comment.createdAt ? new Date(comment.createdAt).toLocaleString() : ''}
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap text-foreground">{comment.body}</p>
                  </div>
                ))}
                <div className="space-y-2 pt-1">
                  <Textarea
                    rows={2}
                    placeholder="Add a comment..."
                    value={commentBody}
                    onChange={(e) => setCommentBody(e.target.value)}
                    disabled={submitting}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={submitting || !commentBody.trim()}
                    onClick={() => void handleAddComment()}
                  >
                    Comment
                  </Button>
                </div>
              </div>
            </div>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

import { useEffect } from 'react'
import type { GiteaIssueItem } from '../../../shared/gitea-types'
import type { TaskPageGitLabLoadingModel } from './use-task-page-gitlab-loading'
import { TASK_SEARCH_DEBOUNCE_MS } from './task-page-source-context'

export function useTaskPageGiteaLoading(model: TaskPageGitLabLoadingModel) {
  const {
    selectedRepos,
    selectedReposKey,
    taskSource,
    giteaStateFilter,
    giteaSearchQuery,
    giteaRefreshNonce,
    setGiteaItems,
    setGiteaLoading,
    setGiteaError
  } = model

  useEffect(() => {
    if (taskSource !== 'gitea') {
      return
    }
    if (selectedRepos.length === 0) {
      setGiteaItems([])
      setGiteaLoading(false)
      setGiteaError(null)
      return
    }
    let stale = false
    const timer = window.setTimeout(() => {
      setGiteaLoading(true)
      setGiteaError(null)
      void Promise.allSettled(
        selectedRepos.map((repo) =>
          window.api.gitea
            .listIssues({
              repoPath: repo.path,
              repoId: repo.id,
              state: giteaStateFilter,
              query: giteaSearchQuery.trim() || undefined,
              limit: 50
            })
            .then((result) => ({
              repoId: repo.id,
              items: result.items,
              // Why: not_found means this repo isn't a Gitea remote in a mixed selection.
              error: result.error?.type === 'not_found' ? undefined : result.error
            }))
        )
      )
        .then((results) => {
          if (stale) {
            return
          }
          const merged: GiteaIssueItem[] = []
          const errors: string[] = []
          for (const entry of results) {
            if (entry.status !== 'fulfilled') {
              errors.push(
                entry.reason instanceof Error ? entry.reason.message : String(entry.reason)
              )
              continue
            }
            for (const item of entry.value.items) {
              merged.push({ ...item, repoId: entry.value.repoId })
            }
            if (entry.value.error) {
              errors.push(entry.value.error.message)
            }
          }
          merged.sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
          setGiteaItems(merged)
          if (errors.length > 0 && merged.length === 0) {
            setGiteaError(errors[0])
          }
        })
        .finally(() => {
          if (!stale) {
            setGiteaLoading(false)
          }
        })
    }, giteaSearchQuery.trim() ? TASK_SEARCH_DEBOUNCE_MS : 0)

    return () => {
      stale = true
      window.clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- selectedReposKey tracks selectedRepos identity
  }, [taskSource, giteaStateFilter, giteaSearchQuery, giteaRefreshNonce, selectedReposKey])

  return model
}

import { useCallback, useEffect } from 'react'
import { checksPanelAsyncResultKey } from '../checks-panel-async-result-key'
import { loadGitLabJobLogDetails } from '@/runtime/gitlab-job-trace-client'
import type { PRCheckDetail } from '../../../../../shared/github/check-types'
import type { PRInfo } from '../../../../../shared/github/pull-request-types'

import type { ChecksPanelContextState } from './use-checks-panel-context-state'
import type { ChecksPanelControllerState } from './use-checks-panel-controller-state'
import type { ChecksPanelComposerState } from './use-checks-panel-composer-state'

type ChecksPanelReviewDataInput = Pick<
  ChecksPanelContextState,
  'activeGiteaReview' | 'activeGitLabReview' | 'pr' | 'prCacheKey' | 'prNumber'
> &
  Pick<
    ChecksPanelControllerState,
    | 'branch'
    | 'fetchPRCheckDetails'
    | 'fetchPRComments'
    | 'gitLabProjectRefRef'
    | 'isPanelVisible'
    | 'repo'
    | 'setChecks'
    | 'setChecksLoading'
    | 'settings'
    | 'setComments'
    | 'setCommentsLoading'
  > &
  Pick<ChecksPanelComposerState, 'isCurrentAsyncResult'>

export function useChecksPanelReviewData(model: ChecksPanelReviewDataInput) {
  const {
    activeGiteaReview,
    activeGitLabReview,
    branch,
    fetchPRCheckDetails,
    fetchPRComments,
    gitLabProjectRefRef,
    isCurrentAsyncResult,
    isPanelVisible,
    pr,
    prCacheKey,
    prNumber,
    repo,
    setChecks,
    setChecksLoading,
    settings,
    setComments,
    setCommentsLoading
  } = model
  // Fetch comments once when PR changes (no polling — comments change infrequently).
  const fetchComments = useCallback(
    async ({
      force = false,
      prNumberOverride,
      prRepoOverride
    }: {
      force?: boolean
      prNumberOverride?: number | null
      prRepoOverride?: PRInfo['prRepo'] | null
    } = {}) => {
      const targetPRNumber = prNumberOverride ?? prNumber
      const targetPRRepo = prRepoOverride ?? pr?.prRepo
      if (!repo || !targetPRNumber) {
        return
      }
      setCommentsLoading(true)
      try {
        const requestKey = checksPanelAsyncResultKey(
          prCacheKey,
          branch,
          targetPRNumber,
          targetPRRepo,
          pr?.headSha
        )
        const result = await fetchPRComments(repo.path, targetPRNumber, {
          force,
          repoId: repo.id,
          prRepo: targetPRRepo
        })
        if (!isCurrentAsyncResult(requestKey)) {
          return
        }
        setComments(result)
      } catch (err) {
        if (
          !isCurrentAsyncResult(
            checksPanelAsyncResultKey(prCacheKey, branch, targetPRNumber, targetPRRepo, pr?.headSha)
          )
        ) {
          return
        }
        console.warn('Failed to fetch PR comments:', err)
        setComments([])
      } finally {
        if (
          isCurrentAsyncResult(
            checksPanelAsyncResultKey(prCacheKey, branch, targetPRNumber, targetPRRepo, pr?.headSha)
          )
        ) {
          setCommentsLoading(false)
        }
      }
    },
    [
      repo,
      prNumber,
      pr?.headSha,
      pr?.prRepo,
      prCacheKey,
      fetchPRComments,
      branch,
      isCurrentAsyncResult,
      setCommentsLoading,
      setComments
    ]
  )

  const handleLoadCheckDetails = useCallback(
    (check: PRCheckDetail) => {
      if (!repo) {
        return Promise.resolve(null)
      }
      if (check.gitlabJobId) {
        // Why: `settings` (not ownerSettings) is what fetched the job list, so the
        // job id and its trace always resolve against the same host.
        return loadGitLabJobLogDetails({
          repoPath: repo.path,
          repoId: repo.id,
          settings,
          check,
          projectRef: gitLabProjectRefRef.current
        })
      }
      if (check.giteaJobId) {
        return window.api.gitea.jobLogDetails({
          repoPath: repo.path,
          repoId: repo.id,
          jobId: check.giteaJobId,
          checkName: check.name,
          url: check.url
        })
      }
      return fetchPRCheckDetails(
        repo.path,
        {
          checkRunId: check.checkRunId,
          workflowRunId: check.workflowRunId,
          checkName: check.name,
          url: check.url,
          prRepo: pr?.prRepo ?? null
        },
        { repoId: repo.id }
      )
    },
    [fetchPRCheckDetails, pr?.prRepo, repo, settings, gitLabProjectRefRef]
  )

  // Why: read at call time — the ref is filled by an async MR fetch, so a value prop would be stale.
  const getGitLabProjectRef = useCallback(() => gitLabProjectRefRef.current, [gitLabProjectRefRef])

  useEffect(() => {
    if (activeGitLabReview) {
      return
    }
    if (activeGiteaReview) {
      if (!repo || !isPanelVisible) {
        setComments([])
        setChecks([])
        return
      }
      let cancelled = false
      setCommentsLoading(true)
      setChecksLoading(true)
      void Promise.all([
        window.api.gitea.prComments({
          repoPath: repo.path,
          repoId: repo.id,
          prNumber: activeGiteaReview.number
        }),
        window.api.gitea.prReviewComments({
          repoPath: repo.path,
          repoId: repo.id,
          prNumber: activeGiteaReview.number
        }),
        window.api.gitea.prChecks({
          repoPath: repo.path,
          repoId: repo.id,
          prNumber: activeGiteaReview.number,
          headSha: activeGiteaReview.headSha ?? null
        })
      ]).then(
        ([issueComments, reviewComments, giteaChecks]) => {
          if (!cancelled) {
            setComments([...issueComments, ...reviewComments])
            setChecks(giteaChecks)
            setCommentsLoading(false)
            setChecksLoading(false)
          }
        },
        () => {
          if (!cancelled) {
            setComments([])
            setChecks([])
            setCommentsLoading(false)
            setChecksLoading(false)
          }
        }
      )
      return () => {
        cancelled = true
      }
    }
    if (!repo || !prNumber || !isPanelVisible) {
      setComments([])
      return
    }
    let cancelled = false
    const requestKey = checksPanelAsyncResultKey(
      prCacheKey,
      branch,
      prNumber,
      pr?.prRepo,
      pr?.headSha
    )
    setCommentsLoading(true)
    void fetchPRComments(repo.path, prNumber, { repoId: repo.id, prRepo: pr?.prRepo }).then(
      (result) => {
        if (!cancelled && isCurrentAsyncResult(requestKey)) {
          setComments(result)
          setCommentsLoading(false)
        }
      },
      () => {
        if (!cancelled && isCurrentAsyncResult(requestKey)) {
          setComments([])
          setCommentsLoading(false)
        }
      }
    )
    return () => {
      cancelled = true
    }
  }, [
    activeGiteaReview,
    activeGitLabReview,
    repo,
    prNumber,
    pr?.headSha,
    pr?.prRepo,
    prCacheKey,
    branch,
    isPanelVisible,
    fetchPRComments,
    isCurrentAsyncResult,
    setChecks,
    setChecksLoading,
    setComments,
    setCommentsLoading
  ])

  useEffect(() => {
    if (activeGitLabReview || activeGiteaReview || !repo || !prNumber || !isPanelVisible) {
      return undefined
    }
    return window.api.gh.onWorkItemMutated((payload) => {
      const sameRepo =
        payload.repoId != null ? payload.repoId === repo.id : payload.repoPath === repo.path
      if (!sameRepo || payload.type !== 'pr' || payload.number !== prNumber) {
        return
      }
      void fetchComments({ force: true })
    })
  }, [activeGiteaReview, activeGitLabReview, fetchComments, isPanelVisible, prNumber, repo])
  return { fetchComments, handleLoadCheckDetails, getGitLabProjectRef }
}

export type ChecksPanelReviewDataState = ReturnType<typeof useChecksPanelReviewData>

import type { GiteaPRMergeMethod } from '../../../../shared/gitea-types'
import type { Repo } from '../../../../shared/repo-types'

export async function markGiteaHostedReviewReadyForReview(args: {
  repo: Repo
  prNumber: number
}): Promise<Awaited<ReturnType<typeof window.api.gitea.updatePR>>> {
  return window.api.gitea.updatePR({
    repoPath: args.repo.path,
    repoId: args.repo.id,
    prNumber: args.prNumber,
    updates: { readyForReview: true }
  })
}

export async function mergeGiteaHostedReview(args: {
  repo: Repo
  prNumber: number
  method?: GiteaPRMergeMethod
  deleteBranchAfterMerge?: boolean
}): Promise<Awaited<ReturnType<typeof window.api.gitea.mergePR>>> {
  return window.api.gitea.mergePR({
    repoPath: args.repo.path,
    repoId: args.repo.id,
    prNumber: args.prNumber,
    method: args.method,
    deleteBranchAfterMerge: args.deleteBranchAfterMerge
  })
}

export async function closeGiteaHostedReview(args: {
  repo: Repo
  prNumber: number
}): Promise<Awaited<ReturnType<typeof window.api.gitea.closePR>>> {
  return window.api.gitea.closePR({
    repoPath: args.repo.path,
    repoId: args.repo.id,
    prNumber: args.prNumber
  })
}

export async function reopenGiteaHostedReview(args: {
  repo: Repo
  prNumber: number
}): Promise<Awaited<ReturnType<typeof window.api.gitea.reopenPR>>> {
  return window.api.gitea.reopenPR({
    repoPath: args.repo.path,
    repoId: args.repo.id,
    prNumber: args.prNumber
  })
}

export async function updateGiteaHostedReviewTitle(args: {
  repo: Repo
  prNumber: number
  title: string
}): Promise<Awaited<ReturnType<typeof window.api.gitea.updatePR>>> {
  return window.api.gitea.updatePR({
    repoPath: args.repo.path,
    repoId: args.repo.id,
    prNumber: args.prNumber,
    updates: { title: args.title }
  })
}

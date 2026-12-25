import { z } from 'zod'

export const GiteaEmptyParams = z.object({}).strict()

export const GiteaRepoSelector = z
  .object({
    repo: z.string().min(1)
  })
  .strict()

export const GiteaIssuesListParams = z
  .object({
    repo: z.string().min(1),
    state: z.enum(['open', 'closed', 'all']).optional(),
    query: z.string().optional(),
    labels: z.string().optional(),
    page: z.number().int().positive().optional(),
    limit: z.number().int().positive().max(100).optional()
  })
  .strict()

export const GiteaIssueDetailsParams = z
  .object({
    repo: z.string().min(1),
    issueNumber: z.number().int().positive()
  })
  .strict()

export const GiteaCreateIssueParams = z
  .object({
    repo: z.string().min(1),
    title: z.string().min(1),
    body: z.string().optional(),
    labels: z.array(z.number().int().positive()).optional(),
    assignees: z.array(z.string().min(1)).optional()
  })
  .strict()

export const GiteaUpdateIssueParams = z
  .object({
    repo: z.string().min(1),
    issueNumber: z.number().int().positive(),
    updates: z
      .object({
        title: z.string().optional(),
        body: z.string().optional(),
        state: z.enum(['open', 'closed']).optional(),
        assignees: z.array(z.string()).optional(),
        labelIds: z.array(z.number().int().positive()).optional()
      })
      .strict()
  })
  .strict()

export const GiteaAddCommentParams = z
  .object({
    repo: z.string().min(1),
    number: z.number().int().positive(),
    body: z.string().min(1)
  })
  .strict()

export const GiteaPRSelectorParams = z
  .object({
    repo: z.string().min(1),
    prNumber: z.number().int().positive(),
    headSha: z.string().nullable().optional()
  })
  .strict()

export const GiteaUpdatePRParams = z
  .object({
    repo: z.string().min(1),
    prNumber: z.number().int().positive(),
    updates: z
      .object({
        title: z.string().optional(),
        body: z.string().optional(),
        base: z.string().optional(),
        state: z.enum(['open', 'closed']).optional(),
        readyForReview: z.boolean().optional()
      })
      .strict()
  })
  .strict()

export const GiteaMergePRParams = z
  .object({
    repo: z.string().min(1),
    prNumber: z.number().int().positive(),
    method: z.enum(['merge', 'squash', 'rebase']).optional(),
    deleteBranchAfterMerge: z.boolean().optional(),
    title: z.string().optional(),
    message: z.string().optional()
  })
  .strict()

export const GiteaAddInlineCommentParams = z
  .object({
    repo: z.string().min(1),
    prNumber: z.number().int().positive(),
    path: z.string().min(1),
    line: z.number().int().positive(),
    body: z.string().min(1),
    commitId: z.string().optional()
  })
  .strict()

export const GiteaResolveReviewParams = z
  .object({
    repo: z.string().min(1),
    prNumber: z.number().int().positive(),
    reviewId: z.number().int().positive(),
    resolved: z.boolean(),
    message: z.string().optional()
  })
  .strict()

export const GiteaJobLogParams = z
  .object({
    repo: z.string().min(1),
    jobId: z.number().int().positive(),
    checkName: z.string().optional(),
    url: z.string().nullable().optional()
  })
  .strict()

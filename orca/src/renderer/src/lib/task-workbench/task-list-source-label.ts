/** A source column for a workspace whose tracker is not on this page. The key
 *  is the only identity available, so the label is derived from it rather than
 *  invented. */

const PROVIDER_LABEL: Record<string, string> = {
  github: 'GitHub',
  gitlab: 'GitLab',
  bitbucket: 'Bitbucket',
  azure: 'Azure DevOps',
  gitea: 'Gitea'
}

const NUMBERED_PR_PROVIDERS = new Set(['bitbucket', 'azure', 'gitea'])

export function taskListSourceFromKey(key: string): string {
  const [provider, kind, number] = key.split(':')
  if (provider === 'linear') {
    return `Linear ${kind}`
  }
  if (provider === 'jira') {
    return `Jira ${kind}`
  }
  const label = PROVIDER_LABEL[provider] ?? provider
  const prPrefix = NUMBERED_PR_PROVIDERS.has(provider) ? 'PR ' : ''
  return `${label} ${prPrefix}${kind === 'mr' ? '!' : '#'}${number}`
}

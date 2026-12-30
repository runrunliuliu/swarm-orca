const KNOWN_NON_GITEA_HOSTS = new Set([
  'github.com',
  'gitlab.com',
  'bitbucket.org',
  'dev.azure.com',
  'ssh.dev.azure.com',
  'linear.app'
])

function isNonGiteaHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase()
  return (
    !normalized ||
    KNOWN_NON_GITEA_HOSTS.has(normalized) ||
    normalized.endsWith('.visualstudio.com')
  )
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function parseRepoPath(
  pathname: string
): { owner: string; repo: string; basePath: string } | null {
  const withoutSuffix = pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
  const parts = withoutSuffix
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length < 2) {
    return null
  }
  const owner = decodeSegment(parts.at(-2) ?? '')
  const repo = decodeSegment(parts.at(-1) ?? '')
  if (!owner || !repo) {
    return null
  }
  return {
    owner,
    repo,
    basePath: parts.slice(0, -2).join('/')
  }
}

export type GiteaRemoteWebTarget = {
  host: string
  owner: string
  repo: string
  webBaseUrl: string
}

/**
 * Parses a Git remote URL into a Gitea/Forgejo web target, excluding known
 * non-Gitea hosts (GitHub, GitLab, Bitbucket, Azure DevOps).
 */
export function parseGiteaRemoteWebTarget(remoteUrl: string): GiteaRemoteWebTarget | null {
  const trimmed = remoteUrl.trim()
  if (!trimmed) {
    return null
  }

  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const scpLike = trimmed.match(/^(?:[^@/:]+@)?([^:\s/]+):([^\s]+?)(?:\.git)?$/)
    if (!scpLike) {
      return null
    }
    const host = scpLike[1].toLowerCase()
    if (isNonGiteaHost(host)) {
      return null
    }
    const parsed = parseRepoPath(scpLike[2])
    if (!parsed) {
      return null
    }
    const webOrigin = `https://${host}`
    const webBaseUrl = parsed.basePath ? `${webOrigin}/${parsed.basePath}` : webOrigin
    return { host, owner: parsed.owner, repo: parsed.repo, webBaseUrl }
  }

  try {
    const url = new URL(trimmed)
    const protocol = url.protocol.toLowerCase()
    if (!['http:', 'https:', 'ssh:', 'git+ssh:'].includes(protocol)) {
      return null
    }
    const host = url.hostname.toLowerCase()
    if (isNonGiteaHost(host)) {
      return null
    }
    const parsed = parseRepoPath(url.pathname)
    if (!parsed) {
      return null
    }
    const webOrigin =
      protocol === 'http:' || protocol === 'https:'
        ? `${protocol}//${url.host}`
        : `https://${host}`
    const webBaseUrl = parsed.basePath ? `${webOrigin}/${parsed.basePath}` : webOrigin
    return { host, owner: parsed.owner, repo: parsed.repo, webBaseUrl }
  } catch {
    return null
  }
}

export function isGiteaRemoteUrl(remoteUrl: string | null | undefined): boolean {
  return typeof remoteUrl === 'string' && parseGiteaRemoteWebTarget(remoteUrl) !== null
}

export function buildGiteaIssueUrlFromRemote(
  remoteUrl: string | null | undefined,
  issueNumber: number
): string | null {
  if (!remoteUrl || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    return null
  }
  const target = parseGiteaRemoteWebTarget(remoteUrl)
  if (!target) {
    return null
  }
  return `${target.webBaseUrl.replace(/\/+$/, '')}/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repo)}/issues/${issueNumber}`
}

export type ParsedGiteaIssueUrl = {
  number: number
  url: string
  host: string
  hasBasePath: boolean
}

/**
 * Parses a Gitea/Forgejo issue URL of the form:
 *   http(s)://<host>[/<basePath>]/<owner>/<repo>/issues/<number>[/...]
 * Rejects pull request URLs and known non-Gitea hosts.
 */
export function parseGiteaIssueUrl(input: string): ParsedGiteaIssueUrl | null {
  const trimmed = input.trim()
  if (!trimmed) {
    return null
  }
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null
  }
  if (isNonGiteaHost(url.hostname)) {
    return null
  }
  // Reject GitLab `/-/issues/` URLs on self-hosted GitLab instances.
  if (url.pathname.includes('/-/')) {
    return null
  }
  const segments = url.pathname
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean)
  const issuesIdx = segments.findIndex((segment) => segment.toLowerCase() === 'issues')
  if (issuesIdx < 2 || issuesIdx + 1 >= segments.length) {
    return null
  }
  const rawNumber = segments[issuesIdx + 1]
  if (!/^\d+$/.test(rawNumber)) {
    return null
  }
  const parsed = Number.parseInt(rawNumber, 10)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return null
  }
  return {
    number: parsed,
    url: trimmed,
    host: url.hostname.toLowerCase(),
    hasBasePath: issuesIdx > 2
  }
}

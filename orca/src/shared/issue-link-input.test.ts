import { describe, expect, it } from 'vitest'

import { getIssueLinkProviderFromUrl, parseIssueLinkInput } from './issue-link-input'

describe('getIssueLinkProviderFromUrl', () => {
  it('detects GitHub issue URLs', () => {
    expect(getIssueLinkProviderFromUrl('https://github.com/o/r/issues/12')).toBe('github')
  })

  it('detects Gitea / Forgejo issue URLs on loopback, subpath, or when preferred', () => {
    expect(getIssueLinkProviderFromUrl('http://127.0.0.1:3000/owner/repo/issues/12')).toBe('gitea')
    expect(
      getIssueLinkProviderFromUrl('https://forgejo.example.com/subpath/owner/repo/issues/12')
    ).toBe('gitea')
    expect(
      getIssueLinkProviderFromUrl('https://forgejo.example.com/owner/repo/issues/12', {
        preferredProvider: 'gitea'
      })
    ).toBe('gitea')
    expect(getIssueLinkProviderFromUrl('http://127.0.0.1:3000/owner/repo/pulls/12')).toBeNull()
  })

  it('does not flip the provider for a GitHub pull URL', () => {
    expect(getIssueLinkProviderFromUrl('https://github.com/o/r/pull/12')).toBeNull()
  })

  it('detects Linear issue URLs with and without a slug', () => {
    expect(getIssueLinkProviderFromUrl('https://linear.app/acme/issue/STA-335')).toBe('linear')
    expect(getIssueLinkProviderFromUrl('https://linear.app/acme/issue/STA-335/some-slug')).toBe(
      'linear'
    )
  })

  it('ignores non-issue paths on the Linear host', () => {
    expect(getIssueLinkProviderFromUrl('https://linear.app/acme/team/ENG/all')).toBeNull()
  })

  it('rejects hosts that merely contain linear.app', () => {
    expect(getIssueLinkProviderFromUrl('https://linear.app.evil.com/acme/issue/STA-335')).toBeNull()
  })

  // Linear and Jira issue-key shapes are byte-identical, so a bare key must
  // never override the user's explicit provider choice.
  it('is not decisive for bare issue keys', () => {
    expect(getIssueLinkProviderFromUrl('STA-335')).toBeNull()
    expect(getIssueLinkProviderFromUrl('  STA-335  ')).toBeNull()
  })

  it('is not decisive for bare numbers', () => {
    expect(getIssueLinkProviderFromUrl('1234')).toBeNull()
    expect(getIssueLinkProviderFromUrl('#1234')).toBeNull()
  })

  it('returns null for empty input', () => {
    expect(getIssueLinkProviderFromUrl('')).toBeNull()
    expect(getIssueLinkProviderFromUrl('   ')).toBeNull()
  })
})

describe('parseIssueLinkInput', () => {
  describe('github provider', () => {
    it('accepts bare and hash-prefixed numbers', () => {
      expect(parseIssueLinkInput('12', 'github')).toEqual({ provider: 'github', number: 12 })
      expect(parseIssueLinkInput('#12', 'github')).toEqual({ provider: 'github', number: 12 })
    })

    it('accepts issue URLs', () => {
      expect(parseIssueLinkInput('https://github.com/o/r/issues/12', 'github')).toEqual({
        provider: 'github',
        number: 12
      })
    })

    it('rejects pull URLs', () => {
      expect(parseIssueLinkInput('https://github.com/o/r/pull/12', 'github')).toBeNull()
    })

    it('rejects non-positive numbers and junk', () => {
      expect(parseIssueLinkInput('0', 'github')).toBeNull()
      expect(parseIssueLinkInput('-1', 'github')).toBeNull()
      expect(parseIssueLinkInput('not an issue', 'github')).toBeNull()
      expect(parseIssueLinkInput('   ', 'github')).toBeNull()
    })

    it('rejects Linear identifiers', () => {
      expect(parseIssueLinkInput('STA-335', 'github')).toBeNull()
    })

    // Past the safe-integer range every digit string parses to the same float,
    // so an unbounded parse would link an arbitrary issue number.
    it('rejects numbers beyond the safe-integer range', () => {
      expect(parseIssueLinkInput('9'.repeat(400), 'github')).toBeNull()
    })
  })

  describe('gitea provider', () => {
    it('accepts bare and hash-prefixed numbers', () => {
      expect(parseIssueLinkInput('12', 'gitea')).toEqual({ provider: 'gitea', number: 12 })
      expect(parseIssueLinkInput('#12', 'gitea')).toEqual({ provider: 'gitea', number: 12 })
    })

    it('accepts Gitea / Forgejo issue URLs including subpaths', () => {
      expect(
        parseIssueLinkInput('http://127.0.0.1:3000/owner/repo/issues/12', 'gitea')
      ).toEqual({
        provider: 'gitea',
        number: 12,
        url: 'http://127.0.0.1:3000/owner/repo/issues/12'
      })
      expect(
        parseIssueLinkInput('https://forgejo.example.com/git/owner/repo/issues/42', 'gitea')
      ).toEqual({
        provider: 'gitea',
        number: 42,
        url: 'https://forgejo.example.com/git/owner/repo/issues/42'
      })
    })

    it('rejects pull URLs, GitHub/GitLab URLs, and invalid numbers', () => {
      expect(
        parseIssueLinkInput('http://127.0.0.1:3000/owner/repo/pulls/12', 'gitea')
      ).toBeNull()
      expect(parseIssueLinkInput('https://github.com/o/r/issues/12', 'gitea')).toBeNull()
      expect(parseIssueLinkInput('https://git.corp.local/g/p/-/issues/12', 'gitea')).toBeNull()
      expect(parseIssueLinkInput('0', 'gitea')).toBeNull()
      expect(parseIssueLinkInput('9'.repeat(400), 'gitea')).toBeNull()
    })
  })

  describe('linear provider', () => {
    it('accepts bare identifiers and normalizes case', () => {
      expect(parseIssueLinkInput('STA-335', 'linear')).toEqual({
        provider: 'linear',
        identifier: 'STA-335'
      })
      expect(parseIssueLinkInput('sta-335', 'linear')).toEqual({
        provider: 'linear',
        identifier: 'STA-335'
      })
    })

    it('omits the organization key for bare identifiers', () => {
      expect(parseIssueLinkInput('STA-335', 'linear')).not.toHaveProperty('organizationUrlKey')
    })

    it('accepts issue URLs and returns the organization key', () => {
      expect(
        parseIssueLinkInput('https://linear.app/acme/issue/STA-335/some-slug', 'linear')
      ).toEqual({
        provider: 'linear',
        identifier: 'STA-335',
        organizationUrlKey: 'acme'
      })
    })

    it('rejects GitHub URLs', () => {
      expect(parseIssueLinkInput('https://github.com/o/r/issues/12', 'linear')).toBeNull()
    })

    it('rejects junk and empty input', () => {
      expect(parseIssueLinkInput('not an issue', 'linear')).toBeNull()
      expect(parseIssueLinkInput('   ', 'linear')).toBeNull()
    })
  })
})

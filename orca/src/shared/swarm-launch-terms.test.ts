import { describe, expect, it } from 'vitest'
import {
  createEmptySwarmLaunchTerms,
  findSwarmLaunchTermsConflicts,
  formatSwarmTermDeadline,
  isAbsoluteExecutionPath,
  normalizeSwarmLaunchTerms,
  parseSwarmTermDeadline,
  planSwarmLaunchTermsSettingsPatch,
  resolveSwarmLaunchAuthorizationTerms,
  serializeSwarmLaunchTerms,
  toPickerValue,
  validateSwarmLaunchTerms,
  withDeviceOffset,
  type SwarmLaunchTerms
} from './swarm-launch-terms'

function terms(overrides: Partial<SwarmLaunchTerms> = {}): SwarmLaunchTerms {
  return { ...createEmptySwarmLaunchTerms(), ...overrides }
}

function permissionTerms(
  overrides: Partial<SwarmLaunchTerms['permissions']>
): SwarmLaunchTerms {
  const base = createEmptySwarmLaunchTerms()
  return { ...base, permissions: { ...base.permissions, ...overrides } }
}

describe('swarm launch terms: what the brief carries', () => {
  it('carries nothing for a profile that never used the form', () => {
    // Why: `buildSwarmLaunchPrompt` falls back to its ask-first wording only on an empty string,
    // so an all-unset object must not turn into a header with no content.
    expect(serializeSwarmLaunchTerms(createEmptySwarmLaunchTerms())).toBe('')
    expect(resolveSwarmLaunchAuthorizationTerms({})).toBe('')
    expect(resolveSwarmLaunchAuthorizationTerms(undefined)).toBe('')
  })

  it('keeps the legacy free text byte-for-byte when no structured terms exist', () => {
    expect(resolveSwarmLaunchAuthorizationTerms({ swarmLaunchTerms: '  budget: 40  ' })).toBe(
      'budget: 40'
    )
    // Malformed values read as absent, not as permission.
    expect(resolveSwarmLaunchAuthorizationTerms({ swarmLaunchTermsStructured: 'nope' })).toBe('')
    expect(
      resolveSwarmLaunchAuthorizationTerms({
        swarmLaunchTermsStructured: ['unexpected'],
        swarmLaunchTerms: 'budget: 40'
      })
    ).toBe('budget: 40')
  })

  it('never parses the legacy text into fields', () => {
    // Why: inferring a budget out of prose would be an authorization the user never confirmed.
    const text = resolveSwarmLaunchAuthorizationTerms({
      swarmLaunchTermsStructured: createEmptySwarmLaunchTerms('budget: 40'),
      swarmLaunchTerms: 'budget: 40'
    })

    expect(text).toBe('budget: 40')
    expect(text).not.toContain('预算：')
    expect(text).not.toContain('USD')
  })

  it('lets the structured value win over the legacy text once it exists', () => {
    const structured = terms({ attemptsPerTask: 3 })

    const text = resolveSwarmLaunchAuthorizationTerms({
      swarmLaunchTermsStructured: structured,
      swarmLaunchTerms: 'budget: 40'
    })

    expect(text).toContain('每 Task 尝试上限：3 次（含首次尝试）')
    expect(text).not.toContain('budget: 40')
  })

  it('writes an amount, an explicit unlimited and a deadline with its offset', () => {
    const text = serializeSwarmLaunchTerms(
      terms({
        budget: { mode: 'usd', usd: 40 },
        deadline: '2026-12-01T18:00+08:00'
      })
    )

    expect(text).toContain('预算：USD 40.00 上限')
    expect(text).toContain('截止时间：2026-12-01 18:00 (UTC+08:00)')
    expect(serializeSwarmLaunchTerms(terms({ budget: { mode: 'unlimited' } }))).toContain(
      '预算：不限额（用户明确选择）'
    )
  })

  it('leaves an unset field out instead of claiming either answer', () => {
    const text = serializeSwarmLaunchTerms(terms({ attemptsPerTask: 1 }))

    // Why: "not filled in" must not read as "unlimited", so it produces no line at all and the
    // brief's own "anything not covered is not authorized" rule stays the only answer.
    expect(text).not.toContain('预算')
    expect(text).not.toContain('不限额')
    expect(text).not.toContain('未确认')
    expect(text).toContain('未列出的项一律按未授权处理')
  })

  it('names every writable root by its role, in the order the form shows them', () => {
    const text = serializeSwarmLaunchTerms(
      terms({
        writableRoots: {
          devWorktree: '/work/app',
          evidenceArchive: '/archive/run-7',
          ledger: '/ledger',
          extra: ['/scratch', '  ']
        }
      })
    )

    expect(text).toContain(
      '可写根（执行主机绝对路径）：/work/app（开发 worktree）、/archive/run-7（证据归档）、/ledger（台账）、/scratch（额外）'
    )
  })

  it('adds the merge target branch to an allowed merge only', () => {
    expect(
      serializeSwarmLaunchTerms(permissionTerms({ merge: 'allow', mergeTargetBranch: 'main' }))
    ).toContain('- 合并：允许（目标分支 main）')
    expect(serializeSwarmLaunchTerms(permissionTerms({ merge: 'forbid' }))).toContain(
      '- 合并：禁止'
    )
    // An allowed merge without a target branch is invalid at save time; the serialized form must
    // not invent one either.
    expect(
      serializeSwarmLaunchTerms(permissionTerms({ merge: 'allow', mergeTargetBranch: '' }))
    ).toMatch(/- 合并：允许$/)
  })

  it('keeps the supplement additive and says so', () => {
    const text = serializeSwarmLaunchTerms(
      terms({ budget: { mode: 'usd', usd: 40 }, supplement: '部署到 test 环境需审批后' })
    )

    expect(text).toContain('补充条款（仅补充，不改变以上各项）：部署到 test 环境需审批后')
  })

  it('omits the authorization block entirely when no grant was answered', () => {
    expect(serializeSwarmLaunchTerms(terms({ budget: { mode: 'unlimited' } }))).not.toContain(
      '操作授权'
    )
  })
})

describe('swarm launch terms: deadlines', () => {
  it('requires an explicit offset', () => {
    // Why: a bare wall clock is what gets misread between the editing client and the host.
    expect(parseSwarmTermDeadline('2026-12-01T18:00')).toBeNull()
    expect(parseSwarmTermDeadline('2026-12-01T18:00+08:00')?.offsetMinutes).toBe(480)
    expect(parseSwarmTermDeadline('2026-12-01T10:00Z')?.offsetMinutes).toBe(0)
    expect(formatSwarmTermDeadline('2026-12-01T10:00-05:30')).toBe(
      '2026-12-01 10:00 (UTC-05:30)'
    )
  })

  it('reports a malformed deadline and an expired one separately', () => {
    const now = new Date('2026-12-01T00:00:00Z')

    expect(
      validateSwarmLaunchTerms(terms({ deadline: '2026-12-01 18:00' }), { now }).map(
        (issue) => issue.code
      )
    ).toEqual(['deadline_format_invalid'])
    expect(
      validateSwarmLaunchTerms(terms({ deadline: '2026-11-30T18:00+08:00' }), { now }).map(
        (issue) => issue.code
      )
    ).toEqual(['deadline_expired'])
    expect(
      validateSwarmLaunchTerms(terms({ deadline: '2026-12-02T18:00+08:00' }), { now })
    ).toEqual([])
  })

  it('drops an unparseable stored deadline instead of persisting a guess', () => {
    expect(normalizeSwarmLaunchTerms({ version: 1, deadline: 'someday' })?.deadline).toBe('')
    expect(
      normalizeSwarmLaunchTerms({ version: 1, deadline: '2026-12-01T18:00+08:00' })?.deadline
    ).toBe('2026-12-01T18:00+08:00')
  })
})

describe('swarm launch terms: validation', () => {
  it('accepts absolute host paths and rejects shorthand or relative ones', () => {
    expect(isAbsoluteExecutionPath('/work/app')).toBe(true)
    expect(isAbsoluteExecutionPath('C:\\work\\app')).toBe(true)
    expect(isAbsoluteExecutionPath('\\\\server\\share')).toBe(true)
    expect(isAbsoluteExecutionPath('~/work/app')).toBe(false)
    expect(isAbsoluteExecutionPath('work/app')).toBe(false)
    expect(isAbsoluteExecutionPath('   ')).toBe(false)

    const issues = validateSwarmLaunchTerms(
      terms({
        writableRoots: {
          devWorktree: '/work/app',
          evidenceArchive: 'archive/run-7',
          ledger: '~/ledger',
          extra: ['/scratch', 'relative']
        }
      })
    )

    expect(issues).toEqual([
      { code: 'path_not_absolute', field: 'writableRoots', detail: 'evidenceArchive' },
      { code: 'path_not_absolute', field: 'writableRoots', detail: 'ledger' },
      { code: 'path_not_absolute', field: 'writableRoots', detail: 'extra[1]' }
    ])
  })

  it('requires a target branch before a merge can be allowed', () => {
    expect(
      validateSwarmLaunchTerms(permissionTerms({ merge: 'allow', mergeTargetBranch: '' }))
    ).toEqual([{ code: 'merge_target_required', field: 'mergeTargetBranch' }])
    expect(
      validateSwarmLaunchTerms(permissionTerms({ merge: 'allow', mergeTargetBranch: 'main' }))
    ).toEqual([])
  })

  it('rejects an amount or attempt count that is not a usable number', () => {
    expect(
      validateSwarmLaunchTerms(terms({ budget: { mode: 'usd', usd: 0 } })).map((i) => i.code)
    ).toEqual(['budget_amount_invalid'])
    expect(validateSwarmLaunchTerms(terms({ attemptsPerTask: 0 })).map((i) => i.code)).toEqual([
      'attempts_invalid'
    ])
    expect(validateSwarmLaunchTerms(terms({ attemptsPerTask: 2.5 })).map((i) => i.code)).toEqual([
      'attempts_invalid'
    ])
    expect(validateSwarmLaunchTerms(terms({ attemptsPerTask: 1 }))).toEqual([])
  })

  it('treats a profile with unset fields as legal, not invalid', () => {
    // Why: unset is the user's answer "not confirmed"; blocking on it would resurrect the
    // ask-first form the fields exist to avoid.
    expect(validateSwarmLaunchTerms(createEmptySwarmLaunchTerms())).toEqual([])
  })
})

describe('swarm launch terms: supplement conflicts', () => {
  it('flags a second, different amount in the prose', () => {
    expect(
      findSwarmLaunchTermsConflicts(
        terms({ budget: { mode: 'usd', usd: 40 }, supplement: '硬上限 USD 100' })
      )
    ).toEqual([{ code: 'term_conflict', field: 'supplement', detail: 'USD 100' }])
    expect(
      findSwarmLaunchTermsConflicts(
        terms({ budget: { mode: 'usd', usd: 40 }, supplement: '上限 USD 40.00' })
      )
    ).toEqual([])
  })

  it('flags unlimited prose against a stated amount', () => {
    expect(
      findSwarmLaunchTermsConflicts(
        terms({ budget: { mode: 'usd', usd: 40 }, supplement: '预算不限额' })
      ).map((issue) => issue.code)
    ).toEqual(['term_conflict'])
  })

  it('reads a negated allow phrase as the prohibition it is', () => {
    // Why: "不允许合并" contains "允许合并"; a substring match would call this a conflict.
    const forbidden = permissionTerms({ merge: 'forbid' })
    forbidden.supplement = '不允许合并，也不允许发布'
    expect(findSwarmLaunchTermsConflicts(forbidden)).toEqual([])
  })

  it('flags allow prose against a forbidden merge or publish', () => {
    const forbidMerge = permissionTerms({ merge: 'forbid' })
    forbidMerge.supplement = '允许合并到 main'
    expect(findSwarmLaunchTermsConflicts(forbidMerge)).toEqual([
      { code: 'term_conflict', field: 'supplement', detail: '允许合并' }
    ])

    const forbidPublish = permissionTerms({ publishControlPlane: 'forbid' })
    forbidPublish.supplement = '允许发布控制面'
    expect(findSwarmLaunchTermsConflicts(forbidPublish).map((issue) => issue.code)).toEqual([
      'term_conflict'
    ])
  })

  it('flags forbid prose against an allowed publish', () => {
    const allowed = permissionTerms({ restartService: 'allow' })
    allowed.supplement = '禁止部署'
    expect(findSwarmLaunchTermsConflicts(allowed).map((issue) => issue.code)).toEqual([
      'term_conflict'
    ])
  })

  it('leaves prose alone when the matching field said nothing', () => {
    // Why: for an unset field the prose is the only statement, so there is nothing to contradict.
    const unset = terms({ supplement: '预算 USD 100，允许合并，允许发布' })
    expect(findSwarmLaunchTermsConflicts(unset)).toEqual([])
    expect(validateSwarmLaunchTerms(unset)).toEqual([])
  })
})

describe('swarm launch terms: the date picker conversion', () => {
  it('records the offset of the device that picked the time', () => {
    // Why computed, not hardcoded: the assertion must hold in any timezone the test host uses.
    const expectedOffset = -new Date('2026-12-01T18:00').getTimezoneOffset()
    const sign = expectedOffset < 0 ? '-' : '+'
    const hours = String(Math.floor(Math.abs(expectedOffset) / 60)).padStart(2, '0')
    const minutes = String(Math.abs(expectedOffset) % 60).padStart(2, '0')

    expect(withDeviceOffset('2026-12-01T18:00', '')).toBe(
      `2026-12-01T18:00:00${sign}${hours}:${minutes}`
    )
    expect(parseSwarmTermDeadline(withDeviceOffset('2026-12-01T18:00', ''))).not.toBeNull()
  })

  it('round-trips through the picker without inventing a zone', () => {
    expect(toPickerValue('2026-12-01T18:00:00+08:00')).toBe('2026-12-01T18:00')
    expect(toPickerValue('')).toBe('')
    // Clearing the field clears the deadline; it must not keep the previous value.
    expect(withDeviceOffset('', '2026-12-01T18:00+08:00')).toBe('')
  })

  it('keeps seconds when the picker supplies them', () => {
    const withSeconds = withDeviceOffset('2026-12-01T18:00:30', '')
    expect(withSeconds.startsWith('2026-12-01T18:00:30')).toBe(true)
    expect(parseSwarmTermDeadline(withSeconds)).not.toBeNull()
  })
})

describe('swarm launch terms: normalization and save plan', () => {
  it('reads a malformed stored grant as unset rather than as permission', () => {
    const normalized = normalizeSwarmLaunchTerms({
      version: 1,
      budget: { mode: 'usd', usd: -1 },
      attemptsPerTask: '3',
      permissions: { merge: 'yes', deliver: true, openPullRequest: 'allow' }
    })

    expect(normalized?.budget).toEqual({ mode: 'unset' })
    expect(normalized?.attemptsPerTask).toBeNull()
    expect(normalized?.permissions.merge).toBe('unset')
    expect(normalized?.permissions.deliver).toBe('unset')
    expect(normalized?.permissions.openPullRequest).toBe('allow')
  })

  it('reads absent or unrecognised values as "no structured terms"', () => {
    expect(normalizeSwarmLaunchTerms(undefined)).toBeNull()
    expect(normalizeSwarmLaunchTerms(null)).toBeNull()
    expect(normalizeSwarmLaunchTerms('budget: 40')).toBeNull()
    // Why: an array or a versionless object must not normalize into empty fields, which would
    // silently outrank the legacy text it should have fallen back to.
    expect(normalizeSwarmLaunchTerms(['budget: 40'])).toBeNull()
    expect(normalizeSwarmLaunchTerms({ supplement: 'budget: 40' })).toBeNull()
    expect(normalizeSwarmLaunchTerms({ version: 2, budget: { mode: 'usd', usd: 40 } })).toBeNull()
  })

  it('clears the legacy field only after carrying its text into the supplement', () => {
    const carried = createEmptySwarmLaunchTerms('budget: 40')

    expect(planSwarmLaunchTermsSettingsPatch(carried, { legacyText: 'budget: 40' })).toEqual({
      swarmLaunchTermsStructured: carried,
      swarmLaunchTerms: ''
    })
    // Any other legacy text stays on disk: no write may discard words the user typed.
    expect(planSwarmLaunchTermsSettingsPatch(carried, { legacyText: 'budget: 60' })).toEqual({
      swarmLaunchTermsStructured: carried
    })
    expect(planSwarmLaunchTermsSettingsPatch(carried)).toEqual({
      swarmLaunchTermsStructured: carried
    })
  })
})

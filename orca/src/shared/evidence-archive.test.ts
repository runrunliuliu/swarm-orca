import { describe, expect, it } from 'vitest'
import {
  EVIDENCE_ARCHIVE_MAX_REASON,
  formatEvidenceArchive,
  normalizeEvidenceArchive,
  parseEvidenceArchiveFlag
} from './evidence-archive'

describe('evidence archive declaration', () => {
  it('parses the two states a delivery can declare', () => {
    expect(parseEvidenceArchiveFlag('/archive/issue-42-fix', 1_000)).toEqual({
      state: 'directory',
      path: '/archive/issue-42-fix',
      declaredAt: 1_000,
      verifiedAt: null
    })
    expect(parseEvidenceArchiveFlag('none:no evidence files produced', 2_000)).toEqual({
      state: 'none',
      reason: 'no evidence files produced',
      declaredAt: 2_000
    })
  })

  it('refuses a relative path and an unusable reason', () => {
    // Why: a relative path is not a locator for anything reading the record later, and a reason that
    // wraps or is empty cannot be read back as the declaration it claims to be.
    expect(() => parseEvidenceArchiveFlag('archive/issue-42-fix', 1)).toThrow(/absolute/)
    expect(() => parseEvidenceArchiveFlag('/', 1)).toThrow(/absolute/)
    expect(() => parseEvidenceArchiveFlag('none:', 1)).toThrow(/reason/)
    expect(() => parseEvidenceArchiveFlag('none:two\nlines', 1)).toThrow(/reason/)
    expect(() =>
      parseEvidenceArchiveFlag(`none:${'x'.repeat(EVIDENCE_ARCHIVE_MAX_REASON + 1)}`, 1)
    ).toThrow(/reason/)
  })

  it('accepts a Windows drive or UNC path, because an Orca host can be Windows', () => {
    for (const path of [
      'C:\\archive\\issue-42',
      'D:/archive/issue-42',
      '\\\\host\\share\\issue-42'
    ]) {
      expect(parseEvidenceArchiveFlag(path, 1)).toMatchObject({ state: 'directory', path })
      expect(normalizeEvidenceArchive({ state: 'directory', path, declaredAt: 1 })).toMatchObject({
        path
      })
    }
    // A bare prefix names no directory.
    expect(() => parseEvidenceArchiveFlag('C:\\', 1)).toThrow(/absolute/)
    expect(() => parseEvidenceArchiveFlag('\\\\', 1)).toThrow(/absolute/)
  })

  it('normalizes only declarations it can read, so the load boundary can count a drop', () => {
    expect(normalizeEvidenceArchive({ state: 'directory', path: '/a/b', declaredAt: 1 })).toEqual({
      state: 'directory',
      path: '/a/b',
      declaredAt: 1,
      verifiedAt: null
    })
    expect(
      normalizeEvidenceArchive({
        state: 'directory',
        path: '/a/b',
        declaredAt: 1,
        verifiedAt: 2
      })
    ).toMatchObject({ verifiedAt: 2 })
    expect(
      normalizeEvidenceArchive({ state: 'none', reason: 'none kept', declaredAt: 1 })
    ).toMatchObject({ state: 'none', reason: 'none kept' })

    for (const bad of [
      undefined,
      null,
      'none',
      [],
      { state: 'directory', path: 'relative/path', declaredAt: 1 },
      { state: 'directory', path: '/a/b' },
      { state: 'directory', path: '/a/b', declaredAt: 1, verifiedAt: 'soon' },
      { state: 'none', reason: '', declaredAt: 1 },
      { state: 'absent', declaredAt: 1 }
    ]) {
      expect(normalizeEvidenceArchive(bad)).toBeNull()
    }
  })

  it('formats a declaration back into the spelling it was parsed from', () => {
    for (const text of ['/archive/issue-42-fix', 'none:no evidence files produced']) {
      expect(formatEvidenceArchive(parseEvidenceArchiveFlag(text, 1))).toBe(text)
    }
  })
})

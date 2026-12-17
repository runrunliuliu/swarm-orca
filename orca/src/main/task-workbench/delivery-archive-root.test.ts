import { describe, expect, it } from 'vitest'
import { RETROSPECTIVE_ARCHIVE_ROOT_ENV } from './retrospective-archive'
import { resolveDeliveryArchiveRoot } from './delivery-archive-root'

const YES = () => true
const NO = () => false

describe('resolveDeliveryArchiveRoot', () => {
  it('answers null when the host has no archive root configured', () => {
    expect(resolveDeliveryArchiveRoot({}, YES)).toBeNull()
  })

  it('answers null for a blank value', () => {
    expect(
      resolveDeliveryArchiveRoot({ [RETROSPECTIVE_ARCHIVE_ROOT_ENV]: '   ' }, YES)
    ).toBeNull()
  })

  it('never resolves a relative value against the process cwd', () => {
    expect(
      resolveDeliveryArchiveRoot({ [RETROSPECTIVE_ARCHIVE_ROOT_ENV]: 'var/archive' }, YES)
    ).toBeNull()
  })

  it('answers null when the configured path is not an existing directory', () => {
    expect(
      resolveDeliveryArchiveRoot({ [RETROSPECTIVE_ARCHIVE_ROOT_ENV]: '/archive' }, NO)
    ).toBeNull()
  })

  it('returns the configured absolute directory', () => {
    expect(
      resolveDeliveryArchiveRoot({ [RETROSPECTIVE_ARCHIVE_ROOT_ENV]: ' /archive ' }, YES)
    ).toBe('/archive')
  })
})

import { describe, expect, it } from 'vitest'
import {
  runtimeTargetKey,
  setPeerComposeDraftHandoff,
  takePeerComposeDraftHandoff
} from './peer-compose-client'

/**
 * The Settings → composer draft handoff is one click, and it must not survive a host switch: two
 * hosts may hold drafts with the same shape, and a pointer without a host is a pointer into the
 * wrong database.
 */
describe('Peer draft handoff', () => {
  it('is consumable once by the host it was created for', () => {
    setPeerComposeDraftHandoff({
      target: { kind: 'environment', environmentId: 'env-a' },
      draftId: 'peerdraft_a',
      revision: 3
    })
    expect(takePeerComposeDraftHandoff({ kind: 'environment', environmentId: 'env-a' })).toEqual({
      draftId: 'peerdraft_a',
      revision: 3
    })
    // A second take does nothing: one handoff is one click.
    expect(takePeerComposeDraftHandoff({ kind: 'environment', environmentId: 'env-a' })).toBeNull()
  })

  it('is dropped, not delivered, when another host asks for it', () => {
    setPeerComposeDraftHandoff({
      target: { kind: 'environment', environmentId: 'env-a' },
      draftId: 'peerdraft_a',
      revision: 3
    })
    expect(takePeerComposeDraftHandoff({ kind: 'environment', environmentId: 'env-b' })).toBeNull()
    // …and it is gone for the host it belonged to as well: a stale pointer must not resurface later.
    expect(takePeerComposeDraftHandoff({ kind: 'environment', environmentId: 'env-a' })).toBeNull()
  })

  it('keeps local and named hosts apart', () => {
    setPeerComposeDraftHandoff({
      target: { kind: 'local' },
      draftId: 'peerdraft_local',
      revision: 1
    })
    expect(takePeerComposeDraftHandoff({ kind: 'environment', environmentId: 'env-a' })).toBeNull()
    expect(runtimeTargetKey({ kind: 'local' })).toBe('local')
    expect(runtimeTargetKey({ kind: 'environment', environmentId: 'env-a' })).toBe(
      'environment:env-a'
    )
  })
})

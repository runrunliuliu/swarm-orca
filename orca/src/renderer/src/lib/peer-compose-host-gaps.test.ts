import { describe, expect, it } from 'vitest'
import type { PeerComposeOptionsResult } from '../../../shared/peer-compose'
import { describeHostGapBlocker, hostComposeBlocked } from './peer-compose-host-gaps'

/**
 * The host summary → composer state rule (issue #185).
 *
 * The regression the issue reports is a *classification* bug, not a rendering one: a successful
 * `peerComposeOptions` answer that names a host gap was installed as `ready`. These cases pin which
 * answers are usable, so the form is never offered for a host no draft can launch on.
 */

function options(overrides: Partial<PeerComposeOptionsResult> = {}): PeerComposeOptionsResult {
  return {
    schemaVersion: 1,
    policy: {
      policyId: 'host-a',
      archiveRoot: '/srv/archive',
      schedulerInputSchema: 2,
      repos: [],
      presets: [],
      approvedGrants: []
    },
    capabilities: { peerCompose: true, controllerLaunch: true, schedulerHandoff: true },
    gaps: [],
    ...overrides
  }
}

describe('Peer compose host state', () => {
  it('treats a host with no policy as blocked, not as ready with gaps', () => {
    expect(
      hostComposeBlocked(
        options({
          policy: null,
          capabilities: { peerCompose: true, controllerLaunch: true, schedulerHandoff: false }
        })
      )
    ).toBe(true)
  })

  it('treats a missing capability as blocked, because every draft needs it', () => {
    expect(
      hostComposeBlocked(
        options({ capabilities: { peerCompose: true, controllerLaunch: true, schedulerHandoff: false } })
      )
    ).toBe(true)
    expect(
      hostComposeBlocked(
        options({ capabilities: { peerCompose: true, controllerLaunch: false, schedulerHandoff: true } })
      )
    ).toBe(true)
  })

  it('keeps a host whose policy parses usable, even when it approves no preset', () => {
    // The empty list needs its own wording on the form; it does not make the host unreadable, and
    // hiding the form would also hide the base ref and task a person may still edit.
    expect(hostComposeBlocked(options())).toBe(false)
  })

  it('keeps the gap code and field in the blocker line a human reads', () => {
    expect(
      describeHostGapBlocker({
        code: 'policy_unconfigured',
        field: 'PEER_COMPOSE_HOST_POLICY',
        message: 'This execution host has no Peer compose policy.'
      })
    ).toBe(
      'This execution host has no Peer compose policy. [policy_unconfigured (PEER_COMPOSE_HOST_POLICY)]'
    )
    // A gap with no field still names its code rather than a bare sentence.
    expect(
      describeHostGapBlocker({ code: 'policy_invalid', message: 'The file is not JSON.' })
    ).toBe('The file is not JSON. [policy_invalid]')
  })
})

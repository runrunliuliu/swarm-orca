import { afterEach, describe, expect, it } from 'vitest'
import { OrchestrationDb } from './orchestration-db'
import type { ControllerLaunchRegistration } from '../../../../shared/controller-launch'

const PANE_KEY = 'tab:1aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const HASH = 'a'.repeat(64)

function registration(
  overrides: Partial<ControllerLaunchRegistration> = {}
): ControllerLaunchRegistration {
  return {
    paneKey: PANE_KEY,
    worktreeId: 'repo-1::/tmp/controller',
    incarnationId: 'incarnation-1',
    launchTokenHash: HASH,
    hostScope: { kind: 'local', hostId: 'local' },
    ...overrides
  }
}

let db: OrchestrationDb
afterEach(() => db.close())

describe('controller launch registrations', () => {
  it.each([undefined, 'incarnation-1'])(
    'retires safely in a pre-controller snapshot (%s)',
    (incarnation) => {
      db = new OrchestrationDb(':memory:')
      db.db.exec('DROP TABLE controller_terminal_authorizations')
      expect(db.readControllerLaunchRegistration(PANE_KEY)).toBeNull()
      expect(() => db.deleteControllerLaunchRegistration(PANE_KEY, incarnation)).not.toThrow()
    }
  )

  it('does not hide other retirement database errors', () => {
    db = new OrchestrationDb(':memory:')
    db.db.exec(
      'ALTER TABLE controller_terminal_authorizations RENAME COLUMN incarnation_id TO old_incarnation'
    )
    expect(() => db.deleteControllerLaunchRegistration(PANE_KEY, 'incarnation-1')).toThrow()
  })

  it('round-trips the whole recovery tuple', () => {
    db = new OrchestrationDb(':memory:')
    db.recordControllerLaunchRegistration(registration())

    expect(db.readControllerLaunchRegistration(PANE_KEY)).toEqual(registration())
  })

  it('replaces the registration when the pane is re-incarnated', () => {
    db = new OrchestrationDb(':memory:')
    db.recordControllerLaunchRegistration(registration())
    db.recordControllerLaunchRegistration(
      registration({ incarnationId: 'incarnation-2', launchTokenHash: 'b'.repeat(64) })
    )

    expect(db.readControllerLaunchRegistration(PANE_KEY)).toMatchObject({
      incarnationId: 'incarnation-2',
      launchTokenHash: 'b'.repeat(64)
    })
    const rows = db.db.prepare('SELECT COUNT(*) AS n FROM controller_terminal_authorizations').get()
    expect(rows).toMatchObject({ n: 1 })
  })

  it('retires only the incarnation that owned the registration', () => {
    db = new OrchestrationDb(':memory:')
    db.recordControllerLaunchRegistration(registration({ incarnationId: 'incarnation-2' }))

    db.deleteControllerLaunchRegistration(PANE_KEY, 'incarnation-1')
    expect(db.readControllerLaunchRegistration(PANE_KEY)).not.toBeNull()

    db.deleteControllerLaunchRegistration(PANE_KEY, 'incarnation-2')
    expect(db.readControllerLaunchRegistration(PANE_KEY)).toBeNull()
  })

  it('refuses a record that is not a sha256 hash', () => {
    db = new OrchestrationDb(':memory:')
    expect(() =>
      db.recordControllerLaunchRegistration(registration({ launchTokenHash: 'plaintext-token' }))
    ).toThrow()
    expect(db.readControllerLaunchRegistration(PANE_KEY)).toBeNull()
  })

  it('reports an unreadable record rather than a default', () => {
    db = new OrchestrationDb(':memory:')
    db.db
      .prepare(
        `INSERT INTO controller_terminal_authorizations
           (pane_key, worktree_id, incarnation_id, launch_token_hash, host_scope, registered_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(PANE_KEY, 'repo-1::/tmp/controller', 'incarnation-1', HASH, '{not-json', Date.now())

    expect(() => db.readControllerLaunchRegistration(PANE_KEY)).toThrow()
  })
})

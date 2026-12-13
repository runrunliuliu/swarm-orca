import { describe, expect, it } from 'vitest'
import { DevinUsageStreamTracker, chunkMayCarryQuota } from './devin-usage-stream'

const NOW = 1_800_000_000_000

const DAILY_LINE = 'Daily   ■■■ 50% used · resets in 2h 10m'
const WEEKLY_LINE = 'Weekly  ■■■ 77% used · resets in 2h 10m'
const BANNER_LINE = 'Pro · 50% remaining (resets in 2h 10m)'

describe('devin-usage-stream', () => {
  it('reassembles a usage row split across chunks', () => {
    const tracker = new DevinUsageStreamTracker()
    expect(tracker.push('pty-1', 'Daily   ■■■ 50% used · res', NOW)).toBeNull()
    const hit = tracker.push('pty-1', 'ets in 2h 10m\n', NOW)
    expect(hit?.primaryWindow).toMatchObject({
      usedPercent: 50,
      windowMinutes: 1_440,
      provenance: 'explicit'
    })
  })

  it('keeps buffers isolated between sources', () => {
    const tracker = new DevinUsageStreamTracker()
    tracker.push('pty-1', 'Daily   ■■■ 50% used · res', NOW)
    // pty-2 never saw the prefix: its chunk must not complete pty-1's line.
    expect(tracker.push('pty-2', 'ets in 2h 10m\n', NOW)).toBeNull()
    const hit = tracker.push('pty-1', 'ets in 2h 10m\n', NOW)
    expect(hit?.primaryWindow?.usedPercent).toBe(50)
  })

  it('parses a full dual-window panel delivered line by line', () => {
    const tracker = new DevinUsageStreamTracker()
    const hit = tracker.push('pty-1', `${DAILY_LINE}\n${WEEKLY_LINE}\n`, NOW)
    expect(hit?.primaryWindow).toMatchObject({ usedPercent: 50, windowMinutes: 1_440 })
    expect(hit?.secondaryWindow).toMatchObject({
      usedPercent: 77,
      windowMinutes: 10_080,
      provenance: 'explicit'
    })
  })

  it('marks the unlabelled banner as summary and never lets it displace an explicit weekly', () => {
    const tracker = new DevinUsageStreamTracker()
    const banner = tracker.push('pty-1', `${BANNER_LINE}\n`, NOW)
    expect(banner?.secondaryWindow?.provenance).toBe('summary')

    const panel = tracker.push('pty-1', `${DAILY_LINE}\n${WEEKLY_LINE}\n`, NOW + 1_000)
    expect(panel?.secondaryWindow?.provenance).toBe('explicit')

    // A later banner repaint still parses (as summary); the cache merge is
    // what refuses to let it displace the labelled weekly.
    const repaint = tracker.push('pty-1', `${BANNER_LINE}\n`, NOW + 2_000)
    expect(repaint?.secondaryWindow?.provenance).toBe('summary')
  })

  it('never re-emits identical content, so a stale sibling cannot be revived', () => {
    const tracker = new DevinUsageStreamTracker()
    const panel = `${DAILY_LINE}\n${WEEKLY_LINE}\n`
    expect(tracker.push('pty-1', panel, NOW)).not.toBeNull()
    // Replays and identical repaints emit nothing — no freshness re-send that
    // could resurrect a window the cache already expired.
    expect(tracker.push('pty-1', panel, NOW + 30_000)).toBeNull()
    expect(tracker.push('pty-1', panel, NOW + 1_000_000)).toBeNull()
    // A lone re-sent Daily line after the weekly expired emits nothing either.
    expect(tracker.push('pty-1', `${DAILY_LINE}\n`, NOW + 2_000_000)).toBeNull()
  })

  it('emits fresh evidence when the countdown actually ticks', () => {
    const tracker = new DevinUsageStreamTracker()
    const first = tracker.push('pty-1', `${DAILY_LINE}\n${WEEKLY_LINE}\n`, NOW)
    const ticked = tracker.push(
      'pty-1',
      'Daily   ■■■ 50% used · resets in 2h 9m\nWeekly  ■■■ 77% used · resets in 2h 9m\n',
      NOW + 60_000
    )
    expect(first?.primaryWindow?.resetsAt).toBe(NOW + 130 * 60_000)
    expect(ticked?.primaryWindow?.resetsAt).toBe(first?.primaryWindow?.resetsAt)
  })

  it('reassembles a row whose first fragment carries no quota hint', () => {
    const tracker = new DevinUsageStreamTracker()
    expect(tracker.push('pty-1', 'Da', NOW)).toBeNull()
    const hit = tracker.push('pty-1', 'ily   ■■■ 50% used · resets in 2h 10m\n', NOW + 1)
    expect(hit?.primaryWindow?.usedPercent).toBe(50)
  })

  it('does not re-emit or re-stamp a window whose line only completed late', () => {
    const tracker = new DevinUsageStreamTracker()
    // Panel without a trailing newline: the weekly row parses from the tail.
    const first = tracker.push('pty-1', `${DAILY_LINE}\n${WEEKLY_LINE}`, NOW)
    expect(first?.secondaryWindow?.usedPercent).toBe(77)
    // The completing newline re-parses identical content: no new emission.
    expect(tracker.push('pty-1', '\n', NOW + 1_000)).toBeNull()
    // A later unlabelled banner is a different signature but lower trust; the
    // tracker reports it and the cache merge refuses the displacement.
    const banner = tracker.push('pty-1', `${BANNER_LINE}\n`, NOW + 2_000)
    expect(banner?.secondaryWindow?.provenance).toBe('summary')
  })

  it('drops the buffered tail and emissions on any identity transition', () => {
    const tracker = new DevinUsageStreamTracker()
    const panel = `${DAILY_LINE}\n${WEEKLY_LINE}\n`
    tracker.noteIdentity('pty-1', 'conn-a|sess-1')
    tracker.push('pty-1', panel, NOW)
    // Session switch: the same panel is new evidence, not a replay.
    tracker.noteIdentity('pty-1', 'conn-a|sess-2')
    expect(tracker.push('pty-1', panel, NOW + 1_000)).not.toBeNull()
    // Verified → unknown also clears: a later identical panel re-emits.
    tracker.noteIdentity('pty-1', null)
    expect(tracker.push('pty-1', panel, NOW + 2_000)).not.toBeNull()
    // Connection change under the same session clears too.
    tracker.noteIdentity('pty-1', 'conn-b|sess-2')
    expect(tracker.push('pty-1', panel, NOW + 3_000)).not.toBeNull()
  })

  it('drops an unverified partial line when the PTY becomes verified', () => {
    const tracker = new DevinUsageStreamTracker()
    // Buffered while unidentified: a fake half-line must not be upgraded.
    tracker.push('pty-1', 'Daily   ■■■ 50% used · res', NOW)
    tracker.noteIdentity('pty-1', 'conn-a|sess-1')
    // The tail was dropped, so "ets in…" can no longer complete the fake line.
    expect(tracker.push('pty-1', 'ets in 2h 10m\n', NOW + 1)).toBeNull()
  })

  it('only retains quota-looking partial tails', () => {
    const tracker = new DevinUsageStreamTracker()
    tracker.push('pty-1', 'some ordinary shell prompt$ ', NOW)
    expect(tracker.isTracking('pty-1')).toBe(false)
    tracker.push('pty-1', 'Da', NOW)
    expect(tracker.isTracking('pty-1')).toBe(true)
  })
})

describe('chunkMayCarryQuota', () => {
  it('matches full markers and label prefixes only', () => {
    expect(chunkMayCarryQuota('anything resets in 2h')).toBe(true)
    expect(chunkMayCarryQuota('Da')).toBe(true)
    expect(chunkMayCarryQuota('Weekly  ■■ 7')).toBe(true)
    expect(chunkMayCarryQuota('Pro · 9')).toBe(true)
    expect(chunkMayCarryQuota('plain output with no quota')).toBe(false)
    expect(chunkMayCarryQuota('prompt$ ls -la')).toBe(false)
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { probeDevinQuotaWindows } from './devin-quota-prober'

// Opt-in real-CLI probe (issue #310): spawns a hidden `devin` PTY, sends
// `/usage`, and parses the panel — the same path the quota router runs in
// production. Requires a signed-in devin CLI on PATH.
const REAL_DEVIN_CLI_TEST = process.env.ORCA_REAL_DEVIN_CLI_TEST === '1'

describe.skipIf(!REAL_DEVIN_CLI_TEST)('probeDevinQuotaWindows (real devin CLI)', () => {
  it('returns explicit Daily/Weekly windows from a live /usage panel', async () => {
    const userDataPath = mkdtempSync(join(tmpdir(), 'devin-quota-probe-'))
    try {
      const windows = await probeDevinQuotaWindows({ userDataPath })
      expect(windows).not.toBeNull()
      expect(windows?.primaryWindow?.provenance).toBe('explicit')
      expect(windows?.secondaryWindow?.provenance).toBe('explicit')
    } finally {
      rmSync(userDataPath, { recursive: true, force: true })
    }
  }, 60_000)
})

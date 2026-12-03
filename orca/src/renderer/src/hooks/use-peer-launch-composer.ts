import React from 'react'
import { useAppStore } from '@/store'
import { getActiveRuntimeTarget } from '@/runtime/runtime-client-target'
import {
  readPeerLaunchReceipts,
  upsertPeerLaunchReceipt
} from '../../../shared/peer-launch-receipts'
import {
  composePeerTrial,
  type PeerTrialComposition,
  type PeerTrialSelection
} from '../../../shared/peer-trial-compose'
import type {
  PeerLaunchProfile,
  PeerLaunchProfileIssue
} from '../../../shared/peer-trial-launch-profile'
import {
  launchPeerTrial,
  loadPeerLaunchProfile,
  type PeerLaunchProfileLoad,
  type PeerLaunchResult
} from '@/lib/peer-launch-client'

/**
 * The composer's Peer mode state (D6, #141).
 *
 * Local to one composer instance, like the launch mode itself: nothing here is persisted as a
 * preference except the accepted-launch receipts the Runs view reopens (the profile document is a
 * setting the operator owns). The numbers a human picks are form values — a suggestion, never a cost
 * authorization.
 */
export type PeerLaunchComposerStatus = 'idle' | PeerLaunchProfileLoad['state']

export type PeerLaunchComposer = {
  status: PeerLaunchComposerStatus
  profile: PeerLaunchProfile | null
  blockMessage: string | null
  issues: PeerLaunchProfileIssue[]
  peers: string
  boardEnabled: boolean
  maxWorkers: string
  durationMinutes: string
  composition: PeerTrialComposition | null
  /** Why submit is blocked, in the order the user should fix them. */
  blockers: string[]
  confirming: boolean
  launching: boolean
  launchResult: PeerLaunchResult | null
  setPeers: (next: string) => void
  setBoardEnabled: (next: boolean) => void
  setMaxWorkers: (next: string) => void
  setDurationMinutes: (next: string) => void
  /** Re-read the saved settings value (the operator may have just saved it in another pane). */
  reloadProfile: () => void
  beginConfirm: () => void
  cancelConfirm: () => void
  launch: () => Promise<void>
}

function parseField(value: string, max: number): number | null {
  const trimmed = value.trim()
  if (!/^[0-9]+$/.test(trimmed)) {
    return null
  }
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= max ? parsed : null
}

/** Defaults come from the profile's own bounds; nothing here widens what it approved. */
export function peerSelectionDefaults(profile: PeerLaunchProfile): {
  peers: number
  boardEnabled: boolean
  maxWorkers: number
  durationMinutes: number
} {
  const peers = Math.min(profile.peers.max, 4)
  const boardEnabled = profile.peers.teamGrantRef !== null
  return {
    peers,
    boardEnabled,
    maxWorkers: peers,
    durationMinutes: Math.max(1, Math.round(profile.plan.defaultWorkerDurationMs / 60_000))
  }
}

function fieldIssues(args: {
  peers: string
  maxWorkers: string
  durationMinutes: string
  profile: PeerLaunchProfile
}): string[] {
  const blockers: string[] = []
  if (parseField(args.peers, args.profile.peers.max) === null) {
    blockers.push(`Peers must be a whole number from 1 to ${args.profile.peers.max}.`)
  }
  if (parseField(args.maxWorkers, 64) === null) {
    blockers.push('max_workers must be a positive whole number.')
  }
  const maxMinutes = Math.max(1, Math.floor(args.profile.plan.maxWorkerDurationMs / 60_000))
  if (parseField(args.durationMinutes, maxMinutes) === null) {
    blockers.push(`The time limit must be a whole number of minutes from 1 to ${maxMinutes}.`)
  }
  return blockers
}

export function usePeerLaunchComposer(args: {
  active: boolean
  mode: 'single' | 'swarm' | 'peer'
  onLaunched: () => void
}): PeerLaunchComposer {
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const setActiveView = useAppStore((state) => state.setActiveView)
  const fetchSettings = useAppStore((state) => state.fetchSettings)
  const storedProfile = settings?.peerLaunchProfile ?? ''
  const target = React.useMemo(() => getActiveRuntimeTarget(settings), [settings])

  const [blockMessage, setBlockMessage] = React.useState<string | null>(null)
  const [issues, setIssues] = React.useState<PeerLaunchProfileIssue[]>([])
  const [peers, setPeersField] = React.useState('4')
  const [boardEnabled, setBoardEnabledField] = React.useState(true)
  const [maxWorkers, setMaxWorkersField] = React.useState('4')
  const [durationMinutes, setDurationMinutesField] = React.useState('60')
  const [confirming, setConfirming] = React.useState(false)
  const [launching, setLaunching] = React.useState(false)
  const [launchResult, setLaunchResult] = React.useState<PeerLaunchResult | null>(null)

  const applyDefaults = React.useCallback((next: PeerLaunchProfile) => {
    const defaults = peerSelectionDefaults(next)
    setPeersField(String(defaults.peers))
    setBoardEnabledField(defaults.boardEnabled)
    setMaxWorkersField(String(defaults.maxWorkers))
    setDurationMinutesField(String(defaults.durationMinutes))
  }, [])

  const load = React.useMemo(
    () => (args.active && args.mode === 'peer' ? loadPeerLaunchProfile({ storedProfile }) : null),
    [args.active, args.mode, storedProfile]
  )
  // Why an effect and not derived state: the field defaults are seeded once per loaded profile, so
  // a later keystroke in the form cannot be overwritten by a re-render of the same document.
  React.useEffect(() => {
    if (!load) {
      return
    }
    if (load.state === 'loaded') {
      setBlockMessage(null)
      setIssues([])
      applyDefaults(load.profile)
      return
    }
    setBlockMessage(load.block.message)
    setIssues(load.block.issues ?? [])
  }, [applyDefaults, load])

  const profile = load?.state === 'loaded' ? load.profile : null
  const status: PeerLaunchComposerStatus = profile ? 'loaded' : load ? 'blocked' : 'idle'

  const setPeers = React.useCallback(
    (next: string) => {
      setPeersField(next)
      const parsed = profile ? parseField(next, profile.peers.max) : null
      if (parsed !== null) {
        // Board ON admits one whole team, so its cap follows the population. Board OFF keeps the
        // operator's cap (it schedules waves) unless it would exceed the population.
        const currentMax = parseField(maxWorkers, 64)
        if (boardEnabled || currentMax === null || currentMax > parsed) {
          setMaxWorkersField(String(parsed))
        }
      }
    },
    [boardEnabled, maxWorkers, profile]
  )

  const setBoardEnabled = React.useCallback(
    (next: boolean) => {
      setBoardEnabledField(next)
      const parsedPeers = profile ? parseField(peers, profile.peers.max) : null
      if (next && parsedPeers !== null) {
        setMaxWorkersField(String(parsedPeers))
      }
    },
    [peers, profile]
  )

  const selection: PeerTrialSelection = React.useMemo(
    () => ({
      peers: profile ? (parseField(peers, profile.peers.max) ?? Number.NaN) : Number.NaN,
      boardEnabled,
      maxWorkers: parseField(maxWorkers, 64),
      durationMinutes: profile
        ? parseField(
            durationMinutes,
            Math.max(1, Math.floor(profile.plan.maxWorkerDurationMs / 60_000))
          )
        : null
    }),
    [boardEnabled, durationMinutes, maxWorkers, peers, profile]
  )

  const composition = React.useMemo(() => {
    if (!profile) {
      return null
    }
    const composed = composePeerTrial({ profile, selection })
    return composed.ok ? composed.composition : null
  }, [profile, selection])

  const composedIssues = React.useMemo(() => {
    if (!profile) {
      return [] as PeerLaunchProfileIssue[]
    }
    const composed = composePeerTrial({ profile, selection })
    return composed.ok ? [] : composed.issues
  }, [profile, selection])

  const blockers = React.useMemo(() => {
    if (!profile) {
      return blockMessage ? [blockMessage] : []
    }
    const messages = fieldIssues({ peers, maxWorkers, durationMinutes, profile })
    if (messages.length === 0) {
      messages.push(...composedIssues.map((issue) => issue.message))
    }
    return messages
  }, [blockMessage, composedIssues, durationMinutes, maxWorkers, peers, profile])

  const beginConfirm = React.useCallback(() => {
    if (blockers.length > 0 || composition === null) {
      return
    }
    setLaunchResult(null)
    setConfirming(true)
  }, [blockers.length, composition])

  const cancelConfirm = React.useCallback(() => setConfirming(false), [])

  const launch = React.useCallback(async () => {
    if (!profile || composition === null || launching) {
      return
    }
    setLaunching(true)
    try {
      const result = await launchPeerTrial({
        target,
        profile,
        profileId: profile.profileId,
        selection
      })
      setLaunchResult(result)
      if (!result.ok) {
        setConfirming(false)
        return
      }
      const receipts = readPeerLaunchReceipts(settings?.peerLaunchReceipts)
      await updateSettings({
        peerLaunchReceipts: upsertPeerLaunchReceipt(receipts, result.receipt)
      })
      setConfirming(false)
      setActiveView('runs')
      args.onLaunched()
    } finally {
      setLaunching(false)
    }
  }, [
    args,
    composition,
    launching,
    profile,
    selection,
    setActiveView,
    settings?.peerLaunchReceipts,
    target,
    updateSettings
  ])

  // Reload means "re-read the saved setting", not "re-parse my draft": the value can change in
  // another window, and the settings file is its only authority.
  const reloadProfile = React.useCallback(() => {
    void fetchSettings()
  }, [fetchSettings])

  return {
    status,
    profile,
    blockMessage,
    issues,
    peers,
    boardEnabled,
    maxWorkers,
    durationMinutes,
    composition,
    blockers,
    confirming,
    launching,
    launchResult,
    setPeers,
    setBoardEnabled,
    setMaxWorkers: setMaxWorkersField,
    setDurationMinutes: setDurationMinutesField,
    reloadProfile,
    beginConfirm,
    cancelConfirm,
    launch
  }
}

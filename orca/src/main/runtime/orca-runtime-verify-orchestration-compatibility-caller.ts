// @ts-nocheck -- mechanically split from OrcaRuntimeService; behavior is covered by AST equivalence and characterization tests.
import { OrcaRuntimeWithSerializeHeadlessTerminalBuffer } from './orca-runtime-serialize-headless-terminal-buffer'
import type {
  OrchestrationCompatibilityEvidence,
  OrchestrationCompatibilityHostStamp
} from '../../shared/orchestration-compatibility-evidence'
import type {
  OrchestrationCompatibilityCallerAuthority,
  OrchestrationCompatibilityTerminalAuthority
} from './runtime-terminal-contracts'
import { createHash } from 'node:crypto'
import type { RuntimePtyWorktreeRecord } from './runtime-terminal-state-records'
import { parsePaneKey } from '../../shared/stable-pane-id'
import { launchTokenHashForStatusRow } from './orchestration/worker-provider-session'
import { OrchestrationError } from './orchestration/orchestration-error'
import { CONTROLLER_IDENTITY_UNRECOVERABLE_CODE } from '../../shared/controller-launch'

export class OrcaRuntimeWithVerifyOrchestrationCompatibilityCaller extends OrcaRuntimeWithSerializeHeadlessTerminalBuffer {
  verifyOrchestrationCompatibilityCaller(
    evidence: OrchestrationCompatibilityEvidence | null | undefined,
    options?: { currentRuntimeLaunchSufficient?: boolean }
  ): OrchestrationCompatibilityCallerAuthority | null {
    const terminalHandle =
      typeof evidence?.terminalHandle === 'string' ? evidence.terminalHandle.trim() : ''
    const claimedPaneKey = typeof evidence?.paneKey === 'string' ? evidence.paneKey.trim() : ''
    const launchToken = typeof evidence?.launchToken === 'string' ? evidence.launchToken.trim() : ''
    const host = evidence?.host
    if (!terminalHandle || !claimedPaneKey || !launchToken) {
      return null
    }
    const terminal = this.getOrchestrationDispatchAuthority(terminalHandle)
    if (
      !terminal?.processIncarnation ||
      !terminal.paneKey ||
      !this.orchestrationCompatibilityHostMatches(terminal.hostScope, host)
    ) {
      return null
    }
    if (terminal.controllerIdentityUnrecoverable) {
      // Why here and not as a plain null: a lost controller identity must name itself, or the
      // caller reads "you are not the Coordinator" and goes looking for a role that never existed.
      throw new OrchestrationError(
        CONTROLLER_IDENTITY_UNRECOVERABLE_CODE,
        'The controller launch identity recorded for this pane no longer matches its live incarnation, worktree and host scope, so no orchestration action is authorized from this terminal. Start a new controller terminal.',
        { paneKey: terminal.paneKey, terminalHandle }
      )
    }
    const launchTokenHash = createHash('sha256').update(launchToken).digest('hex')
    let terminalProvenance: 'current_runtime' | 'restored'
    if (terminal.launchTokenHash) {
      if (launchTokenHash !== terminal.launchTokenHash) {
        return null
      }
      terminalProvenance = 'current_runtime'
    } else {
      const receipt = this.restoredOrchestrationAuthorityByPtyId.get(terminal.ptyId)
      if (
        !receipt ||
        receipt.ptyId !== terminal.ptyId ||
        receipt.worktreeId !== terminal.worktreeId ||
        receipt.terminalHandle !== terminal.terminalHandle ||
        receipt.paneKey !== terminal.paneKey ||
        receipt.processIncarnation !== terminal.processIncarnation ||
        receipt.launchTokenHash !== launchTokenHash ||
        !this.orchestrationCompatibilityHostScopesEqual(receipt.hostScope, terminal.hostScope)
      ) {
        return null
      }
      terminalProvenance = 'restored'
    }
    if (
      options?.currentRuntimeLaunchSufficient &&
      terminalProvenance === 'current_runtime' &&
      claimedPaneKey === terminal.paneKey
    ) {
      // Why: the checks above bind a fresh launch to its live PTY, host, and
      // launch secret. Only an exact live-pane match may skip hook attestation.
      return this.freezeOrchestrationCompatibilityCallerAuthority(
        terminal,
        terminal.processIncarnation,
        claimedPaneKey,
        terminalHandle,
        launchTokenHash
      )
    }
    const attestation = this.attestAgentHookCompatibilityAuthorityFn?.({
      paneKey: claimedPaneKey,
      launchTokenHash,
      connectionId: terminal.hostScope.kind === 'ssh' ? terminal.hostScope.targetId : null,
      terminalProvenance
    })
    if (!attestation || attestation.paneKey !== terminal.paneKey) {
      return null
    }
    return this.freezeOrchestrationCompatibilityCallerAuthority(
      terminal,
      terminal.processIncarnation,
      attestation.paneKey,
      terminalHandle,
      launchTokenHash
    )
  }

  protected freezeOrchestrationCompatibilityCallerAuthority(
    terminal: OrchestrationCompatibilityTerminalAuthority,
    processIncarnation: string,
    paneKey: string,
    terminalHandle: string,
    launchTokenHash: string
  ): OrchestrationCompatibilityCallerAuthority {
    return Object.freeze({
      hostScope: Object.freeze({ ...terminal.hostScope }),
      paneKey,
      terminalHandle,
      processIncarnation,
      launchTokenHash
    })
  }

  protected orchestrationCompatibilityHostMatches(
    hostScope: OrchestrationCompatibilityTerminalAuthority['hostScope'],
    host: OrchestrationCompatibilityHostStamp | undefined
  ): boolean {
    if (hostScope.kind === 'local') {
      return host === undefined
    }
    if (hostScope.kind === 'wsl') {
      return (
        host?.kind === 'wsl' && host.hostId === hostScope.hostId && host.distro === hostScope.distro
      )
    }
    if (host?.kind !== 'ssh' || host.targetId !== hostScope.targetId) {
      return false
    }
    const authority = this.orchestrationCompatibilitySshAttachments.get(host.attachmentId)
    return (
      authority?.targetId === host.targetId &&
      authority.connectionIncarnation === host.connectionIncarnation
    )
  }

  protected orchestrationCompatibilityHostScopesEqual(
    left: OrchestrationCompatibilityTerminalAuthority['hostScope'],
    right: OrchestrationCompatibilityTerminalAuthority['hostScope']
  ): boolean {
    if (left.kind !== right.kind) {
      return false
    }
    if (left.kind === 'local' && right.kind === 'local') {
      return left.hostId === right.hostId
    }
    if (left.kind === 'wsl' && right.kind === 'wsl') {
      return left.hostId === right.hostId && left.distro === right.distro
    }
    return left.kind === 'ssh' && right.kind === 'ssh' && left.targetId === right.targetId
  }

  protected getOrchestrationCompatibilityHostScope(
    pty: RuntimePtyWorktreeRecord
  ): OrchestrationCompatibilityTerminalAuthority['hostScope'] | null {
    if (pty.connectionId) {
      return { kind: 'ssh', targetId: pty.connectionId }
    }
    if (pty.isWsl || pty.wslDistro) {
      return pty.wslDistro ? { kind: 'wsl', hostId: 'local', distro: pty.wslDistro } : null
    }
    return { kind: 'local', hostId: 'local' }
  }

  protected findAttestedRestoredLaunchTokenHash(
    paneKey: string,
    hostScope: OrchestrationCompatibilityTerminalAuthority['hostScope'],
    expectedLaunchTokenHash?: string | null,
    statuses: readonly unknown[] = this.getAgentStatusSnapshotFn?.() ?? []
  ): string | null {
    for (const status of statuses
      .filter((entry) => entry?.paneKey === paneKey)
      .sort((left, right) => (right.receivedAt ?? 0) - (left.receivedAt ?? 0))) {
      const launchTokenHash = launchTokenHashForStatusRow(status)
      if (
        !launchTokenHash ||
        (expectedLaunchTokenHash != null && launchTokenHash !== expectedLaunchTokenHash)
      ) {
        continue
      }
      const attestation = this.attestAgentHookCompatibilityAuthorityFn?.({
        paneKey,
        launchTokenHash,
        connectionId: hostScope.kind === 'ssh' ? hostScope.targetId : null,
        terminalProvenance: 'restored'
      })
      if (attestation?.paneKey === paneKey) {
        return launchTokenHash
      }
    }
    return null
  }

  protected rememberRestoredOrchestrationAuthority(
    pty: RuntimePtyWorktreeRecord,
    terminalHandle: string,
    incarnationId: string
  ): void {
    const paneKey = pty.paneKey
    const hostScope = this.getOrchestrationCompatibilityHostScope(pty)
    if (!paneKey || !parsePaneKey(paneKey) || !hostScope) {
      this.restoredOrchestrationAuthorityByPtyId.delete(pty.ptyId)
      return
    }
    const processIncarnation = `${pty.ptyId}:${incarnationId}`
    const previous = this.restoredOrchestrationAuthorityByPtyId.get(pty.ptyId)
    const sameIdentity =
      previous?.ptyId === pty.ptyId &&
      previous.worktreeId === pty.worktreeId &&
      previous.terminalHandle === terminalHandle &&
      previous.paneKey === paneKey &&
      previous.processIncarnation === processIncarnation &&
      this.orchestrationCompatibilityHostScopesEqual(previous.hostScope, hostScope)
    // Why: inventory and graph reconciliation can observe the same surviving PTY repeatedly.
    // Once its exact identity has an attested launch hash, a newer unrelated hook row must not
    // rewrite that receipt. A receipt created before hook hydration may still fill its null hash.
    const launchTokenHash =
      sameIdentity && previous.launchTokenHash
        ? previous.launchTokenHash
        : this.findAttestedRestoredLaunchTokenHash(paneKey, hostScope)
    this.restoredOrchestrationAuthorityByPtyId.set(
      pty.ptyId,
      Object.freeze({
        ptyId: pty.ptyId,
        worktreeId: pty.worktreeId,
        terminalHandle,
        paneKey,
        processIncarnation,
        launchTokenHash,
        hostScope: Object.freeze({ ...hostScope })
      })
    )
  }

  protected rememberRestoredOrchestrationAuthorityForBoundPty(ptyId: string): void {
    const pty = this.ptysById.get(ptyId)
    const handle = this.handleByPtyId.get(ptyId)
    if (
      !pty?.connected ||
      !handle ||
      pty.launchToken !== null ||
      pty.launchAgent !== 'trae' ||
      !pty.incarnationId
    ) {
      return
    }
    this.rememberRestoredOrchestrationAuthority(pty, handle, pty.incarnationId)
  }
}

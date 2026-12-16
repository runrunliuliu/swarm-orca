// Wire contract for the Auto Evolve decision center (issue #281, design §8).
// The desktop main process is the only caller of `swarm/auto_evolve_center.py`;
// the renderer never sees state-dir paths or script locations.

export type AutoEvolveDecisionScope = 'once' | 'project' | 'all' | 'deny'

export type AutoEvolveDecisionOptionComparison = {
  benefit: string
  cost: string
  risk: string
}

export type AutoEvolveDecision = {
  key: string
  question: string
  options: string[]
  /** Epoch ms; the backend refuses decisions past this instant. */
  validUntil: number
  type: string
  impact: string
  recommended: string
  /** Legacy cards may omit per-option rows; treat a missing entry as empty. */
  comparison: Record<string, AutoEvolveDecisionOptionComparison>
  consequence: string
  evidence: string
  rollback: string
  reversibility: string
}

export type AutoEvolveItemKind = 'decision' | 'review' | 'notification'

export type AutoEvolveItem = {
  id: string
  repo: string
  issue: number
  title: string
  state: string
  occupancy?: { issueClaim: string; executionSlot: string; reservation: string }
  kind: AutoEvolveItemKind
  reason: string
  head: string
  verificationCommand?: string
  /** Pre-resume recheck flags; a decision is only answerable while all hold. */
  baselineOk: boolean
  authorizationOk: boolean
  budgetOk: boolean
  decision?: AutoEvolveDecision
}

export type AutoEvolveRun = {
  repo: string
  startsUsed: number
  maxStarts: number
  /** Epoch ms. */
  deadlineAt: number
  paused: boolean
}

export type AutoEvolvePolicyScope = 'project' | 'all' | 'deny'

export type AutoEvolvePolicy = {
  id: string
  version: number
  /** Epoch ms the policy event was recorded. */
  at: number
  ids: string[]
  key: string
  question: string
  scope: AutoEvolvePolicyScope
  choice: string
  grants: string[]
  projects: string[]
  /** Epoch ms; equals the earliest applicable authorization/decision deadline. */
  expiresAt: number
  revoked: boolean
}

export type AutoEvolveCenterSnapshot = {
  runs: AutoEvolveRun[]
  stops?: { repo: string; code: string }[]
  items: AutoEvolveItem[]
  policies: AutoEvolvePolicy[]
}

export type AutoEvolveCenterRequest =
  | { action: 'snapshot' }
  | { action: 'pause' }
  | {
      action: 'decide'
      ids: string[]
      choice: string
      scope: AutoEvolveDecisionScope
      confirmed: true
    }
  | { action: 'review'; id: string; verdict: 'accepted' | 'rejected' }
  | { action: 'revoke'; id: string }

export type AutoEvolveCenterResult =
  | { status: 'ok'; snapshot: AutoEvolveCenterSnapshot }
  | { status: 'unconfigured' }

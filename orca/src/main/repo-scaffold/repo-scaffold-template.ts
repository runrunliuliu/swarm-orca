// Canonical templates for the business-repo scaffold (issue #751). The text is
// deliberately generic: no swarm-orca paths, host state, or credentials — a
// business repo must be able to commit it verbatim.

export const SCAFFOLD_AGENTS_MD_PATH = 'AGENTS.md'
export const SCAFFOLD_ORCA_YAML_PATH = 'orca.yaml'

export const REQUIRED_AGENTS_MD_SECTIONS = [
  'Project & Layout',
  'Setup & Environment',
  'Verification',
  'Guardrails'
] as const

export const AGENTS_MD_SCAFFOLD = `# AGENTS.md

Guidance for agents working in this repository.

## Project & Layout

- Describe what each top-level directory is for.
- Mark pure-documentation directories (for example \`docs/\`) so they can be
  declared as docs-only roots in the project's automation policy;
  documentation-only changes should not require the full verification suite.

## Setup & Environment

- Describe how to prepare a fresh linked worktree: dependency install or reuse,
  required tools, and environment variables.
- Keep this section in sync with the \`scripts.setup\` hook in \`orca.yaml\`
  (when present) so worktree setup and agent guidance never disagree.

## Verification

- Minimal targeted test command for the change at hand: \`<command>\`
- Full check command run before delivery: \`<command>\`
- Documentation-only changes: <state the exemption or the lighter check>

## Guardrails

- List repository-specific red lines: data files, large binaries, generated
  output, credentials, or paths that must never be committed.
`

export const ORCA_YAML_SCAFFOLD = `# Orca project configuration.
# Uncomment \`scripts.setup\` to run commands inside each new linked worktree
# before the agent starts; keep it idempotent and reuse prepared dependency
# trees instead of reinstalling when possible.
# scripts:
#   setup: |
#     <install / build commands>
`

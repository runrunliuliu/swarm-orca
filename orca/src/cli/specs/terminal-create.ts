import type { CommandSpec } from '../args'
import { GLOBAL_FLAGS } from '../args'

export const TERMINAL_CREATE_COMMAND_SPEC: CommandSpec = {
  path: ['terminal', 'create'],
  summary: 'Create a terminal session in the current worktree',
  usage:
    'orca terminal create [--worktree <selector>] [--title <name>] [--command <text>|--agent <id>|--controller] [--agent-args <args>] [--model <id>] [--effort <level>] [--backend-variant <id>] [--shell <shell>] [--orchestrate] [--focus] [--json]',
  allowedFlags: [
    ...GLOBAL_FLAGS,
    'worktree',
    'command',
    'agent',
    'controller',
    'agent-args',
    'model',
    'effort',
    'backend-variant',
    'shell',
    'title',
    'orchestrate',
    'focus'
  ],
  notes: [
    'Creates a visible terminal tab without switching focus when possible; falls back to a background handle if the UI cannot adopt it. Pass --focus to switch to it.',
    'Use this, not worktree create, for a fresh agent in the current checkout.',
    '--agent starts a runtime-managed TUI agent in the terminal, so Orca can attach launch identity; do not combine it with --command.',
    '--orchestrate (requires --agent) binds the new pane to its own Run so orchestration mail addressed to it lands in a durable run:<id> mailbox; the receipt reports it as orchestrationRunId. Without it, mail to the pane is enqueue-only and dies with the pane.',
    '--controller creates a native controller terminal (`orchestration.controller-launch.v1`): a non-agent program that holds orchestration caller identity across a runtime restart on the same PTY. It requires --command (an absolute path on a local host) and cannot combine with --agent. A controller may create Runs only through a start grant; it can never create a strict Run, become a Dispatch assignee, or occupy a grant.maxWorkers slot. An Orca host that does not advertise the capability is refused rather than given a bare shell.',
    '--shell picks the shell the terminal IS on a Windows host (cmd.exe, powershell.exe, pwsh.exe, wsl.exe, bash.exe, git-bash); --command is typed into whatever shell the host started, so `--command cmd.exe` leaves a cmd running INSIDE the default shell and exiting it drops back to that shell.',
    'A host that cannot apply --shell refuses the create rather than quietly spawning its default shell: macOS and Linux execution hosts spawn the login shell, terminals routed over SSH resolve their shell on the SSH host, a --shell that contradicts the project execution runtime (WSL vs Windows host) is refused, and an Orca host older than --shell is refused by the CLI.'
  ],
  examples: [
    'orca terminal create --json',
    'orca terminal create --worktree active --command "codex" --json',
    'orca terminal create --worktree active --agent trae --agent-args "exec --json -" --model gpt-5.6-sol --effort xhigh --backend-variant max --json',
    'orca terminal create --worktree path:/projects/myapp --title "RUNNER" --command "opencode"',
    'orca terminal create --worktree path:/projects/myapp --command "opencode" --focus',
    'orca terminal create --worktree path:C:/src/app --shell cmd.exe --json',
    'orca terminal create --worktree active --controller --command /opt/peer/controller --json'
  ]
}

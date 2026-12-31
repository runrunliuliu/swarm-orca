// Parse only a candidate SessionStart. Never treat nested tool input as a hook event.
export const CHECKOUT_CONTEXT_MESSAGE =
  'This primary checkout is read-only. Before edits, use a dedicated authorized Orca worktree. Ask for repo ID, base ref and name if unapproved. Search only within this checkout. Commit, push, merge, deploy and worktree deletion each require separate authorization.'

export function checkoutContextLines(neutral = false): string[] {
  const response = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: CHECKOUT_CONTEXT_MESSAGE
    }
  })
  return [
    'orca_context=""',
    'if [ "$ORCA_CHECKOUT_KIND" = primary ] && [ -n "$ORCA_PANE_KEY" ]; then',
    '  case "$payload" in',
    '    *SessionStart*)',
    `      if printf '%s' "$payload" | command -p python3 -I -S -c 'import json,sys; sys.exit(json.load(sys.stdin).get("hook_event_name") != "SessionStart")' 2>/dev/null; then`,
    `        orca_context='${response}'`,
    '      fi',
    '      ;;',
    '  esac',
    'fi',
    'if [ -n "$orca_context" ]; then',
    `  printf '%s\\n' "$orca_context"`,
    ...(neutral ? ['else', '  printf "{}\\n"'] : []),
    'fi'
  ]
}

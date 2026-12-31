export const ANTIGRAVITY_HOOK_BUNDLE_NAME = 'orca-status'

export const ANTIGRAVITY_EVENTS = [
  // SessionStart is a flat direct-command event whose stdout is strict protojson;
  // the managed script answers it with injectSteps (see hook-script.ts).
  {
    eventName: 'SessionStart',
    schema: 'direct',
    windowsWrapperFileName: 'antigravity-session-start.cmd'
  },
  {
    eventName: 'PreInvocation',
    schema: 'direct',
    windowsWrapperFileName: 'antigravity-pre-invocation.cmd'
  },
  {
    eventName: 'PostInvocation',
    schema: 'direct',
    windowsWrapperFileName: 'antigravity-post-invocation.cmd'
  },
  { eventName: 'Stop', schema: 'direct', windowsWrapperFileName: 'antigravity-stop.cmd' },
  // PreToolUse is the only pre-tool signal Antigravity emits; without it panes show a bare "Working" spinner (#12898).
  {
    eventName: 'PreToolUse',
    schema: 'tool',
    windowsWrapperFileName: 'antigravity-pre-tool-use.cmd'
  },
  {
    eventName: 'PostToolUse',
    schema: 'tool',
    windowsWrapperFileName: 'antigravity-post-tool-use.cmd'
  }
] as const

// Why: Antigravity requires a decision on PreToolUse and reads silence as deny (#2426).
// Per Antigravity hooks docs, "allow" is a pass-through to remaining hooks and normal permission
// policy ("auto_approve" is what bypasses prompts), whereas "ask" forces a prompt on every tool
// matched by "*" (including built-in UI tools like update_steps).
export const ANTIGRAVITY_PRE_TOOL_USE_DECISION = '{"decision":"allow"}'

export type AntigravityEvent = (typeof ANTIGRAVITY_EVENTS)[number]

export const ANTIGRAVITY_MANAGED_SCRIPT_FILE_NAMES = [
  'antigravity-hook.sh',
  'antigravity-hook.cmd',
  ...ANTIGRAVITY_EVENTS.map((event) => event.windowsWrapperFileName)
] as const

import type {
  RuntimeTerminalCreate,
  RuntimeTerminalFocus,
  RuntimeTerminalListResult,
  RuntimeTerminalRead,
  RuntimeTerminalRename,
  RuntimeTerminalShow,
  RuntimeTerminalSplit,
  RuntimeTerminalWait
} from '../../shared/runtime-types'
import type { CommandHandler } from '../dispatch'
import { shouldUseRendererBackedInteractiveTerminal } from '../codex-command-classification'
import {
  formatTerminalCreate,
  formatTerminalFocus,
  formatTerminalList,
  formatTerminalRead,
  formatTerminalRename,
  formatTerminalShow,
  formatTerminalSplit,
  formatTerminalWait,
  printResult
} from '../format'
import {
  getOptionalPositiveIntegerFlag,
  getOptionalStringFlag,
  getRequiredStringFlag
} from '../flags'
import {
  annotateOmittedHostScope,
  type WithAnnotatedHostScope
} from '../omitted-host-scope-selectors'
import { RuntimeClientError } from '../runtime-client'
import {
  isSupportedWindowsShellOverride,
  listSupportedWindowsShellOverrides
} from '../../shared/windows-terminal-shell'
import { TERMINAL_CREATE_SHELL_SELECTION_RUNTIME_CAPABILITY } from '../../shared/protocol-version'
import {
  CONTROLLER_LAUNCH_RUNTIME_CAPABILITY,
  CONTROLLER_LAUNCH_SCHEMA_VERSION,
  CONTROLLER_LAUNCH_UNSUPPORTED_CODE
} from '../../shared/controller-launch'
import { isAbsolute } from 'node:path'
import { isTuiAgent } from '../../shared/tui-agent-config'
import {
  getBrowserWorktreeSelector,
  getOptionalWorktreeSelector,
  getRequiredWorktreeSelector,
  getTerminalHandle
} from '../selectors'
import { terminalCloseHandler } from './terminal-close'
import { terminalSendHandler } from './terminal-send'
import { terminalWaitStartupHandler } from './terminal-wait-startup'

// Why: terminal wait legitimately needs to outlive the CLI's default RPC
// timeout. Even without an explicit server timeout, the client must allow
// long waits instead of failing at the generic 15s transport cap.
const DEFAULT_TERMINAL_WAIT_RPC_TIMEOUT_MS = 5 * 60 * 1000

const terminalFocusHandler: CommandHandler = async ({ flags, client, cwd, json }) => {
  const result = await client.call<{ focus: RuntimeTerminalFocus }>('terminal.focus', {
    terminal: await getTerminalHandle(flags, cwd, client),
    navigation: 'host'
  })
  printResult(result, json, formatTerminalFocus)
}

export const TERMINAL_HANDLERS: Record<string, CommandHandler> = {
  'terminal list': async ({ flags, client, cwd, json }) => {
    const result = await client.call<WithAnnotatedHostScope<RuntimeTerminalListResult>>(
      'terminal.list',
      {
        worktree: await getOptionalWorktreeSelector(flags, 'worktree', cwd, client),
        limit: getOptionalPositiveIntegerFlag(flags, 'limit'),
        // Why: agent JSON calls dominate; topology stays available through an explicit opt-in.
        includeVisualLayouts: !json || flags.has('include-visual-layouts')
      }
    )
    await annotateOmittedHostScope(client, result.result)
    printResult(result, json, formatTerminalList)
  },
  'terminal show': async ({ flags, client, cwd, json }) => {
    const result = await client.call<{ terminal: RuntimeTerminalShow }>('terminal.show', {
      terminal: await getTerminalHandle(flags, cwd, client)
    })
    printResult(result, json, formatTerminalShow)
  },
  'terminal read': async ({ flags, client, cwd, json }) => {
    const cursorFlag = getOptionalStringFlag(flags, 'cursor')
    const cursor =
      cursorFlag !== undefined && /^\d+$/.test(cursorFlag)
        ? Number.parseInt(cursorFlag, 10)
        : undefined
    if (cursorFlag !== undefined && cursor === undefined) {
      throw new RuntimeClientError('invalid_argument', '--cursor must be a non-negative integer')
    }
    const screen = flags.get('screen') === true
    // Why: a cursor pages through accumulated output. A screen read is the current frame and has
    // nothing behind it to page, so accepting both would imply history that is not there.
    if (screen && cursorFlag !== undefined) {
      throw new RuntimeClientError(
        'invalid_argument',
        '--screen reads the current rendered screen, which has no cursor to page from. Use --cursor without --screen to page through accumulated output.'
      )
    }
    const result = await client.call<{ terminal: RuntimeTerminalRead }>('terminal.read', {
      terminal: await getTerminalHandle(flags, cwd, client),
      ...(cursor !== undefined ? { cursor } : {}),
      ...(screen ? { screen: true } : {}),
      limit: getOptionalPositiveIntegerFlag(flags, 'limit')
    })
    // Why: an older host drops the unknown `screen` param and answers with its ordinary stream
    // read, which carries no source. Returning that silently is the exact failure this flag
    // exists to prevent, so refuse rather than hand back the other question's answer.
    if (screen && result.result.terminal.source === undefined) {
      throw new RuntimeClientError(
        'incompatible_runtime',
        'This Orca host does not support --screen reads, so it answered with accumulated output instead of the rendered screen. Update Orca on the host, or drop --screen to read accumulated output deliberately.'
      )
    }
    printResult(result, json, formatTerminalRead)
  },
  'terminal send': terminalSendHandler,
  'terminal wait-startup': terminalWaitStartupHandler,
  'terminal wait': async ({ flags, client, cwd, json }) => {
    const timeoutMs = getOptionalPositiveIntegerFlag(flags, 'timeout-ms')
    const result = await client.call<{ wait: RuntimeTerminalWait }>(
      'terminal.wait',
      {
        terminal: await getTerminalHandle(flags, cwd, client),
        for: getRequiredStringFlag(flags, 'for'),
        timeoutMs
      },
      {
        timeoutMs: timeoutMs ? timeoutMs + 5000 : DEFAULT_TERMINAL_WAIT_RPC_TIMEOUT_MS
      }
    )
    printResult(result, json, formatTerminalWait)
    if (result.result.wait.satisfied === false) {
      // Why: callers commonly chain `terminal wait && terminal send`; a
      // structured blocked result is still an unsatisfied wait condition.
      process.exitCode = 1
    }
  },
  'terminal stop': async ({ flags, client, cwd, json }) => {
    const result = await client.call<{ stopped: number }>('terminal.stop', {
      worktree: await getRequiredWorktreeSelector(flags, 'worktree', cwd, client)
    })
    printResult(result, json, (value) => `Stopped ${value.stopped} terminals.`)
  },
  'terminal rename': async ({ flags, client, cwd, json }) => {
    const result = await client.call<{ rename: RuntimeTerminalRename }>('terminal.rename', {
      terminal: await getTerminalHandle(flags, cwd, client),
      title: getOptionalStringFlag(flags, 'title') ?? null
    })
    printResult(result, json, formatTerminalRename)
  },
  'terminal create': async ({ flags, client, cwd, json }) => {
    if (client.isRemote && !flags.has('worktree')) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Remote terminal create requires --worktree because the client cwd cannot identify a server worktree.'
      )
    }
    const command = getOptionalStringFlag(flags, 'command')
    const agent = getOptionalStringFlag(flags, 'agent')
    const controller = flags.get('controller') === true
    if (agent !== undefined && !isTuiAgent(agent)) {
      throw new RuntimeClientError('invalid_argument', `Unknown TUI agent: ${agent}`)
    }
    const agentArgs = getOptionalStringFlag(flags, 'agent-args')
    const model = getOptionalStringFlag(flags, 'model')
    const effort = getOptionalStringFlag(flags, 'effort')
    const backendVariant = getOptionalStringFlag(flags, 'backend-variant')
    if (agent !== undefined && command !== undefined) {
      throw new RuntimeClientError('invalid_argument', '--agent cannot combine with --command')
    }
    if (controller && agent !== undefined) {
      throw new RuntimeClientError(
        'invalid_argument',
        '--controller cannot combine with --agent: a controller is a non-agent program, and an agent launch would attach a different identity to the terminal.'
      )
    }
    if (controller && command === undefined) {
      throw new RuntimeClientError(
        'invalid_argument',
        '--controller requires --command: a controller terminal runs a specific program, not an interactive shell.'
      )
    }
    if (controller && !client.isRemote && command !== undefined && !isAbsolute(command)) {
      throw new RuntimeClientError(
        'invalid_argument',
        '--controller requires --command to be an absolute path on the execution host, so the controller program cannot be resolved from whatever shell state happens to exist.'
      )
    }
    if (agent === undefined && (agentArgs || model || effort || backendVariant)) {
      throw new RuntimeClientError(
        'invalid_argument',
        '--agent-args, --model, --effort and --backend-variant require --agent'
      )
    }
    if (effort !== undefined && model === undefined) {
      throw new RuntimeClientError('invalid_argument', '--effort requires --model')
    }
    if (backendVariant !== undefined && model === undefined) {
      throw new RuntimeClientError('invalid_argument', '--backend-variant requires --model')
    }
    const orchestrate = flags.get('orchestrate') === true
    if (orchestrate && agent === undefined) {
      throw new RuntimeClientError(
        'invalid_argument',
        '--orchestrate requires --agent: a bare shell or controller pane has no agent mailbox to orchestrate.'
      )
    }
    const useRendererBackedInteractiveTerminal =
      !controller && !client.isRemote && shouldUseRendererBackedInteractiveTerminal(command)
    const focus = flags.get('focus') === true
    const shell = getOptionalStringFlag(flags, 'shell')
    if (controller && shell !== undefined) {
      throw new RuntimeClientError(
        'invalid_argument',
        '--controller cannot combine with --shell: the controller program is the terminal process, and a shell override would wrap it in another one.'
      )
    }
    if (controller) {
      // Why a capability gate instead of sending the param hopefully: an older host strips
      // `controllerLaunch` and hands back a healthy bare shell with no caller identity at all.
      // Nothing in that reply says the role was ignored, so a controller that trusted it would
      // only discover the loss when its first Run create is refused.
      const status = await client.getCliStatus()
      if (!status.result.runtime.reachable) {
        throw new RuntimeClientError(
          'runtime_unavailable',
          'Orca could not verify controller launch support on the execution host, so no terminal was created. Wait for the execution host to become reachable and retry.'
        )
      }
      if (
        status.result.runtime.capabilities?.includes(CONTROLLER_LAUNCH_RUNTIME_CAPABILITY) !== true
      ) {
        throw new RuntimeClientError(
          CONTROLLER_LAUNCH_UNSUPPORTED_CODE,
          'This Orca host does not support controller terminals (orchestration.controller-launch.v1) and would create a bare shell that can never hold orchestration identity instead. No terminal was created; update Orca on the execution host.'
        )
      }
    }
    if (shell !== undefined) {
      if (!isSupportedWindowsShellOverride(shell)) {
        throw new RuntimeClientError(
          'invalid_argument',
          `--shell must be one of: ${listSupportedWindowsShellOverrides().join(', ')}`
        )
      }
      // Why refused rather than sent hopefully: an older host strips the unknown param and hands
      // back a healthy terminal running its DEFAULT shell. Nothing in that reply says the shell
      // was ignored, so a caller that wanted cmd would drive a PowerShell session believing it won.
      const status = await client.getCliStatus()
      // An unreachable host reports no capabilities at all; that is not evidence it lacks --shell.
      if (!status.result.runtime.reachable) {
        throw new RuntimeClientError(
          'runtime_unavailable',
          'Orca could not verify --shell support on the execution host, so no terminal was created. Wait for the execution host to become reachable and retry.'
        )
      }
      if (
        status.result.runtime.capabilities?.includes(
          TERMINAL_CREATE_SHELL_SELECTION_RUNTIME_CAPABILITY
        ) !== true
      ) {
        throw new RuntimeClientError(
          'incompatible_runtime',
          'This Orca host does not support --shell, and would silently create a terminal running its default shell instead. No terminal was created; update Orca on the execution host.'
        )
      }
    }
    const result = await client.call<{ terminal: RuntimeTerminalCreate }>('terminal.create', {
      worktree: await getBrowserWorktreeSelector(flags, cwd, client),
      command,
      startupAgent: agent,
      ...(agentArgs !== undefined ? { agentArgs } : {}),
      ...(model || effort || backendVariant
        ? {
            launchPreferences: {
              ...(model ? { model } : {}),
              ...(effort ? { effort } : {}),
              ...(backendVariant ? { backendVariant } : {})
            }
          }
        : {}),
      ...(shell !== undefined ? { shell } : {}),
      ...(controller
        ? { controllerLaunch: { schemaVersion: CONTROLLER_LAUNCH_SCHEMA_VERSION } }
        : {}),
      title: getOptionalStringFlag(flags, 'title'),
      ...(orchestrate ? { orchestrate: true } : {}),
      // Why: interactive local agent TUIs need the renderer-backed terminal
      // path for browser-side features, but CLI creates must stay backgrounded
      // unless the caller explicitly asks for focus.
      focus,
      ...(focus ? { presentation: 'focused' } : {}),
      ...(useRendererBackedInteractiveTerminal ? { rendererBacked: true, activate: focus } : {})
    })
    printResult(result, json, formatTerminalCreate)
  },
  // `focus` resolves to this canonical path via CommandSpec.aliases before dispatch.
  'terminal switch': terminalFocusHandler,
  'terminal close': terminalCloseHandler,
  'terminal split': async ({ flags, client, cwd, json }) => {
    const directionFlag = getOptionalStringFlag(flags, 'direction')
    if (
      directionFlag !== undefined &&
      directionFlag !== 'horizontal' &&
      directionFlag !== 'vertical'
    ) {
      throw new RuntimeClientError('invalid_argument', '--direction must be horizontal or vertical')
    }
    const result = await client.call<{ split: RuntimeTerminalSplit }>('terminal.split', {
      terminal: await getTerminalHandle(flags, cwd, client),
      direction: directionFlag,
      command: getOptionalStringFlag(flags, 'command')
    })
    printResult(result, json, formatTerminalSplit)
  }
}

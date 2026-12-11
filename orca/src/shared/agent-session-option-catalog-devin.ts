import { hasFlag } from './agent-cli-flag-detection'
import { removeAgentArgOption } from './agent-session-option-agent-args'
import type { AgentSessionOptionCatalog } from './agent-session-option-catalog-types'
import {
  parseDevinModelFamilies,
  DEVIN_MODEL_LIST_ARGS
} from './devin-model-list-probe'

/** Devin's `--model` takes a model UID or family name from the account catalog
 *  (`devin models`); there is no user models.json to read. The seed lists the
 *  families this deployment delivers against so the picker is usable before
 *  the host probe answers; `listModels` then overlays the account's real
 *  family list — family slugs are stable handles, `family_uid`s are dated
 *  snapshots that rotate. */
export const DEVIN_SESSION_OPTION_CATALOG: AgentSessionOptionCatalog = {
  supportsWorkerLaunchPreferences: true,
  models: [
    { id: 'swe-2-flash', label: 'SWE-2 Flash', options: [] },
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', options: [] },
    { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', options: [] }
  ],
  modelApply: {
    launchArgs: (value) => ['--model', String(value)],
    agentArgsOverride: (tokens) => hasFlag(tokens, ['--model']),
    removeAgentArgs: (tokens) => removeAgentArgOption(tokens, ['--model'])
  },
  listModels: {
    command: DEVIN_MODEL_LIST_ARGS.join(' '),
    parse: (stdout) =>
      parseDevinModelFamilies(stdout).map((model) => ({ ...model, options: [] }))
  }
}

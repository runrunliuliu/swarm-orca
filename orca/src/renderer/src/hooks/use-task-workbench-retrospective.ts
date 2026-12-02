import { useEffect, useMemo, useState } from 'react'
import { translate } from '@/i18n/i18n'
import { projectTaskWorkbenchRetrospective } from '@/lib/task-workbench/task-workbench-retrospective'
import type { TaskWorkbenchRetrospectiveView } from '@/components/task-workbench/task-workbench-view'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host'
import type { ExecutionHostId } from '../../../shared/execution-host'
import type { TaskWorkbenchRetrospectiveAnswer } from '../../../shared/task-workbench-retrospective-types'

/**
 * The renderer's only edge to the read-only retrospective channel (README
 * §7.14.2, task source item 1).
 *
 * The main process already answered the hard questions — which index rows are
 * `ok`, when a digest stopped matching, when no archive root is configured
 * (§7.14.3). This hook therefore does one thing: ask once for the page's issue
 * and hand the answer to the projection, which is pure and lives in
 * `lib/task-workbench/`. It reads no file, recomputes no digest and keeps no copy
 * of the answer in a store.
 *
 * Four rules it must not break:
 *
 * 1. **Pending is not `unknown`.** While the call is in flight (or before the
 *    first answer for this issue landed) the view is `null`, so the panel renders
 *    no face at all. The design's `unknown` token means "nobody ever declared a
 *    report", and printing it during a read would turn a slow disk into a false
 *    "this task never ran" claim (§7.14.3).
 * 2. **The query key is the issue number** — `retrospective_index._matches`'
 *    own rule. A page that names no issue (a PR page, §7.12 A3, or a local task)
 *    does not guess one: it asks nothing and the face stays absent.
 * 3. **A late answer never lands.** Unmount or a newer issue flips the cancelled
 *    flag, and the resolved answer is dropped instead of setting state on a gone
 *    component or over a newer query.
 * 4. **A remote task is not a never-run task.** The archive root this channel
 *    reads is the local one (issue #123 answers from this host's filesystem), so
 *    asking about a task whose workspaces run elsewhere would read a local index
 *    that cannot know it and print `未运行` — a false state. When every workspace
 *    agrees on one non-local host, this hook asks nothing and projects `remote`
 *    with its own reason sentence. Mixed hosts are not resolved by guessing: the
 *    caller passes `null` (`retrospectiveExecutionHost`) and the local question
 *    is asked, which is the only one this build can ask (§7.14.3, §7.14.5).
 *
 * A rejected invoke is deliberately *not* remapped into `unverified`: `unverified`
 * is the main process' verdict about the archive's bytes, and this renderer did
 * not read any. The face stays absent, which claims nothing.
 */

export type TaskWorkbenchRetrospectiveHookArgs = {
  /** The page's own issue number; `null` disables the read. */
  issue: number | null
  /** The execution host this task's workspaces agree on, or `null` for "local or
   *  undecided". Required so a caller cannot forget the question and silently
   *  read a local archive for a remote task. */
  executionHost: ExecutionHostId | null
}

export type TaskWorkbenchRetrospectiveHook = {
  /** True once a read for the current issue is expected but has not landed. */
  pending: boolean
  /** `null` while pending, disabled, failed, or when no read applies. An absent
   *  view means "this face has nothing to say", never "nothing was found". */
  view: TaskWorkbenchRetrospectiveView | null
}

/** One landed answer together with the issue it answers, so a newer issue can
 *  never be shown the older issue's report. */
type LandedAnswer = { issue: number; view: TaskWorkbenchRetrospectiveView | null }

function project(answer: TaskWorkbenchRetrospectiveAnswer): TaskWorkbenchRetrospectiveView {
  return projectTaskWorkbenchRetrospective(answer)
}

const REMOTE_REASON_KEY = 'auto.components.TaskWorkbenchRetrospective.remoteReason'

/** `remote` is a fact, not an absence: it says the archive is on the task's own
 *  execution host, so this client has nothing to read — never that no report
 *  exists (§7.14.3, §7.14.5). The sentence is the same catalog entry the face
 *  shows, so no second copy of the wording lives here. */
function remoteProjection(): TaskWorkbenchRetrospectiveView {
  return {
    state: 'remote',
    answer: translate(
      REMOTE_REASON_KEY,
      'The retrospective archive lives on this task’s execution host, so this client cannot read it.'
    ),
    rows: [],
    noneReasons: [],
    skippedLines: [],
    tailIncomplete: false
  }
}

/** The one execution host every workspace agrees on, or `null` when they
 *  disagree — and `null` also covers "local", because an absent id is the
 *  pre-preload default and the local main process is the only archive this build
 *  can read. Two different hosts are not resolved here: picking one would be a
 *  guess about which archive the task ran against (§7.14.3). */
export function retrospectiveExecutionHost(
  workspaces: readonly { executionHostId?: ExecutionHostId | null }[]
): ExecutionHostId | null {
  let agreed: ExecutionHostId | null = null
  for (const workspace of workspaces) {
    const host = workspace.executionHostId ?? LOCAL_EXECUTION_HOST_ID
    if (agreed === null) {
      agreed = host
    } else if (agreed !== host) {
      return null
    }
  }
  return agreed === LOCAL_EXECUTION_HOST_ID ? null : agreed
}

export function useTaskWorkbenchRetrospective({
  issue,
  executionHost
}: TaskWorkbenchRetrospectiveHookArgs): TaskWorkbenchRetrospectiveHook {
  const [landed, setLanded] = useState<LandedAnswer | null>(null)
  const remote = executionHost !== null && executionHost !== LOCAL_EXECUTION_HOST_ID
  // Memoised so the panel's merge sees a stable view for a stable host, instead
  // of a fresh object on every render.
  const remoteView = useMemo<TaskWorkbenchRetrospectiveView | null>(
    () => (remote ? remoteProjection() : null),
    [remote]
  )

  useEffect(() => {
    if (issue === null || remoteView !== null) {
      return
    }
    let cancelled = false
    // A build without the preload bridge (the browser shell, a unit test that
    // did not stub it) has no channel to ask, so it asks nothing instead of
    // reporting a state the main process never produced.
    const bridge = globalThis.window?.api?.taskWorkbench
    if (!bridge) {
      // Recorded as answered-with-nothing rather than left pending forever: a
      // permanently pending read would keep the face unmounted for no visible
      // reason.
      setLanded({ issue, view: null })
      return
    }
    void bridge.retrospective({ issue }).then(
      (answer) => {
        if (cancelled) {
          return
        }
        setLanded({ issue, view: project(answer) })
      },
      () => {
        if (cancelled) {
          return
        }
        setLanded({ issue, view: null })
      }
    )
    return () => {
      cancelled = true
    }
  }, [issue, remoteView])

  if (issue === null) {
    return { pending: false, view: null }
  }
  if (remoteView !== null) {
    return { pending: false, view: remoteView }
  }
  if (landed === null || landed.issue !== issue) {
    return { pending: true, view: null }
  }
  return { pending: false, view: landed.view }
}

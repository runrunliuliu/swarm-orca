/**
 * Read-only "completed issues per day" channel for the Token Stats overview (issue #399).
 *
 * The source is the delivery evidence archive index (`<archive root>/index.jsonl`, appended by
 * `swarm/delivery_archive.py`): one line per delivery decision. A row with `kind: "archive"` or
 * `kind: "none"` and a positive integer `issue` is one completed issue delivery; cancelled work
 * and PRs never reach the archive step, and `trial` rows carry no `issue`. The same issue
 * reopened and delivered again produces another row — the renderer dedupes per (local day,
 * issue), so a re-completion on a later day counts on that day.
 *
 * `state: "ok"` means the index was read (a missing file is an empty, confirmed history);
 * `state: "unavailable"` means there is no archive root configured or the index could not be
 * read — the chart must render "unavailable", never a fake zero series.
 */

export const TASK_WORKBENCH_COMPLETED_ISSUES_CHANNEL = 'taskWorkbench:completedIssues'

export type CompletedIssueEvent = {
  issue: number
  /** ISO-8601 timestamp copied verbatim from the index row's `created_at`. */
  completedAt: string
}

export type TaskWorkbenchCompletedIssuesAnswer =
  | {
      state: 'ok'
      events: CompletedIssueEvent[]
      /** The file's last line did not end with a newline: a crash fragment may hide recent rows. */
      tailIncomplete: boolean
    }
  | { state: 'unavailable'; reason: string }

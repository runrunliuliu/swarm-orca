// Delivery semantics a send receipt states in machine-readable form, kept beside the routing
// decision that produces them so every send path publishes the same addendum.

export type SendRecipientWarning = {
  code:
    | 'legacy_terminal_recipient'
    | 'recipient_run_bound_redirect'
    | 'recipient_unreachable'
    | 'recipient_ambiguous'
    | 'recipient_run_mismatch'
  recipient: string
  message: string
}

/**
 * `enqueue_only` names a recipient with no push channel: the row is durable, nothing types a
 * pointer into that pane, and `delivered_at` stays NULL before and after the recipient reads it,
 * so it cannot tell queued from taken. Its absence means the runtime will attempt the normal
 * mailbox nudge.
 */
export type SendReceiptDelivery = 'enqueue_only'

export type SendReceiptFields = {
  warnings?: SendRecipientWarning[]
  delivery?: SendReceiptDelivery
  nextSteps?: string[]
}

/** Every send path shares one receipt addendum, so a new field cannot reach only some of them. */
export type SendReceipt = <T extends object>(receipt: T) => T & SendReceiptFields

/**
 * The receipt for a bare live terminal (#235). A `term_*` address has no pointer channel, so
 * `accepted` only ever means enqueued: the warning names the missing nudge, and the next steps
 * name the two exits that change the outcome.
 */
export function enqueueOnlyReceipt(handle: string): {
  delivery: SendReceiptDelivery
  nextSteps: string[]
  warning: SendRecipientWarning
} {
  return {
    delivery: 'enqueue_only',
    nextSteps: [
      // Why "plain shell": inside an injected agent session `--terminal` is a caller identity, so
      // naming another handle is refused (`consumer_fenced`) before the RPC is sent.
      `Recipient side: run \`orca orchestration check\` in the ${handle} pane (or, from a plain shell, \`orca orchestration check --terminal ${handle}\`) to read the queued mail.`,
      // Why not "run run-create": both commands bind the *invoking* terminal, so a sender running
      // them from its own pane would bind the wrong one, and run-create needs an objective.
      'Sender side: for a nudged delivery, bind that pane to a Run from its own pane ' +
        '(`orca orchestration run-create --objective "<objective>"`, or `orca orchestration run-use --id <run_id>`) ' +
        'and resend to `run:<id>`.'
    ],
    warning: {
      code: 'legacy_terminal_recipient',
      recipient: handle,
      message:
        `${handle} is a live terminal-only mailbox. Nothing nudges that pane: the message waits ` +
        `in its mailbox until ${handle} runs \`orca orchestration check\` itself. ` +
        '`check --peek` returns unread mail only, so use `check --all` to replay a message that ' +
        // Why the bound: `--all` reads the 100 most recent rows, so it is not full history.
        'was already read (the 100 most recent). Delivery is not durable after that terminal closes; prefer run:<id> or dispatch:<id>.'
    }
  }
}

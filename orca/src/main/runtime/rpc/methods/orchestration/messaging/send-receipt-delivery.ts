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
      `Recipient side: run \`orca orchestration check --terminal ${handle}\` (or plain \`check\` in that pane) to read the queued mail.`,
      'Sender side: for a nudged delivery, bind that pane to a Run (`orca orchestration run-create`, or `orca orchestration run-use --id <run_id>`) and resend to `run:<id>`.'
    ],
    warning: {
      code: 'legacy_terminal_recipient',
      recipient: handle,
      message:
        `${handle} is a live terminal-only mailbox. Nothing nudges that pane: the message waits ` +
        `in its mailbox until ${handle} runs \`orca orchestration check\` itself. ` +
        '`check --peek` returns unread mail only, so use `check --all` to replay a message that ' +
        'was already read. Delivery is not durable after that terminal closes; prefer run:<id> or dispatch:<id>.'
    }
  }
}

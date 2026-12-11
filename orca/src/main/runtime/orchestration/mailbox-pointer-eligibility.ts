import { ORCHESTRATION_DELIVERY_BATCH_LIMIT, type MessageRow, type OrchestrationDb } from './db'

export type OrchestrationMessageWaiter = { typeFilter: string[] | undefined }

export function messageTypeHasOrchestrationWaiter(
  waiters: ReadonlySet<OrchestrationMessageWaiter> | undefined,
  messageType: string
): boolean {
  for (const waiter of waiters ?? []) {
    if (!waiter.typeFilter || waiter.typeFilter.includes(messageType)) {
      return true
    }
  }
  return false
}

export function hasUnfilteredOrchestrationWaiter(
  waiters: ReadonlySet<OrchestrationMessageWaiter> | undefined
): boolean {
  for (const waiter of waiters ?? []) {
    if (!waiter.typeFilter) {
      return true
    }
  }
  return false
}

export function orchestrationPointerExcludedTypes(
  waiters: ReadonlySet<OrchestrationMessageWaiter> | undefined,
  reservedTypes: ReadonlySet<string> | undefined
): string[] {
  const excludedTypes = new Set(reservedTypes)
  for (const waiter of waiters ?? []) {
    for (const type of waiter.typeFilter ?? []) {
      excludedTypes.add(type)
    }
  }
  return [...excludedTypes]
}

/**
 * The rows a pointer may carry right now.
 *
 * Both delivery lanes — bytes into a PTY, a turn into a structured session — select their batch
 * identically and differ only in what they do with it, so the selection lives here rather than
 * being kept in step in two copies. An unfiltered waiter owns the whole mailbox and yields an
 * empty batch: a caller blocked in `check --wait` preempts pointer delivery entirely.
 *
 * Type exclusion is exact in SQL and no post-filter is owed. The unfiltered case returns above, so
 * every remaining waiter contributes a concrete type list, and `messages.type` is TEXT with no
 * NOCASE collation — `NOT IN` is the same byte-exact test JS would repeat. Selection is synchronous
 * throughout, so no waiter can register partway through it either.
 */
export function selectOrchestrationPointerBatch(input: {
  db: OrchestrationDb
  mailboxHandle: string
  waiters: ReadonlySet<OrchestrationMessageWaiter> | undefined
  reservedTypes: ReadonlySet<string> | undefined
}): MessageRow[] {
  if (hasUnfilteredOrchestrationWaiter(input.waiters)) {
    return []
  }
  return input.db.getUndeliveredUnreadMessages(input.mailboxHandle, undefined, {
    excludeTypes: orchestrationPointerExcludedTypes(input.waiters, input.reservedTypes),
    limit: ORCHESTRATION_DELIVERY_BATCH_LIMIT
  })
}

/**
 * Whether an open Delivery already covers every row, i.e. none of them arrived after it opened.
 * Such mail is not worth a pointer — `check` shows it from the Delivery. Rows that arrived later
 * are invisible there until the batch is acked (`newerUnreadCount`), so their pointer is what
 * used to deadlock the mailbox behind an unacked batch (#237). False with no open Delivery.
 */
export function unreadCoveredByOutstandingDelivery(
  db: OrchestrationDb | null,
  mailboxHandle: string,
  messages: readonly { id: string; type: string }[]
): boolean {
  const outstanding = db?.getOutstandingMailboxDelivery?.(mailboxHandle)
  if (!outstanding) {
    return false
  }
  const covered = new Set(JSON.parse(outstanding.message_ids) as string[])
  return messages.every((message) => covered.has(message.id))
}

export function shouldReleaseOrchestrationPointer(
  db: OrchestrationDb | null,
  mailboxHandle: string,
  messages: readonly { id: string; type: string }[],
  waiters: ReadonlySet<OrchestrationMessageWaiter> | undefined
): boolean {
  if (unreadCoveredByOutstandingDelivery(db, mailboxHandle, messages)) {
    return true
  }
  if (messages.some((message) => messageTypeHasOrchestrationWaiter(waiters, message.type))) {
    return true
  }
  return !(
    db?.areUnreadMessages?.(
      mailboxHandle,
      messages.map((message) => message.id)
    ) ?? true
  )
}

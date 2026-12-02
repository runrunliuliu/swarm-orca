/**
 * The update-status vocabulary that survives the removal of desktop auto-update.
 *
 * It is no longer produced by this app: nothing here checks, downloads or installs an app update.
 * It stays because it is the wire format of the remote-runtime update RPCs (`updater.getStatus` /
 * `updater.check` / `updater.download` / `updater.install`), which a paired client still speaks to a
 * host that does implement them. Fields the removed desktop updater alone filled — the changelog,
 * the Linux package recovery block, the nudge id and the update source — are gone with it.
 */

export type UpdateCheckOptions = {
  includePrerelease?: boolean
  includePerfPrerelease?: boolean
}

export type UpdateStatus =
  | { state: 'idle' }
  | { state: 'checking'; userInitiated?: boolean }
  | { state: 'available'; version: string }
  | { state: 'not-available'; userInitiated?: boolean }
  | { state: 'downloading'; percent: number; version: string }
  | { state: 'downloaded'; version: string }
  | {
      state: 'error'
      message: string
      /** Known download/install target; absent for check-time failures and older hosts. */
      version?: string
      /** Omitted by older hosts and for failures whose retryability is unknown. */
      retryable?: boolean
      userInitiated?: boolean
    }

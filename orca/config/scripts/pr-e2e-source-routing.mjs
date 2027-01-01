import process from 'node:process'
import { pathToFileURL } from 'node:url'

const isProductSource = (file) => !/\.test\.tsx?$/.test(file)

// Why config/patches: the xterm fork owns the helper textarea an input method attaches to, so a
// patch edit can break composition without touching a file named "ime".
const NATIVE_IME_PRODUCT_SOURCE =
  /^(?:config\/patches\/|src\/shared\/terminal-unicode-provider\.ts$|src\/renderer\/src\/lib\/pane-manager\/terminal-ime-|src\/renderer\/src\/components\/terminal-pane\/(?:terminal-ime-|terminal-ios-hangul-|xterm-bypass-policy))/

/** The harness itself: the session runner, the boundary probes, and the native specs. */
const NATIVE_IME_HARNESS =
  /^(?:config\/scripts\/focus-nested-wayland-terminal\.sh$|config\/scripts\/(?:run-terminal-ibus-hangul-e2e|terminal-ime-engagement-receipt)\.mjs$|tests\/e2e\/terminal-ime-(?:boundary-probe|byte-reader|engagement-receipt)\.ts$|tests\/e2e\/terminal-(?:ibus-hangul|hangul-terminating-digit|macos-2set-korean)-native\.spec\.ts$)/

export const PR_E2E_SOURCE_ROUTES = [
  {
    id: 'task-workbench.remote-only-record',
    specs: ['tests/e2e/task-workbench-remote-only-record.spec.ts'],
    // Exact paths make narrowing any issue-67 seam an explicit contract change.
    matches: (file) =>
      isProductSource(file) &&
      new Set([
        'src/main/runtime/orca-runtime-pty-foreground-process-reads.ts',
        'src/main/runtime/rpc/methods/task-records.ts',
        'src/renderer/src/components/task-workbench/TaskWorkbenchHistory.tsx',
        'src/renderer/src/components/task-workbench/TaskWorkbenchPanel.tsx',
        'src/renderer/src/components/task-workbench/task-workbench-record-source-notice.tsx',
        'src/renderer/src/components/task-workbench/task-workbench-view.ts',
        'src/renderer/src/hooks/task-record-repo-catalog-cache.ts',
        'src/renderer/src/hooks/use-task-record-repo-candidates.ts',
        'src/renderer/src/hooks/use-task-record-sources.ts',
        'src/renderer/src/hooks/use-task-records-remote.ts',
        'src/renderer/src/hooks/use-task-workbench-view.ts',
        'src/renderer/src/lib/task-workbench/task-workbench-history-merge.ts',
        'src/renderer/src/lib/task-workbench/task-workbench-record-repo-candidates.ts',
        'src/renderer/src/lib/task-workbench/task-workbench-record-repo-match.ts',
        'src/renderer/src/lib/task-workbench/task-workbench-record-source-view.ts',
        'src/renderer/src/lib/task-workbench/task-workbench-record-sources.ts'
      ]).has(file)
  },
  {
    // Why the whole kit directory: one declarative world builds the runtimes, the proxy, the
    // identity fixture and the seeded records for every consumer, so a primitive change invalidates
    // all of them at once — the failure would otherwise wait for a spec edit to be swept. The two
    // task-workbench specs are consumers too (they import the paired-page helper), and a kit
    // change can strand their DOM waits.
    // The issue-67 consumer is named because it also imports the paired-page helper, so changing
    // that helper must re-run its pre-kit DOM waits as well as the `sim-*` scenarios. The
    // recording spec is named because it is the one `sim-*` file that exercises the recorder
    // directly: a recorder change must select it, and it is skipped unless its opt-in lane is set
    // (`OPT_IN_E2E_LANES`), so naming it costs a no-op in the default lane.
    //
    // `npm_config_verify_deps_before_run=false` alone did not stop global setup's `pnpm run
    // prepare:cli-output` from running an install/postinstall pass against the shared tree. A lane
    // sharing `orca/node_modules` must put a bounded `pnpm` shim in a temporary `bin/` first on
    // `PATH`; it may accept only exactly `pnpm run prepare:cli-output`, run `verify-cli-bin.mjs`
    // and `install-dev-cli.mjs` directly, and exit 64 otherwise. Without that shim (or a private
    // dependency tree), global setup can mutate the tree underneath another worktree.
    //
    // Fresh W16 measurements on one prebuilt E2E output at `--workers=1`: the six files passed in
    // 221.446 s in one Playwright invocation and in 228.090 s as six separate invocations. The
    // exact six-spec guard prices route breadth; wall time varies with host load and with whether
    // global setup is amortized across the files.
    //
    // Deliberately absent from `specs`: the kit's own `*.unit.test.ts` files. They are vitest
    // files, and the changed-e2e lane hands this list to Playwright, which answers "Error: No
    // tests found" for them (`--list` on one reproduces it) — the same reason
    // `browser-network.ssh-docker-route` names a vitest file only because e2e.yml excludes it from
    // changed-e2e. `tests/e2e/**/*.unit.test.ts` already puts them in the unit lane, which the
    // contract test asserts instead of claiming here.
    id: 'sim-remote.kit',
    specs: [
      'tests/e2e/sim-identity-mismatch.spec.ts',
      'tests/e2e/sim-network-cut-degrade.spec.ts',
      'tests/e2e/sim-network-degraded-read.spec.ts',
      'tests/e2e/sim-record-shapes.spec.ts',
      'tests/e2e/sim-topology-partial-failure.spec.ts',
      'tests/e2e/sim-remote-recording.spec.ts',
      'tests/e2e/task-workbench-remote-only-record.spec.ts'
    ],
    // Why `evidence-capture.ts` is **not** in this route: it is lane-B helper code, but the specs
    // that import it are the two worktree-lineage fixtures, which run on the real app and not on
    // the kit's paired runtime. Listing it here selected six kit specs that never import it and
    // left its two real consumers unselected (review F6). Its own route is below, derived in the
    // guard from the specs that actually import it.
    matches: (file) =>
      file.startsWith('tests/e2e/helpers/sim-remote/') ||
      file === 'tests/e2e/helpers/task-workbench-paired-page.ts'
  },
  {
    id: 'agent-acceptance.scripted-workers',
    specs: ['tests/e2e/agent-acceptance.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      (file.startsWith('src/main/runtime/rpc/methods/orchestration/worker/') ||
        file.startsWith('src/main/runtime/rpc/methods/orchestration/messaging/') ||
        file.startsWith('tests/e2e/fixtures/agent-acceptance/') ||
        file === 'tests/e2e/helpers/agent-acceptance-report.ts')
  },
  {
    // Why its own route: the authority is the helper, and its consumers are not kit scenarios.
    // `evidence-capture.ts` is the one call a spec makes for lane-B screenshots and optional
    // recording. The guard derives its consumers from the files and fails in both directions, so
    // this list is the answer to "who must re-run when the helper changes" and a new consumer
    // cannot land without re-pricing the lane.
    //
    id: 'worktree.lineage-evidence-capture',
    specs: [
      'tests/e2e/agent-acceptance.spec.ts',
      'tests/e2e/agent-picker-recommended-row.spec.ts',
      'tests/e2e/auto-evolve-verifiable-launch.spec.ts',
      'tests/e2e/issue-161-mirrored-working-status-settle.spec.ts',
      'tests/e2e/peer-compose-task-launch-ui.spec.ts',
      'tests/e2e/peer-composer-runs-board-ui.spec.ts',
      'tests/e2e/quota-routing-page-redesign.spec.ts',
      'tests/e2e/runs-mentored-messages.spec.ts',
      'tests/e2e/runs-overview-container-layout.spec.ts',
      'tests/e2e/swarm-launch-terms-form.spec.ts',
      'tests/e2e/task-workbench-retrospective-ipc.spec.ts',
      'tests/e2e/worktree-create-issue-agent-receipt.spec.ts',
      'tests/e2e/worktree-lineage.spec.ts',
      'tests/e2e/worktree-lineage-agent-expansion.spec.ts'
    ],
    matches: (file) => file === 'tests/e2e/helpers/evidence-capture.ts'
  },
  {
    // Why its own route rather than more paths on task-workbench.remote-only-record: these five
    // scenarios exist to pin the remote-history seams — what a merge keeps from a host that
    // answered, what it refuses when the identity is a lookalike, and what it says when a link is
    // slow, cut or gone. The issue-67 spec pins one archived record end to end; these pin the
    // shapes and faults around it, so the two lists are related but not interchangeable.
    //
    // Closed list, not a `task-workbench-` prefix: the neighbours in that directory (usage,
    // settlement, row activity, deliver launch) have their own unit coverage and no scenario
    // exercises them, so a prefix would run this lane on most task-workbench work.
    id: 'task-workbench.remote-history-scenarios',
    specs: [
      'tests/e2e/sim-record-shapes.spec.ts',
      'tests/e2e/sim-topology-partial-failure.spec.ts',
      'tests/e2e/sim-network-degraded-read.spec.ts',
      'tests/e2e/sim-network-cut-degrade.spec.ts',
      'tests/e2e/sim-identity-mismatch.spec.ts'
    ],
    matches: (file) =>
      isProductSource(file) &&
      (new Set([
        // The merge decides which binding is kept, dropped or reported as removed.
        'src/renderer/src/lib/task-workbench/task-workbench-history-merge.ts',
        // The source list, the answering/unavailable distinction, and the per-source view.
        'src/renderer/src/lib/task-workbench/task-workbench-record-source-view.ts',
        'src/renderer/src/hooks/use-task-record-sources.ts',
        'src/renderer/src/hooks/use-task-records-remote.ts',
        // The candidate match that must refuse a same-name repository.
        'src/renderer/src/hooks/use-task-record-repo-candidates.ts',
        // The main-process read these scenarios cross the runtime boundary on.
        'src/main/runtime/rpc/methods/task-records.ts'
      ]).has(file) ||
        // The `task-workbench-record-repo-*` family: matching and candidate projection. Named as a
        // family because the two files are one seam, and `isProductSource` keeps their `.test.ts`
        // siblings out.
        /^src\/renderer\/src\/lib\/task-workbench\/task-workbench-record-repo-[a-z0-9-]+\.ts$/.test(
          file
        ))
  },
  {
    id: 'ssh.localhost-agent-hooks',
    specs: ['tests/e2e/ssh-localhost.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^src\/(?:relay\/(?:agent-hook|relay-agent-hook-runtime|plugin-overlay)|main\/(?:agent-hooks\/|ssh\/ssh-relay-session\.ts$)|shared\/agent-hook)/.test(
        file
      )
  },
  {
    id: 'browser-network.ssh-docker-route',
    specs: ['tests/e2e/ssh-browser-network-execution-route.docker.unit.test.ts'],
    matches: (file) =>
      file === 'tests/e2e/ssh-browser-network-execution-route.docker.unit.test.ts' ||
      /^tests\/e2e\/helpers\/docker-ssh-relay-(?:image|target)\.ts$/.test(file) ||
      (isProductSource(file) &&
        /^src\/main\/(?:browser\/(?:ssh-browser-network-execution-route|browser-network-deferred-socket|browser-network-execution-route|system-ssh-socks-client-socket)|ssh\/system-ssh-dynamic-forward-process)\.ts$/.test(
          file
        ))
  },
  {
    // Why the host-connection phase: the route gate waits on it, so a phase change can strand the
    // SSH-unavailable card without touching a browser file.
    id: 'browser.local-ssh-workspace-route',
    specs: ['tests/e2e/local-ssh-browser-routing.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^src\/(?:main\/browser\/local-ssh-browser-(?:route|partitions)\.ts|renderer\/src\/(?:components\/browser-pane\/(?:use-ssh-workspace-browser-route\.ts|assemble-chrome\/ssh-routed-browser-page-gate\.tsx)|lib\/worktree-host-connection-phase\.ts))$/.test(
        file
      )
  },
  {
    id: 'terminal.windows-wsl-launch-and-paste',
    specs: [
      'tests/e2e/golden-tab-bar-agent-launch.spec.ts',
      'tests/e2e/terminal-windows-shell-paste-ownership.spec.ts'
    ],
    matches: (file) =>
      isProductSource(file) &&
      /^(?:config\/scripts\/(?:verify-wsl-e2e-participation|verify-playwright-participation)\.mjs$|src\/main\/(?:wsl[/-]|pty\/.*wsl|providers\/wsl)|src\/shared\/(?:wsl-|windows-terminal-shell)|src\/renderer\/src\/.*(?:terminal-paste|pty-paste)|tests\/e2e\/(?:golden-tab-bar-agent-launch\.spec|terminal-windows-shell-paste-ownership\.spec|helpers\/(?:wsl-golden-stub-agent|golden-stub-agent))|\.github\/(?:actions\/setup-wsl-test-runtime\/|workflows\/windows-wsl-e2e\.yml))/.test(
        file
      )
  },
  {
    id: 'ephemeral-vm-runtime.rollback-readable-sidecar',
    specs: ['tests/e2e/ephemeral-vm-provisioned-root.spec.ts'],
    matches: (file) =>
      /^(?:src\/main\/ephemeral-vm-(?:runtime-(?:service|provisioning-persistence)|failed-start-cleanup)|src\/shared\/(?:ephemeral-vm-runtime-(?:store|feature-store|rollback-projection|runtimes)|ephemeral-vm-recipes|orca-yaml-hook-types))\.ts$/.test(
        file
      )
  },
  {
    id: 'ssh-terminal-source',
    specs: [
      'tests/e2e/pty-input-write-queue-ssh.spec.ts',
      'tests/e2e/ssh-codex-display-artifacts-repro.spec.ts',
      'tests/e2e/ssh-cold-activation-restore.spec.ts',
      'tests/e2e/ssh-docker-half-open-link.spec.ts',
      'tests/e2e/ssh-docker-reconnect-pane-restore.spec.ts',
      'tests/e2e/ssh-docker-relay-stall-credential.spec.ts',
      'tests/e2e/ssh-docker-resource-accumulation.spec.ts',
      'tests/e2e/ssh-docker-transport-drop-recovery.spec.ts',
      'tests/e2e/ssh-port-forward-lifecycle.spec.ts',
      'tests/e2e/ssh-reconnect-tab-destruction.spec.ts',
      'tests/e2e/ssh-startup-exec-readiness.spec.ts',
      'tests/e2e/ssh-terminal-window-wake-stale-grid-repro.spec.ts'
    ],
    // Why the store/startup/shared additions: the SSH-named authorities stop at the main
    // process and the pane component, but the reconnect ledgers and retained-payload
    // admission that decide whether a pane rebinds live in the renderer store.
    matches: (file) =>
      isProductSource(file) &&
      /^(?:src\/main\/ssh\/|src\/main\/providers\/ssh-|src\/main\/ipc\/(?:ssh-|pty)|src\/main\/runtime\/(?:public-ssh-state|ssh-file-explorer-chunk-read)\.ts|src\/relay\/|src\/shared\/(?:ssh-|skill-ssh-relay-contract)|src\/renderer\/src\/startup\/(?:ssh-startup-reconnect|startup-ssh-connection-restore)\.ts|src\/renderer\/src\/store\/slices\/(?:ssh|direct-ssh-)|src\/renderer\/src\/components\/terminal-pane\/(?:pty-|ssh-|remote-runtime-|terminal-parked-pty))/.test(
        file
      )
  },
  {
    // Why a sibling route rather than more paths on ssh-terminal-source: these modules carry
    // no "ssh" in their names, and only the two restore specs gate them. Folding them in
    // would run the whole SSH terminal list for a tab-tombstone edit.
    id: 'ssh-workspace-session-restore',
    specs: [
      'tests/e2e/ssh-cold-activation-restore.spec.ts',
      'tests/e2e/ssh-reconnect-tab-destruction.spec.ts'
    ],
    matches: (file) =>
      isProductSource(file) &&
      !file.endsWith('-test-harness.ts') &&
      /^(?:src\/main\/ipc\/remote-workspace|src\/shared\/remote-workspace-|src\/renderer\/src\/hooks\/remote-workspace-|src\/renderer\/src\/lib\/worktree-(?:initial-terminal-seeding|default-terminal-tabs)\.ts|src\/renderer\/src\/components\/terminal\/initial-terminal)/.test(
        file
      )
  },
  {
    id: 'terminal-input.ime-and-synthetic-forwarding',
    specs: [
      'tests/e2e/terminal-cjk-ime-committed-text.spec.ts',
      'tests/e2e/terminal-hangul-wrap-boundary-bytes.spec.ts',
      'tests/e2e/terminal-ime-exact-byte.spec.ts',
      'tests/e2e/terminal-korean-composing-chord-order.spec.ts',
      'tests/e2e/terminal-korean-endofrow-preedit-cell-span.spec.ts',
      'tests/e2e/terminal-korean-midline-preedit-occlusion.spec.ts',
      'tests/e2e/terminal-korean-preedit-visibility.spec.ts'
    ],
    matches: (file) =>
      isProductSource(file) &&
      /^(?:config\/patches\/|src\/renderer\/src\/components\/terminal-pane\/(?:terminal-ime-|use-terminal-pane-lifecycle|xterm-bypass-policy|terminal-option-shortcut-policy))/.test(
        file
      )
  },
  {
    // Why a route beside terminal-input.ime-and-synthetic-forwarding rather than more specs on
    // it: that route selects the CDP-synthetic specs, which drive composition through
    // Input.imeSetComposition and so prove Orca's handling without an input method existing.
    // This one names the surface only a real ibus-hangul session can judge, and is the sole
    // trigger that puts the real-IME lane on a PR.
    id: 'terminal-ime.native-input-method',
    specs: ['tests/e2e/terminal-ibus-hangul-native.spec.ts'],
    matches: (file) =>
      (isProductSource(file) && NATIVE_IME_PRODUCT_SOURCE.test(file)) ||
      NATIVE_IME_HARNESS.test(file)
  },
  {
    id: 'terminal-startup.quick-command-pre-bind-recovery',
    specs: ['tests/e2e/terminal-quick-command-pre-bind-recovery.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^(?:src\/renderer\/src\/components\/tab-bar\/TabBarQuickCommandsMenu\.tsx|src\/renderer\/src\/hooks\/use-terminal-quick-command-hosts\.ts|src\/renderer\/src\/components\/terminal-pane\/(?:pty-connection|pty-transport|terminal-pty-pre-spawn-e2e-barrier)\.ts|src\/renderer\/src\/components\/terminal-pane\/pty-connection\/(?:connect-pane-pty|fresh-spawn-start|pane-pty-visibility-bind|pty-input-recovery)\.ts|src\/renderer\/src\/components\/terminal-pane\/(?:TerminalPane|use-terminal-pane-lifecycle)\.tsx?|src\/renderer\/src\/store\/slices\/terminals\.ts)$/.test(
        file
      )
  },
  {
    id: 'quick-open.paired-host-path-search',
    specs: ['tests/e2e/paired-quick-open-large-tree.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^(?:src\/main\/ipc\/filesystem-(?:list-files|search-file-paths)\.ts|src\/main\/ripgrep\/bundled-ripgrep-path\.ts|src\/main\/providers\/(?:filesystem-provider-contract|ssh-filesystem-provider(?:-capabilities)?)\.ts|src\/main\/runtime\/(?:orca-runtime-files|rpc\/methods\/files)\.ts|src\/relay\/(?:fs-handler(?:-install-rg|-list-files|-ripgrep-fallback)?|fs-list-files-fallback-chain|relay-bundled-ripgrep)\.ts|src\/renderer\/src\/(?:components\/(?:QuickOpen|quick-open-file-list|quick-open-search)\.tsx?|runtime\/(?:runtime-file-client|runtime-legacy-quick-open-inventory)\.ts)|src\/shared\/(?:quick-open-(?:install-rg|path-search|transport-budget)|ripgrep-process-availability|bundled-ripgrep)\.ts)$/.test(
        file
      )
  },
  {
    id: 'terminal-session.host-cold-park-stream-continuity',
    specs: ['tests/e2e/host-parked-pane-remote-viewer.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^(?:src\/renderer\/src\/components\/terminal-pane\/(?:terminal-hidden-view-parking|terminal-tab-park-candidates|terminal-tab-activation-order|terminal-parked-pty-watcher|terminal-parked-tab-watchers|terminal-parked-watcher-registry)\.ts|src\/renderer\/src\/runtime\/sync-runtime-graph\.ts)$/.test(
        file
      )
  },
  {
    // Why a route of its own: every other terminal-pane route names what BINDS a pane — the pty
    // transports, the ssh reconnect ledgers, the park watchers. Nothing named what unbinds one,
    // so the close/retire lifecycle reached main with e2e skipped outright. Unbinding is the half
    // that can strand a PTY or leave a retired leaf mounted as a blank pane.
    //
    // Deliberately absent: src/renderer/src/runtime/runtime-rpc-client.ts, the transport these
    // retirements call out through. It carries no close decision and churns ~3x these files, so
    // routing on it would run this lane on unrelated runtime work.
    id: 'terminal-pane.close-and-retirement',
    specs: [
      // Closing a tab whose pane is parked (never mounted) must retire that exact PTY.
      'tests/e2e/terminal-parked-close-retirement.spec.ts',
      // Closing one leaf of a split must leave root leaves, leaf→pty bindings, and live panes
      // agreeing — the ghost-blank-pane shape a bad unbind produces.
      'tests/e2e/terminal-pane-close-layout-consistency.spec.ts',
      // The runtime half: a leaf the host retires must stop being mounted on a paired client.
      'tests/e2e/paired-remote-split-pane-host-retired-ghost.spec.ts'
    ],
    matches: (file) =>
      isProductSource(file) &&
      /^(?:src\/renderer\/src\/components\/terminal-pane\/(?:retire-unbound-(?:ipc|runtime)-terminal-pane|terminal-pane-(?:close-admission|close-identity|lifecycle-close|pane-closed|retirement-ownership)|use-terminal-pane-close-actions)|src\/renderer\/src\/store\/(?:terminals\/terminal-tab-close(?:-providers)?|slices\/(?:terminal-tab-retirement|terminal-retirement-teardown-reservation|retired-terminal-tab-state-sweep)))\.ts$/.test(
        file
      )
  },
  {
    id: 'terminal-session.parked-cli-split',
    specs: ['tests/e2e/terminal-parked-cli-split.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^(?:src\/main\/window\/attach-main-window-services\.ts|src\/preload\/(?:index|api\/ui-command-event-api)\.ts|src\/renderer\/src\/components\/terminal-pane\/(?:terminal-pane-split-request-routing|use-terminal-pane-lifecycle|use-terminal-tab-cold-parking)\.ts|src\/renderer\/src\/hooks\/ipc-events\/terminal-ui-routing-ipc-bridge\.ts)$/.test(
        file
      )
  },
  {
    id: 'terminal-session.paired-serve-restart-binding-continuity',
    specs: ['tests/e2e/paired-remote-terminal-serve-restart-binding.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^(?:src\/main\/daemon\/(?:daemon-attach-only-retirement|daemon-pty-applied-size|daemon-pty-session-control|daemon-pty-spawn-result)\.ts|src\/renderer\/src\/components\/terminal-pane\/(?:remote-runtime-pty-transport|terminal-error-accumulation)\.ts|src\/renderer\/src\/runtime\/(?:web-runtime-session|web-session-tabs-sync|web-session-terminal-orphan-(?:topology|recovery(?:-(?:adoption|surface|inventory|inventory-validation|cache|queue|rpc-lane|pane))?))\.ts)$/.test(
        file
      )
  },
  {
    id: 'terminal-provider.ssh-remote-reattach-contract',
    specs: ['tests/e2e/paired-remote-terminal-materialization-reconnect.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      !file.endsWith('-test-harness.ts') &&
      /^(?:src\/renderer\/src\/components\/terminal-pane\/remote-runtime-pty-transport(?:-[a-z0-9-]+)?\.ts|src\/renderer\/src\/runtime\/remote-runtime-terminal-multiplexer\.ts)$/.test(
        file
      )
  },
  {
    // Why: layout resolution is the only place a split direction can be invented, and the
    // loss is one-way — the guess is published and written back over the real tree.
    id: 'terminal-session.split-orientation-resolution',
    specs: ['tests/e2e/desktop-published-split-orientation-legacy-leaf.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^src\/renderer\/src\/runtime\/(?:remote-terminal-layout-resolution\.ts|sync-runtime-graph\/(?:graph-publication|mobile-session-terminal-tabs|mobile-session-surfaces)\.ts|web-session-tabs-sync\/terminal-surfaces\.ts)$/.test(
        file
      )
  },
  {
    id: 'terminal-session.remote-pane-layout-retry',
    specs: ['tests/e2e/paired-remote-pane-layout-retry.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^(?:src\/renderer\/src\/components\/terminal-pane\/(?:remote-pane-layout-push|TerminalPane)\.tsx?|src\/renderer\/src\/lib\/terminal-layout-equality\.ts|src\/renderer\/src\/runtime\/web-session-tabs-sync\.ts|src\/renderer\/src\/store\/slices\/terminals\.ts)$/.test(
        file
      )
  },
  {
    // Why: the host's row for a client-rendered page only exists across two real Electron
    // apps, so this spec is the only gate on it. The high-churn seams it also rides
    // (ipc/runtime, useIpcEvents, preload) are left out deliberately: routing on those runs a
    // two-app e2e on most PRs, and their client-hosted share is already covered by the
    // main-process integration test.
    id: 'client-hosted-browser.host-strip',
    specs: ['tests/e2e/paired-client-hosted-browser-host-strip.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^src\/.*(?:[Cc]lient-?[Hh]osted-?[Bb]rowser|BrowserPaneOverlayLayer)/.test(file)
  },
  {
    // Why a second, wider pattern: restart survival breaks from seams that never say
    // "client-hosted" - page adoption, the host lease/reconciliation plan, the session-tab
    // snapshot the client culls rows against. orca-runtime.ts is included despite its churn: it
    // publishes the snapshot flag the client holds its rows on, and no narrower path names that
    // seam.
    id: 'client-hosted-browser.restart-survival',
    specs: ['tests/e2e/paired-client-hosted-browser-restart-survival.spec.ts'],
    matches: (file) =>
      isProductSource(file) &&
      /^src\/.*(?:[Cc]lient-?[Hh]osted|browser-host-(?:lease|page|client-page)|browser-client-(?:host|page)|runtime-browser-(?:client-)?page|session-tabs-sync|host-session-snapshot-authority|orca-runtime(?:-browser)?\.ts|\/runtime-(?:status|types)\.ts)/.test(
        file
      )
  }
]

/**
 * Opt-in E2E lanes. `swarm/docs/testing/e2e-evidence.md` §1 rule 3 and §6 require an opt-in spec to
 * be registered (who runs it, how often), because an unregistered opt-in spec is green everywhere
 * and nobody notices when it rots. Each entry MUST name a spec that is opt-in by a literal `1` in its own source;
 * the guard reads the spec file and this table together, so deleting the gate or the row fails.
 *
 * Cadence is a human commitment, not a schedule this checkout can observe; it is stated so a
 * reader knows what "registered" means here.
 */
export const OPT_IN_E2E_LANES = [
  {
    id: 'agent-acceptance.scripted-workers',
    spec: 'tests/e2e/agent-acceptance.spec.ts',
    optIn: 'ORCA_CAPTURE_EVIDENCE=1',
    envVar: 'ORCA_CAPTURE_EVIDENCE',
    cadence: 'Manual when a source route selects the scenario or Worker acceptance is requested.',
    owner: 'Operator requesting Agent acceptance',
    command: 'node config/scripts/agent-acceptance.mjs run S1 (repeat for S3)'
  },
  {
    id: 'recording.sim-remote',
    spec: 'tests/e2e/sim-remote-recording.spec.ts',
    tag: '@sim-recording',
    optIn: 'ORCA_SIM_RECORDING=1',
    envVar: 'ORCA_SIM_RECORDING',
    cadence:
      'Manual: on a change to the recorder/encoder, and before publishing a recording as evidence. ' +
      'Never part of the default lane — the spec is skipped without ORCA_SIM_RECORDING=1, and a run ' +
      'with it spends one real encoder pass.',
    owner: 'recording/evidence capability'
  }
]

export function selectPrE2eSpecs(changedPaths, reportRoute = () => undefined) {
  const specs = new Set(changedPaths.filter((file) => /^tests\/e2e\/.*\.spec\.ts$/.test(file)))
  for (const route of PR_E2E_SOURCE_ROUTES) {
    const matchedFiles = changedPaths.filter(route.matches)
    if (matchedFiles.length === 0) {
      continue
    }
    route.specs.forEach((spec) => specs.add(spec))
    reportRoute(`[pr-e2e] ${route.id}: ${route.specs.join(', ')}`)
  }
  return [...specs].sort((left, right) => left.localeCompare(right))
}

/** Routes whose authorities are SSH execution source, and so require the Docker-SSH lane. */
export const SSH_SOURCE_ROUTE_IDS = ['ssh-terminal-source', 'ssh-workspace-session-restore']

// Why derive this from the routes instead of a second path list: the Docker-SSH lane used to
// trigger only because one route happened to list a startup-readiness spec, so pruning that
// spec would have silently retired the lane. Two lists that must agree is how that drifted.
export function hasSshSourceChange(changedPaths) {
  return PR_E2E_SOURCE_ROUTES.filter((route) => SSH_SOURCE_ROUTE_IDS.includes(route.id)).some(
    (route) => changedPaths.some(route.matches)
  )
}

/** Routes whose authorities a real input method can judge, and so require the native IME lane. */
export const NATIVE_IME_SOURCE_ROUTE_IDS = ['terminal-ime.native-input-method']

// Why derived from the routes, like hasSshSourceChange: the native lane must trigger on IME
// source, not on the native spec surviving in some route's spec list.
export function hasNativeImeSourceChange(changedPaths) {
  return PR_E2E_SOURCE_ROUTES.filter((route) =>
    NATIVE_IME_SOURCE_ROUTE_IDS.includes(route.id)
  ).some((route) => changedPaths.some(route.matches))
}

export function shouldRunReusablePrE2e(changedPaths) {
  // Native IME has its own workflow; SSH still runs inside the reusable workflow.
  return (
    hasSshSourceChange(changedPaths) ||
    selectPrE2eSpecs(changedPaths).some(
      (spec) => spec !== 'tests/e2e/terminal-ibus-hangul-native.spec.ts'
    )
  )
}

export function hasWslSourceChange(changedPaths) {
  const route = PR_E2E_SOURCE_ROUTES.find(
    (candidate) => candidate.id === 'terminal.windows-wsl-launch-and-paste'
  )
  return changedPaths.some(route.matches)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let input = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    input += chunk
  }
  const changedPaths = input.split(/\r?\n/).filter(Boolean)
  if (process.argv.includes('--ssh-source')) {
    process.stdout.write(`${hasSshSourceChange(changedPaths)}\n`)
  } else if (process.argv.includes('--reusable-workflow')) {
    process.stdout.write(`${shouldRunReusablePrE2e(changedPaths)}\n`)
  } else if (process.argv.includes('--wsl-source')) {
    process.stdout.write(`${hasWslSourceChange(changedPaths)}\n`)
  } else if (process.argv.includes('--native-ime-source')) {
    process.stdout.write(`${hasNativeImeSourceChange(changedPaths)}\n`)
  } else {
    const specs = selectPrE2eSpecs(changedPaths, (message) => console.error(message))
    process.stdout.write(`${JSON.stringify(specs)}\n`)
  }
}

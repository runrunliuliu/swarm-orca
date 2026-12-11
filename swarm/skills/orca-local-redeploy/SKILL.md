---
name: orca-local-redeploy
description: >-
  Rebuild the Orca macOS client from the current checkout and restart it:
  build:mac:single, install over /Applications/Orca.app, and a safe one-shot
  restart when the agent runs inside Orca itself. Use for "redeploy",
  "rebuild and restart Orca", "基于最新代码重新部署", "重启客户端", or installing
  a fresh local client build on macOS arm64.
---

# Orca local redeploy and client restart

Scope: local arm64 builds on a dev host. `pnpm run build:mac:single` (see
`orca/docs/reference/macos-local-build.md`) produces `dist/mac-arm64/Orca.app`
and a matching zip. Signed release builds use `build:mac:release` and their own
distribution path — this skill does not cover them.

## 1. Preconditions

- Checkout is clean and on the intended commit: `git status --porcelain` empty.
  The built version embeds the commit prefix (`<version>-local.<timestamp>.<commit>`);
  verify it against `git rev-parse --short=12 HEAD` after the build.
- `orca/node_modules` is a prepared tree (see the worktree-delivery skill's
  "Reusing a prepared dependency tree"). A fresh worktree has none; do not
  `pnpm install` as a side effect of a redeploy.
- Command Line Tools suffice for `build:mac:single`; full Xcode and
  `pnpm install:release` are only for universal builds.

## 2. Control plane (only when `swarm/` changed)

The client and the swarm control plane are separate artifacts. If the redeploy
reason includes `swarm/` changes, publish the control plane first:

```bash
swarm/deploy/install.sh --layout standalone \
  --artifact-root "$HOME/.local/share/swarm"          # workspace layout: --source-root <ws>
# read-only: exit 3 = pending; then re-run with --apply; then re-run read-only -> exit 0
```

Publishing, pointer switch and skill relinking are deploy actions — do not run
`--apply` without authorization.

## 3. Build

```bash
cd orca && pnpm run build:mac:single
```

Expect `dist/Orca-<version>-local.<ts>.<commit>-arm64-mac.zip` and
`dist/mac-arm64/Orca.app`. Skipped code signing (no Developer ID identity) is
expected for local builds.

## 4. Install over /Applications

The running app keeps its old inodes, so the bundle can be swapped while Orca
is up — but do the swap *before* scheduling the restart, while the operator's
session is still alive.

```bash
mv /Applications/Orca.app "/tmp/Orca-prev-$(defaults read /Applications/Orca.app/Contents/Info.plist CFBundleShortVersionString).app"
ditto orca/dist/mac-arm64/Orca.app /Applications/Orca.app
defaults read /Applications/Orca.app/Contents/Info.plist CFBundleShortVersionString   # must equal the built version
```

Keep the previous app (or its zip in `dist/`) until the new one is verified —
that is the rollback.

## 5. Restart — GUI app vs. Terminal Daemon

Two processes matter:

- **GUI app (`Orca`)**: hosts Electron main + renderer (UI, settings, runtime
  RPC, usage providers). Quitting and reopening `Orca.app` reloads all of these.
  The detached Terminal Daemon (`Orca Helper ... daemon-entry.js`) normally
  **survives** a GUI restart and is re-adopted on reopen, so its hosted PTYs
  keep running (with the daemon's `--app-version` staying on the older build).
- **Terminal Daemon (`daemon-entry.js`)**: hosts PTYs. Only restart it when the
  redeploy changes `orca/src/main/daemon/` (or native PTY modules / daemon
  protocol) or a clean daemon on the new build is explicitly required. Stopping
  the daemon terminates every terminal and agent session it hosts — including
  any agent running inside Orca. Inventory what will die first:
  `orca terminal list --json`. If any session must survive, stop and hand the
  restart to the user. Send `SIGTERM` to the daemon PID after quitting `Orca`
  and wait for exit; **never** manually delete the daemon socket or token files
  (see `orca/src/main/daemon/AGENTS.md`).

When a script must perform the restart from inside an Orca terminal, it has to
outlive the app. The safe pattern is a launchd job that **removes itself first**:

```bash
#!/bin/bash
# first: unregister this job so KeepAlive cannot respawn it
launchctl remove <label> 2>/dev/null || launchctl bootout "gui/$(id -u)/<label>" 2>/dev/null
sleep 2
osascript -e 'tell application id "com.stablyai.orca" to quit' || true
for i in $(seq 1 30); do pgrep -x Orca >/dev/null || break; sleep 1; done
pgrep -x Orca >/dev/null && { pkill -x Orca; sleep 3; }
sleep 2
open -a /Applications/Orca.app
```

Submit it once (`launchctl submit -l <label> -- /bin/bash <script>`), then stop —
the submitting session dies with the app.

**Do not assume a submitted job is one-shot.** `launchctl submit` jobs can carry
KeepAlive semantics: if the script exits normally, launchd relaunches it. On
2026-12-11 a restart helper without self-removal restarted the client every
~11 s for four minutes. Self-`launchctl remove`/`bootout` as the script's first
action is what makes the job single-fire; verify afterwards with
`launchctl print gui/$(id -u)/<label>` returning "Could not find service".

## 6. Verify

Checking `Info.plist` on disk only proves the bundle was copied, not that the
running processes reloaded it. Verify both disk and live processes:

- `defaults read /Applications/Orca.app/Contents/Info.plist CFBundleShortVersionString`
  reports the built version.
- `ps -o pid,lstart -p $(pgrep -x Orca)` shows a new PID whose start time is
  **later than** `stat -f '%Sm' /Applications/Orca.app/Contents/Resources/app.asar`
  and stays stable for longer than one respawn cycle (watch ≥30 s; the incident
  cycle was ~11 s).
- `ps -eo pid,lstart,command | grep 'daemon-entry\.js' | grep -v grep`:
  - If the daemon was restarted, its `--app-version` must match the built
    version.
  - If only the GUI was restarted, an older `--app-version` on the daemon is
    expected (adopted to preserve live PTYs) and should be noted explicitly.
- `orca terminal list --json` responds and sessions reconnect.

## 7. Rollback

```bash
# quit Orca, then:
rm -rf /Applications/Orca.app
mv "/tmp/Orca-prev-<version>.app" /Applications/Orca.app   # or ditto the previous dist zip
open -a /Applications/Orca.app
```

## Pitfalls

- **Restart loop**: any detached restart mechanism must be provably one-shot
  (self-unregistering job, or a user-run command). "The script finished" is not
  evidence the mechanism is gone — check `launchctl print` after the fact.
- **GUI restart != daemon restart**: quitting `Orca.app` reloads Electron main
  and renderer, but the detached `daemon-entry.js` stays alive on its older
  `--app-version` so PTYs survive. If `orca/src/main/daemon/` changed, stop the
  daemon explicitly (after confirming session loss is acceptable) and never
  manually unlink its socket/token files.
- **Disk version != running version**: swapping `/Applications/Orca.app` while
  the app is open leaves the live process on old inodes. Always compare the
  running `Orca` PID's start time against `app.asar`'s mtime.
- **Stale build wrappers are not safe**: if launch-policy or packaging code
  changed, rebuild before restarting — never restart onto `out/` artifacts from
  an older commit.

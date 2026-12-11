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

## 5. Restart — you are inside the thing you are restarting

Quitting Orca terminates every terminal and agent session it hosts, including
the session executing this skill. Inventory what will die first:
`orca terminal list --json`. If any session must survive, stop and hand the
restart to the user.

When a script must perform the restart, it has to outlive the app. The safe
pattern is a launchd job that **removes itself first**:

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

- `pgrep -x Orca` shows a new PID whose start time is stable for longer than
  one respawn cycle (watch ≥30 s; the incident cycle was ~11 s).
- `defaults read /Applications/Orca.app/Contents/Info.plist CFBundleShortVersionString`
  reports the built version.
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
- **Session loss is the point, not a bug**: a client restart ends all hosted
  sessions; there is no warm handoff. Schedule it when agents are idle or accept
  the interruption explicitly.
- **Stale build wrappers are not safe**: if launch-policy or packaging code
  changed, rebuild before restarting — never restart onto `out/` artifacts from
  an older commit.

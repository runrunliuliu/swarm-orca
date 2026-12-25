# Creating git repositories on a forge from the New Project flow

Status: proposal. No implementation yet.

## Problem

The Add Repo dialog offers three paths — add an existing folder, clone from a
URL, and create a new project — but "create" only ever produces a **local**
repository: `repos:create` makes a directory, runs `git init` plus an empty
initial commit, and registers it (`src/main/ipc/repos/repo-creation-handlers.ts`).
`repos:createRemote` does the same over SSH (`remote-repo-creation.ts`). Neither
touches a forge.

The Gitea/Forgejo provider added in #535 covers the read/write surface that
assumes a repo already exists — issues, pull requests, reviews, Actions checks —
but has no `POST /user/repos` equivalent, and GitHub has no repo creation
either. So the first repo on a self-hosted Forgejo still has to be created
outside Orca (`fj repo create`, `gh repo create`, the web UI) before Orca can do
anything useful with it.

## Goal

Let the New Project flow offer "on <forge>" as a creation target: the user
picks a configured forge, names the repo, and Orca creates it server-side,
checks it out locally, and registers it — reusing the existing clone and
registration machinery rather than adding a parallel path.

Non-goal for this change: multi-account forge credentials. The Gitea provider
today resolves **one** auth config (env `ORCA_GITEA_*` wins over the stored
credential, see `src/main/gitea/resolve-auth.ts`), so v1 creates repos only on
that configured instance. The UI should be shaped so a second credential slot
later does not require redesign.

## UX

In `AddRepoDialog`, the create step gains a target selector:

- **Local** (today's behavior, default)
- **Forgejo/Gitea instance** — enabled only when `hasGiteaAuthTokenConfigured()`
  is true; otherwise the option renders disabled with a hint linking to
  Settings → Integrations.

Fields for the forge path: repo name, owner (default: the authenticated
account), private toggle, auto-init (default on — Orca needs a HEAD commit for
worktrees anyway, see the comment on `repos:create`).

On submit:

1. `POST /user/repos` (or `/orgs/{org}/repos` when an org owner is entered)
   through the existing Gitea client, using the resolved auth config.
2. Clone the returned `clone_url` into the chosen parent directory via the
   existing clone lifecycle (`src/main/ipc/repos/repo-clone-lifecycle.ts`,
   `src/main/git/repo-clone-path.ts`). If auto-init produced only an empty
   root commit, the clone still yields a valid HEAD.
3. Register the result through the normal repo-added path so
   `detectRepoIconAndUpstream`, worktree-root preparation, and
   `notifyReposChanged` all run unchanged.

If the server create succeeds but the clone fails, the dialog surfaces the
clone error **and** the forge repo name/URL so the user can retry via the
ordinary clone step instead of being stuck with an orphaned remote repo.

## Implementation sketch

- `src/main/gitea/repo-create.ts` (new): `createGiteaRepository(input)` →
  `{ owner, name, cloneUrl, htmlUrl } | { error }`. Maps Forgejo/Gitea error
  bodies (409 name taken, 403 permission) to actionable messages. Lives next
  to `issue-mutations.ts`/`pull-request-creation.ts`, which already own
  write-side calls.
- IPC: extend `repos:create` args with an optional
  `{ forge?: { provider: 'gitea', owner?, private?, autoInit? } }`, or add a
  sibling `repos:createOnForge`. A sibling handler is cleaner: the local path
  has filesystem-ownership semantics (mkdir race handling, pre-existing empty
  dirs) that do not apply to a forge create + clone.
- Renderer: `AddRepoDialog` create step + a small provider row component,
  reusing the credentials-dialog pattern from
  `gitea-credentials-dialog.tsx` for the "not configured" state.
- No new credential storage: reuse `credential-store.ts` /
  `resolve-auth.ts` as-is.

## Provider abstraction

Keep the forge call behind a narrow interface so GitHub (`gh`/REST) and
GitLab can slot in later:

```ts
createForgeRepository(cfg, input): Promise<ForgeRepoRef>
```

Gitea is the only implementation now. Do **not** build a generic "forge"
settings surface yet — the credential model is still single-instance.

## Edge cases

- **No credential configured**: disable the option; do not attempt the API.
- **Repo name already exists on the forge (409)**: surface the forge's error;
  do not silently fall back to local.
- **Clone URL scheme**: prefer the SSH URL when the user has a working SSH
  remote pattern? v1 should clone the HTTPS `clone_url` and let git's
  credential helper / the stored token handle auth — matching how the clone
  step already behaves. Document the limitation; SSH-remote creation can come
  later.
- **Parent dir**: reuse `getDefaultCreateProjectParent` so forge-created repos
  land in the same place as local ones.
- **Orgs**: v1 accepts an owner string; verify it is either the token's user
  or an org the token can write to, and let the API be the authority (403 →
  error).
- **Remote-wire compatibility**: this is a main-process IPC + renderer change
  only; no runtime RPC surface, so no capability negotiation needed. If the
  create flow ever moves to a paired remote host, revisit
  `docs/reference/remote-wire-compatibility.md`.

## Testing

- Unit: `repo-create.ts` against a stubbed fetch (409/403/200 paths), mirroring
  `pull-request-creation.test.ts`.
- IPC handler test next to `repo-creation-git-availability.test.ts`.
- Renderer: extend the existing AddRepoDialog/settings test patterns; do not
  mirror copy-paste files — parameterize the provider row like the
  `describe.each` contract suites used for sibling providers.
- Manual: against the local Forgejo at `127.0.0.1:3000` — create, clone,
  register, and confirm the repo's remote parses through
  `repository-ref.ts` so issues/PRs light up.

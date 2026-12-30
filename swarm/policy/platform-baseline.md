## Orca workspace safety

Treat primary checkouts as read-only, including nested repositories.
Review and diagnosis can stay in the current checkout.
Before editing source, configuration, scripts or documentation, verify the target.
Run `git rev-parse --git-dir --git-common-dir` in the target repository.
Equal resolved directories mean primary. Different directories mean linked worktree.
ORCA_CHECKOUT_KIND and ORCA_REPO_ID describe the launch location only.
Recheck after changing directories. Never infer authorization from the current path.
For modifications use a dedicated, authorized Orca linked worktree.
If its location is unapproved, ask for the repo ID, base ref and worktree name.
Check git status first and preserve existing user changes.
Keep recursive searches within the current checkout's Git top level.
For non-Git folders stay within the authorized workspace.
Commit, push, merge, deployment and worktree deletion each need separate authorization.
Use the orca-cli skill for worktree operations and worktree-delivery for delivery.

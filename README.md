# swarm-orca

Reusable Swarm orchestration and Orca integration tools.

This repository is being initialized from a reviewed snapshot. It does not yet
claim to be a deployable implementation.

## Layout

- `orca/` contains a source snapshot derived from the private integration workspace source tree
  tree. See `orca/UPSTREAM.md` for provenance notes and remaining upstream
  baseline verification.
- `swarm/` contains reusable Swarm orchestration code and public-safe examples.

`ARTIFACT.md` is the README of the published control plane artifact: the publisher copies it to the
artifact root. It is written for that layout, so its links resolve there and not in this repository.

## Scope

Only reviewed, general-purpose code, documentation, and examples belong here.
Organization-specific integrations, private configuration, credentials, and
runtime data must remain outside this repository.

## First install on a host

Installing this repository changes nothing on the host: no hook runs, no configuration moves. The
control plane (tooling + private policy + the four skills) is a separate, authorized step:

```bash
swarm/deploy/install.sh --source-root /path/to/workspace          # read-only plan, exit 3 if pending
swarm/deploy/install.sh --source-root /path/to/workspace --apply  # publish, link, verify
```

See [deploy/README.md](swarm/deploy/README.md) for the host-local values file every new host needs
once, and for the readiness check that answers "can this project start swarm work here?".

## Integration

Other repositories may consume this project as a Git submodule pinned to a
specific commit. Deploying the control plane on a host is described under
[First install on a host](#first-install-on-a-host).

## Agent entry points

Start with [AGENTS.md](AGENTS.md). Its task-to-skill index provides Orca CLI/native orchestration,
Swarm coordination, and worktree delivery workflows without a private parent checkout or global
skill installation. Before choosing among them, read
[entry paths](swarm/docs/entry-paths.md): task identity and workspace isolation first, then when not
to convene agents, which of the three execution paths applies, and how a domain adapter attaches.
Deployment-specific configuration and domain roles are explicit inputs; see
[configuration](swarm/configuration.md).

## Task-centric development model (design)

The [task workspace design](swarm/docs/design/task-workspaces.md) separates task identity from
Projects and terminals. One task can span multiple repositories, with dedicated worktrees created
before modification, reused across conversation entry points, and delivered per repository with
task-level acceptance. This is a design direction, not a claim that automatic routing or enforced
write isolation is implemented.

## License

The repository's own code and documentation are MIT-licensed; see [LICENSE](LICENSE). The `orca/`
snapshot keeps its upstream MIT license ([orca/LICENSE](orca/LICENSE)), and the snapshot files that
declare Apache-2.0 are listed in [NOTICE.md](NOTICE.md) with the license text in
`LICENSE-Apache-2.0`.

## Release status

This tree has been copied for migration work only. Do not publish it until the
remaining privacy, license-review, upstream-baseline, and build/test checks in
`MIGRATION_STATUS.md` are complete.

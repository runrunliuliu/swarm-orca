# Orca upstream provenance

This directory is a reviewed source snapshot derived from the private integration workspace source tree.

Current local evidence:

- package name: `orca`
- package version: `1.4.219`
- declared homepage: `https://github.com/stablyai/orca`
- upstream tag: `v1.4.219`
- upstream tag object: `482a2438d5d5b76d538b903c8bb8fa81ed48c540`
- upstream commit: `e705cac04a1db7e7e2184746e912142d34ca838b`
- upstream license file: `LICENSE` in this directory
- imported into this repository on: `2026-11-04`

The tag and commit above were verified with:

```sh
git ls-remote --tags https://github.com/stablyai/orca.git 'v1.4.219*'
```

`v1.4.219` is an annotated tag; its dereferenced `^{}` commit is the provenance baseline this snapshot was reviewed against. This tree is not re-synced from it — see "Permanent fork" below.

This snapshot intentionally does not include the private workspace Git history, local runtime state, credentials, caches, dependency folders, or build outputs. Public release still requires a privacy scan, license review, and independent build/test verification.

## Permanent fork

This tree is **not** re-synced from `stablyai/orca`. The product decision was that the desktop app
is no longer auto-updated, which only makes the removal of `electron-updater` and its whole reminder
surface affordable: under continued upstream sync those deletions would have to be re-decided on
every upstream release. The desktop update chain is therefore gone from this snapshot by design, and
a future sync that reintroduces it would undo a deliberate product decision (issue #127).

What did **not** change: release artifact upload (`--publish` still produces `latest.yml` and the
platform packages for manual download).

The remote-runtime update RPCs (`updater.getStatus|check|download|install`) still resolve and are
still registered for paired clients, but their backend is gone with the updater: a host running this
fork answers `updater-unavailable` / `remote_update_manual_required` instead of delegating, so a
client must update such a host by hand. That degradation is a consequence of the removal, not a
claim that remote updates still work.


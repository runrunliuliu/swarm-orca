# Notices

This repository combines a reviewed Orca source snapshot with Swarm orchestration code.

## Repository license

The repository's own code and documentation (notably `swarm/`) are licensed under the MIT License;
see [LICENSE](LICENSE).

`orca/` is a snapshot of upstream Orca and keeps its upstream license; see the next section. Where
a bundled file declares its own license, that declaration and the matching notice below take
precedence for that file.

## Orca source snapshot

- Source directory: `orca/`
- Upstream repository declared by the package: <https://github.com/stablyai/orca>
- Imported package version: `1.4.219`
- Upstream baseline tag: `v1.4.219`
- Upstream baseline commit: `e705cac04a1db7e7e2184746e912142d34ca838b`
- License file: `orca/LICENSE` (`MIT License`, copyright Lovecast Inc.)

See `orca/UPSTREAM.md` and `orca/upstream.json` for provenance details.

### Apache-2.0 files in the snapshot

The following snapshot files declare `license: Apache-2.0` in their front matter:

- `orca/skills/orca-emulator/SKILL.md`
- `orca/skills/orca-emulator-android/SKILL.md`
- `orca/skill-guides/orca-emulator.md`
- `orca/skill-guides/orca-emulator-android.md`

The Apache License 2.0 text is reproduced in `LICENSE-Apache-2.0` at the repository root. These
files are part of the source snapshot. The published control-plane artifact ships only the
`orca-cli` and `orchestration` discovery stubs, which do not carry that declaration.

## Bundled resources and third-party notices

The Orca snapshot includes bundled assets and runtime resources inherited from upstream. The currently identified checked-in third-party notice bundle is:

- `orca/resources/licenses/ripgrep/README.md` and sibling license files for the bundled `ripgrep` binaries and their statically linked components.

Before a public release, re-run the resource/license review against the exact release commit and keep any required upstream notices with the distributed artifacts.

## Published control-plane artifact

The artifact copies `swarm/` to `code/` and ships the two Orca discovery stubs under
`code/skills/`. Both MIT permission notices travel with those bytes:

- `LICENSE` — this repository's MIT license, covering `code/` (the Swarm layer).
- `LICENSE-orca` — a copy of `orca/LICENSE` (MIT, copyright Lovecast Inc.), covering the Orca
  discovery stubs.

## Swarm code

The `swarm/` directory was copied from the private integration workspace's tracked Swarm submodule files and then publicized. It is licensed under the repository's MIT License ([LICENSE](LICENSE)); files that carry their own license header keep that header.

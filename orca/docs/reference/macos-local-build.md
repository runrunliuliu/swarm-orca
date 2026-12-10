# macOS local build

`pnpm run build:mac` produces a local version `<version>-local.<timestamp>.<commit>`. By
default it targets both x64 and arm64 (dmg + zip) through
[`config/electron-builder.config.cjs`](../../config/electron-builder.config.cjs).

## Toolchain prerequisites

A **universal** build needs both of these:

- **Full Xcode** selected by `xcode-select -p` (or `DEVELOPER_DIR`). Command Line
  Tools ship a Swift runtime containing only the host architecture, so the other
  architecture's helper binaries fail to link (on an arm64 host,
  `Undefined symbols for architecture x86_64`). Check and select it with:

  ```sh
  xcode-select -p   # /Library/Developer/CommandLineTools means CLT only
  sudo xcode-select -s /Applications/Xcode.app
  ```

- **x64 native dependency variants**, installed by `pnpm install:release`. A plain
  `pnpm install` fetches only the host CPU's optional native packages
  (`sherpa-onnx-*`, `@parcel/watcher-*`); see
  [native dependency install policy](pnpm-install-policy.md).

## Host-only build

Command Line Tools are enough for a host-only package:

```sh
pnpm run build:mac:single
# equivalent: ORCA_MAC_SINGLE_ARCH=1 pnpm run build:mac
```

This builds the three native helpers for the host architecture only and packages a zip with
`--mac zip --arm64` on an arm64 host (or `--x64` on an x64 host). It does not produce a dmg
or a universal app.

## Preflight

`build:mac` runs [`config/scripts/macos-build-preflight.mjs`](../../config/scripts/macos-build-preflight.mjs)
before any build step. When a universal build is impossible, it exits and names both exits:

1. `pnpm run build:mac:single` for a host-only package, or
2. install full Xcode and run `pnpm install:release`, then re-run `pnpm run build:mac`.

The same check rejects a host-only build whose own architecture's native variants are missing.

## SwiftPM product paths

[`config/scripts/build-computer-macos.mjs`](../../config/scripts/build-computer-macos.mjs) asks
`swift build --show-bin-path` where the product was written instead of assuming
`.build/<triple>/release`. Current SwiftPM puts every triple in `out/Products/Release`, so the
old hardcoded path pointed at nothing even though `swift build` printed `Build complete!`.
Universal builds also use one scratch path per triple so the two slices cannot overwrite each
other.

## Release builds

`pnpm run build:mac:release` is the signed release path and still targets both architectures.
Use `pnpm run build:mac:single` for a host-only local package.

`pnpm run reclaim:electron-dists` reclaims per-worktree `node_modules/electron/dist` copies
through the shared cache; it does not remove old zips from `dist/`.

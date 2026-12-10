import path from 'node:path'

// Why: SwiftPM moved the release products between toolchains. Older SwiftPM put them in
// <scratch>/<triple>/release; current SwiftPM puts every triple in <scratch>/out/Products/Release.
// A hardcoded ".build/<triple>/release" therefore points at nothing on the newer layout, and
// "swift build" still prints "Build complete!" — so the failure only shows up at lipo/copy time.
// Ask SwiftPM for the path instead of assuming a layout.

/** Take the absolute bin path from `swift build --show-bin-path` stdout. */
export function parseSwiftBinPathOutput(stdout) {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const binPath = lines.at(-1)
  if (!binPath || !path.isAbsolute(binPath)) {
    throw new Error(
      `swift build --show-bin-path did not report an absolute bin path: ${JSON.stringify(stdout)}`
    )
  }
  return binPath
}

/** Resolve a SwiftPM product path from the output of `swift build --show-bin-path`. */
export function resolveSwiftProductPath(showBinPathOutput, productName) {
  return path.join(parseSwiftBinPathOutput(showBinPathOutput), productName)
}

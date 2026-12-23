// Captured devin 3000.16.16 (devin-composer-ready.txt): the composer is a `❭` row
// between two rules, its placeholder "Ask Devin to build features, fix bugs, or work on
// your code". Devin paints that OSC title `devin: <cwd>` before the TUI mounts, so the
// title alone never proves input is live; the placeholder does. The glyph alone is too
// generic, and the placeholder is truncated with `…` on narrow panes, so the match uses
// the stable prefix through "build features" — still far longer than any incidental screen
// text.
export function isDevinComposerReady(screenLines: readonly string[] | null): boolean {
  if (!screenLines) {
    return false
  }
  const screen = screenLines.join('\n').toLowerCase()
  return screen.includes('❭') && screen.includes('ask devin to build features')
}

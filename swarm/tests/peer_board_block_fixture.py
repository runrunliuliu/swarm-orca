"""The canonical Board usage block, read from the document that freezes it (issue #193).

One reader, so the doc test and the dispatch-path tests cannot disagree about what "the block" is: the
fenced `text` block in `docs/peer-swarm/worker-board-block.md`. Copying the text into a test would be a
second canonical version, which is exactly the drift the file exists to prevent.

This is test support, not production code: nothing imports it at runtime, and it only reads the text.
How that text is composed with a task prompt is the plan author's rule
(`worker-board-block.md` §3), so each test states the composition it asserts instead of hiding it
behind a helper that could quietly normalise the raw prompt.
"""

from pathlib import Path
import re

SWARM = Path(__file__).resolve().parents[1]
ROOT = SWARM.parent
BLOCK_DOC = SWARM / "docs" / "peer-swarm" / "worker-board-block.md"
# The text a packaged desktop actually inserts. It cannot read this repository at runtime, so the
# string ships in the app bundle and this file pins the readable copy to it.
SHIPPED_BLOCK = ROOT / "orca" / "src" / "shared" / "board-usage-prompt.ts"
SHIPPED_BLOCK_START = "export const BOARD_USAGE_PROMPT_BLOCK = `"

# The markdown fence that holds the copyable block, and the line that must open it.
FENCE = re.compile(r"```text\n(?P<body>.*?)\n```", re.S)
MARKER = "=== SHARED BOARD"


def block_text():
    """The block exactly as a plan author must paste it (no trailing newline)."""
    found = FENCE.findall(BLOCK_DOC.read_text(encoding="utf-8"))
    if len(found) != 1:
        raise AssertionError(
            "worker-board-block.md must hold exactly one fenced text block, found %d" % len(found))
    body = found[0]
    if not body.startswith(MARKER):
        raise AssertionError("the fenced block must start with %r" % MARKER)
    return body


def shipped_block_text():
    """The block as the app ships it: the template literal in `board-usage-prompt.ts`, unescaped.

    Only the two escapes a template literal needs are undone, and the literal must be the last
    declaration in the file, so a second copy in the same module cannot be picked up silently.
    """
    source = SHIPPED_BLOCK.read_text(encoding="utf-8")
    start = source.index(SHIPPED_BLOCK_START) + len(SHIPPED_BLOCK_START)
    end = source.index("`\n", start)
    literal = source[start:end]
    return literal.replace("\\`", "`").replace("\\\\", "\\")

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
SHIPPED_COLLAB_START = "export const BOARD_USAGE_PROMPT_COLLAB_SECTION = `"

# The markdown fence that holds the copyable block, and the line that must open it.
FENCE = re.compile(r"```text\n(?P<body>.*?)\n```", re.S)
MARKER = "=== SHARED BOARD"
COLLAB_MARKER = "=== LONG-HORIZON COLLABORATION"


def block_texts():
    """Every fenced copyable block, in document order: v1 first, v2-collab second."""
    found = FENCE.findall(BLOCK_DOC.read_text(encoding="utf-8"))
    if len(found) != 2:
        raise AssertionError(
            "worker-board-block.md must hold exactly two fenced text blocks "
            "(board-usage-v1 and board-usage-v2-collab), found %d" % len(found))
    if not found[0].startswith(MARKER) or not found[1].startswith(MARKER):
        raise AssertionError("each fenced block must start with %r" % MARKER)
    if COLLAB_MARKER not in found[1]:
        raise AssertionError("the second block must carry the %r section" % COLLAB_MARKER)
    return found


def block_text():
    """The v1 block exactly as a plan author must paste it (no trailing newline)."""
    return block_texts()[0]


def collab_block_text():
    """The v2-collab block: v1 text, a blank line, then the collaboration section."""
    return block_texts()[1]


def _shipped_literal(source, start_marker):
    start = source.index(start_marker) + len(start_marker)
    end = source.index("`\n", start)
    literal = source[start:end]
    return literal.replace("\\`", "`").replace("\\\\", "\\")


def shipped_block_text():
    """The v1 block as the app ships it: the template literal in `board-usage-prompt.ts`.

    Only the two escapes a template literal needs are undone, and the literal must be the last
    declaration in the file, so a second copy in the same module cannot be picked up silently.
    """
    return _shipped_literal(SHIPPED_BLOCK.read_text(encoding="utf-8"), SHIPPED_BLOCK_START)


def shipped_collab_section_text():
    """The collaboration section as the app ships it."""
    return _shipped_literal(SHIPPED_BLOCK.read_text(encoding="utf-8"), SHIPPED_COLLAB_START)


def shipped_v2_block_text():
    """The v2 block as composed in the app: v1 + separator + collaboration section."""
    return shipped_block_text() + "\n\n" + shipped_collab_section_text()

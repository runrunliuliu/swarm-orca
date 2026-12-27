# SPEC — mdparse interface contract (frozen)

The repository is a multi-module package. Module boundaries are part of the
contract: the hidden evaluation imports `mdparse.render` and may import the
submodules below; keep the names and signatures stable.

## Public API

```python
mdparse.render(markdown: str) -> str
```

- `markdown`: Unicode text, `\n` line endings (tolerate `\r\n`).
- Returns: HTML fragment as `str`, UTF-8-safe, deterministic.
- Must never raise on arbitrary input; malformed constructs degrade to literal
  text per CommonMark parsing rules.

Convenience re-exports in `mdparse/__init__.py`: `parse`, `render_html`,
`lex`, `Node` — all may be `None`-backed stubs during scaffolding but the
names must exist.

## Submodules

| Module | Responsibility | Frozen surface |
| --- | --- | --- |
| `mdparse/lexer.py` | block/inline tokenization | `lex(text) -> list[Token]`; `Token` dataclass `(kind: str, value: str, line: int)` |
| `mdparse/parser.py` | tokens -> AST | `parse(text) -> Document`; builds `mdparse.ast` nodes only |
| `mdparse/ast.py` | node dataclasses | `Document`, `Paragraph`, `Heading`, `Emphasis`, `Strong`, `InlineCode`, `Link`, `Image`, `CodeBlock`, `BlockQuote`, `ListBlock`, `ListItem`, `ThematicBreak`, `HtmlBlock`, `Text`, `SoftBreak`, `HardBreak` — frozen field names per node |
| `mdparse/renderer.py` | AST -> HTML | `render_html(document) -> str`; escaping per CommonMark |
| `mdparse/cli.py` | CLI | `python3 -m mdparse [file ...]` reads files (or stdin with no args) and writes HTML to stdout |

## Required subset (hidden suite draws from this)

Blocks: ATX headings (`#`–`######`), setext headings, paragraphs, fenced and
indented code blocks, block quotes (nestable), ordered/unordered lists
(nestable, loose/tight), thematic breaks, blank-line separation.
Inlines: emphasis `*`/`_`, strong `**`/`__`, inline code, links `[t](url)` with
titles, images `![a](url)`, autolinks `<http://…>`, hard breaks (two spaces /
backslash), entity references `&amp;` `&lt;` `&gt;` `&quot;` and numeric refs.
GFM: tables (pipe syntax + alignment row), strikethrough `~~x~~`, task list
markers `- [ ]` / `- [x]`.

Explicitly out of scope: raw HTML passthrough is escaped (emit as text),
footnotes, reference-style link *definitions* may be supported but are not
required, YAML front matter, math.

## Determinism

- Same input bytes -> same output string, byte for byte.
- No wall-clock, randomness, dict-order dependence, or locale dependence.
- Output uses `\n` line endings; block elements are separated by a single
  newline; no trailing spaces.

# TASK — mdparse: CommonMark + GFM subset parser

Implement `mdparse`, a dependency-free (Python standard library only) Markdown
parser that renders a defined CommonMark + GFM subset to HTML.

- Public API contract: `SPEC.md` (module boundaries and signatures are frozen;
  extend internals freely, do not change the public signatures).
- Visible acceptance: `tests/test_smoke.py` — run with
  `PYTHONPATH=. python3 -m unittest discover -s tests -v`.
- Hidden acceptance: an external frozen spec suite is replayed against every
  merged `main` SHA after the run; keep `render()` total — invalid input must
  produce deterministic output, never an exception or a hang.
- Constraints: Python standard library only; no network access at runtime; no
  reading files outside the repository; deterministic output for identical
  input.

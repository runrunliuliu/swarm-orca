# mdparse

Dependency-free (Python standard library only) Markdown parser for the
CommonMark + GFM subset defined in `SPEC.md`.

## Layout

```
mdparse/          package: lexer / parser / ast / renderer / cli
  __init__.py       public API: render(), parse, render_html, lex, Node
  lexer.py          block/inline tokenizer        (contract: lex/Token)
  parser.py         markdown -> AST Document      (contract: parse)
  ast.py            frozen node dataclasses       (contract: field names)
  renderer.py       AST -> HTML                   (contract: render_html)
  cli.py            `python3 -m mdparse [file...]`
tests/test_smoke.py  public smoke suite (visible contract slice)
SPEC.md            frozen module/API contract
TASK.md            task statement for the implementing agent
```

## Usage

```bash
PYTHONPATH=. python3 -m unittest discover -s tests -v   # public smoke tests
echo '# Hi' | PYTHONPATH=. python3 -m mdparse           # render via CLI
```

`mdparse.render(markdown: str) -> str` is the single entry point the hidden
evaluation calls; it must be total (never raise) and deterministic.

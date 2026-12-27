"""AST -> HTML renderer for mdparse.

Contract (SPEC.md): `render_html(document) -> str`. Escaping follows CommonMark:
`&`, `<`, `>` in text; `&`, `<`, `>`, `"` in attributes. URLs are percent-
escapable but must not be able to break out of the `href`/`src` attribute.
"""

from . import ast as _ast


def render_html(document: "_ast.Document") -> str:
    raise NotImplementedError("renderer not implemented")

"""mdparse — CommonMark + GFM subset Markdown -> HTML (see SPEC.md)."""

from . import ast, lexer, parser, renderer  # noqa: F401
from .parser import parse
from .renderer import render_html


def render(markdown: str) -> str:
    """Render a Markdown string to an HTML fragment. Total: never raises."""
    return render_html(parse(markdown))


__all__ = ["render", "parse", "render_html", "lex", "Node"]


def lex(text):
    return lexer.lex(text)


class Node:
    """Compatibility alias kept for the frozen API surface; prefer `ast` nodes."""

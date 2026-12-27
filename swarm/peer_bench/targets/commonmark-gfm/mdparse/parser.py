"""Block+inline parser for mdparse: markdown text -> `mdparse.ast.Document`.

Contract (SPEC.md): `parse(text) -> Document`. Must be total — never raise on
arbitrary input; malformed constructs degrade to literal text. Deterministic:
identical input bytes produce an identical tree.
"""

from . import ast as _ast


def parse(text: str) -> "_ast.Document":
    raise NotImplementedError("parser not implemented")

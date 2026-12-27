"""Block/inline tokenizer for mdparse.

Contract (SPEC.md): `lex(text) -> list[Token]` where `Token` is a dataclass
`(kind: str, value: str, line: int)`. Token kinds are an internal detail — the
frozen surface is the signature and the `Token` shape; the parser consumes
them. Implementations may choose a simpler internal representation as long as
`lex` and `Token` keep this contract.
"""

from dataclasses import dataclass
from typing import List


@dataclass(frozen=True)
class Token:
    kind: str
    value: str
    line: int


def lex(text: str) -> List[Token]:
    raise NotImplementedError("lexer not implemented")

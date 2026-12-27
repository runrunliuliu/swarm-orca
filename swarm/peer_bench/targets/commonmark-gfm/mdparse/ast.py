"""AST node dataclasses for mdparse — field names are frozen by SPEC.md."""

from dataclasses import dataclass, field
from typing import List, Optional, Union


@dataclass
class Text:
    value: str


@dataclass
class SoftBreak:
    pass


@dataclass
class HardBreak:
    pass


@dataclass
class Emphasis:
    children: List["Inline"]


@dataclass
class Strong:
    children: List["Inline"]


@dataclass
class InlineCode:
    value: str


@dataclass
class Link:
    children: List["Inline"]
    url: str
    title: Optional[str] = None


@dataclass
class Image:
    children: List["Inline"]
    url: str
    title: Optional[str] = None


@dataclass
class Paragraph:
    children: List["Inline"]


@dataclass
class Heading:
    level: int
    children: List["Inline"]


@dataclass
class CodeBlock:
    value: str
    info: Optional[str] = None


@dataclass
class BlockQuote:
    children: List["Block"]


@dataclass
class ListItem:
    children: List["Block"]
    checked: Optional[bool] = None  # GFM task list: True/False, None = not a task item


@dataclass
class ListBlock:
    ordered: bool
    start: int
    items: List[ListItem]
    tight: bool = True


@dataclass
class ThematicBreak:
    pass


@dataclass
class Table:
    header: List[List["Inline"]]
    rows: List[List[List["Inline"]]]
    aligns: List[Optional[str]] = field(default_factory=list)


@dataclass
class HtmlBlock:
    value: str


Inline = Union[Text, SoftBreak, HardBreak, Emphasis, Strong, InlineCode,
                Link, Image]
Block = Union[Paragraph, Heading, CodeBlock, BlockQuote, ListBlock,
              ThematicBreak, Table, HtmlBlock]


@dataclass
class Document:
    children: List[Block]

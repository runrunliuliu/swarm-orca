"""Generate ORIENTATION.md: where the symbols the protocol names actually live.

Why: a session that starts by reading the protocol then has to *find* the things it names. The
measured pane spent 23 symbol searches and 39 turns before its first real action, and 56% of path
references were redundant re-derivations of the same location. A generated index answers
"file:line" in one read instead of six searches.

What this deliberately is not: a copy of the code, or a full symbol dump. It indexes only the
top-level definitions and methods whose names appear in the current entry documents, and it stores
a line range plus the anchor that produced it. Copying bodies would create a second source of truth
that goes stale between releases; a line range can be verified, so `--check` verifies it.

Why `--check` fails instead of warning: a stale index is worse than no index. A wrong line range
sends the reader to unrelated code and removes the reason to search, which is exactly the failure
this is meant to prevent. The same reason makes the other two claims fail rather than warn: every
path the layout table names must exist, and the table must stay within `MAX_ROWS` instead of
quietly growing into a dump.

The layout section exists for the same reason as the symbol table: a reader that cannot tell where
`entry-paths.md` lives starts a filesystem-wide search for it (measured: one pane on this host ran
`find / -maxdepth 8`, which walks the NFS mounts). Stating the directory map in the file such a
reader already opens costs one table and removes that turn.
"""

from __future__ import annotations

import argparse
import ast
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
TARGET = ROOT / "ORIENTATION.md"

# The documents whose referenced symbols are worth indexing: the current entry documents plus the
# role skills, all of them relative to this directory (so they resolve in the artifact too). The
# archived strict-bootstrap stubs are deliberately absent: they keep only an archive hint, and
# scanning them was how the index came to answer for a protocol that no longer exists.
# Entries may be globs; `missing_sources` refuses a pattern that matches nothing.
SOURCES_OF_TRUTH = (
    "docs/entry-paths.md",
    "docs/design/start-grant.md",
    "operator-prepare.md",
    "skills/*/SKILL.md",
)

#: Names the documents use as bare verbs whose definition is exactly what the reader is looking
#: for: the start-grant mint/hand/state trio. Every other bare lowercase word is prose (`check`,
#: `create`, `status`, `path`), so it qualifies only when the document writes it as code.
BARE_VERBS = frozenset({"mint", "hand", "state"})

#: One-screen guard. Past this the table stops being a lookup and becomes the dump it replaced;
#: the fix is to tighten the sources or the filter, not to raise the number.
MAX_ROWS = 40

#: Fenced blocks are examples and pasted code, and their backticks pair with the prose around them
#: (a pasted TypeScript block once turned a paragraph into one giant "span"). Only prose names the
#: symbols the protocol points at.
FENCED_BLOCK = re.compile(r"^```.*?^```", re.S | re.M)

#: Layout rows: (what the reader is looking for, where it is, the relative paths that must exist).
#: The same declaration renders the table and is verified by `--check`, so a row cannot claim a
#: path that nothing checks.
LAYOUT = (
    ("入口选择、测试与验收、设计、度量",
     "`docs/`（`entry-paths.md`、`testing/`、`design/`、`measurement/`）",
     ("docs/entry-paths.md", "docs/testing", "docs/design", "docs/measurement")),
    ("协议与历史入口",
     "现行启动授权是 `docs/design/start-grant.md`；本目录顶层的 "
     "`strict-bootstrap-protocol.md`、`coordinator-strict-start.md` 只保留归档提示，"
     "`operator-runbook.md` 已删除",
     ("docs/design/start-grant.md", "strict-bootstrap-protocol.md", "coordinator-strict-start.md")),
    ("启动器与工具", "本目录顶层 `*.py`（平铺同级，按裸模块名 import）", ()),
    ("运行时输入（模型、runtime、白名单）",
     "同级的 `*.json`（`worker-model-profiles.json`、`coordinator-model.json`）",
     ("worker-model-profiles.json", "coordinator-model.json")),
    ("角色技能",
     "项目技能在 `skills/`（`swarm-orchestration`、`software-development`、`worktree-delivery`）；"
     "`orca-cli`、`orchestration` 由所选 `orca` 可执行文件通过 `orca skills get ...` 提供，本仓不复制正文",
     ("skills/swarm-orchestration", "skills/software-development", "skills/worktree-delivery")),
    ("安装、发布、下位服务",
     "`deploy/`（`install.sh`、`publish_control_plane.py`）；"
     "`supervisor/`、`swarm_ledger/`、`release_radar/`、`field-guide/`",
     ("deploy/install.sh", "deploy/publish_control_plane.py", "supervisor", "swarm_ledger",
      "release_radar", "field-guide")),
    ("符号在哪一行", "本文件「符号索引」", ()),
)


def source_documents() -> list[Path]:
    """The declared documents, in a stable order; a glob entry expands to its matches."""
    documents: list[Path] = []
    for pattern in SOURCES_OF_TRUTH:
        documents.extend(sorted(ROOT.glob(pattern)))
    return documents


def missing_sources(root: Path = ROOT) -> list[str]:
    """Patterns in SOURCES_OF_TRUTH that resolve to nothing.

    Why refuse: a renamed or deleted document would otherwise shrink the index silently, and a
    smaller index looks exactly like a protocol that no longer names anything.
    """
    return [pattern for pattern in SOURCES_OF_TRUTH if not list(root.glob(pattern))]


def missing_paths(root: Path = ROOT) -> list[str]:
    """Paths the layout table claims, relative to this directory, that do not exist."""
    return [path for _, _, paths in LAYOUT for path in paths if not (root / path).exists()]


def _record(index: dict[str, list[tuple[str, int, int]]], file: str, node) -> None:
    """Record a symbol's range, starting at its first decorator when it has one.

    Why the decorator is inside the range: `@protect(...)` / `@dataclass(...)` change what the
    symbol means, and a reader who follows only the `def` line misses the line that says so.
    """
    start = min([dec.lineno for dec in getattr(node, "decorator_list", [])] + [node.lineno])
    index.setdefault(node.name, []).append((file, start, node.end_lineno or node.lineno))


def defined_symbols() -> dict[str, list[tuple[str, int, int]]]:
    """symbol -> [(file, first_line, last_line)] for top-level defs/classes and their methods."""
    index: dict[str, list[tuple[str, int, int]]] = {}
    for path in sorted(ROOT.glob("*.py")):
        if path.name in {"run_modules.py"}:
            continue
        try:
            tree = ast.parse(path.read_text(encoding="utf-8"))
        except SyntaxError:
            continue
        for node in tree.body:
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                _record(index, path.name, node)
                if isinstance(node, ast.ClassDef):
                    for child in node.body:
                        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
                            _record(index, path.name, child)
    return index


def _code_shaped(name: str) -> bool:
    """A name no English sentence produces by accident: snake_case, CamelCase, ALL_CAPS."""
    return name.isupper() or "_" in name or name[:1].isupper()


def named_in_docs(index: dict[str, list[tuple[str, int, int]]], texts: list[str]) -> list[str]:
    """Symbols the documents point at as code, not words that happen to be prose.

    Why not a plain word match: `main`, `check`, `stop`, `run`, `read`, `text` and `path` are both
    function names and ordinary English, and matching them produced 280 rows of noise that defeated
    the point of a one-screen lookup. So a name qualifies only when it is code-shaped (`_`, or
    CamelCase), or when it is one of the few bare verbs the protocol uses as an operation — and
    such a verb has to appear in backticks, so prose "hand" does not qualify. Everything else a
    sentence or a flag happens to spell (`check` in `--check`, `create` in `run-create`) is
    filtered out by that shape rule. Dunders never qualify.
    """
    text = "\n".join(FENCED_BLOCK.sub("", body) for body in texts)
    chosen = []
    for name in index:
        if name.startswith("__"):
            continue
        if name in BARE_VERBS:
            if re.search(r"`" + re.escape(name) + r"`", text):
                chosen.append(name)
            continue
        if _code_shaped(name) and re.search(r"\b" + re.escape(name) + r"\b", text):
            chosen.append(name)
    return sorted(chosen)


def render(index: dict[str, list[tuple[str, int, int]]], names: list[str]) -> str:
    lines = [
        "# ORIENTATION（生成文件，不要手改）",
        "",
        "由 `swarm/generate_orientation.py --write` 生成；`--check` 与代码不一致即 `exit 2`。",
        "只放**位置**（路径 + 行区间），不放代码：代码只有一份，索引可以验证。",
        "",
        "## 最短必读顺序",
        "",
        "1. 本文件「目录布局」与「入口 argv」——先知道文件在哪、这一步跑什么。",
        "2. `docs/design/start-grant.md`：现行启动凭据设计；实现状态只见该文 §4。",
        "3. 旧握手的阶段/槽位正文已移出本仓：`strict-bootstrap-protocol.md` 与 `coordinator-strict-start.md`"
        " 只保留归档提示，`operator-runbook.md` 已删除，不再是必读入口。",
        "4. 需要看实现时，用下面「符号索引」里的行区间直接读，**不要先 grep 名字**。",
        "",
        "## 目录布局（文件在哪）",
        "",
        "本目录是产物的 `code/`，也是源码仓库的 `swarm-orca/swarm/`：同一份文件、同一套相对路径，",
        "两处都成立。下面的路径都相对本目录，**不要到主机别处或全盘 `find` 里找**。",
        "",
        "| 要查什么 | 位置 |",
        "| --- | --- |",
    ]
    lines += [f"| {question} | {location} |" for question, location, _ in LAYOUT]
    lines += [
        "",
        "不在本目录的：上游 `orca/` 快照、`tests/`（只在源码检出里，产物不带）、私有政策 `swarm/`",
        "（产物里是同级 `../private/`）。产物根还有 `../overlay/`、`../workspace/`、`../MANIFEST.sha256`、",
        "`../.swarm-build.json`，由部署方读取。",
        "",
        "## 入口 argv",
        "",
        "```bash",
    ]
    # Two entry points remain: the start-grant verbs, and the non-strict goal loop.
    lines.append("python3 -B <swarm>/coordinator_launch.py start-grant-mint --record-file <path> "
                 "--from <handle> --json")
    lines.append("python3 -B <swarm>/coordinator_launch.py start-grant-state --grant <grant_id> --json")
    lines += [
        "```",
        "",
        f"## 符号索引（{len(names)} 个：现行规范与角色技能点名的顶层定义与方法）",
        "",
        "| 符号 | 位置 | 锚点 |",
        "| --- | --- | --- |",
    ]
    for name in names:
        for file, start, end in index[name]:
            lines.append(f"| `{name}` | `{file}:{start}-{end}` | `def {name}` / `class {name}` |")
    lines += [
        "",
        "## 不要这样做",
        "",
        "- 先 grep 名字再逐回合找：本表就是那次搜索的结果。",
        "- 复制本表的行区间到别处：`--check` 会因区间漂移拒绝，说明代码变了，重读对应区间。",
        "",
    ]
    return "\n".join(lines)


def build() -> tuple[str, int]:
    """The generated file and the number of symbol rows it carries."""
    index = defined_symbols()
    texts = [document.read_text(encoding="utf-8") for document in source_documents()]
    names = named_in_docs(index, texts)
    return render(index, names), sum(len(index[name]) for name in names)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true",
                        help="compare the file on disk with the generated index; exit 2 on drift, "
                             "a missing layout path, a missing source document or an oversized index")
    parser.add_argument("--write", action="store_true", help="write the generated index")
    parser.add_argument("--path", default=str(TARGET), help="file to check or write")
    args = parser.parse_args(argv)
    path = Path(args.path)
    if args.check or args.write:
        absent = missing_paths()
        if absent:
            print("ORIENTATION.md names paths that do not exist: " + ", ".join(absent), file=sys.stderr)
            return 2
        absent = missing_sources()
        if absent:
            print("source documents match nothing: " + ", ".join(absent), file=sys.stderr)
            return 2
    generated, rows = build()
    if rows > MAX_ROWS:
        print(f"symbol index has {rows} rows, over the {MAX_ROWS}-row one-screen cap; "
              "tighten SOURCES_OF_TRUTH or the filter instead of raising the cap", file=sys.stderr)
        return 2
    if args.check:
        current = path.read_text() if path.exists() else ""
        if current != generated:
            print("ORIENTATION.md is stale; run: python3 -B generate_orientation.py --write",
                  file=sys.stderr)
            return 2
        print("ORIENTATION.md matches the sources it indexes")
        return 0
    if args.write:
        path.write_text(generated)
        print(f"wrote {path.name} ({len(generated)} bytes)")
        return 0
    sys.stdout.write(generated)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

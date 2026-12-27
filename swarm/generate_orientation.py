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
MAX_ACTION_ROUTES = 16
MAX_FAILURE_ROUTES = 12

#: Fenced blocks are examples and pasted code, and their backticks pair with the prose around them
#: (a pasted TypeScript block once turned a paragraph into one giant "span"). Only prose names the
#: symbols the protocol points at.
FENCED_BLOCK = re.compile(r"^```.*?^```", re.S | re.M)

#: Relative path to the project knowledge template checked alongside the map.
FIELD_GUIDE_PATH = "field-guide/index.md"
REQUIRED_KG_FIELDS = ("前提 / 基线", "事实 / 动作", "证据指针", "沉降 / 淘汰条件")
ARCHIVED_STUB_MARKERS = ("（已归档）", "(已归档)", "[archived]", "归档到部署方的私有归档")
KG_HEADING = re.compile(r"^###\s+\[(KG-[^\]]+)\]")
BACKTICK_SPAN = re.compile(r"`([^`]+)`")
PATH_EXTENSIONS = (".py", ".md", ".sh", ".json", ".toml", ".ts", ".txt", ".yaml", ".yml")

#: Registered high-frequency actions: (action, command, script_rel, required_subcommand_or_flag).
#: `--check` verifies that `script_rel` exists and exposes `required_subcommand_or_flag`.
ACTION_ROUTES = (
    ("核验地图与 field-guide 指针（只读）",
     "`python3 -B generate_orientation.py --check`",
     "generate_orientation.py", "--check"),
    ("按 diff 跑最小影响面离线测试",
     "`tests/run_blast.sh --range <base_sha>`",
     "tests/run_blast.sh", "--range"),
    ("按点名模块跑离线单测",
     "`tests/run_offline.sh --modules <area.test_mod>`",
     "tests/run_offline.sh", "--modules"),
    ("签发 / 查询 start-grant 凭据",
     "`python3 -B coordinator_launch.py start-grant-mint ... --json` / `start-grant-state ... --json`",
     "coordinator_launch.py", "start-grant-mint"),
    ("运行原生启动前置检查",
     "`python3 -B native_preflight.py --contract <path>`",
     "native_preflight.py", "--contract"),
    ("worktree 内有界搜索（带耗时）",
     "`python3 -B fast_search.py <pattern> --path <dir>`",
     "fast_search.py", "--path"),
    ("解释 search_guard 拦截原因",
     "`python3 -B search_guard.py --explain --command '<cmd>'`",
     "search_guard.py", "--explain"),
    ("解释 sleep_guard 拦截原因 / sleep 轮询改写",
     "`python3 -B sleep_guard.py --explain --command '<cmd>'`",
     "sleep_guard.py", "--explain"),
    ("创建 / 反查交付证据归档",
     "`python3 -B delivery_archive.py create / lookup / none --root <archive_root> ...`",
     "delivery_archive.py", "lookup"),
    ("交付前置核验 / 收尾回执（只读）",
     "`python3 -B delivery_closeout.py preflight --repo <worktree>` / "
     "`receipt --root <archive_root> --issue <n> ...`",
     "delivery_closeout.py", "preflight"),
    ("提取事后复盘事实 / 校验报告对",
     "`python3 -B session_retrospective.py --worktree <dir>` / `issue_retrospective_report.py --facts <f> --report <r> --markdown <m>`",
     "issue_retrospective_report.py", "--report"),
    ("新主机只读体检（不加 --apply）",
     "`bash deploy/install.sh --source-root <workspace>`",
     "deploy/install.sh", "--source-root"),
    ("反事实评测尺证据锚点预检",
     "`python3 -B evals/score_counterfactual.py --preflight --repo-dir ..`",
     "evals/score_counterfactual.py", "--preflight"),
    ("Auto Evolve tick 只读快照与计划预演",
     "`python3 -B auto_evolve_tick.py --state-dir <dir> --metadata <file> "
     "--runtime-id <id> --authorization-file <file> --dry-run`",
     "auto_evolve_tick.py", "--dry-run"),
    ("Auto Evolve 状态查询与晨报（只读）",
     "`python3 -B auto_evolve_cli.py status --state-dir <dir>` / "
     "`auto_evolve_cli.py report --state-dir <dir>`",
     "auto_evolve_cli.py", "status"),
    ("Auto Evolve live 只读发现与运行摘要",
     "`python3 -B auto_evolve_live.py run --dry-run ...` / "
     "`auto_evolve_live.py summary --host-config <path>`",
     "auto_evolve_live.py", "summary"),
)

#: Confirmed high-frequency failure signatures: (symptom, single_read_only_command, anchor_paths).
#: Only confirmed signatures belong here; `--check` verifies every anchor exists and is not an
#: archived stub. Column 1 must not be a bare backticked identifier so symbol-table parsers
#: (`session_retrospective.py` INDEX_ROW) never mistake a failure row for a code symbol.
FAILURE_ROUTES = (
    ("单测报错 `worker_profiles_pin_source_mismatch`（继承宿主环境变量）",
     "`printenv SWARM_WORKER_PROFILES RSI_CHECKER_TEST_ROOT`（改用 `tests/run_blast.sh` / `tests/run_offline.sh`）",
     ("coordinator_worker_profiles.py", "field-guide/index.md")),
    ("触发 `search_guard`/`sleep_guard` 命令护栏拒绝（越界递归搜索 / sleep 轮询等待）",
     "`python3 -B search_guard.py --explain --command '<cmd>'` 或 "
     "`python3 -B sleep_guard.py --explain --command '<cmd>'`"
     "（搜索改用 `git grep`/`fast_search.py`；sleep 改用 `check --wait`/`wait_for_file.py`/`wait_pane.py`）",
     ("search_guard.py", "sleep_guard.py",
      "docs/design/search-discipline.md", "docs/design/sleep-guard.md")),
    ("未引号 glob 管道空输出且 `exit 0`（如 `grep --include=*.py` 接 `head`）",
     "`git grep -n '<pattern>' -- '*.py'`（空输出+0 不等于无匹配，先核验命令实际执行）",
     ("AGENTS.md", "docs/design/search-discipline.md")),
    ("归档 SHA256 读回校验 / 禁止全局 `sync`（NFS4 卡 `iterate_supers`）",
     "`python3 -B delivery_archive.py lookup --root <archive_root> --issue <n>`（读回重算 SHA256；落盘仅单文件+父目录 `fsync`）",
     ("delivery_archive.py", "skills/worktree-delivery/SKILL.md")),
    ("索引漂移 `ORIENTATION.md is stale`（`--check` 返回 `exit 2`）",
     "`python3 -B generate_orientation.py --check`（确认漂移后用 `--write` 重生，不手改）",
     ("generate_orientation.py", "docs/measurement/orientation-pointer.md")),
    ("发布检查报 `source-layout-link`（文档相对链接指向源码根）",
     "`python3 -B deploy/publish_control_plane.py --help`（相对链接必须落于产物 `code/` 布局）",
     ("deploy/publish_control_plane.py", "AGENTS.md")),
    ("安装体检 `install.sh` 返回退出码 `3`（有待应用变更）",
     "`bash deploy/install.sh --source-root <workspace>`（报告待应用变更，未经授权不加 `--apply`）",
     ("deploy/install.sh", "AGENTS.md")),
    ("Worker pane 静默或 `stop_unverified`（无法证明进程死亡）",
     "`orca orchestration worker-show --dispatch <id>`（记 `unknown` 不判失败，不自动重派）",
     ("docs/design/issue-sedimentation.md", "field-guide/index.md")),
    ("验收判 `failed: archive_missing`（归档目录不存在或缺 `verification.json`）",
     "`ls <archive_dir>/verification.json` 并核对 JSON 可解析"
     "（归档根反查 `python3 -B delivery_archive.py lookup --root <archive_root> --issue <n>`）",
     ("auto_evolve_completion.py", "delivery_archive.py")),
    ("计划排除原因 `dependency_unverified`（依赖 issue 无可信状态观测）",
     "`cat <state_dir>/dependency-states.json`（`observedAt` 超 TTL 或 `source` 不受信即按 unverified）",
     ("auto_evolve_scheduler.py", "auto_evolve_plan.py")),
    ("judge 返回 `UNKNOWN: agent_unavailable`（`live.goals.judge` 的 agent CLI 不在 `PATH`）",
     "`command -v <agent>`（host config `goals.judge.agent`，`codex`/`agy` 须在 PATH；"
     "judge 由 `auto_evolve_goal_judge.py` 以只读沙箱子进程调用）",
     ("auto_evolve_goal_judge.py", "auto_evolve_live_config.py")),
    ("调度停 `reconcile_blocked` / `runtime_identity_mismatch`（重启后 runtimeId 对账未通过）",
     "`python3 -B auto_evolve_cli.py status --state-dir <dir>` 看 stops/occupancy 与 runtimeId；"
     "对账入口 `auto_evolve_tick.py --reconcile-only`，换绑 `rebind-runtime` 属写操作须单独授权",
     ("auto_evolve_scheduler.py", "auto_evolve_tick.py")),
)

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


def is_archived_stub(path: Path) -> bool:
    """True when a markdown file is an archived stub that should no longer be cited as live."""
    if not path.is_file() or path.suffix != ".md":
        return False
    head = "\n".join(path.read_text(encoding="utf-8").splitlines()[:6]).lower()
    return any(marker.lower() in head for marker in ARCHIVED_STUB_MARKERS)


def _script_has_token(path: Path, token: str) -> bool:
    """Verify a CLI script exposes the declared subcommand or flag without executing it."""
    text = path.read_text(encoding="utf-8")
    if path.suffix == ".py":
        try:
            tree = ast.parse(text)
        except SyntaxError:
            return False
        return any(
            isinstance(node, ast.Constant) and isinstance(node.value, str) and node.value == token
            for node in ast.walk(tree)
        )
    return token in text


def invalid_action_routes(root: Path = ROOT) -> list[str]:
    """Action routes whose target script is missing or no longer defines the declared subcommand."""
    problems: list[str] = []
    for _, _, script, token in ACTION_ROUTES:
        target = root / script
        if not target.is_file():
            problems.append(f"missing script {script}")
            continue
        if token and not _script_has_token(target, token):
            problems.append(f"{script} does not define subcommand/flag {token!r}")
    return problems


def invalid_failure_routes(root: Path = ROOT) -> list[str]:
    """Failure routes whose anchor file is missing or points to an archived stub."""
    problems: list[str] = []
    for _, _, anchors in FAILURE_ROUTES:
        for anchor in anchors:
            target = root / anchor
            if not target.exists():
                problems.append(f"missing anchor {anchor}")
            elif is_archived_stub(target):
                problems.append(f"archived stub anchor {anchor}")
    return problems


def _extract_evidence_paths(line: str) -> list[str]:
    """Extract repo-relative path tokens from backticks on an evidence-pointer line."""
    paths: list[str] = []
    for raw in BACKTICK_SPAN.findall(line):
        token = raw.strip().split("#", 1)[0]
        token = re.sub(r":\d+(?:-\d+)?$", "", token)
        if not token or any(ch.isspace() for ch in token):
            continue
        if token.startswith(("/", "-", "<", "$", "http://", "https://")):
            continue
        if "/" in token or token.endswith(PATH_EXTENSIONS):
            paths.append(token)
    return paths


def check_field_guide(root: Path = ROOT, rel_path: str = FIELD_GUIDE_PATH) -> list[str]:
    """Read-only health check for field-guide lifecycle metadata and evidence-pointer validity.

    Reports missing required §5.3 fields, dangling repo-relative evidence paths, and evidence
    pointers targeting archived stubs so operators perform subtraction cleanup rather than letting
    stale notes accumulate.
    """
    guide = root / rel_path
    if not guide.is_file():
        return [f"missing field guide: {rel_path}"]
    text = FENCED_BLOCK.sub("", guide.read_text(encoding="utf-8"))
    entries: list[tuple[str, list[str]]] = []
    current_id: str | None = None
    current_lines: list[str] = []
    for line in text.splitlines():
        match = KG_HEADING.match(line.strip())
        if match:
            if current_id is not None:
                entries.append((current_id, current_lines))
            current_id = match.group(1)
            current_lines = []
        elif line.startswith("## ") and current_id is not None:
            entries.append((current_id, current_lines))
            current_id = None
            current_lines = []
        elif current_id is not None:
            current_lines.append(line)
    if current_id is not None:
        entries.append((current_id, current_lines))

    if not entries:
        return [f"{rel_path}: no structured [KG-*] lifecycle entries found"]

    problems: list[str] = []
    for entry_id, body in entries:
        joined = "\n".join(body)
        for field in REQUIRED_KG_FIELDS:
            if f"**{field}**" not in joined:
                problems.append(f"{entry_id}: missing required field '{field}'")
        evidence_lines = [ln for ln in body if "**证据指针**" in ln]
        ev_paths = [p for ln in evidence_lines for p in _extract_evidence_paths(ln)]
        if not ev_paths:
            problems.append(f"{entry_id}: 证据指针 declares no verifiable relative path")
            continue
        for ev_path in ev_paths:
            target = root / ev_path
            if not target.exists():
                problems.append(
                    f"{entry_id}: dangling evidence pointer '{ev_path}' (run subtraction cleanup)"
                )
            elif is_archived_stub(target):
                problems.append(
                    f"{entry_id}: evidence pointer '{ev_path}' points to archived stub "
                    "(run subtraction cleanup)"
                )
    return problems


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


# Give readers a searchable task name alongside the AST-derived range.
TICK_ANCHORS = {
    "issue_brief_text": "冻结 Issue 简报",
    "observe_completion": "完成证据采集",
    "settle_completion": "完成结算条件",
    "launch_mentor_pair": "Mentor 启动失败与降级",
    "send_degraded_worker": "降级后向 Worker 补发任务",
}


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
        f"## 动作 → 入口命令路由（{len(ACTION_ROUTES)} 项：`--check` 核验目标脚本与子命令存在）",
        "",
        "| 动作 | 入口命令（相对本目录） | 目标脚本 |",
        "| --- | --- | --- |",
    ]
    for action, command, script, _ in ACTION_ROUTES:
        lines.append(f"| {action} | {command} | `{script}` |")
    lines += [
        "",
        f"## 高频故障 → 最小排查命令（{len(FAILURE_ROUTES)} 项：仅收录已确认特征，`--check` 核验锚点存在）",
        "",
        "| 故障特征（confirmed） | 最小只读排查命令 | 规范锚点 |",
        "| --- | --- | --- |",
    ]
    for symptom, command, anchors in FAILURE_ROUTES:
        anchor_cell = "、".join(f"`{anchor}`" for anchor in anchors)
        lines.append(f"| {symptom} | {command} | {anchor_cell} |")
    lines += [
        "",
        f"## 符号索引（{len(names)} 个：现行规范与角色技能点名的顶层定义与方法）",
        "",
        "| 符号 | 位置 | 锚点 |",
        "| --- | --- | --- |",
    ]
    for name in names:
        for file, start, end in index[name]:
            anchor = TICK_ANCHORS.get(name, f"`def {name}` / `class {name}`")
            lines.append(f"| `{name}` | `{file}:{start}-{end}` | {anchor} |")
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
                             "a missing layout path, a missing source document, an invalid route "
                             "or anchor, a field-guide pointer error, or an oversized index")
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
        bad_actions = invalid_action_routes()
        if bad_actions:
            print("ACTION_ROUTES has invalid entries: " + "; ".join(bad_actions), file=sys.stderr)
            return 2
        bad_failures = invalid_failure_routes()
        if bad_failures:
            print("FAILURE_ROUTES has invalid anchors: " + "; ".join(bad_failures), file=sys.stderr)
            return 2
        fg_issues = check_field_guide()
        if fg_issues:
            print("field-guide health check failed: " + "; ".join(fg_issues), file=sys.stderr)
            return 2
    generated, rows = build()
    if rows > MAX_ROWS:
        print(f"symbol index has {rows} rows, over the {MAX_ROWS}-row one-screen cap; "
              "tighten SOURCES_OF_TRUTH or the filter instead of raising the cap", file=sys.stderr)
        return 2
    if len(ACTION_ROUTES) > MAX_ACTION_ROUTES:
        print(f"ACTION_ROUTES has {len(ACTION_ROUTES)} rows, over the {MAX_ACTION_ROUTES}-row cap",
              file=sys.stderr)
        return 2
    if len(FAILURE_ROUTES) > MAX_FAILURE_ROUTES:
        print(f"FAILURE_ROUTES has {len(FAILURE_ROUTES)} rows, over the {MAX_FAILURE_ROUTES}-row cap",
              file=sys.stderr)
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

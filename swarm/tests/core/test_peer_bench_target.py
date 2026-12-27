"""peer_bench target skeleton: structure, contract files, hygiene (no network)."""

import ast
import json
import unittest
from pathlib import Path

from peer_bench import replay as bench_replay

TARGET = (Path(__file__).resolve().parents[2]
          / "peer_bench" / "targets" / "commonmark-gfm")

REQUIRED_FILES = [
    "README.md", "TASK.md", "SPEC.md",
    "mdparse/__init__.py", "mdparse/__main__.py", "mdparse/ast.py",
    "mdparse/lexer.py", "mdparse/parser.py", "mdparse/renderer.py",
    "mdparse/cli.py", "tests/test_smoke.py",
]

FORBIDDEN_IMPORTS = {"socket", "urllib", "urllib.request", "urllib3",
                     "requests", "http", "http.client", "ftplib", "ssl"}


def _python_files():
    return sorted(TARGET.rglob("*.py"))


def _imported_roots(path):
    tree = ast.parse(path.read_text(encoding="utf-8"))
    roots = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            roots.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            roots.add(node.module.split(".")[0])
    return roots


class TargetSkeletonTest(unittest.TestCase):
    def test_required_files_exist_and_are_nonempty(self):
        for rel in REQUIRED_FILES:
            path = TARGET / rel
            self.assertTrue(path.is_file(), rel)
            self.assertGreater(path.stat().st_size, 0, rel)

    def test_contract_documents_declare_scope(self):
        spec = (TARGET / "SPEC.md").read_text(encoding="utf-8")
        task = (TARGET / "TASK.md").read_text(encoding="utf-8")
        for needle in ("render", "lexer", "parser", "renderer", "cli"):
            self.assertIn(needle, spec)
        self.assertIn("render()", task)
        self.assertIn("hidden", task.lower())

    def test_smoke_tests_parse_and_define_cases(self):
        source = (TARGET / "tests" / "test_smoke.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        classes = [node for node in ast.walk(tree)
                   if isinstance(node, ast.ClassDef)]
        self.assertTrue(classes)
        methods = [n for c in classes if c.name.endswith("Test")
                   for n in c.body
                   if isinstance(n, ast.FunctionDef) and n.name.startswith("test_")]
        self.assertGreaterEqual(len(methods), 10)

    def test_skeleton_sources_compile(self):
        for path in _python_files():
            compile(path.read_text(encoding="utf-8"), str(path), "exec")

    def test_no_network_or_hidden_eval_inside_skeleton(self):
        for path in _python_files():
            roots = _imported_roots(path)
            self.assertFalse(roots & FORBIDDEN_IMPORTS,
                             f"{path.name}: {sorted(roots & FORBIDDEN_IMPORTS)}")
        self.assertFalse((TARGET / "hidden_eval").exists())
        for path in TARGET.rglob("*"):
            self.assertNotIn("hidden_eval", path.name)

    def test_public_api_surface_present(self):
        init = (TARGET / "mdparse" / "__init__.py").read_text(encoding="utf-8")
        for name in ("def render", "parse", "render_html", "lex", "Node"):
            self.assertIn(name, init)

    def test_shipped_example_hidden_eval_manifest_loads(self):
        example = (Path(__file__).resolve().parents[2]
                   / "peer_bench" / "hidden_eval_example")
        manifest = bench_replay.load_manifest(example)
        cases = json.loads((example / "cases.json").read_text())
        self.assertEqual(len(cases), 8)
        self.assertTrue(all({"name", "input", "expected"} <= set(c)
                            for c in cases))
        # the example harness argv must reference the workdir placeholder
        self.assertTrue(any("{workdir}" in item
                            for item in manifest["harnessArgv"]))


if __name__ == "__main__":
    unittest.main()

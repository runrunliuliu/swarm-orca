"""Keep unquoted `--include`/`--exclude` glob options out of the search-discipline entry documents."""

import re
import unittest
from pathlib import Path

import blast_radius


REPOSITORY_ROOT = Path(__file__).resolve().parents[3]
ENTRY_DOCUMENTS = (
    "AGENTS.md",
    "swarm/AGENTS.md",
    "swarm/docs/entry-paths.md",
    "swarm/docs/design/search-discipline.md",
)
ENTRY_DOCUMENT_GLOBS = (
    "swarm/skills/*/SKILL.md",
)
UNQUOTED_GLOB_OPTION = re.compile(
    r"--(?:include|exclude)=(?!['\"])[^\s`|]*[*?\[]"
)

# This is observed stderr, not a command for the reader to run. Keeping the literal diagnostic
# makes the failure mode searchable; every executable example must still quote its glob.
KNOWN_EXCEPTIONS = {
    (
        "swarm/docs/design/search-discipline.md",
        "> `(eval):1: no matches found: --include=*.py`",
    ): "literal zsh diagnostic retained as evidence of the failure mode",
}


def entry_paths():
    paths = [REPOSITORY_ROOT / name for name in ENTRY_DOCUMENTS]
    for pattern in ENTRY_DOCUMENT_GLOBS:
        matches = sorted(REPOSITORY_ROOT.glob(pattern))
        if not matches:
            raise FileNotFoundError(f"entry document glob matched nothing: {pattern}")
        paths.extend(matches)
    return paths


def unquoted_entries(paths):
    entries = []
    for path in paths:
        relative = path.relative_to(REPOSITORY_ROOT).as_posix()
        for line_number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if UNQUOTED_GLOB_OPTION.search(line):
                entries.append((relative, line_number, line))
    return entries


class SearchDisciplineDocumentTests(unittest.TestCase):
    def test_every_scanned_document_selects_the_guard(self):
        for path in entry_paths():
            relative = path.relative_to(REPOSITORY_ROOT).as_posix()
            with self.subTest(path=relative):
                self.assertIn("core.test_search_discipline_docs",
                              blast_radius.path_policy_modules(relative))
        for relative in ENTRY_DOCUMENTS:
            self.assertEqual(blast_radius.path_policy_modules(relative + ".backup"), ())

    def test_entry_documents_have_no_unquoted_glob_options(self):
        paths = entry_paths()
        self.assertTrue(paths)
        self.assertTrue(all(path.is_file() for path in paths))

        unexpected = []
        seen_exceptions = []
        for relative, line_number, line in unquoted_entries(paths):
            key = (relative, line)
            if key in KNOWN_EXCEPTIONS:
                seen_exceptions.append(key)
            else:
                unexpected.append(f"{relative}:{line_number}:{line}")

        self.assertEqual(unexpected, [], "unquoted shell glob option(s):\n" + "\n".join(unexpected))
        self.assertEqual(sorted(seen_exceptions), sorted(KNOWN_EXCEPTIONS),
                         "each named exception must appear exactly once")
        self.assertTrue(all(KNOWN_EXCEPTIONS.values()))

    def test_matcher_distinguishes_quoted_and_unquoted_globs(self):
        cases = {
            "tool --include='*.py'": False,
            'tool --include="*.py"': False,
            "tool --exclude='*.map'": False,
            'tool --exclude="*.map"': False,
            "tool --include=*.py": True,
            "tool --exclude=*.map": True,
        }
        for command, expected in cases.items():
            with self.subTest(command=command):
                self.assertEqual(bool(UNQUOTED_GLOB_OPTION.search(command)), expected)


if __name__ == "__main__":
    unittest.main()

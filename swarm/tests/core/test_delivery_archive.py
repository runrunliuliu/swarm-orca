"""The evidence archive directory is named, registered and findable (issue #109).

The failure this pins: a delivery archived the *workspace* (`isArchived`) and never created an
evidence directory, and no step reported it because a directory that was never created looks the
same as one that was created and then lost. So the tests below care most about the states that used
to collapse into one: `unknown` (nothing declared) versus `none` (declared absent) versus
`unverified` (declared, no longer matching).
"""

import io
import json
import os
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from coordinator_io import digest
from delivery_archive import (ARCHIVED, INDEX, MANIFEST, NONE, UNKNOWN, UNVERIFIED, comment_for,
                              create, declare_none, lookup, main, name_for, parse_comment, slug)

WORKTREE = "00000000-0000-4000-8000-000000000000::/workspace/example"


class DeliveryArchiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.root = self.base / "archive-root"
        self.root.mkdir(mode=0o700)
        self.report = "# delivery report\n\nmerged and verified\n"
        self.evidence = self.base / "tests.log"
        self.evidence.write_text("selection: 2/99 modules\n")

    def run_create(self, **overrides):
        options = dict(issue=109, title="bug(delivery): evidence archive has no owner",
                       worktree=WORKTREE, report=self.report,
                       files=[{"source": str(self.evidence), "target": "evidence/tests.log"}])
        options.update(overrides)
        return create(str(self.root), **options)

    def test_create_registers_one_directory_in_two_places(self):
        result = self.run_create()
        directory = Path(result["path"])
        self.assertEqual(result["state"], ARCHIVED)
        self.assertEqual(directory.name, "issue-109-bug-delivery-evidence-archive-has-no-own")
        self.assertEqual(directory.parent, self.root)
        self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        self.assertEqual((directory / MANIFEST).stat().st_mode & 0o777, 0o600)
        self.assertEqual((directory / "report.md").read_text(), self.report)
        self.assertEqual((directory / "evidence/tests.log").read_text(), "selection: 2/99 modules\n")

        lines = (self.root / INDEX).read_bytes().splitlines()
        self.assertEqual(len(lines), 1)
        entry = json.loads(lines[0])
        self.assertEqual(entry["kind"], "archive")
        self.assertEqual(entry["path"], str(directory))
        self.assertEqual(entry["issue"], 109)
        self.assertEqual(entry["worktree"], WORKTREE)
        self.assertEqual(entry["manifest_sha256"], digest((directory / MANIFEST).read_bytes()))

        self.assertEqual(result["comment"],
                         f"archived: {directory} at {entry['created_at']}")
        self.assertEqual(parse_comment(result["comment"]),
                         {"state": ARCHIVED, "path": str(directory), "at": entry["created_at"]})

        self.assertEqual(lookup(str(self.root), issue=109)["state"], ARCHIVED)
        self.assertEqual(lookup(str(self.root), issue=109)["archived"][0]["path"], str(directory))
        self.assertEqual(lookup(str(self.root), worktree=WORKTREE)["state"], ARCHIVED)
        # A selector given as a bare path resolves to the same declaration.
        self.assertEqual(lookup(str(self.root), worktree="/workspace/example")["state"], ARCHIVED)

    def test_manifest_is_sealed_before_the_index_line_and_honours_gaps(self):
        missing = self.base / "never-written.json"
        result = self.run_create(files=[{"source": str(missing), "target": "evidence/missing.json"}])
        self.assertEqual(result["gap_count"], 1)
        directory = Path(result["path"])
        self.assertFalse((directory / "evidence/missing.json").exists())
        manifest = json.loads((directory / MANIFEST).read_bytes())
        self.assertEqual(manifest["gaps"][0]["reason"], "source_missing")
        self.assertEqual([row["path"] for row in manifest["files"]], ["report.md"])

    def test_undetermined_and_absent_are_different_states(self):
        before = lookup(str(self.root), issue=109)
        self.assertEqual(before["state"], UNKNOWN)
        self.assertFalse(before["ok"])

        declared = declare_none(str(self.root), issue=109, worktree=WORKTREE,
                                reason="task produced no evidence files")
        self.assertEqual(declared["state"], NONE)
        self.assertEqual(declared["comment"], "archived: none (task produced no evidence files)")
        self.assertEqual(parse_comment(declared["comment"]),
                         {"state": NONE, "reason": "task produced no evidence files"})
        after = lookup(str(self.root), issue=109)
        self.assertEqual(after["state"], NONE)
        self.assertEqual(after["none"][0]["reason"], "task produced no evidence files")
        self.assertEqual(after["archived"], [])

    def test_a_registered_archive_that_stops_matching_is_unverified_not_none(self):
        result = self.run_create()
        manifest = Path(result["path"]) / MANIFEST
        manifest.write_text("{}\n")
        state = lookup(str(self.root), issue=109)
        self.assertEqual(state["state"], UNVERIFIED)
        self.assertEqual(state["unverified"][0]["reason"], "manifest_changed")
        self.assertEqual(state["none"], [])

        broken = self.run_create(issue=110, title="second delivery")
        shutil.rmtree(broken["path"])
        state = lookup(str(self.root), issue=110)
        self.assertEqual(state["state"], UNVERIFIED)
        self.assertEqual(state["unverified"][0]["reason"], "directory_missing")
        # The other delivery is unaffected: one bad entry never answers for another key.
        self.assertEqual(lookup(str(self.root), issue=109)["state"], UNVERIFIED)
        self.assertEqual(lookup(str(self.root), issue=111)["state"], UNKNOWN)

    def test_torn_index_tail_is_unverified_never_absent(self):
        self.run_create()
        with (self.root / INDEX).open("ab") as stream:
            stream.write(b'{"kind":"archi')
        state = lookup(str(self.root), issue=109)
        self.assertTrue(state["tail_incomplete"])
        self.assertEqual(state["state"], UNVERIFIED)

    def test_index_is_append_only_and_a_collision_never_overwrites(self):
        first = self.run_create()
        first_manifest = digest((Path(first["path"]) / MANIFEST).read_bytes())
        with patch("delivery_archive._stamp", return_value="20260101T000000Z"):
            second = self.run_create()
        self.assertEqual(Path(second["path"]).name,
                         "issue-109-bug-delivery-evidence-archive-has-no-own-20260101T000000Z")
        self.assertEqual(Path(second["path"]).parent, self.root)
        self.assertEqual(digest((Path(first["path"]) / MANIFEST).read_bytes()), first_manifest)
        lines = (self.root / INDEX).read_bytes().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(lookup(str(self.root), issue=109)["state"], ARCHIVED)
        self.assertEqual(len(lookup(str(self.root), issue=109)["archived"]), 2)

    def test_exact_name_refuses_a_taken_destination_while_default_still_stamps(self):
        first = self.run_create()
        name = Path(first["path"]).name
        with self.assertRaises(ValueError) as ctx:
            self.run_create(name=name, exact_name=True)
        self.assertEqual(str(ctx.exception), "archive_destination_exists")
        second = self.run_create(name=name)
        self.assertNotEqual(Path(second["path"]).name, name)
        self.assertEqual(len((self.root / INDEX).read_bytes().splitlines()), 2)

    def test_a_shared_writable_root_is_refused(self):
        os.chmod(self.root, 0o777)
        self.addCleanup(os.chmod, self.root, 0o700)
        with self.assertRaisesRegex(ValueError, "archive_root_not_private"):
            self.run_create()

    def test_targets_cannot_escape_the_archive_or_claim_reserved_names(self):
        for target in ("../escape.txt", "/etc/passwd", "evidence/../../escape", MANIFEST):
            with self.subTest(target=target):
                with self.assertRaisesRegex(ValueError, "archive_target_path_required|archive_target_reserved"):
                    self.run_create(files=[{"source": str(self.evidence), "target": target}])

    def test_name_is_derived_never_invented(self):
        self.assertEqual(name_for(109, "bug(delivery): evidence archive has no owner"),
                         "issue-109-bug-delivery-evidence-archive-has-no-own")
        self.assertTrue(len(slug("a " * 60)) <= 40)
        self.assertEqual(slug("Evidence/Archive"), "evidence-archive")
        with self.assertRaisesRegex(ValueError, "archive_title_unusable"):
            name_for(109, "证据归档目录")
        with self.assertRaisesRegex(ValueError, "archive_issue_invalid"):
            name_for(0, "title")

    def test_comment_value_has_three_checkable_shapes(self):
        self.assertEqual(parse_comment(None), None)
        self.assertEqual(parse_comment(""), None)
        self.assertEqual(parse_comment("delivered: PR #1 merged as abc; issue #1 closed"), None)
        self.assertEqual(parse_comment("archived: /a/b at 2026-01-01T00:00:00+00:00")["state"],
                         ARCHIVED)
        self.assertEqual(parse_comment("archived: unverified (directory moved away)")["state"],
                         UNVERIFIED)
        with self.assertRaisesRegex(ValueError, "archive_comment_ambiguous"):
            parse_comment("archived: none (a)\narchived: none (b)")

    def test_delivered_and_archived_lines_coexist_only_on_separate_lines(self):
        # Task Workbench delivery writes a `delivered: ...` completion line into the same worktree
        # comment field; `archived: ...` survives round-trip only when placed on its own line.
        delivered = "delivered: PR #206 merged as b8654112; issue #201 closed"
        archived = "archived: /srv/swarm/archives/issue-201-fix at 2026-12-08T10:56:22+00:00"
        self.assertEqual(
            parse_comment(f"{delivered}\n{archived}"),
            {"state": ARCHIVED, "path": "/srv/swarm/archives/issue-201-fix",
             "at": "2026-12-08T10:56:22+00:00"},
        )
        self.assertEqual(
            parse_comment(f"{delivered}\narchived: none (no archive root supplied)"),
            {"state": NONE, "reason": "no archive root supplied"},
        )
        # Same-line concatenation breaks the `^archived: ...$` anchor and reads back as absent.
        self.assertEqual(parse_comment(f"{delivered}; {archived}"), None)

    def test_semicolons_survive_the_comment_round_trip(self):
        # A reason is free text and a path is a path; `;` used to make the whole declaration
        # unparsable, so a recorded `none` read back as "no declaration" (`unknown`).
        declared = declare_none(str(self.root), issue=109, worktree=WORKTREE,
                                reason="no evidence; report only in chat")
        self.assertEqual(parse_comment(declared["comment"]),
                         {"state": NONE, "reason": "no evidence; report only in chat"})
        self.assertEqual(lookup(str(self.root), issue=109)["state"], NONE)
        self.assertEqual(parse_comment("archived: /a;b at 2026-01-01T00:00:00+00:00"),
                         {"state": ARCHIVED, "path": "/a;b",
                          "at": "2026-01-01T00:00:00+00:00"})

    def test_a_stored_worktree_selector_must_be_the_full_form(self):
        # A stored bare path would be invisible to the documented `<repoId>::<path>` lookup.
        with self.assertRaisesRegex(ValueError, "archive_worktree_selector_required"):
            self.run_create(worktree="/workspace/example")
        with self.assertRaisesRegex(ValueError, "archive_worktree_selector_required"):
            declare_none(str(self.root), issue=1, worktree="/workspace/example", reason="x")
        self.assertFalse((self.root / INDEX).exists())
        # Lookup still accepts a bare path for a selector that was stored in full.
        self.run_create()
        self.assertEqual(lookup(str(self.root), worktree="/workspace/example")["state"], ARCHIVED)

    def test_an_empty_index_is_unknown_not_a_torn_tail(self):
        (self.root / INDEX).write_bytes(b"")
        state = lookup(str(self.root), issue=109)
        self.assertEqual(state["state"], UNKNOWN)
        self.assertFalse(state["tail_incomplete"])
        self.assertFalse(state["ok"])

    def test_a_second_declaration_on_one_line_is_not_swallowed_as_the_timestamp(self):
        # The timestamp group is bounded, so a second declaration on the same line cannot be
        # folded into `at` and reported as a valid archive.
        self.assertEqual(parse_comment(
            "archived: /p at 2026-01-01T00:00:00Z; archived: none (a)"), None)
        self.assertEqual(parse_comment(
            "archived: /p at 2026-01-01T00:00:00+00:00")["state"], ARCHIVED)

    def test_an_explicit_name_does_not_bypass_the_issue_check(self):
        with self.assertRaisesRegex(ValueError, "archive_issue_invalid"):
            self.run_create(issue=0, name="issue-0-explicit")

    def test_cli_accepts_an_explicit_name_for_a_non_ascii_title(self):
        report = self.base / "report.md"
        report.write_text("# delivery report\n")
        code = main(["create", "--root", str(self.root), "--issue", "109",
                     "--title", "证据归档目录没有名字", "--name", "issue-109-explicit",
                     "--worktree", WORKTREE, "--report", str(report)])
        self.assertEqual(code, 0)
        self.assertTrue((self.root / "issue-109-explicit" / MANIFEST).is_file())
        self.assertEqual(lookup(str(self.root), issue=109)["archived"][0]["name"],
                         "issue-109-explicit")

    def test_none_reason_cannot_break_the_comment_format(self):
        for reason in ("", "a" * 201, "contains (parens)", "two\nlines"):
            with self.subTest(reason=reason):
                with self.assertRaisesRegex(ValueError, "archive_none_reason_invalid"):
                    declare_none(str(self.root), issue=1, worktree=WORKTREE, reason=reason)
        self.assertFalse((self.root / INDEX).exists())


class LookupCliTests(unittest.TestCase):
    """The CLI exposes the same three query keys the library already supports (issue #189).

    The gap these pin: `lookup(root, trial=...)` worked while `lookup --trial` did not exist, so an
    operator holding only a trial id had no supported reverse lookup — and the workaround (a member
    worktree selector) answers `unknown`, which is not "this trial has no archive".
    """

    TRIAL = "plan-7c2a9f41"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name).resolve()
        self.root = self.base / "archive-root"
        self.root.mkdir(mode=0o700)

    def run_lookup(self, *keys):
        """Run the real CLI, returning its exit code and the JSON value it printed."""
        output = io.StringIO()
        with redirect_stdout(output):
            code = main(["lookup", "--root", str(self.root), *keys])
        return code, json.loads(output.getvalue())

    def create_trial(self, trial=None):
        # A trial archive stores no issue number; `create` is not part of this issue's CLI work,
        # so the fixture is built through the library the CLI is expected to agree with.
        return create(str(self.root), trial=trial or self.TRIAL,
                      title=f"peer trial {trial or self.TRIAL}", report="# trial report\n")

    def test_the_cli_reports_the_four_trial_states_with_the_library_exit_codes(self):
        code, result = self.run_lookup("--trial", self.TRIAL)
        self.assertEqual((code, result["state"], result["ok"]), (4, UNKNOWN, False))

        receipt = self.create_trial()
        code, result = self.run_lookup("--trial", self.TRIAL)
        self.assertEqual((code, result["state"]), (0, ARCHIVED))
        self.assertEqual(result["archived"][0]["path"], receipt["path"])
        # The printed state is the library's, not a second opinion computed by the CLI.
        self.assertEqual(result, lookup(str(self.root), trial=self.TRIAL))

        declare_none(str(self.root), trial="plan-none", reason="no evidence files")
        code, result = self.run_lookup("--trial", "plan-none")
        self.assertEqual((code, result["state"]), (0, NONE))
        self.assertEqual(result["none"][0]["reason"], "no evidence files")

        broken = self.create_trial("plan-broken")
        shutil.rmtree(broken["path"])
        code, result = self.run_lookup("--trial", "plan-broken")
        self.assertEqual((code, result["state"]), (3, UNVERIFIED))
        self.assertEqual(result["unverified"][0]["reason"], "directory_missing")

    def test_exactly_one_query_key_is_accepted(self):
        for keys in ((), ("--issue", "109", "--trial", self.TRIAL),
                     ("--worktree", WORKTREE, "--trial", self.TRIAL),
                     ("--issue", "109", "--worktree", WORKTREE)):
            with self.subTest(keys=keys):
                with redirect_stderr(io.StringIO()):
                    with self.assertRaises(SystemExit) as raised:
                        main(["lookup", "--root", str(self.root), *keys])
                self.assertEqual(raised.exception.code, 2)
        # A rejected argument list never becomes a query: nothing is printed as a state.
        self.assertFalse((self.root / INDEX).exists())

    def test_a_member_worktree_does_not_answer_for_its_trial(self):
        # The reported failure mode: a trial archive carries `issue: null` and no worktree, so a
        # member selector reads as "nothing declared" while the trial archive exists.
        receipt = self.create_trial()
        code, result = self.run_lookup("--worktree", WORKTREE)
        self.assertEqual((code, result["state"]), (4, UNKNOWN))
        self.assertEqual(self.run_lookup("--trial", self.TRIAL),
                         (0, lookup(str(self.root), trial=self.TRIAL)))
        self.assertTrue(Path(receipt["path"]).is_dir())

    def test_the_trial_is_never_derived_from_the_directory_name(self):
        # A directory that looks exactly like a trial archive but was never registered stays
        # unanswerable: the index is the lookup, the name is not.
        unregistered = self.root / f"trial-{self.TRIAL}-peer-trial"
        unregistered.mkdir(mode=0o700)
        (unregistered / MANIFEST).write_text("{}\n")
        code, result = self.run_lookup("--trial", self.TRIAL)
        self.assertEqual((code, result["state"], result["ok"]), (4, UNKNOWN, False))
        self.assertEqual(result["archived"], [])

    def test_a_trial_key_never_cross_matches_an_issue_or_worktree_row(self):
        self.create_trial()
        self.assertEqual(create(str(self.root), issue=109, title="delivery",
                                worktree=WORKTREE, report="# delivery\n")["state"], ARCHIVED)
        for keys in (("--issue", "109"), ("--worktree", WORKTREE)):
            code, result = self.run_lookup(*keys)
            self.assertEqual((code, result["state"]), (0, ARCHIVED))
            self.assertEqual([Path(item["path"]).name for item in result["archived"]],
                             ["issue-109-delivery"])
        code, result = self.run_lookup("--trial", "109")
        self.assertEqual((code, result["state"]), (4, UNKNOWN))


class CommentHelperTests(unittest.TestCase):
    def test_comment_for_matches_what_the_parser_accepts(self):
        archived = {"kind": "archive", "path": "/a/b", "created_at": "2026-01-01T00:00:00+00:00"}
        absent = {"kind": "none", "reason": "no evidence", "created_at": "2026-01-01T00:00:00+00:00"}
        self.assertEqual(parse_comment(comment_for(archived))["path"], "/a/b")
        self.assertEqual(parse_comment(comment_for(absent))["reason"], "no evidence")


if __name__ == "__main__":
    unittest.main()

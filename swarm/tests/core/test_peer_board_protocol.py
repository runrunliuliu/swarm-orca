"""Peer Swarm M2 board protocol: classification, claim lifecycle, folding, snapshot (issue #607).

The consumer-side contract this pins (design `peer-long-horizon` §4.3): the controlled primary
tag vocabulary, the per-tag `key=value` field rules, placeholder `evidence=` interception,
`malformed`/`demoted` degradation instead of crashes, claim TTL/retire/merge_ok release,
anchor/text folding and the byte-capped cold-start snapshot. Posts are plain dicts in the
`BoardPostDetail` shape the Board export returns; nothing here touches the runtime.
"""

import unittest
from datetime import datetime, timedelta, timezone

from peer_swarm import board_protocol as bp

NOW = datetime(2026, 6, 1, 12, 0, 0, tzinfo=timezone.utc)


def post(seq, tags, title="", body="", *, author="disp_a", created=None, post_id=None):
    return {
        "postId": post_id or "post_%03d" % seq,
        "seq": seq,
        "authorDispatchId": author,
        "authorTerminalId": "term_x",
        "title": title,
        "tags": tags,
        "body": body,
        "bodyBytes": len(body.encode("utf-8")),
        "createdAt": (created or NOW).isoformat(),
    }


def claim(seq, scope="src/a.py", *, ttl=None, branch=None, author="disp_a", created=None):
    fields = ["scope=%s" % scope]
    if ttl is not None:
        fields.append("ttl=%s" % ttl)
    if branch is not None:
        fields.append("branch=%s" % branch)
    return post(seq, ["claim"], "claiming %s" % scope, "\n".join(fields) + "\nnotes",
                author=author, created=created)


def patch_summary(seq, branch, sha="abc123", evidence="tests pass", *, author="disp_a"):
    return post(seq, ["patch_summary"], "patch %s" % branch,
                "branch=%s\nhead_sha=%s\nevidence=%s" % (branch, sha, evidence),
                author=author)


def merge(branch, result, *, sha="deadbeef", at="2026-06-01T10:00:00Z"):
    return {"branch": branch, "headSha": sha, "result": result, "at": at}


class ParseAndClassifyTest(unittest.TestCase):
    def test_fields_come_from_the_leading_block_only(self):
        body = "scope=a.py\nttl=30\n\nprose line\nkey=value\n"
        fields = bp.parse_fields(body)
        self.assertEqual(fields, {"scope": "a.py", "ttl": "30"})
        # A prose-first body has no field block at all.
        self.assertEqual(bp.parse_fields("just prose\nscope=a.py"), {})

    def test_zero_or_two_controlled_tags_are_deterministic(self):
        records, _ = bp.classify_all([
            post(1, ["note"], "free text"),
            post(2, ["fact", "observed"], "two tags",
                 "anchor=src/x.py:1"),
        ])
        self.assertEqual(records[0]["status"], "other")
        self.assertEqual(records[0]["kind"], None)
        self.assertEqual(records[1]["kind"], "fact")
        self.assertIn("multiple_primary_tags", records[1]["problems"])
        self.assertEqual(records[1]["status"], "ok")

    def test_claim_requires_scope_and_validates_ttl(self):
        missing = bp.classify(post(1, ["claim"], "claim", "ttl=30"))
        self.assertEqual(missing["status"], "malformed")
        bad_ttl = bp.classify(post(2, ["claim"], "claim", "scope=a\nttl=soon"))
        self.assertEqual(bad_ttl["status"], "malformed")
        self.assertIn("ttl_invalid", bad_ttl["problems"])
        good = bp.classify(claim(3))
        self.assertEqual(good["status"], "ok")
        self.assertEqual(good["fields"]["scope"], "src/a.py")

    def test_placeholder_evidence_is_malformed_on_word_boundaries(self):
        for token in ("tbd", "pending", "unverified", "todo"):
            bad = bp.classify(patch_summary(1, "b", evidence="results %s" % token))
            self.assertEqual(bad["status"], "malformed", token)
            self.assertIn("placeholder_evidence", bad["problems"])
        suggestion = bp.classify(post(
            2, ["suggestion"], "suggest",
            "target=src/b.py\nchange=refactor\nevidence=todo: fix later"))
        self.assertEqual(suggestion["status"], "malformed")
        # Word boundaries: an unrelated substring is not a placeholder.
        good = bp.classify(patch_summary(3, "b", evidence="attested run 42"))
        self.assertEqual(good["status"], "ok")
        empty = bp.classify(patch_summary(4, "b", evidence="  "))
        self.assertEqual(empty["status"], "malformed")

    def test_patch_summary_and_suggestion_required_fields(self):
        for body in ("branch=b\nhead_sha=s", "branch=b\nevidence=e",
                     "head_sha=s\nevidence=e"):
            self.assertEqual(bp.classify(post(1, ["patch_summary"], "p", body))["status"],
                             "malformed")
        self.assertEqual(bp.classify(post(
            2, ["suggestion"], "s", "target=t\nchange=c\nevidence=e"))["status"], "ok")
        self.assertEqual(bp.classify(post(
            3, ["suggestion"], "s", "target=t\nevidence=e"))["status"], "malformed")

    def test_fail_without_repro_is_demoted_not_malformed(self):
        demoted = bp.classify(post(1, ["fail"], "regression", "anchor=src/x.py:9"))
        self.assertEqual(demoted["status"], "demoted")
        good = bp.classify(post(2, ["fail"], "regression",
                                "repro=pytest tests/x.py\nanchor=src/x.py:9"))
        self.assertEqual(good["status"], "ok")

    def test_reply_and_retire_contracts(self):
        reply = bp.classify(post(1, ["suggestion_reply"], "r",
                                "ref=post_009\ndecision=adopt\nreason=works"))
        self.assertEqual(reply["status"], "ok")
        bad_decision = bp.classify(post(2, ["suggestion_reply"], "r",
                                        "ref=post_009\ndecision=maybe\nreason=x"))
        self.assertEqual(bad_decision["status"], "malformed")
        retire = bp.classify(post(3, ["retire"], "done",
                                  "generation=2\nstatus=done\nnext=gen3"))
        self.assertEqual(retire["status"], "ok")
        bad_retire = bp.classify(post(4, ["retire"], "done",
                                      "generation=x\nstatus=done\nnext=g"))
        self.assertEqual(bad_retire["status"], "malformed")


class ClaimLifecycleTest(unittest.TestCase):
    def records(self, posts):
        records, _ = bp.classify_all(posts)
        return records

    def test_ttl_soft_expiry(self):
        old = claim(1, created=NOW - timedelta(minutes=61))
        fresh = claim(2, created=NOW - timedelta(minutes=30))
        custom = claim(3, ttl=10, created=NOW - timedelta(minutes=11))
        active = bp.active_claims(self.records([old, fresh, custom]), now=NOW)
        self.assertEqual([r["seq"] for r in active], [2])

    def test_later_retire_by_same_author_releases(self):
        c = claim(1)
        retire = post(2, ["retire"], "done", "generation=1\nstatus=done\nnext=-",
                      author="disp_a")
        other_author_retire = post(3, ["retire"], "done",
                                   "generation=1\nstatus=done\nnext=-", author="disp_b")
        active = bp.active_claims(
            self.records([c, retire, other_author_retire]), now=NOW)
        self.assertEqual(active, [])
        # A retire *before* the claim does not release it.
        early = post(0, ["retire"], "done", "generation=0\nstatus=done\nnext=-",
                     author="disp_a")
        self.assertEqual(len(bp.active_claims(self.records([early, c]), now=NOW)), 1)

    def test_merge_ok_releases_via_own_branch_and_patch_summary(self):
        own = claim(1, branch="peer/a", author="disp_b")
        via_patch = claim(2, scope="src/b.py")
        ps = patch_summary(3, "peer/b", author="disp_a")
        records = self.records([own, via_patch, ps])
        # merge_ok on the patch_summary branch releases the claim that named no branch.
        active = bp.active_claims(records, now=NOW,
                                  merge_records=[merge("peer/b", "merge_ok")])
        self.assertEqual([r["seq"] for r in active], [1])
        # merge_ok on the claim's own branch releases it too.
        active = bp.active_claims(records, now=NOW,
                                  merge_records=[merge("peer/a", "merge_ok"),
                                                 merge("peer/b", "merge_ok")])
        self.assertEqual(active, [])
        # A non-ok last verdict is not release evidence.
        active = bp.active_claims(records, now=NOW,
                                  merge_records=[merge("peer/b", "merge_fail")])
        self.assertEqual(len(active), 2)
        # Last verdict per branch wins.
        active = bp.active_claims(records, now=NOW,
                                  merge_records=[merge("peer/b", "merge_ok"),
                                                 merge("peer/b", "merge_conflict")])
        self.assertEqual(len(active), 2)

    def test_earlier_patch_summary_does_not_release_a_later_claim(self):
        # The merged delivery predates the claim: it is not evidence for work not yet claimed.
        early_ps = patch_summary(1, "peer/old", author="disp_a")
        later_claim = claim(2, scope="src/new.py", author="disp_a")
        records = self.records([early_ps, later_claim])
        active = bp.active_claims(records, now=NOW,
                                  merge_records=[merge("peer/old", "merge_ok")])
        self.assertEqual([r["seq"] for r in active], [2])
        # A patch_summary posted after the claim does release it once merged.
        later_ps = patch_summary(3, "peer/new", author="disp_a")
        records = self.records([early_ps, later_claim, later_ps])
        active = bp.active_claims(records, now=NOW,
                                  merge_records=[merge("peer/new", "merge_ok")])
        self.assertEqual(active, [])

    def test_authorless_posts_never_release_each_other(self):
        anonymous_claim = claim(1, author="")
        anonymous_retire = post(2, ["retire"], "done",
                                "generation=1\nstatus=done\nnext=-", author="")
        active = bp.active_claims(
            self.records([anonymous_claim, anonymous_retire]), now=NOW)
        self.assertEqual(len(active), 1)


class FoldingTest(unittest.TestCase):
    def test_same_anchor_and_same_text_fold(self):
        records, _ = bp.classify_all([
            post(1, ["fact"], "cache ttl", "anchor=src/cache.py:TTL\nfact body",
                 author="disp_a"),
            post(2, ["observed"], "cache ttl", "anchor=src/cache.py:ttl\nmore",
                 author="disp_b"),
            post(3, ["fact"], "distinct", "anchor=src/other.py:1"),
            post(4, ["fact"], "same text", "no fields here"),
            post(5, ["fact"], "same  text", "no fields here"),
        ])
        groups = bp._fold_groups(records)
        self.assertEqual(len(groups), 3)
        anchor_group = [g for g in groups.values() if len(g) == 2
                        and g[0]["kind"] == "fact"][0]
        self.assertEqual({r["seq"] for r in anchor_group}, {1, 2})
        text_group = [g for g in groups.values() if len(g) == 2
                      and g[0]["seq"] == 4][0]
        self.assertEqual({r["seq"] for r in text_group}, {4, 5})


class SnapshotTest(unittest.TestCase):
    def snapshot(self, posts, **kwargs):
        kwargs.setdefault("now", NOW)
        kwargs.setdefault("max_bytes", 64 * 1024)
        return bp.compile_onboarding_snapshot(posts=posts, **kwargs)

    def test_section_order_and_content(self):
        posts = [
            post(1, ["fact"], "build works", "anchor=Makefile:all"),
            claim(2, "src/main.py", author="disp_b"),
            post(3, ["suggestion"], "suggest refactor",
                 "target=src/lib.py\nchange=split\nevidence=src/lib.py:200"),
            post(4, ["fail"], "pytest fails",
                 "repro=pytest tests/test_x.py\nanchor=tests/test_x.py:T"),
            patch_summary(5, "peer/one"),
        ]
        merges = [merge("peer/zero", "merge_conflict"),
                  merge("peer/one", "merge_ok", sha="feedface")]
        text = self.snapshot(posts, main_head="c" * 40, merge_records=merges,
                             generation=3)
        order = [text.index(marker) for marker in
                 ("## merges", "## active claims", "## unanswered suggestions",
                  "## active fails", "## key facts")]
        self.assertEqual(order, sorted(order))
        self.assertIn("gen=3", text)
        self.assertIn("main=ccccccccccc", text)
        self.assertIn("merge_ok", text)
        self.assertIn("scope=src/main.py", text)
        self.assertIn("target=src/lib.py", text)
        self.assertIn("repro=pytest tests/test_x.py", text)
        self.assertIn("anchor=Makefile:all", text)

    def test_answered_suggestion_leaves_the_pending_section(self):
        suggestion = post(1, ["suggestion"], "s",
                          "target=t\nchange=c\nevidence=e", post_id="sug_1")
        reply = post(2, ["suggestion_reply"], "r",
                     "ref=sug_1\ndecision=decline\nreason=out of scope")
        text = self.snapshot([suggestion, reply], now=NOW)
        self.assertNotIn("## unanswered suggestions", text)
        # A reply naming a different post does not close it.
        other = post(3, ["suggestion_reply"], "r",
                     "ref=other\ndecision=adopt\nreason=x")
        text = self.snapshot([suggestion, other], now=NOW)
        self.assertIn("## unanswered suggestions", text)

    def test_folding_marks_multiplicity(self):
        posts = [
            post(1, ["fact"], "ttl is 60", "anchor=src/cache.py:TTL"),
            post(2, ["fact"], "ttl is 60", "anchor=src/cache.py:ttl"),
            post(3, ["fact"], "ttl is 60", "anchor=src/cache.py:TTL "),
        ]
        text = self.snapshot(posts, now=NOW)
        self.assertIn("(x3)", text)
        self.assertEqual(text.count("anchor=src/cache.py"), 1)

    def test_byte_cap_is_hard_and_truncation_is_marked(self):
        posts = [claim(seq, "src/%03d.py" % seq) for seq in range(1, 60)]
        posts += [post(100 + seq, ["fact"], "fact %d" % seq,
                       "anchor=src/f%d.py:1" % seq) for seq in range(1, 60)]
        for cap in (1024, 4096, 20000):
            text = self.snapshot(posts, main_head="d" * 40, generation=2,
                                 max_bytes=cap, now=NOW)
            self.assertLessEqual(len(text.encode("utf-8")), cap)
            self.assertTrue(text.startswith("# peer board snapshot"))
        small = self.snapshot(posts, max_bytes=700, now=NOW)
        self.assertLessEqual(len(small.encode("utf-8")), 700)
        self.assertIn("(snapshot truncated)", small)
        self.assertEqual(self.snapshot(posts, max_bytes=0, now=NOW), "")

    def test_demoted_and_malformed_never_enter_sections(self):
        posts = [
            post(1, ["fail"], "no repro", "anchor=src/x.py:1"),
            post(2, ["suggestion"], "bad evidence",
                 "target=t\nchange=c\nevidence=pending"),
            claim(3, "src/ok.py"),
        ]
        text = self.snapshot(posts, now=NOW)
        self.assertNotIn("## active fails", text)
        self.assertNotIn("## unanswered suggestions", text)
        self.assertIn("malformed=1 demoted=1", text)
        self.assertIn("scope=src/ok.py", text)

    def test_fail_and_fact_on_one_anchor_keep_their_own_sections(self):
        posts = [
            post(1, ["fact"], "anchor note", "anchor=src/x.py:run"),
            post(2, ["fail"], "regression",
                 "repro=pytest tests/test_x.py\nanchor=src/x.py:run"),
        ]
        text = self.snapshot(posts, now=NOW)
        self.assertIn("## active fails", text)
        self.assertIn("## key facts", text)
        self.assertIn("repro=pytest tests/test_x.py", text)
        self.assertIn("fact anchor=src/x.py:run", text)
        # Neither folded into the other: no (x2) anywhere.
        self.assertNotIn("(x2)", text)

    def test_merge_line_reads_integrator_jsonl_field_names(self):
        records = [{"result": "merge_ok", "sourceBranch": "peer/nine",
                    "sourceSha": "a" * 40, "newMainSha": "b" * 40,
                    "observedAt": "2026-06-01T11:59:00Z"}]
        text = self.snapshot([], merge_records=records, now=NOW)
        self.assertIn("merge_ok", text)
        self.assertIn("branch=peer/nine", text)
        self.assertIn("sha=" + "a" * 12, text)
        self.assertIn("main=" + "b" * 12, text)
        self.assertIn("at=2026-06-01T11:59:00Z", text)

    def test_merge_section_keeps_only_last_five_verdicts(self):
        merges = [merge("b%d" % i, "merge_ok") for i in range(8)]
        text = self.snapshot([], merge_records=merges, now=NOW)
        self.assertIn("## merges (last 5)", text)
        self.assertIn("branch=b7", text)
        self.assertNotIn("branch=b2 ", text)


if __name__ == "__main__":
    unittest.main()

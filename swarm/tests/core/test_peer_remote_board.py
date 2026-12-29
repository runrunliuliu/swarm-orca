"""Remote Board C1 contract tests (issue #665): service, client, shared semantics.

Three frozen surfaces are pinned here:

* **Shared contract parity** — `LocalOrcaBoardClient` and `RemoteHttpBoardClient` run the
  same vocabulary / `evidence=` interception / claim-TTL / `(xN)` folding assertions, so
  a Worker sees identical Board semantics on either backend (acceptance §1).
* **The §3.1.2 endpoint contract** — auth scopes, idempotent POST, cursor pagination,
  two-level snapshot truncation, claims/expire, audit rows, fail-closed healthz.
* **The §4.2 wire gate** — every request/response payload passes
  `center_contract.assert_center_contract`: logical ids only, no `terminalHandle` /
  `worktreeId` / `orcad` / host-absolute paths, with `ref` (not `postId`) on the wire.
"""

import json
import os
import re
import stat
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

from peer_swarm import board_protocol, board_remote, center_contract
from peer_swarm.board_client import (LocalOrcaBoardClient, RemoteHttpBoardClient,
                                     board_client_for)
from peer_swarm.board_remote import RemoteBoardTransport, read_token_file
from peer_swarm.errors import Refusal
from remote_board import service as service_module
from remote_board import snapshot as snapshot_module
from remote_board import store as store_module
from remote_board.service import BoardService, make_server

from core.test_peer_integrator import FakeBoard

TRIAL = "trial-c1"
NOW = datetime(2026, 12, 29, 12, 0, 0, tzinfo=timezone.utc)


def _claim_body(scope="src/parser/", ttl=30, extra=""):
    return "scope=%s\nttl=%d\n%s\nworking\n" % (scope, ttl, extra)


def _fail_body(anchor="src/parser/x.py:10", repro="run pytest tests/"):
    return "anchor=%s\nrepro=%s\n\nit broke\n" % (anchor, repro)


class RemoteBoardCase(unittest.TestCase):
    """One in-process service + store per test; tokens minted per scope set."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = store_module.open_sqlite(":memory:")
        self.addCleanup(self.store.close)
        self.service = BoardService(self.store, clock=lambda: NOW)
        self.server = make_server(self.service, "127.0.0.1", 0)
        self.thread = threading.Thread(target=self.server.serve_forever,
                                       daemon=True)
        self.thread.start()
        self.addCleanup(self.server.shutdown)
        self.addCleanup(self.server.server_close)
        self.endpoint = "http://127.0.0.1:%d/v1" % self.server.server_address[1]
        self._tokens = {}
        self._post_counter = 0
    def token(self, scopes=("worker",), *, trial=TRIAL, node="node-a",
              slot="slot-0", generation=1, ttl=900):
        key = (trial, node, slot, generation, tuple(sorted(scopes)), ttl)
        if key not in self._tokens:
            self._tokens[key] = self.store.mint_token(
                trial, node_id=node, slot_id=slot, generation=generation,
                scopes=list(scopes), ttl_seconds=ttl, now=NOW)
        return self._tokens[key]

    def transport(self, scopes=("worker",), **kwargs):
        kwargs.setdefault("sleep", lambda _s: None)
        return RemoteBoardTransport(
            self.endpoint, self.token(scopes), timeout=5.0,
            retries=kwargs.pop("retries", 2), **kwargs)

    def post(self, transport=None, *, title="t", tags=("fact",), body="anchor=a\n",
             idem=None, **kwargs):
        transport = transport or self.transport()
        self._post_counter += 1
        return transport.create_post(TRIAL, title=title, tags=list(tags),
                                     body=body,
                                     idem_key=idem or "auto-%d" % self._post_counter,
                                     **kwargs)


class SharedBoardContractTest(RemoteBoardCase):
    """Acceptance §1: the same contract through *both real client adapters*.

    Every assertion goes through `LocalOrcaBoardClient` or `RemoteHttpBoardClient`
    (`list`/`read`/`inspect`/`snapshot`) — never raw store rows or `classify_all`
    fixtures (mentor M1 r1). Post ids differ by design (`post_1` local vs
    `post_000001` remote); comparisons normalize on seq + logical fields.
    """

    ALL_SCOPES = ("worker", "observer", "service")

    def _local_client(self, specs):
        board = FakeBoard()
        for title, tags, body in specs:
            board.add(body, title=title, tags=tuple(tags))
        return LocalOrcaBoardClient(board)

    def _remote_client(self, specs, *, scopes=None, ttl=900):
        scopes = scopes or self.ALL_SCOPES
        token = self.token(scopes, ttl=ttl)
        transport = RemoteBoardTransport(
            self.endpoint, token, sleep=lambda _s: None,
            timeout=5.0, retries=2)
        for index, (title, tags, body) in enumerate(specs):
            transport.create_post(TRIAL, title=title, tags=list(tags),
                                  body=body, idem_key="shared-%d" % index)
        return RemoteHttpBoardClient(
            endpoint=self.endpoint, token=token, trial_id=TRIAL,
            transport=transport, focus_scopes=["src/"],
            snapshot_max_bytes=16_384)

    @staticmethod
    def _logical(post):
        """The §4.2-safe field subset both backends must agree on."""
        return {key: post.get(key) for key in
                ("postId", "seq", "title", "tags", "body", "bodyBytes")}

    def _posts_via_client(self, client):
        page = client.list("run_1", limit=50)
        return [client.read("run_1", post["postId"]) for post in page["posts"]]

    def test_list_read_inspect_match_across_backends(self):
        specs = [
            ("claim", ["claim"], _claim_body()),
            ("fact", ["fact"], "anchor=src/a.py:1\n\nfact\n"),
            ("fail", ["fail"], _fail_body()),
            ("patch", ["patch_summary"],
             "branch=peer/x\nhead_sha=%s\nevidence=pytest green\n" % ("a" * 40)),
            ("suggestion", ["suggestion"],
             "target=src/b.py\nchange=refactor\nevidence=see test\n"),
            ("free", ["chat"], "just chatting\n"),
        ]
        local_client = self._local_client(specs)
        remote_client = self._remote_client(specs)

        local_page = local_client.list("run_1", limit=50)
        remote_page = remote_client.list("run_1", limit=50)
        self.assertEqual(len(local_page["posts"]), len(remote_page["posts"]))
        for local_meta, remote_meta in zip(local_page["posts"],
                                           remote_page["posts"]):
            self.assertEqual(local_meta["seq"], remote_meta["seq"])
            self.assertEqual(local_meta["title"], remote_meta["title"])
            self.assertEqual(local_meta["tags"], remote_meta["tags"])
            self.assertTrue(remote_meta["postId"].startswith("post_"))

        local_posts = self._posts_via_client(local_client)
        remote_posts = self._posts_via_client(remote_client)
        # postId is backend-namespaced; everything else must be identical, in seq order.
        self.assertEqual(
            [self._logical(p) | {"postId": None} for p in local_posts],
            [self._logical(p) | {"postId": None} for p in remote_posts])
        for local_post, remote_post in zip(local_posts, remote_posts):
            self.assertEqual(self._logical(local_post)["body"],
                             self._logical(remote_post)["body"])
            detail = remote_client.inspect("run_1",
                                           post=remote_post["postId"])
            self.assertEqual(detail["post"]["body"], remote_post["body"])

    def test_classification_is_identical_on_client_read_posts(self):
        specs = [
            ("claim", ["claim"], _claim_body()),
            ("fact", ["fact"], "anchor=src/a.py:1\n\nfact\n"),
            ("fail", ["fail"], _fail_body()),
            ("patch", ["patch_summary"],
             "branch=peer/x\nhead_sha=%s\nevidence=pytest green\n" % ("a" * 40)),
            ("suggestion", ["suggestion"],
             "target=src/b.py\nchange=refactor\nevidence=see test\n"),
            ("free", ["chat"], "just chatting\n"),
        ]
        local_records, local_counts = board_protocol.classify_all(
            self._posts_via_client(self._local_client(specs)))
        remote_records, remote_counts = board_protocol.classify_all(
            self._posts_via_client(self._remote_client(specs)))
        local_shape = [(r["kind"], r["status"], r["fields"]) for r in local_records]
        remote_shape = [(r["kind"], r["status"], r["fields"])
                        for r in remote_records]
        self.assertEqual(local_shape, remote_shape)
        self.assertEqual(local_counts, remote_counts)

    def test_evidence_placeholder_is_intercepted_on_both_backends(self):
        # Local accepts-and-marks (readable via its client); remote refuses the
        # write outright. Neither backend ever promotes the post.
        body = ("branch=peer/x\nhead_sha=%s\nevidence=pending review\n"
                % ("b" * 40))
        local_client = self._local_client([("patch", ["patch_summary"], body)])
        local_post = local_client.read("run_1", "post_1")
        record = board_protocol.classify(local_post)
        self.assertEqual(record["status"], "malformed")
        self.assertIn("placeholder_evidence", record["problems"])
        with self.assertRaises(Refusal) as raised:
            self.post(title="patch", tags=["patch_summary"], body=body,
                      idem="evidence-1")
        self.assertEqual(raised.exception.details.get("error"),
                         "board_post_malformed")
        message = raised.exception.details.get("message") or {}
        self.assertIn("placeholder_evidence", message.get("problems") or [])

    def test_claim_ttl_soft_expiry_renders_identically(self):
        specs = [("c1", ["claim"], _claim_body(scope="ttl-alpha-x/", ttl=30)),
                 ("c2", ["claim"], _claim_body(scope="ttl-beta-x/", ttl=600))]
        local_client = self._local_client(specs)
        # ttl=86_400: the service clock is advanced +11h inside the loop.
        remote_client = self._remote_client(specs, ttl=86_400)
        local_base = board_protocol._parse_instant(  # noqa: SLF001
            local_client.read("run_1", "post_1")["createdAt"])
        for hours in (1, 11):
            local_text = local_client.snapshot(
                "run_1", max_bytes=16_384, now=local_base + timedelta(hours=hours))
            self.service._clock = lambda h=hours: NOW + timedelta(hours=h)  # noqa: SLF001
            remote_text = remote_client.snapshot("run_1", max_bytes=16_384)
            for text in (local_text, remote_text):
                # ttl=30m is dead by +1h on both; ttl=600m survives until +10h.
                self.assertNotIn("ttl-alpha-x/", text)
                self.assertEqual("ttl-beta-x/" in text, hours < 11)
        self.service._clock = lambda: NOW  # noqa: SLF001

    def test_anchor_folding_xN_renders_on_both(self):
        anchor = "src/shared/x.py:42"
        specs = [("f%d" % i, ["fail"], _fail_body(anchor=anchor))
                 for i in range(3)] + [
                     ("fact", ["fact"], "anchor=%s\n\nshared fact\n" % anchor)]
        local_text = self._local_client(specs).snapshot(
            "run_1", max_bytes=16_384, now=NOW)
        remote_text = self._remote_client(specs).snapshot(
            "run_1", max_bytes=16_384)
        for text in (local_text, remote_text):
            self.assertIn("(x3)", text)
            self.assertIn(anchor, text)

    def test_snapshot_client_returns_bounded_utf8_text(self):
        specs = [("f%d" % i, ["fact"],
                  "anchor=src/fact%d.py\n\nfact %d üñïçødé\n" % (i, i))
                 for i in range(20)]
        remote_client = self._remote_client(specs)
        for max_bytes in (16_384, 8_192, 4_096):
            text = remote_client.snapshot("run_ignored", max_bytes=max_bytes)
            self.assertLessEqual(len(text.encode("utf-8")), max_bytes)
            self.assertIn("# peer board snapshot", text)


class EndpointContractTest(RemoteBoardCase):
    """The six §3.1.2 endpoints + healthz, exercised over real HTTP."""

    def test_healthz_needs_no_auth(self):
        opener = urllib.request.build_opener()
        with opener.open(self.endpoint + "/healthz", timeout=5) as response:
            payload = json.loads(response.read().decode("utf-8"))
        self.assertTrue(payload["ok"])
        self.assertEqual(payload["service"], "swarm-remote-board")

    def test_missing_and_bad_tokens_are_401(self):
        transport = RemoteBoardTransport(self.endpoint, "wrong-token",
                                         sleep=lambda _s: None)
        with self.assertRaises(Refusal) as raised:
            transport.list_posts(TRIAL)
        self.assertEqual(raised.exception.code, "peer_board_refused")
        opener = urllib.request.build_opener()
        url = self.endpoint + "/trials/%s/posts" % TRIAL
        with self.assertRaises(urllib.error.HTTPError) as raised:
            opener.open(url, timeout=5)
        self.assertEqual(raised.exception.code, 401)

    def test_expired_and_revoked_tokens_are_401(self):
        expired = self.store.mint_token(
            TRIAL, node_id="n", slot_id="s", generation=1, scopes=["worker"],
            ttl_seconds=1, now=NOW - timedelta(hours=2))
        with self.assertRaises(Refusal):
            RemoteBoardTransport(self.endpoint, expired,
                                 sleep=lambda _s: None).list_posts(TRIAL)
        revoked = self.token()
        self.store.revoke_token(revoked)
        with self.assertRaises(Refusal):
            RemoteBoardTransport(self.endpoint, revoked,
                                 sleep=lambda _s: None).list_posts(TRIAL)

    def test_trial_binding_is_enforced(self):
        other = self.token(trial="trial-other")
        transport = RemoteBoardTransport(self.endpoint, other,
                                         sleep=lambda _s: None)
        with self.assertRaises(Refusal) as raised:
            transport.list_posts(TRIAL)
        self.assertEqual(raised.exception.details.get("error"),
                         "board_trial_mismatch")

    def test_scope_rules(self):
        observer = self.transport(("observer",))
        service_token = self.transport(("service",))
        worker = self.transport()
        # observer reads but cannot post
        with self.assertRaises(Refusal) as raised:
            observer.create_post(TRIAL, title="t", tags=[], body="x",
                                 idem_key="obs-1")
        self.assertEqual(raised.exception.details.get("error"),
                         "board_scope_required")
        # worker cannot run the sweeper
        with self.assertRaises(Refusal):
            worker.expire_claims(TRIAL)
        # service can expire — and per §3.1.2 it is also the snapshot role
        self.assertTrue(service_token.expire_claims(TRIAL)["ok"])
        # §3.1.2: snapshot belongs to Node Runner / Integrator = the service
        # role; worker and observer tokens are refused.
        for role_transport in (worker, observer):
            with self.assertRaises(Refusal) as raised:
                role_transport.snapshot(TRIAL)
            self.assertEqual(raised.exception.details.get("error"),
                             "board_scope_required")
        snap = service_token.snapshot(TRIAL, max_bytes=4096)
        self.assertIn("snapshot", snap)
        # observer can read
        self.post(worker, title="visible", tags=["fact"], body="anchor=z\n",
                  idem="scope-1")
        self.assertEqual(len(observer.list_posts(TRIAL)["page"]["posts"]), 1)

    def test_idempotency_key_required_and_replay_scoped_to_principal(self):
        transport = self.transport()
        # missing header -> 400 (drive raw HTTP to omit it entirely)
        opener = urllib.request.build_opener()
        request = urllib.request.Request(
            self.endpoint + "/trials/%s/posts" % TRIAL,
            data=json.dumps({"title": "t", "tags": [], "body": "x"}).encode(),
            method="POST",
            headers={"Authorization": "Bearer " + self.token(),
                     "Content-Type": "application/json"})
        with self.assertRaises(urllib.error.HTTPError) as raised:
            opener.open(request, timeout=5)
        self.assertEqual(raised.exception.code, 400)

        first = transport.create_post(TRIAL, title="t", tags=["fact"],
                                      body="anchor=a\n", idem_key="same")
        replay = transport.create_post(TRIAL, title="t", tags=["fact"],
                                       body="anchor=a\n", idem_key="same")
        self.assertFalse(first["replayed"])
        self.assertTrue(replay["replayed"])
        self.assertEqual(first["post"]["ref"], replay["post"]["ref"])
        # a different principal reusing the key posts its own row
        other = RemoteBoardTransport(
            self.endpoint, self.token(node="node-b", slot="slot-1"),
            sleep=lambda _s: None)
        theirs = other.create_post(TRIAL, title="t2", tags=["fact"],
                                   body="anchor=b\n", idem_key="same")
        self.assertNotEqual(theirs["post"]["ref"], first["post"]["ref"])
        # generation is part of the author identity (node-b/slot-1, generation 1)
        self.assertEqual(theirs["post"]["author"], "node-b/slot-1#1")

    def test_idempotency_and_retire_are_generation_scoped(self):
        # A respawned generation (same node/slot, generation 2) must neither
        # replay generation 1's Idempotency-Key nor retire its claims.
        gen1 = self.token(generation=1)
        gen2 = self.token(generation=2)
        t1 = RemoteBoardTransport(self.endpoint, gen1, sleep=lambda _s: None)
        t2 = RemoteBoardTransport(self.endpoint, gen2, sleep=lambda _s: None)
        claim = t1.create_post(
            TRIAL, title="gen1 claim", tags=["claim"],
            body=_claim_body(scope="src/gen/", ttl=600),
            idem_key="shared-key")["post"]
        # same key, new generation -> a NEW post, not a replay
        second = t2.create_post(TRIAL, title="gen2 post", tags=["fact"],
                                body="anchor=src/gen/y\n", idem_key="shared-key")
        self.assertFalse(second["replayed"])
        self.assertNotEqual(second["post"]["ref"], claim["ref"])
        # gen2's retire must not release gen1's claim
        t2.create_post(TRIAL, title="gen2 bye", tags=["retire"],
                       body="generation=2\nstatus=done\nnext=none\n",
                       idem_key="gen2-retire")
        service = self.transport(("service",))
        service.expire_claims(TRIAL)
        reasons = {row["ref"]: row["reason"] for row in self.store._conn.execute(  # noqa: SLF001
            "SELECT ref, reason FROM board_claim_expirations WHERE trial_id=?",
            (TRIAL,)).fetchall()}
        self.assertNotIn(claim["ref"], reasons)

    def test_pagination_is_lossless_with_cursor(self):
        transport = self.transport()
        total = 130
        for index in range(total):
            transport.create_post(
                TRIAL, title="p%d" % index, tags=["fact"],
                body="anchor=item%d\n" % index, idem_key="page-%d" % index)
        seen, cursor, pages = [], 0, 0
        while True:
            page = transport.list_posts(TRIAL, since_seq=cursor, limit=50)
            posts = page["page"]["posts"]
            pages += 1
            seen.extend(post["ref"] for post in posts)
            if not page["page"]["hasMore"]:
                break
            cursor = page["page"]["nextSince"]
            self.assertLessEqual(pages, 10)
        self.assertEqual(len(seen), total)
        self.assertEqual(len(set(seen)), total)
        self.assertEqual(int(seen[-1].rsplit("_", 1)[1]), total)

    def test_tag_scope_since_and_active_only_filters(self):
        transport = self.transport()
        self.post(transport, title="claim-a", tags=["claim"],
                  body=_claim_body(scope="src/alpha/", ttl=30), idem="flt-1")
        self.post(transport, title="claim-b", tags=["claim"],
                  body=_claim_body(scope="src/beta/", ttl=30), idem="flt-2")
        self.post(transport, title="fact", tags=["fact"],
                  body="anchor=src/gamma/x\n\nf\n", idem="flt-3")
        claims = transport.list_posts(TRIAL, tag="claim")["page"]["posts"]
        self.assertEqual(len(claims), 2)
        alpha = transport.list_posts(TRIAL, scope_prefix="src/alpha")
        self.assertEqual([p["title"] for p in alpha["page"]["posts"]],
                         ["claim-a"])
        since = transport.list_posts(TRIAL, since_seq=2)["page"]["posts"]
        self.assertEqual([p["seq"] for p in since], [3])
        active = transport.list_posts(TRIAL, active_only="true")["page"]["posts"]
        self.assertEqual(len(active), 3)  # nothing expired yet at NOW

    def test_read_404_and_search(self):
        transport = self.transport()
        post = self.post(transport, title="needle haystack", tags=["fact"],
                         body="anchor=src/search/me.py\n\nbody\n",
                         idem="srch-1")["post"]
        got = transport.get_post(TRIAL, post["ref"])
        self.assertEqual(got["post"]["body"], post["body"])
        with self.assertRaises(Refusal) as raised:
            transport.get_post(TRIAL, "post_999999")
        self.assertEqual(raised.exception.details.get("error"),
                         "board_post_not_found")
        results = transport.search(TRIAL, "needle")["results"]
        self.assertEqual([r["ref"] for r in results], [post["ref"]])
        scoped = transport.search(TRIAL, "needle",
                                  scope_prefix="src/other")["results"]
        self.assertEqual(scoped, [])

    def test_post_validation_fail_closed(self):
        transport = self.transport()
        cases = [
            ({"title": "t" * 2000, "tags": [], "body": "x"}, "board_title_too_large"),
            ({"title": "t", "tags": [], "body": "x" * 70_000},
             "board_body_too_large"),
            ({"title": "t", "tags": ["a" * 100], "body": "x"}, "board_tags_invalid"),
            ({"title": "t", "tags": [], "body": "x", "extra": 1},
             "board_body_unknown_field"),
            ({"title": "t", "tags": [], "body": "see /etc/shadow"},
             "board_host_path_leak"),
            ({"title": "t", "tags": [], "body": "win C:\\Users\\x\\f"},
             "board_host_path_leak"),
            ({"title": "t", "tags": [], "body": "unc \\\\host\\share\\f"},
             "board_host_path_leak"),
            # narrow cycle: Markdown-delimited and non-ASCII absolute paths
            ({"title": "t", "tags": [], "body": "see `/etc/shadow`"},
             "board_host_path_leak"),
            ({"title": "t", "tags": [], "body": "path [/tmp/x] here"},
             "board_host_path_leak"),
            ({"title": "t", "tags": [], "body": "data /资料/秘密"},
             "board_host_path_leak"),
            ({"title": "t", "tags": [], "body": "see <C:\\x\\y>"},
             "board_host_path_leak"),
        ]
        for index, (document, expected) in enumerate(cases):
            with self.subTest(expected=expected):
                opener = urllib.request.build_opener()
                request = urllib.request.Request(
                    self.endpoint + "/trials/%s/posts" % TRIAL,
                    data=json.dumps(document).encode(), method="POST",
                    headers={"Authorization": "Bearer " + self.token(),
                             "Content-Type": "application/json",
                             "Idempotency-Key": "val-%d" % index})
                with self.assertRaises(urllib.error.HTTPError) as raised:
                    opener.open(request, timeout=5)
                payload = json.loads(raised.exception.read().decode("utf-8"))
                self.assertEqual(payload["error"], expected)
        # relative paths are fine — the gate is host-local absolutes only,
        # including non-ASCII relatives, ./ ../ ~/, #/anchors and URLs
        ok = transport.create_post(
            TRIAL, title="rel", tags=["fact"],
            body=("anchor=src/资料/rel.py\nsee ./out/x #/frag "
                  "http://e.com/a/b docs/a/b\n"),
            idem_key="rel-1")
        self.assertTrue(ok["ok"])


class LifecycleAndSnapshotTest(RemoteBoardCase):
    """TTL / retire / merge_ok release, expire sweep, 512-scale snapshot bounds."""

    def test_expire_marks_ttl_retire_and_merge_ok(self):
        transport = self.transport()
        claims = [
            self.post(transport, title="ttl-claim", tags=["claim"],
                      body=_claim_body(scope="src/ttl/", ttl=1),
                      idem="life-1")["post"],
            self.post(transport, title="retire-claim", tags=["claim"],
                      body=_claim_body(scope="src/retire/", ttl=600),
                      idem="life-2")["post"],
            # different author: the shared-author retire post must not claim it
            self.post(RemoteBoardTransport(
                self.endpoint,
                self.token(node="node-b", slot="slot-1"),
                sleep=lambda _s: None, timeout=5.0, retries=2),
                title="merge-claim", tags=["claim"],
                body="scope=src/merge/\nbranch=peer/m\nttl=600\n",
                idem="life-3")["post"],
        ]
        # retire the second claim (same author, later seq)
        self.post(transport, title="bye", tags=["retire"],
                  body="generation=1\nstatus=done\nnext=none\n",
                  idem="life-4")
        # merge_ok verdict for the third claim's branch
        self.service.record_verdict(
            TRIAL, branch="peer/m", head_sha="c" * 40, result="merge_ok",
            at=NOW.isoformat())
        # move the clock past the first claim's TTL (service tokens must outlive it)
        self.service._clock = lambda: NOW + timedelta(hours=2)  # noqa: SLF001
        sweeper = RemoteBoardTransport(
            self.endpoint, self.token(("service",), ttl=86_400),
            sleep=lambda _s: None, timeout=5.0, retries=2)
        result = sweeper.expire_claims(TRIAL)
        self.assertEqual(result["inactiveClaims"], 3)
        rows = {row[0]: row[1] for row in self.store._conn.execute(  # noqa: SLF001
            "SELECT ref, reason FROM board_claim_expirations"
            " WHERE trial_id=?", (TRIAL,)).fetchall()}
        self.assertEqual(rows[claims[0]["ref"]], "ttl")
        self.assertEqual(rows[claims[1]["ref"]], "retire")
        self.assertEqual(rows[claims[2]["ref"]], "merge_ok")
        # idempotent: a second sweep adds nothing
        again = sweeper.expire_claims(TRIAL)
        self.assertEqual(again["expired"], 0)

    def test_512_scale_pagination_and_snapshot_bounds(self):
        transport = self.transport(("worker", "observer", "service"))
        # >=500 active claims + high-frequency folded fails
        for index in range(520):
            transport.create_post(
                TRIAL, title="claim-%d" % index, tags=["claim"],
                body=_claim_body(scope="src/mod%d/" % (index % 8), ttl=600),
                idem_key="big-claim-%d" % index)
        # One late, high-frequency hot anchor (mentor M1 r1: frequency-ranked,
        # not 120 distinct anchors) plus a UTF-8 title for byte-count checks.
        hot_anchor = "src/hot/regression.py:7"
        for index in range(120):
            transport.create_post(
                TRIAL, title="fail-%d ü" % index if index == 119 else "fail-%d" % index,
                tags=["fail"],
                body=_fail_body(anchor=hot_anchor if index < 100
                                else "src/cold/f%d.py:1" % index),
                idem_key="big-fail-%d" % index)
        # cursor pagination over the whole board: no gaps, no dupes
        seen, cursor, pages = set(), 0, 0
        while True:
            page = transport.list_posts(TRIAL, since_seq=cursor, limit=200)
            posts = page["page"]["posts"]
            pages += 1
            for post in posts:
                self.assertNotIn(post["ref"], seen)
                seen.add(post["ref"])
            if not page["page"]["hasMore"]:
                break
            cursor = page["page"]["nextSince"]
            self.assertLess(pages, 20)
        self.assertEqual(len(seen), 640)
        self.assertEqual(pages, 4)  # 640 / 200 -> 4 pages incl. short tail
        # two-level snapshot strictly within maxBytes, focusScopes prioritized
        for max_bytes in (16_384, 8_192, 4_096):
            result = transport.snapshot(
                TRIAL, focus_scopes=["src/mod3/"], max_bytes=max_bytes,
                main_head="d" * 40, generation=3)
            self.assertLessEqual(result["bytes"], max_bytes)
            self.assertLessEqual(result["globalBytes"], 4_096)
            self.assertLessEqual(result["moduleBytes"], 12_288)
            self.assertTrue(result["snapshot"].startswith(
                "# peer board snapshot"))
            self.assertIn("## global fails", result["snapshot"])
        focused = transport.snapshot(TRIAL, focus_scopes=["src/mod3/"],
                                     max_bytes=16_384)["snapshot"]
        self.assertIn("src/mod3/", focused)
        # the repeated hot anchor folds to (x100) and ranks first in global fails
        hot = transport.snapshot(TRIAL, focus_scopes=[], max_bytes=65_536)["snapshot"]
        self.assertIn("(x100)", hot)
        self.assertIn(hot_anchor, hot)
        # every emitted snapshot is bounded in *bytes*, UTF-8 titles included
        for max_bytes in (16_384, 8_192, 4_096):
            text = transport.snapshot(TRIAL, focus_scopes=["src/mod3/"],
                                      max_bytes=max_bytes)["snapshot"]
            self.assertLessEqual(len(text.encode("utf-8")), max_bytes)
        # audit trail exists for the reads — paths are canonical templates,
        # never raw request paths (mentor corrective cycle)
        audits = self.store.audit_rows(TRIAL, limit=10000)
        self.assertGreaterEqual(len(audits), 640)
        paths = {row["path"] for row in audits}
        self.assertIn("/v1/trials/{trialId}/posts", paths)
        self.assertTrue(all(row["method"] in ("GET", "POST") for row in audits))


class TransportContractTest(unittest.TestCase):
    """Retry/backoff/redirect/healthz behavior of the client transport."""

    def _flaky_opener(self, failures, status=503):
        calls = []

        class Opener:
            def open(self, request, timeout=None):
                calls.append(request.full_url)
                if len(calls) <= failures:
                    raise urllib.error.HTTPError(
                        request.full_url, status, "err", {}, None)
                body = json.dumps({"ok": True, "page": {"posts": []}}).encode()
                return _FakeResponse(body)

        return Opener(), calls

    def test_retry_on_5xx_then_success(self):
        opener, calls = self._flaky_opener(2)
        sleeps = []
        transport = RemoteBoardTransport(
            "https://board.example/v1", "tok", opener=opener,
            sleep=sleeps.append, retries=3, backoff=0.5)
        result = transport.list_posts("trial-x")
        self.assertTrue(result["ok"])
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps, [0.5, 1.0])

    def test_no_retry_on_4xx(self):
        opener, calls = self._flaky_opener(2, status=403)
        transport = RemoteBoardTransport(
            "https://board.example/v1", "tok", opener=opener,
            sleep=lambda _s: None, retries=3)
        with self.assertRaises(Refusal) as raised:
            transport.list_posts("trial-x")
        self.assertEqual(raised.exception.code, "peer_board_refused")
        self.assertEqual(len(calls), 1)

    def test_retry_exhaustion_is_unreachable_or_refused(self):
        opener, calls = self._flaky_opener(9, status=503)
        transport = RemoteBoardTransport(
            "https://board.example/v1", "tok", opener=opener,
            sleep=lambda _s: None, retries=2)
        with self.assertRaises(Refusal):
            transport.list_posts("trial-x")
        self.assertEqual(len(calls), 3)

    def test_redirect_is_never_followed(self):
        handler = board_remote._NoRedirect()
        self.assertIsNone(handler.redirect_request(
            None, None, 302, "Found", {}, "https://evil.example/"))

    def test_healthz_propagates_unreachable(self):
        class Dead:
            def open(self, request, timeout=None):
                raise urllib.error.URLError("connection refused")

        transport = RemoteBoardTransport(
            "https://board.example/v1", "tok", opener=Dead(),
            sleep=lambda _s: None, retries=0)
        with self.assertRaises(Refusal) as raised:
            transport.healthz()
        self.assertEqual(raised.exception.code, "peer_board_unreachable")


class _FakeResponse:
    def __init__(self, body):
        self._body = body

    def read(self, *args):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class BoardClientForTest(RemoteBoardCase):
    """`board_client_for` builds the remote client and stays fail-closed."""

    def _token_file(self, token):
        path = self.root / "board.token"
        path.write_text(token + "\n", encoding="utf-8")
        os.chmod(path, 0o600)
        return str(path)

    def _plan(self, **remote_overrides):
        remote = {"endpoint": self.endpoint,
                  "tokenFile": self._token_file(self.token()),
                  "focusScopes": ["src/"], "snapshotMaxBytes": 8192}
        remote.update(remote_overrides)
        return {"trialId": TRIAL,
                "board": {"enabled": True, "backend": "remote_http",
                          "remote": remote}}

    def test_remote_plan_builds_probed_client(self):
        client = board_client_for(self._plan(), FakeBoard())
        self.assertIsInstance(client, RemoteHttpBoardClient)
        self.assertEqual(client.trial_id, TRIAL)
        self.assertEqual(client._focus_scopes, ["src/"])  # noqa: SLF001
        # and it actually reads the remote board
        self.post(self.transport(), title="via-plan", tags=["fact"],
                  body="anchor=plan/x\n", idem="plan-1")
        page = client.list("run_1", limit=10)
        self.assertEqual(len(page["posts"]), 1)
        self.assertEqual(page["posts"][0]["postId"], "post_000001")

    def test_unreachable_healthz_refuses_before_local_effects(self):
        plan = self._plan(endpoint="http://127.0.0.1:9/v1")  # discard port
        with self.assertRaises(Refusal) as raised:
            board_client_for(plan, FakeBoard())
        self.assertEqual(raised.exception.code, "peer_board_unreachable")

    def test_bad_token_file_refuses(self):
        path = self.root / "world.token"
        path.write_text(self.token() + "\n")
        os.chmod(path, 0o644)
        with self.assertRaises(Refusal) as raised:
            board_client_for(self._plan(tokenFile=str(path)), FakeBoard())
        self.assertEqual(raised.exception.code, "peer_board_token_invalid")

    def test_local_backend_still_wraps_native(self):
        native = FakeBoard()
        client = board_client_for({"board": {"enabled": True}}, native)
        self.assertIsInstance(client, LocalOrcaBoardClient)


class TokenFileTest(unittest.TestCase):
    def test_read_token_file_enforces_owner_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            good = root / "good.token"
            good.write_text("secret\n")
            os.chmod(good, 0o600)
            self.assertEqual(read_token_file(str(good)), "secret")
            bad = root / "bad.token"
            bad.write_text("secret\n")
            os.chmod(bad, 0o640)
            with self.assertRaises(Refusal) as raised:
                read_token_file(str(bad))
            self.assertEqual(raised.exception.code, "peer_board_token_invalid")
            missing = root / "missing.token"
            with self.assertRaises(Refusal):
                read_token_file(str(missing))


class WireContractGateTest(RemoteBoardCase):
    """§4.2: every wire payload the service emits *and* accepts passes the gate."""

    def test_all_endpoint_payloads_pass_center_contract(self):
        # Records everything the client puts on the wire: method, full URL
        # (query string included), JSON body and non-secret headers. The
        # Authorization bearer is deliberately never captured.
        sent = []

        class RecordingOpener:
            def __init__(self):
                self._inner = urllib.request.build_opener()

            def open(self, request, timeout=None):
                parsed = urllib.parse.urlsplit(request.full_url)
                sent.append({
                    "method": request.get_method(),
                    "path": parsed.path,
                    "query": urllib.parse.parse_qs(parsed.query,
                                                    keep_blank_values=True),
                    "headers": {key: value for key, value in
                                request.headers.items()
                                if key.lower() != "authorization"},
                    "body": (json.loads(request.data.decode("utf-8"))
                             if request.data else None)})
                return self._inner.open(request, timeout=timeout)

        transport = RemoteBoardTransport(
            self.endpoint, self.token(("worker", "observer", "service")),
            opener=RecordingOpener(), sleep=lambda _s: None,
            timeout=5.0, retries=2)
        post = self.post(transport, title="gate", tags=["fact"],
                         body="anchor=gate/x.py\nrel/path ok\n",
                         idem="gate-1")["post"]
        payloads = [transport.healthz(),
                    transport.list_posts(TRIAL, limit=10),
                    transport.get_post(TRIAL, post["ref"]),
                    transport.search(TRIAL, "gate"),
                    transport.snapshot(TRIAL, max_bytes=8192,
                                       focus_scopes=["src/"]),
                    transport.expire_claims(TRIAL)]
        for payload in payloads:
            center_contract.assert_center_contract(payload)
        # recorded request query strings, headers and bodies pass the same gate
        # (no executor-private names, no host-absolute paths, no control chars)
        self.assertTrue(sent)
        for record in sent:
            center_contract.assert_center_contract(record["query"])
            center_contract.assert_center_contract(record["headers"])
            if record["body"] is not None:
                center_contract.assert_center_contract(record["body"])
        blob = json.dumps(payloads + [
            {"query": r["query"], "headers": r["headers"], "body": r["body"]}
            for r in sent])
        for forbidden in ("terminalHandle", "worktreeId", "orcad", "postId",
                          "dispatchId", "runId", "/Users/", "/home/", "/srv/",
                          "Bearer "):
            self.assertNotIn(forbidden, blob)

    def test_store_schema_uses_logical_names_only(self):
        # The persisted shape obeys the same vocabulary in BOTH dialects:
        # ref/author/branch/head_sha, never executor-private columns.
        forbidden = {"post_id", "run_id", "dispatch_id", "terminal_handle",
                     "worktree_id", "orca_run", "orca_task"}
        import re as _re
        for schema in (store_module._SCHEMA_SQLITE,  # noqa: SLF001
                       store_module._SCHEMA_POSTGRES):  # noqa: SLF001
            for statement in schema:
                match = _re.match(r"CREATE TABLE IF NOT EXISTS (\w+)\((.*)\)\s*$",
                                  statement.strip(), _re.S)
                if not match:
                    continue
                table, body = match.groups()
                columns = {part.strip().split()[0].lower()
                           for part in body.split(",")}
                self.assertFalse(columns & forbidden,
                                 "%s carries executor-private columns" % table)
        columns = {row[1] for row in self.store._conn.execute(  # noqa: SLF001
            "PRAGMA table_info(board_posts)").fetchall()}
        self.assertIn("ref", columns)


class PostgresDialectTest(unittest.TestCase):
    """The Postgres dialect is specified, not live-verified (stdlib-only repo)."""

    def test_placeholder_translation_and_schema(self):
        store = store_module.PostgresStore.__new__(store_module.PostgresStore)
        store.dialect = "postgres"
        sql = store._sql("SELECT * FROM t WHERE a=? AND b=?")
        self.assertEqual(sql, "SELECT * FROM t WHERE a=%s AND b=%s")
        schema = "\n".join(store_module._SCHEMA_POSTGRES)  # noqa: SLF001
        self.assertIn("pg_trgm", schema)
        store_sqlite = store_module.BoardStore.__new__(store_module.BoardStore)
        store_sqlite.dialect = "sqlite"
        self.assertEqual(store_sqlite._sql("SELECT ?"), "SELECT ?")

    def test_open_postgres_requires_a_connect_factory(self):
        # Without a driver the factory path is the deployment's job; the store
        # object is only built when `connect` is callable.
        class FakeCursor:
            def fetchall(self):
                return []

            def fetchone(self):
                return None

        class FakeConn:
            def __init__(self):
                self.executed = []
                self.isolation_level = None

            def execute(self, sql, params=()):
                self.executed.append(sql)
                return FakeCursor()

            def commit(self):
                pass

            def close(self):
                pass

        conn = FakeConn()
        store = store_module.PostgresStore(lambda: conn)
        self.assertEqual(store.dialect, "postgres")
        self.assertTrue(any("pg_trgm" in sql for sql in conn.executed))
        # search emits ILIKE under the postgres dialect (trigram-indexable)
        store.search_posts("trial-x", "needle")
        self.assertTrue(any("ILIKE" in sql for sql in conn.executed))
        store.close()


class SwarmBoardCliTest(RemoteBoardCase):
    """`swarm-board` end-to-end through the real CLI entry."""

    def _token_file(self):
        path = self.root / "cli.token"
        path.write_text(self.token() + "\n", encoding="utf-8")
        os.chmod(path, 0o600)
        return str(path)

    def test_cli_post_list_read_search(self):
        import contextlib
        import io
        import swarm_board
        env_args = ["--endpoint", self.endpoint, "--token-file",
                    self._token_file(), "--trial", TRIAL]
        rc = swarm_board.cli_main(env_args + [
            "post", "--title", "cli post", "--tag", "fact",
            "--body", "anchor=cli/x.py\n", "--idempotency-key", "cli-1"])
        self.assertEqual(rc, 0)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(swarm_board.cli_main(env_args + ["list"]), 0)
        self.assertIn("post_000001", out.getvalue())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(
                swarm_board.cli_main(env_args + ["read", "post_000001"]), 0)
        self.assertIn("cli post", out.getvalue())
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(
                swarm_board.cli_main(env_args + ["search", "cli"]), 0)
        self.assertIn("post_000001", out.getvalue())


class HardeningContractTest(RemoteBoardCase):
    """Mentor M1 r1 hardening: fail-closed audit/store, framing, scan bounds,
    cross-kind focus ordering, and client-side pre-flight validation."""

    def test_audit_failure_fails_the_request_closed(self):
        transport = self.transport()
        original = self.store.audit

        def boom(**_kwargs):
            raise RuntimeError("audit down")

        self.store.audit = boom  # noqa: SLF001 - instance shadow for the test
        try:
            with self.assertRaises(Refusal) as raised:
                transport.list_posts(TRIAL)
            self.assertEqual(raised.exception.details.get("error"),
                             "board_audit_unavailable")
        finally:
            self.store.audit = original  # noqa: SLF001
        # and the service recovers once the audit path works again
        self.assertTrue(transport.list_posts(TRIAL)["ok"])

    def test_healthz_reports_store_down(self):
        class DeadStore:
            def ping(self):
                raise RuntimeError("store gone")

        service = BoardService(DeadStore(), clock=lambda: NOW)
        status, payload = service.handle("GET", "/healthz", "", {}, b"")
        self.assertEqual(status, 503)
        self.assertEqual(payload["error"], "board_store_unavailable")

    def test_audit_rows_store_normalized_routes_and_ids(self):
        """Invalid raw routes/decoded ids are refused AND never persisted raw."""
        base = self.endpoint[:-len("/v1")]
        opener = urllib.request.build_opener()
        auth = {"Authorization": "Bearer " + self.token()}
        probes = [
            ("GET", "/v1/trials/bad%20trial/posts", auth),       # invalid trial
            ("GET", "/v1/trials/%s/posts/%%2e%%2e%%2fetc" % TRIAL, auth),
            ("GET", "/v1/trials/%s/weird" % TRIAL, auth),        # unmatched route
            ("GET", "/v1/trials/bad%20trial/posts", {}),         # also unauthenticated
        ]
        for method, path, headers in probes:
            request = urllib.request.Request(base + path, method=method,
                                             headers=headers)
            try:
                opener.open(request, timeout=5)
            except urllib.error.HTTPError:
                pass
        allowed = {"/v1/trials/{trialId}/posts",
                   "/v1/trials/{trialId}/posts/{ref}",
                   "/v1/trials/{trialId}/search",
                   "/v1/trials/{trialId}/snapshot",
                   "/v1/trials/{trialId}/claims/expire",
                   "/v1/{unmatched}"}
        rows = self.store.audit_rows(limit=100)
        self.assertGreaterEqual(len(rows), len(probes))
        for row in rows:
            self.assertIn(row["path"], allowed)
            self.assertNotIn("..", row["path"] or "")
            self.assertNotIn("%", row["path"] or "")
            self.assertTrue(row["postRef"] is None
                            or re.match(r"^post_[0-9]{1,12}$",
                                        row["postRef"] or ""))
            if row["trialId"] is not None:
                self.assertNotIn(" ", row["trialId"])
        # the invalid-trial probes audited with trial_id NULL, not the raw value
        bad_trial_rows = [row for row in rows
                          if row["path"] == "/v1/trials/{trialId}/posts"
                          and row["trialId"] is None]
        self.assertGreaterEqual(len(bad_trial_rows), 2)
        # the decoded "../etc" ref never reached post_ref
        ref_rows = [row for row in rows
                    if row["path"] == "/v1/trials/{trialId}/posts/{ref}"]
        self.assertTrue(ref_rows)
        self.assertTrue(all(row["postRef"] is None for row in ref_rows))

    def test_bad_and_oversize_content_length_are_rejected(self):
        import http.client
        host, port = self.server.server_address[:2]
        for bad in ("abc", "-5"):
            conn = http.client.HTTPConnection(host, port, timeout=5)
            conn.putrequest("POST", "/v1/trials/%s/posts" % TRIAL)
            conn.putheader("Authorization", "Bearer " + self.token())
            conn.putheader("Content-Length", bad)
            conn.endheaders(b"{}")
            response = conn.getresponse()
            self.assertEqual(response.status, 400)
            conn.close()
        conn = http.client.HTTPConnection(host, port, timeout=5)
        conn.putrequest("POST", "/v1/trials/%s/posts" % TRIAL)
        conn.putheader("Authorization", "Bearer " + self.token())
        conn.putheader("Content-Length", str((1 << 20) + 1))
        conn.endheaders(b"")
        response = conn.getresponse()
        self.assertEqual(response.status, 413)
        conn.close()

    def test_scan_limit_is_an_explicit_refusal(self):
        store = store_module.open_sqlite(":memory:")
        self.addCleanup(store.close)
        service = BoardService(store, scan_limit=3, clock=lambda: NOW)
        server = make_server(service, "127.0.0.1", 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.shutdown)
        self.addCleanup(server.server_close)
        endpoint = "http://127.0.0.1:%d/v1" % server.server_address[1]
        # tokens live in the store: mint against THIS store, long enough to
        # outlive the pinned service clock.
        raw = store.mint_token(TRIAL, node_id="n", slot_id="s", generation=1,
                               scopes=["worker", "service"], ttl_seconds=3600,
                               now=NOW)
        transport = RemoteBoardTransport(endpoint, raw, sleep=lambda _s: None)
        for index in range(4):
            transport.create_post(TRIAL, title="p%d" % index, tags=["fact"],
                                  body="anchor=a%d\n" % index,
                                  idem_key="scan-%d" % index)
        for call in (lambda: transport.snapshot(TRIAL, max_bytes=4096),
                     lambda: transport.expire_claims(TRIAL)):
            with self.assertRaises(Refusal) as raised:
                call()
            self.assertEqual(raised.exception.details.get("error"),
                             "board_scan_limit_exceeded")

    def test_snapshot_focus_spans_kinds_and_hot_fails_rank_globally(self):
        transport = self.transport(("worker", "service"))
        self.post(transport, title="hot-fact", tags=["fact"],
                  body="anchor=src/focus/hot.py:1\n\nfocused fact\n",
                  idem="ord-1")
        self.post(transport, title="hot-sugg", tags=["suggestion"],
                  body="target=src/focus/x.py\nchange=y\nevidence=z\n",
                  idem="ord-2")
        for index in range(30):
            self.post(transport, title="claim-%d" % index, tags=["claim"],
                      body=_claim_body(scope="src/flood/%d/" % index, ttl=600),
                      idem="ord-c%d" % index)
        for index in range(5):
            self.post(transport, title="fail-%d" % index, tags=["fail"],
                      body=_fail_body(anchor="src/focus/hot.py:9"),
                      idem="ord-f%d" % index)
        result = transport.snapshot(TRIAL, focus_scopes=["src/focus/"],
                                    max_bytes=65_536)
        text = result["snapshot"]
        # the focus section is cross-kind: focused fact + suggestion + claims
        focus_zone = text.split("## focus", 1)[1].split("## ", 1)[0]
        self.assertIn("hot.py:1", focus_zone)
        self.assertIn("src/focus/x.py", focus_zone)
        # the repeated fail anchor folds (x5) and ranks in the *global* zone —
        # it is not duplicated inside focus (shown_fail_ids dedup).
        global_zone = text.split("## global fails", 1)[1].split("## ", 1)[0]
        self.assertIn("(x5)", global_zone)
        self.assertIn("hot.py:9", global_zone)
        self.assertNotIn("hot.py:9", focus_zone)
        # unfocused claims still land in their own zone
        self.assertIn("src/flood/", text)

    def test_client_preflight_validation_never_reaches_the_wire(self):
        sent = []

        class RecordingOpener:
            def open(self, request, timeout=None):
                sent.append(request.full_url)
                raise AssertionError("a refused request reached the wire")

        transport = RemoteBoardTransport("http://127.0.0.1:1/v1", "tok",
                                         opener=RecordingOpener(), retries=0)
        cases = [
            lambda: transport.list_posts("../evil"),
            lambda: transport.get_post(TRIAL, "not-a-ref!"),
            lambda: transport.create_post(TRIAL, title="t",
                                          tags=["bad tag!"], body="x",
                                          idem_key="ok-key"),
            lambda: transport.create_post(TRIAL, title="t", tags=[],
                                          body="x", idem_key="bad key!"),
            lambda: transport.snapshot(TRIAL, focus_scopes=["/abs/path"]),
            lambda: transport.snapshot(TRIAL, main_head="bad\x01head"),
            lambda: transport.search(TRIAL, "bad\x00query"),
            # corrective cycle: host paths must not leave in ANY caller text
            lambda: transport.create_post(TRIAL, title="see /etc/shadow",
                                          tags=["fact"], body="x",
                                          idem_key="hp-1"),
            lambda: transport.create_post(TRIAL, title="t", tags=["fact"],
                                          body="win C:\\Users\\x\\f",
                                          idem_key="hp-2"),
            lambda: transport.create_post(TRIAL, title="t", tags=["fact"],
                                          body="x", idem_key="/tmp/example"),
            lambda: transport.search(TRIAL, "find /etc/passwd"),
            lambda: transport.search(TRIAL, "q", scope_prefix="a /etc b"),
            lambda: transport.snapshot(TRIAL, focus_scopes=["src/ C:\\x"]),
            # narrow cycle: Markdown-delimited + non-ASCII host paths
            lambda: transport.create_post(TRIAL, title="t", tags=["fact"],
                                          body="see `/etc/x`", idem_key="hp-3"),
            lambda: transport.create_post(TRIAL, title="t", tags=["fact"],
                                          body="data /资料/x", idem_key="hp-4"),
            lambda: transport.search(TRIAL, "find `/etc/passwd`"),
            lambda: transport.search(TRIAL, "q", scope_prefix="[/abs]"),
        ]
        for call in cases:
            with self.assertRaises(Refusal) as raised:
                call()
            self.assertEqual(raised.exception.code,
                             "peer_board_request_invalid")
        self.assertEqual(sent, [])  # nothing was ever transmitted

    def test_token_mint_validates_logical_identity(self):
        """trial/node/slot are embedded into author + audit — `/`, spaces,
        controls and path shapes must be impossible by charset."""
        base = {"node_id": "n", "slot_id": "s", "generation": 1,
                "scopes": ["worker"], "now": NOW}
        for patch in ({"trial_id": "bad trial"}, {"trial_id": "a/b"},
                      {"node_id": "a/b"}, {"slot_id": "x y"},
                      {"node_id": ".."}, {"slot_id": "/etc"},
                      {"node_id": "n\x00x"}, {"generation": -1}):
            args = dict(base)
            args.update(patch)
            trial = args.pop("trial_id", TRIAL)
            with self.subTest(patch=patch):
                with self.assertRaises(ValueError):
                    self.store.mint_token(trial, **args)
        # and two different (node, slot) pairs can never render one principal:
        # the charset bans '/', so "a.b/c#1" and "a/b.c#1" stay distinct.
        self.store.mint_token(TRIAL, node_id="a.b", slot_id="c",
                              generation=1, scopes=["worker"], now=NOW)
        self.store.mint_token(TRIAL, node_id="a", slot_id="b.c",
                              generation=1, scopes=["worker"], now=NOW)

    def test_resolve_rejects_identity_outside_charset(self):
        """A token row that bypassed mint_token (direct SQL) must not resolve."""
        import hashlib
        raw = "bypassed-mint-token"
        digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()
        self.store._conn.execute(  # noqa: SLF001 - fixture writes the bad row
            "INSERT INTO board_tokens(token_hash, trial_id, node_id, slot_id,"
            " generation, scopes, expires_at, revoked, created_at)"
            " VALUES(?,?,?,?,?,?,?,0,?)",
            (digest, TRIAL, "a/b", "s", 1, '["worker"]',
             (NOW + timedelta(hours=1)).isoformat(), NOW.isoformat()))
        self.store._conn.commit()  # noqa: SLF001
        self.assertIsNone(self.store.resolve_token(raw, now=NOW))

    def test_remote_client_snapshot_cap_is_min_of_plan_and_caller(self):
        urls = []

        class Capture:
            def open(self, request, timeout=None):
                urls.append(request.full_url)
                return _FakeResponse(json.dumps(
                    {"ok": True, "snapshot": "snap", "bytes": 4}).encode())

        transport = RemoteBoardTransport(
            "https://board.example/v1", "tok", opener=Capture(),
            sleep=lambda _s: None)
        client = RemoteHttpBoardClient(
            endpoint="https://board.example/v1", token="tok", trial_id=TRIAL,
            snapshot_max_bytes=8192, transport=transport)
        client.snapshot("run_1", max_bytes=16_384)
        self.assertIn("maxBytes=8192", urls[-1])
        client.snapshot("run_1", max_bytes=4096)
        self.assertIn("maxBytes=4096", urls[-1])


class ServerEntryTest(unittest.TestCase):
    """`remote_board_server.py` CLI: mint-token file rules + PG driver gate."""

    def test_mint_token_writes_exclusive_0600_file(self):
        import contextlib
        import io
        import remote_board_server
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db = root / "board.db"
            out = root / "tok"
            argv = ["mint-token", "--db", str(db), "--trial", TRIAL,
                    "--node", "n1", "--slot", "s1", "--generation", "1",
                    "--scopes", "worker,observer", "--out", str(out)]
            sink = io.StringIO()
            with contextlib.redirect_stdout(sink):
                self.assertEqual(remote_board_server.main(argv), 0)
            self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o600)
            token = out.read_text(encoding="utf-8").strip()
            self.assertTrue(token)
            # the minted token really resolves in the store it was written against
            store = store_module.open_sqlite(str(db))
            self.addCleanup(store.close)
            identity = store.resolve_token(token)
            self.assertEqual(identity["nodeId"], "n1")
            self.assertEqual(sorted(identity["scopes"]),
                             ["observer", "worker"])
            # a second mint to the same path refuses — never clobbers the secret
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(remote_board_server.main(argv), 1)
            self.assertEqual(out.read_text(encoding="utf-8").strip(), token)

    def test_mint_token_postgres_requires_injected_factory(self):
        """The repo is stdlib-only: no DB driver is imported anywhere. A
        `--postgres-dsn` without an operator-injected `module:callable` factory
        refuses cleanly; with one, minting works through the PG dialect."""
        import contextlib
        import io
        import remote_board_server
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "tok"
            base_argv = ["mint-token", "--postgres-dsn", "postgres://u:p@h/db",
                         "--trial", TRIAL, "--node", "n", "--slot", "s",
                         "--generation", "1", "--out", str(out)]
            # no factory configured -> refusal, nothing written, no driver touched
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(remote_board_server.main(base_argv), 1)
            self.assertFalse(out.exists())
            # an unimportable spec fails the same way
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(remote_board_server.main(
                    base_argv + ["--postgres-connect", "no.such.module:connect"]),
                    1)
            self.assertFalse(out.exists())

            # an injected factory (what a deployment provides for psycopg etc.)
            # drives the real Postgres dialect end to end
            import sys
            import types

            class FakeCursor:
                def fetchall(self):
                    return []

                def fetchone(self):
                    return None

            class FakeConn:
                isolation_level = None

                def execute(self, _sql, _params=()):
                    return FakeCursor()

                def commit(self):
                    pass

                def rollback(self):
                    pass

                def close(self):
                    pass

            conns = []
            module = types.ModuleType("fake_pg_adapter")
            module.connect = lambda dsn: conns.append(FakeConn()) or conns[-1]
            sys.modules["fake_pg_adapter"] = module
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(remote_board_server.main(
                        base_argv + ["--postgres-connect",
                                     "fake_pg_adapter:connect"]), 0)
            finally:
                del sys.modules["fake_pg_adapter"]
            self.assertEqual(stat.S_IMODE(out.stat().st_mode), 0o600)
            self.assertTrue(out.read_text(encoding="utf-8").strip())
            self.assertTrue(conns)


if __name__ == "__main__":
    unittest.main()

"""Board backend abstraction for Peer Swarm (multi-host-scaling §3.1.1, issue #662 / C0).

One `BoardClient` interface — `list` / `read` / `inspect` / `snapshot` — hides whether the
Run's Board lives in this host's Orca SQLite (`local_orca`, the only backend that exists
today) or behind the center Remote Board service (`remote_http`, a C1 deliverable). The
interface is frozen now so C1 plugs in without touching callers.

`LocalOrcaBoardClient` wraps the existing `orca orchestration board-inspect` read verb and
is behavior-identical to calling `native.board_inspect` directly: `list` is the metadata
page, `read` is the `post=` detail, `inspect` is the raw passthrough, and `snapshot` does
the same bounded pagination + detail reads the controller always did and hands the flat
post list to `board_protocol.compile_onboarding_snapshot` — the single-machine path keeps
compiling client-side, exactly as before.

`board_client_for(plan, native)` is the fail-closed seam: a plan that names
`board.backend: "remote_http"` is refused here, before any local effect, because no remote
client exists yet — it must never silently degrade onto the local SQLite Board
(design §4.1/§1.3).
"""

from . import board_protocol
from .errors import refuse

BOARD_BACKENDS = ("local_orca", "remote_http")
LOCAL_BACKEND = "local_orca"

# The same bounds the controller's snapshot path has always used; moving them here keeps
# the local snapshot byte-for-byte equivalent and gives the remote client one contract.
SNAPSHOT_PAGE_LIMIT = 200
SNAPSHOT_MAX_PAGES = 8
SNAPSHOT_MAX_POSTS = 256


class BoardClient:
    """The Board read contract every backend implements."""

    def list(self, run, *, cursor=None, limit=None, tag=None):
        """One metadata page: `{posts, hasMore, nextSince, ...}` (never post bodies)."""
        raise NotImplementedError

    def read(self, run, post):
        """One full post as a dict, or None when the Board does not know the id."""
        raise NotImplementedError

    def inspect(self, run, *, cursor=None, limit=None, tag=None, post=None):
        """The raw backend read, for callers that need fields outside list/read."""
        raise NotImplementedError

    def snapshot(self, run, *, main_head=None, merge_records=None, generation=None,
                 max_bytes, now=None, budget=None, gaps=None):
        """The bounded cold-start snapshot text for one Run's Board.

        `gaps`, when a list is passed, collects `{"event", "kwargs"}` records describing
        every degraded read so the caller can journal them under its own event names.
        """
        raise NotImplementedError


class LocalOrcaBoardClient(BoardClient):
    """`local_orca`: the host's own `orca orchestration board-inspect`, unchanged."""

    def __init__(self, native):
        self._native = native

    def inspect(self, run, *, cursor=None, limit=None, tag=None, post=None):
        return self._native.board_inspect(run, cursor=cursor, limit=limit, tag=tag,
                                          post=post)

    def list(self, run, *, cursor=None, limit=None, tag=None):
        result = self.inspect(run, cursor=cursor, limit=limit, tag=tag)
        page = (result or {}).get("page")
        return page if isinstance(page, dict) else {}

    def read(self, run, post):
        result = self.inspect(run, post=post)
        detail = (result or {}).get("post")
        return detail if isinstance(detail, dict) else None

    def snapshot(self, run, *, main_head=None, merge_records=None, generation=None,
                 max_bytes, now=None, budget=None, gaps=None):
        posts = self._snapshot_posts(run, gaps)
        return board_protocol.compile_onboarding_snapshot(
            posts=posts, main_head=main_head, merge_records=merge_records,
            generation=generation, max_bytes=max_bytes, now=now, budget=budget)

    def _snapshot_posts(self, run, gaps):
        """Every post that can classify into a snapshot section, as full detail.

        Metadata pages carry tags but no body, so only posts with at least one controlled
        tag are re-read through `read`. Page and detail reads are bounded; hitting either
        bound or a read error is a reported gap, not silent truncation.
        """
        metas, cursor, pages = [], None, 0
        while pages < SNAPSHOT_MAX_PAGES:
            try:
                page = self.list(run, cursor=cursor, limit=SNAPSHOT_PAGE_LIMIT)
            except Exception as error:  # noqa: BLE001 - a read gap degrades the snapshot
                _note_gap(gaps, "cold_start_board_gap", runId=run, page=pages,
                          detail=type(error).__name__)
                break
            batch = page.get("posts") or []
            if not batch:
                break
            metas.extend(batch)
            pages += 1
            if not page.get("hasMore") or page.get("nextSince") is None:
                break
            cursor = page["nextSince"]
        else:
            _note_gap(gaps, "cold_start_snapshot_truncated", runId=run,
                      reason="page_bound", pages=pages)
        # Every controlled tag can change the snapshot: `retire` releases claims,
        # `suggestion_reply` answers suggestions and `patch_summary` names the branches a
        # merge verdict releases — dropping any of them would show a Worker state that
        # already moved on.
        controlled = [meta for meta in metas
                      if any(tag in board_protocol.TAGS
                             for tag in board_protocol.tags_of(meta))]
        if len(controlled) > SNAPSHOT_MAX_POSTS:
            _note_gap(gaps, "cold_start_snapshot_truncated", runId=run,
                      reason="post_bound", posts=len(controlled))
            controlled = controlled[:SNAPSHOT_MAX_POSTS]
        posts = []
        for meta in controlled:
            post_id = board_protocol.post_id(meta)
            if not post_id:
                continue
            try:
                post = self.read(run, post_id)
            except Exception as error:  # noqa: BLE001
                _note_gap(gaps, "cold_start_board_gap", runId=run, postId=post_id,
                          detail=type(error).__name__)
                continue
            if isinstance(post, dict):
                posts.append(post)
        posts.sort(key=lambda post: (board_protocol.post_seq(post),
                                     board_protocol.post_id(post)))
        return posts


def _note_gap(gaps, event, **kwargs):
    if gaps is not None:
        gaps.append({"event": event, "kwargs": kwargs})


def as_board_client(native):
    """`native` when it already is a BoardClient, else the local wrapper around it."""
    if isinstance(native, BoardClient):
        return native
    return LocalOrcaBoardClient(native)


def board_client_for(plan, native):
    """The BoardClient a validated plan selects; fail-closed on unimplemented backends.

    `board.backend` absent means `local_orca` (every pre-C0 plan). `remote_http` is a
    schema-legal C0 value whose client lands in C1: constructing it here refuses rather
    than letting the trial read the local SQLite Board under a remote plan's name.
    """
    board = (plan or {}).get("board") or {}
    backend = board.get("backend") or LOCAL_BACKEND
    if backend == LOCAL_BACKEND:
        return as_board_client(native)
    if backend == "remote_http":
        refuse("peer_board_backend_unavailable", backend=backend,
               reason="remote_backend_not_implemented")
    refuse("peer_plan_invalid", field="board.backend",
           reason="board_backend_unsupported", backend=backend,
           supported=list(BOARD_BACKENDS))

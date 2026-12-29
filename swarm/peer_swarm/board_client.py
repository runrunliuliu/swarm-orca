"""Board backend abstraction for Peer Swarm (multi-host-scaling §3.1.1).

One `BoardClient` interface — `list` / `read` / `inspect` / `snapshot` — hides whether the
Run's Board lives in this host's Orca SQLite (`local_orca`) or behind the center Remote
Board service (`remote_http`, the C1 deliverable of issue #665). The interface is frozen
so callers never learn which backend a plan selected.

`LocalOrcaBoardClient` wraps the existing `orca orchestration board-inspect` read verb
and is behavior-identical to calling `native.board_inspect` directly: `list` is the
metadata page, `read` is the `post=` detail, `inspect` is the raw passthrough, and
`snapshot` does the same bounded pagination + detail reads the controller always did and
hands the flat post list to `board_protocol.compile_onboarding_snapshot` — the
single-machine path keeps compiling client-side, exactly as before.

`RemoteHttpBoardClient` speaks the §3.1.2 six-endpoint contract through
`board_remote.RemoteBoardTransport`: the remote board is *trial*-scoped, so the client
binds `trialId` at construction and the `run` argument every caller passes is accepted
for interface parity and ignored. Wire posts name their resource `ref`; the client maps
`ref` to `postId` at this boundary so `board_protocol` and the integrator see exactly the
shape the local backend produces. `board_client_for` probes `/healthz` while building a
remote client — an unreachable service refuses before any local effect, and there is no
silent degradation onto the local SQLite Board (§4.1).
"""

from . import board_protocol
from . import board_remote
from .errors import Refusal, refuse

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


class RemoteHttpBoardClient(BoardClient):
    """`remote_http`: the center Remote Board service, trial-scoped (issue #665 / C1).

    Construction binds the plan's `trialId` plus the `board.remote` block; the `run`
    argument on every method is accepted for interface parity and ignored — the remote
    Board is one shared board per trial, not one per local Run. `probe()` is the
    fail-closed `/healthz` check `board_client_for` runs before returning this client.
    """

    def __init__(self, *, endpoint, token, trial_id, focus_scopes=None,
                 snapshot_max_bytes=None, transport=None, timeout=None,
                 retries=None):
        self._trial_id = trial_id
        self._focus_scopes = [str(scope) for scope in (focus_scopes or ())]
        self._snapshot_max_bytes = snapshot_max_bytes
        kwargs = {}
        if timeout is not None:
            kwargs["timeout"] = timeout
        if retries is not None:
            kwargs["retries"] = retries
        self._transport = transport or board_remote.RemoteBoardTransport(
            endpoint, token, **kwargs)

    @property
    def trial_id(self):
        return self._trial_id

    def probe(self):
        """`/healthz` must answer ok:true; anything else refuses (no local fallback)."""
        return self._transport.healthz()

    @staticmethod
    def _map_post(post):
        """Wire `ref` -> protocol `postId`; every other field passes through."""
        if not isinstance(post, dict):
            return post
        mapped = dict(post)
        if "ref" in mapped:
            mapped["postId"] = mapped["ref"]
        return mapped

    @classmethod
    def _map_page(cls, page):
        if not isinstance(page, dict):
            return {}
        mapped = dict(page)
        posts = mapped.get("posts")
        if isinstance(posts, list):
            mapped["posts"] = [cls._map_post(post) for post in posts]
        return mapped

    def list(self, run, *, cursor=None, limit=None, tag=None):
        result = self._transport.list_posts(
            self._trial_id, tag=tag, since_seq=cursor or 0, limit=limit)
        return self._map_page((result or {}).get("page") or {})

    @staticmethod
    def _is_not_found(error):
        return (isinstance(error, Refusal)
                and error.details.get("error") == "board_post_not_found")

    def read(self, run, post):
        try:
            result = self._transport.get_post(self._trial_id, post)
        except Refusal as error:
            if self._is_not_found(error):
                return None
            raise
        detail = (result or {}).get("post")
        return self._map_post(detail) if isinstance(detail, dict) else None

    def inspect(self, run, *, cursor=None, limit=None, tag=None, post=None):
        if post is not None:
            try:
                result = self._transport.get_post(self._trial_id, post)
            except Refusal as error:
                if self._is_not_found(error):
                    return {"post": None}
                raise
            detail = (result or {}).get("post")
            return {"post": self._map_post(detail) if isinstance(detail, dict)
                    else None}
        result = self._transport.list_posts(
            self._trial_id, tag=tag, since_seq=cursor or 0, limit=limit)
        return {"page": self._map_page((result or {}).get("page") or {})}

    def snapshot(self, run, *, main_head=None, merge_records=None, generation=None,
                 max_bytes, now=None, budget=None, gaps=None):
        """The server-compiled two-level snapshot; `merge_records`/`budget` are
        center-side inputs the remote service owns, so they are not sent. The
        effective cap is the *tighter* of the caller's budget and the plan's
        `snapshotMaxBytes` — a caller can shrink but never grow past the plan."""
        caps = [cap for cap in (max_bytes, self._snapshot_max_bytes)
                if cap is not None]
        cap = min(caps) if caps else None
        result = self._transport.snapshot(
            self._trial_id, focus_scopes=self._focus_scopes, max_bytes=cap,
            main_head=main_head, generation=generation)
        return (result or {}).get("snapshot") or ""

    def create_post(self, *, title, tags, body, idem_key):
        """Worker-side post through the same transport (used by `swarm-board`)."""
        result = self._transport.create_post(
            self._trial_id, title=title, tags=tags, body=body, idem_key=idem_key)
        return self._map_post((result or {}).get("post"))


def _note_gap(gaps, event, **kwargs):
    if gaps is not None:
        gaps.append({"event": event, "kwargs": kwargs})


def as_board_client(native):
    """`native` when it already is a BoardClient, else the local wrapper around it."""
    if isinstance(native, BoardClient):
        return native
    return LocalOrcaBoardClient(native)


def board_client_for(plan, native):
    """The BoardClient a validated plan selects; fail-closed on bad remote config.

    `board.backend` absent means `local_orca` (every pre-C0 plan). `remote_http`
    (C1, issue #665) builds a `RemoteHttpBoardClient` from `board.remote` +
    `plan.trialId`, reads the bearer token from `remote.tokenFile` under the
    owner-only file rules, and probes `/healthz` before returning — an unreachable
    or refusing service raises `Refusal` here, before the caller touches the journal
    or any local effect, and nothing ever falls back to the local SQLite Board.
    """
    board = (plan or {}).get("board") or {}
    backend = board.get("backend") or LOCAL_BACKEND
    if backend == LOCAL_BACKEND:
        return as_board_client(native)
    if backend == "remote_http":
        remote = board.get("remote") or {}
        trial_id = (plan or {}).get("trialId")
        if not isinstance(trial_id, str) or not trial_id.strip():
            refuse("peer_plan_invalid", field="trialId",
                   reason="trial_id_required_for_remote_board")
        token = board_remote.read_token_file(remote.get("tokenFile") or "")
        client = RemoteHttpBoardClient(
            endpoint=remote.get("endpoint") or "", token=token,
            trial_id=trial_id.strip(),
            focus_scopes=remote.get("focusScopes") or (),
            snapshot_max_bytes=remote.get("snapshotMaxBytes"))
        client.probe()
        return client
    refuse("peer_plan_invalid", field="board.backend",
           reason="board_backend_unsupported", backend=backend,
           supported=list(BOARD_BACKENDS))

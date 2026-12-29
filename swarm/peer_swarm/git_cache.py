"""Node-local read-only bare Git mirror cache (multi-host-scaling §5.1, issue #663 / C2).

When a node runs 16-32 concurrent Worker slots, cold-starting every slot with a full
`git clone` against the central Git server saturates server CPU and network bandwidth.
This helper maintains one bare mirror per node (`git clone --mirror` + locked periodic
`git fetch --prune`) and provisions consumer clones via `git clone --reference-if-able`
so object packs are shared locally while `origin` still points at the central remote.

Consumers never write or push to the local mirror: the mirror is bare and updated only
under `directory_lock` by `ensure_mirror` / `refresh`. Same-UID filesystem permissions
are a cooperative tier-1 boundary, not a kernel isolation boundary.
"""

import json
import os
import subprocess
import time
from pathlib import Path

from coordinator_io import directory_lock, replace_json

from .errors import refuse

MIRROR_DIR_NAME = "mirror.git"
MIRROR_STATE_FILE = "mirror-state.json"


def _git_env():
    return {key: value for key, value in os.environ.items()
            if not key.startswith("GIT_")}


def _run_git(git, args, *, cwd=None):
    return subprocess.run(
        [git, *args],
        cwd=str(cwd) if cwd is not None else None,
        env=_git_env(),
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )


def _git_or_refuse(git, args, *, cwd=None, op="git"):
    completed = _run_git(git, args, cwd=cwd)
    if completed.returncode != 0:
        refuse("peer_git_cache_failed", operation=op, exitCode=completed.returncode,
               stderr=completed.stderr.decode("utf-8", "replace").strip()[:1000])
    return completed.stdout.decode("utf-8", "replace")


class GitMirrorCache:
    """One node-local bare mirror cache with locked periodic fetch and `--reference` clones."""

    def __init__(self, cache_root, remote_url, *, git="git", clock=None):
        if not isinstance(remote_url, str) or not remote_url.strip():
            refuse("peer_git_cache_invalid", field="remoteUrl", reason="non_empty_required")
        self.cache_root = Path(cache_root).expanduser()
        self.remote_url = remote_url.strip()
        self.git = git
        self._clock = clock or time.monotonic
        self.mirror_dir = self.cache_root / MIRROR_DIR_NAME
        self.state_file = self.cache_root / MIRROR_STATE_FILE

    def _open_root(self):
        self.cache_root.mkdir(mode=0o700, parents=True, exist_ok=True)
        resolved = self.cache_root.resolve()
        self.cache_root = resolved
        self.mirror_dir = resolved / MIRROR_DIR_NAME
        self.state_file = resolved / MIRROR_STATE_FILE
        return resolved

    def _read_state(self):
        try:
            data = json.loads(self.state_file.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def _write_state(self, *, refreshed_at, head_sha):
        replace_json(self.state_file, {
            "schemaVersion": 1,
            "remoteUrl": self.remote_url,
            "mirrorDir": str(self.mirror_dir),
            "lastRefreshedMonotonic": refreshed_at,
            "headSha": head_sha,
        })

    def _mirror_head(self):
        completed = _run_git(self.git, ["-C", str(self.mirror_dir), "rev-parse", "HEAD"])
        if completed.returncode != 0:
            return None
        return completed.stdout.decode("utf-8", "replace").strip() or None

    def ensure_mirror(self):
        """Create the bare mirror if absent, or fetch updates if already present."""
        return self.refresh(min_interval_s=0.0)

    def refresh(self, *, min_interval_s=0.0):
        """Update the bare mirror under `directory_lock`; skip if within `min_interval_s`."""
        root = self._open_root()
        with directory_lock(root, "git-mirror"):
            now_mono = float(self._clock())
            created = False
            if not (self.mirror_dir / "HEAD").is_file():
                _git_or_refuse(
                    self.git,
                    ["clone", "--mirror", "--quiet", self.remote_url, str(self.mirror_dir)],
                    op="clone_mirror",
                )
                created = True
                head_sha = self._mirror_head()
                self._write_state(refreshed_at=now_mono, head_sha=head_sha)
                return {"created": True, "refreshed": True,
                        "mirrorDir": str(self.mirror_dir), "headSha": head_sha}

            state = self._read_state()
            last = state.get("lastRefreshedMonotonic")
            if (min_interval_s > 0
                    and isinstance(last, (int, float))
                    and not isinstance(last, bool)
                    and (now_mono - float(last)) < float(min_interval_s)):
                return {"created": False, "refreshed": False,
                        "mirrorDir": str(self.mirror_dir),
                        "headSha": self._mirror_head()}

            current = _run_git(self.git, ["-C", str(self.mirror_dir),
                                          "remote", "get-url", "origin"])
            if current.returncode != 0:
                _git_or_refuse(
                    self.git,
                    ["-C", str(self.mirror_dir), "remote", "add", "origin", self.remote_url],
                    op="remote_add",
                )
            elif current.stdout.decode("utf-8", "replace").strip() != self.remote_url:
                _git_or_refuse(
                    self.git,
                    ["-C", str(self.mirror_dir), "remote", "set-url", "origin", self.remote_url],
                    op="remote_set_url",
                )
            _git_or_refuse(
                self.git,
                ["-C", str(self.mirror_dir), "fetch", "--prune", "--quiet", "origin"],
                op="fetch_mirror",
            )
            head_sha = self._mirror_head()
            self._write_state(refreshed_at=now_mono, head_sha=head_sha)
            return {"created": created, "refreshed": True,
                    "mirrorDir": str(self.mirror_dir), "headSha": head_sha}

    def clone_with_reference(self, target_dir, *, branch=None, sha=None,
                             dissociate=False, min_refresh_interval_s=30.0):
        """Clone `remote_url` into `target_dir` sharing objects from the local bare mirror."""
        target = Path(target_dir).expanduser()
        if target.exists():
            refuse("peer_git_cache_invalid", field="targetDir",
                   reason="target_already_exists", path=str(target))
        self.refresh(min_interval_s=min_refresh_interval_s)
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        argv = ["clone", "--quiet", "--reference-if-able", str(self.mirror_dir)]
        if dissociate:
            argv.append("--dissociate")
        if branch:
            argv += ["--branch", branch]
        argv += [self.remote_url, str(target)]
        _git_or_refuse(self.git, argv, op="clone_with_reference")
        if sha:
            check = _run_git(self.git, ["-C", str(target), "cat-file", "-e", sha + "^{commit}"])
            if check.returncode != 0:
                _git_or_refuse(self.git, ["-C", str(target), "fetch", "--quiet", "origin", sha],
                               op="fetch_sha")
            _git_or_refuse(self.git, ["-C", str(target), "checkout", "--detach", "--quiet", sha],
                           op="checkout_sha")
        head = _git_or_refuse(self.git, ["-C", str(target), "rev-parse", "HEAD"],
                              op="rev_parse").strip()
        alternates = target / ".git" / "objects" / "info" / "alternates"
        return {
            "path": str(target.resolve()),
            "headSha": head,
            "mirrorDir": str(self.mirror_dir),
            "usesAlternates": alternates.is_file(),
        }

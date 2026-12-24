"""User-level Trae CLI hook for bounded recovery from gateway turn failures."""

import argparse
from contextlib import contextmanager
from dataclasses import dataclass, replace
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import shlex
import stat
import subprocess
import sys
import tempfile
import time

from trae_turn_error import gateway_failure


MODES = ("off", "observe", "action")
DEFAULTS = {
    "mode": "observe",
    "max_continuations": 2,
    "min_action_interval_s": 10,
    "transport": "stop-block",
    "queue_bin": "traecli",
}
TTL_S = 30 * 60
TAIL_BYTES = 256 * 1024
HEAD_BYTES = 256 * 1024
# Strict Swarm Coordinator sessions own their own continuation protocol; a user-level
# hook must never inject a Stop block or queue message into them.
COORDINATOR_MARKERS = (b"Strict Coordinator bootstrap", b"Trae exec Coordinator")
MARKER = "trae_turn_recovery_hook.py"
REASON = (
    "上一轮因模型网关 ({code}) 瞬时错误中断。这是第 {attempt}/2 次自动续跑。"
    "中断前的工具和外部操作可能已经执行。先做只读核验：git status --short、git diff、"
    "相关文件内容，以及相关 PR、Issue、评论和 CI 的远端状态。"
    "遵守原任务的权限与范围。不得重复已完成的提交、评论、PR、消息发送或其他有副作用的操作。"
    "跳过已完成的步骤，再继续剩余工作。如果任务已经完成，正常结束。"
)


def digest(*parts):
    return hashlib.sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()


def identifier(value):
    return value if isinstance(value, str) and value.strip() and "\x00" not in value else None


def outside_worktree(path):
    path = path.expanduser()
    for candidate in (path.absolute(), path.resolve()):
        if any((parent / ".git").exists() for parent in (candidate, *candidate.parents)):
            raise ValueError("path must be outside Git worktrees")
    return path.resolve()


def state_root():
    override = os.environ.get("SWARM_TURN_RECOVERY_STATE_DIR")
    base = os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state"
    return outside_worktree(Path(override) if override else Path(base) / "swarm-trae-turn-recovery")


def private_directory(path):
    try:
        path.mkdir(mode=0o700, parents=True)
    except FileExistsError:
        created = False
    else:
        created = True
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid():
        raise ValueError("state directory must be an owned directory")
    if stat.S_IMODE(info.st_mode) != 0o700:
        path.chmod(0o700)
    if created:
        sync_directory(path.parent)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def private_file(path, flags, mode):
    fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1:
            raise ValueError("expected an owned regular file")
        if flags & (os.O_WRONLY | os.O_RDWR):
            os.fchmod(fd, 0o600)
        return os.fdopen(fd, mode, encoding="utf-8")
    except BaseException:
        os.close(fd)
        raise


def read_object(path, default=None):
    try:
        with private_file(path, os.O_RDONLY, "r") as source:
            value = json.load(source)
    except FileNotFoundError:
        return default
    if not isinstance(value, dict):
        raise ValueError("expected a JSON object")
    return value


def write_object(path, value):
    fd, temporary = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as out:
            json.dump(value, out, indent=2)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
        os.replace(temporary, path)
        sync_directory(path.parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


@contextmanager
def locked(root):
    private_directory(root)
    with private_file(root / ".lock", os.O_CREAT | os.O_RDWR, "r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def config(root):
    return {**DEFAULTS, **read_object(root / "config.json", {})}


def validate_config(settings):
    transport = settings["transport"]
    limit = settings["max_continuations"]
    interval = settings["min_action_interval_s"]
    if (transport not in ("stop-block", "queue") or type(limit) is not int
            or not 0 <= limit <= DEFAULTS["max_continuations"]
            or not finite_time(interval) or not identifier(settings["queue_bin"])):
        raise ValueError("invalid recovery config")


def event_log(root, event, mode, decision, *, session=None, turn=None, code=None,
              error_key=None, episode=None, detail=None):
    entry = {
        "schema_version": 1, "at": datetime.now(timezone.utc).isoformat(),
        "event": event, "session": session, "turn": digest(turn) if turn else None,
        "error_code": code, "error_key": error_key, "episode": episode,
        "mode": mode, "decision": decision, "detail": detail,
    }
    with private_file(root / "events.jsonl", os.O_CREAT | os.O_WRONLY | os.O_APPEND, "a") as out:
        out.write(json.dumps(entry, separators=(",", ":")) + "\n")
        out.flush()
        os.fsync(out.fileno())


@dataclass(frozen=True)
class RolloutEvent:
    kind: str
    payload: dict
    ordinal: int | None
    position: list

    @property
    def success(self):
        return (self.kind == "task_complete" and self.payload.get("error") is None
                and identifier(self.payload.get("last_agent_message")) is not None)


def transcript_tail(path):
    """Return the latest turn boundary and the latest genuine success in a stable tail."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode):
            raise ValueError("transcript must be a regular file")
        offset = max(0, before.st_size - TAIL_BYTES)
        # Read one prior byte to tell a partial leading record from a line boundary.
        source.seek(max(0, offset - 1))
        data = source.read(TAIL_BYTES + 1)
        after = os.fstat(source.fileno())
    if ((before.st_size, before.st_mtime_ns, before.st_ctime_ns)
            != (after.st_size, after.st_mtime_ns, after.st_ctime_ns)
            or not data.endswith(b"\n")):
        raise ValueError("unstable or incomplete transcript tail")
    current = os.stat(path, follow_symlinks=False)
    if (current.st_dev, current.st_ino, current.st_size, current.st_mtime_ns, current.st_ctime_ns) != (
            before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns):
        raise ValueError("transcript changed during read")
    if offset:
        skipped = data.index(b"\n") + 1
        data = data[skipped:]
    file_key = digest(before.st_dev, before.st_ino)
    position = before.st_size
    latest = success = None
    needs_turn = False
    for line in reversed(data[:-1].split(b"\n") if data else []):
        position -= len(line) + 1
        if not line.strip():
            continue
        try:
            row = json.loads(line)
            if not isinstance(row, dict):
                raise ValueError("invalid transcript record")
            if row.get("type") not in ("event_msg", "turn_context"):
                continue
            payload = row.get("payload")
            if not isinstance(payload, dict):
                raise ValueError("invalid transcript payload")
        except ValueError:
            if latest is None:
                raise
            break  # An earlier damaged row cannot prove an intervening success.
        kind = payload.get("type") if row["type"] == "event_msg" else "turn_context"
        if kind not in ("task_started", "task_complete", "turn_context", "turn_aborted"):
            continue
        ordinal = row.get("ordinal", payload.get("ordinal"))
        entry = RolloutEvent(kind, payload, ordinal if type(ordinal) is int else None,
                             [file_key, position])
        if latest is None:
            latest = entry
            needs_turn = kind == "task_complete" and payload.get("turn_id") is None
        elif needs_turn:
            needs_turn = False
            if kind in ("task_started", "turn_context"):
                latest = replace(latest, payload={**latest.payload, "turn_id": payload.get("turn_id")})
        if success is None and entry.success:
            success = entry
        if success is not None and not needs_turn:
            break
    return latest, success


def coordinator_session(path):
    """A strict Coordinator prompt is in the session head; never act on it."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                return False
            head = source.read(HEAD_BYTES)
    except OSError:
        return False
    for line in head.splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict):
            continue
        payload = row.get("payload")
        if not isinstance(payload, dict):
            continue
        if row.get("type") == "response_item" and payload.get("role") == "user":
            text = json.dumps(payload.get("content"), ensure_ascii=False).encode()
            if any(marker in text for marker in COORDINATOR_MARKERS):
                return True
        elif row.get("type") == "event_msg" and payload.get("type") == "user_message":
            text = json.dumps(payload, ensure_ascii=False).encode()
            if any(marker in text for marker in COORDINATOR_MARKERS):
                return True
    return False


def finite_time(value):
    return (type(value) in (int, float) and 0 <= value <= sys.float_info.max
            and math.isfinite(value))


def read_session(path):
    quarantine = path.with_suffix(".corrupt")
    if quarantine.exists():
        raise ValueError("session state is quarantined")
    try:
        state = read_object(path)
        if state is None:
            return {"episode": 1, "continuations": 0, "last_error_at": None,
                    "last_error_key": None, "last_action_at": None, "state": "idle"}
        position = state.get("last_error_position")
        if (type(state.get("episode")) is not int or state["episode"] < 1
                or type(state.get("continuations")) is not int
                or not 0 <= state["continuations"] <= DEFAULTS["max_continuations"]
                or state.get("state") not in ("idle", "recovering", "manual_required")
                or any(state.get(key) is not None and not finite_time(state[key])
                       for key in ("last_error_at", "last_action_at"))
                or (position is not None and (
                    not isinstance(position, list) or len(position) != 2
                    or not isinstance(position[0], str) or type(position[1]) is not int))):
            raise ValueError("invalid session state")
        return state
    except ValueError:
        os.replace(path, quarantine)
        quarantine.chmod(0o600)
        sync_directory(path.parent)
        raise


def reset_episode(state):
    state.update(episode=state["episode"] + 1, continuations=0, last_error_at=None,
                 last_error_key=None, last_error_position=None, state="idle")


def claim(path, value):
    try:
        with private_file(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, "w") as out:
            json.dump(value, out)
            out.write("\n")
            out.flush()
            os.fsync(out.fileno())
    except FileExistsError:
        return False
    sync_directory(path.parent)
    return True


def decide(root, event, settings, mode):
    """Reserve a recovery under the state lock before any external effect."""
    name = event["hook_event_name"]
    session_id, turn = identifier(event.get("session_id")), identifier(event.get("turn_id"))
    session = digest(session_id) if session_id else None
    transport = settings["transport"]
    post = name == "PostModelRequest"
    status = event.get("status")
    reported = gateway_failure(event.get("error"))
    transcript = event.get("transcript_path")
    read_transcript = bool(identifier(transcript))
    if read_transcript and coordinator_session(transcript):
        event_log(root, name, mode, "ignored", session=session, turn=turn,
                  code=reported, detail="strict_coordinator_session")
        return None
    if post:
        # A failed model request can be retried within the same turn. Keep only
        # known field presence and the code, and require a terminal row for queue.
        kind = "failed" if status == "failed" else "completed" if status == "completed" else "other"
        model_error = event.get("error")
        shape = "object" if isinstance(model_error, dict) else "string" if isinstance(model_error, str) else "other"
        detail = (f"status={kind};error_shape={shape};"
                  f"error_present={model_error is not None};transcript_present={read_transcript}")
        event_log(root, name, mode, "observed", session=session, turn=turn,
                  code=reported, detail=detail)
        if kind == "other" or (kind == "failed" and (not reported or transport != "queue")):
            return None

    latest, success = transcript_tail(transcript) if read_transcript else (None, None)
    payload = latest.payload if latest else {}
    current = latest is not None and turn is not None and identifier(payload.get("turn_id")) == turn
    terminal = current and latest.kind == "task_complete"
    error = payload.get("error")
    recorded = gateway_failure(error) if terminal else None
    if post:
        code = recorded if status == "failed" and recorded == reported else None
    elif event.get("error") is not None:
        # Structured Stop is terminal evidence. If a transcript exists, refuse
        # contradictory outcomes or a newer turn before using it.
        agrees = not read_transcript or terminal and recorded == reported
        code = reported if agrees else None
    else:
        code = recorded

    def log(decision, *, key=None, episode=None, detail=None):
        event_log(root, name, mode, decision, session=session, turn=turn, code=code,
                  error_key=key, episode=episode, detail=detail)

    confirmed_success = terminal and latest.success and event.get("error") is None
    if not session or not turn or (not code and not confirmed_success):
        if not post:
            log("ignored", detail=f"no_matching_gateway_completion;transcript_present={read_transcript}")
        return None

    sessions = root / "sessions"
    private_directory(sessions)
    path = sessions / f"{session}.json"
    state = read_session(path)
    now = time.time()
    prior_position = state.get("last_error_position")
    later_success = (success and prior_position and success.position[0] == prior_position[0]
                     and success.position[1] > prior_position[1])
    last_error_at = state.get("last_error_at")
    if last_error_at is not None and (confirmed_success or later_success or now - last_error_at > TTL_S):
        reset_episode(state)
        write_object(path, state)
        log("reset", episode=state["episode"],
            detail="successful_completion" if confirmed_success or later_success else "ttl")
    if not code:
        return None

    ordinal = latest.ordinal if terminal else event.get("ordinal")
    key = digest(session_id, turn, ordinal if type(ordinal) is int else None, code)
    claims = root / "claims"
    # The same turn may be reported before and after its rollout ordinal becomes
    # available. The guard spans both representations of the error key.
    guard = claims / f"{digest(session_id, turn)}.guard"
    marker = claims / f"{key}.json"
    episode = state["episode"]
    if mode == "action" and (guard.exists() or marker.exists()):
        log("suppressed", key=key, episode=episode, detail="claimed")
        return None
    if state.get("last_error_key") != key:
        state.update(last_error_at=now, last_error_key=key,
                     last_error_position=latest.position if terminal else None)
    if mode == "observe":
        write_object(path, state)
        log("observed", key=key, episode=episode, detail="terminal_gateway_error")
        return None
    if state["continuations"] >= settings["max_continuations"]:
        state["state"] = "manual_required"
        write_object(path, state)
        log("capped", key=key, episode=episode, detail="manual_required")
        return None
    last_action = state.get("last_action_at")
    if last_action is not None and now - last_action < settings["min_action_interval_s"]:
        write_object(path, state)
        log("suppressed", key=key, episode=episode, detail="min_action_interval")
        return None

    private_directory(claims)
    reservation = {"error_key": key, "episode": episode}
    if not claim(guard, reservation) or not claim(marker, reservation):
        log("suppressed", key=key, episode=episode, detail="claimed")
        return None
    attempt = state["continuations"] + 1
    state.update(continuations=attempt, last_action_at=now, state="recovering")
    write_object(path, state)
    log("action", key=key, episode=episode, detail=transport)
    return REASON.format(code=code, attempt=attempt), key, episode, code


def run_hook(event, runner=None):
    root = None
    mode = None
    name = "unknown"
    try:
        if isinstance(event, dict) and event.get("hook_event_name") in ("Stop", "PostModelRequest"):
            name = event["hook_event_name"]
        elif isinstance(event, dict):
            return {}
        else:
            raise ValueError("invalid hook input")
        override = os.environ.get("SWARM_TURN_RECOVERY_MODE")
        if override == "off":
            return {}
        root = state_root()
        settings = config(root)
        mode = override if override is not None else settings["mode"]
        if mode == "off":
            return {}
        with locked(root):
            settings = config(root)
            mode = override if override is not None else settings["mode"]
            if mode == "off":
                return {}
            if mode not in MODES:
                raise ValueError("invalid recovery mode")
            validate_config(settings)
            action = decide(root, event, settings, mode)
        if action is None:
            return {}
        reason, key, episode, code = action
        if settings["transport"] == "stop-block":
            return {"decision": "block", "reason": reason}
        run_queue(root, event, settings["queue_bin"], mode, reason, key, episode, code,
                  runner or subprocess.run)
    except Exception:
        record_hook_error(root, name, mode)
    return {}


def run_queue(root, event, executable, mode, reason, key, episode, code, runner):
    # The reservation survives failure or an ambiguous timeout. Re-delivery
    # could otherwise duplicate an already accepted message.
    try:
        result = runner([executable, "queue", "--thread", event["session_id"], "--message", reason],
                        timeout=20, check=False, stdin=subprocess.DEVNULL,
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        detail = "accepted" if result.returncode == 0 else f"exit_{result.returncode}"
    except subprocess.TimeoutExpired:
        detail = "timeout"
    except OSError:
        detail = "launch_failed"
    with locked(root):
        event_log(root, event["hook_event_name"], mode, "queue_result",
                  session=digest(event["session_id"]), turn=event["turn_id"], code=code,
                  error_key=key, episode=episode, detail=detail)


def record_hook_error(root, name, mode):
    try:
        if mode == "off" or os.environ.get("SWARM_TURN_RECOVERY_MODE") == "off":
            return
        root = root or state_root()
        if mode is None and "SWARM_TURN_RECOVERY_MODE" not in os.environ:
            try:
                if config(root)["mode"] == "off":
                    return
            except (OSError, ValueError):
                pass  # A broken config may still leave the evidence directory writable.
        with locked(root):
            event_log(root, name, mode if mode in MODES else None, "hook_error",
                      detail="invalid_input_or_recovery_state")
    except Exception:
        pass


def own_handler(handler):
    """Only this script's installed command; never a wrapper that mentions the name."""
    command = handler.get("command") if isinstance(handler, dict) else None
    if not isinstance(command, str):
        return False
    try:
        tokens = shlex.split(command)
    except ValueError:
        return False
    if len(tokens) not in (2, 3) or Path(tokens[0]).name not in ("python3", "python"):
        return False
    if len(tokens) == 3 and tokens[1] != "-B":
        return False
    script = tokens[-1]
    return script.startswith("/") and Path(script).name == MARKER


def hook_config():
    command = shlex.join(["python3", "-B", str(Path(__file__).resolve())])
    stop = {"type": "command", "command": command, "timeout": 30}
    post = {**stop, "async": True, "timeout": 10}
    return {"hooks": {"Stop": [{"hooks": [stop]}], "PostModelRequest": [{"hooks": [post]}]}}


def install(path):
    user_dir = Path.home() / ".trae"
    for candidate in (path.expanduser().absolute(), path.expanduser().resolve()):
        if ".trae" in candidate.parts and not {user_dir, user_dir.resolve()}.intersection(candidate.parents):
            raise ValueError("project-level Trae configuration is unsupported")
    path = outside_worktree(path)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with private_file(path.parent / ".turn-recovery-install.lock", os.O_CREAT | os.O_RDWR, "r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = read_object(path, {})
        hooks = data.setdefault("hooks", {})
        for name, additions in hook_config()["hooks"].items():
            retained = []
            for group in hooks.get(name, []):
                handlers = [handler for handler in group["hooks"]
                            if not own_handler(handler)]
                if handlers or not group["hooks"]:
                    retained.append({**group, "hooks": handlers})
            hooks[name] = retained + additions
        write_object(path, data)


def set_mode(mode):
    root = state_root()
    with locked(root):
        settings = config(root)
        write_object(root / "config.json", {**settings, "mode": mode})


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_mutually_exclusive_group()
    commands.add_argument("--print-config", action="store_true")
    commands.add_argument("--install", action="store_true")
    commands.add_argument("--set-mode", choices=MODES)
    parser.add_argument("--hooks-path", type=Path, default=Path.home() / ".trae/cli/hooks.json")
    parser.add_argument("--mode", choices=("observe", "action"))
    args = parser.parse_args(argv)
    if args.mode and not args.install:
        parser.error("--mode requires --install")
    if args.print_config or args.install or args.set_mode:
        try:
            if args.print_config:
                print(json.dumps(hook_config(), indent=2))
            elif args.install:
                install(args.hooks_path)
                if args.mode:
                    set_mode(args.mode)
            else:
                set_mode(args.set_mode)
        except (OSError, ValueError, TypeError, KeyError, AttributeError) as exc:
            print(f"Trae turn recovery configuration failed: {exc}", file=sys.stderr)
            return 1
        return 0

    try:
        event = json.load(sys.stdin)
    except (ValueError, OSError, RecursionError):
        record_hook_error(None, "unknown", None)
        event = {}
    print(json.dumps(run_hook(event), ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Mentor-mode checkpoint transport: verified send, bounded wait, whole-batch ACK.

Why this exists (issue #517): a checkpoint used to be a hand-assembled
`orca orchestration send` followed by a hand-assembled `check --wait`. When the
send was refused — most often a paired Run id attached as `--run`, which the
recipient router rejects as `recipient_run_mismatch` — nothing stopped the agent
from entering the 300 s wait anyway, so Worker and Mentor each burned two empty
windows waiting for a message that was never enqueued. The wait also filtered
`--types` too narrowly and could not tell a matching verdict from unrelated mail.

This helper makes the unsafe sequence impossible by construction:

* `send` never passes `--run`. The paired Run id is an identity, not a recipient
  constraint; the peer's terminal handle (or its `run:`/`dispatch:` mailbox) is
  the address. The receipt must carry a valid `message.id` and a `to_handle`
  that matches the requested recipient before the state is `queued` — anything
  less is `rejected` (explicit refusal, exit 1) or `unknown` (exit 2), and only
  `queued` permits `await`.
* `unknown` is reconciled once through `orchestration request-show` on the same
  `--retry-request` id, so a lost response cannot become a duplicate send.
* `await` runs one bounded `check --wait` on the caller's own mailbox with the
  full verdict type set (including `status`), processes the whole FIFO batch,
  then ACKs the delivery. A timeout is exit 124 and is never a pass; an
  unmatched batch is exit 4 after ACK, not swallowed mail.

States: `queued`, `rejected`, `unknown`, `verdict`, `checkpoint`, `unmatched`,
`empty`, `timeout`, `transport`. Standard library only, like the rest of
`swarm/`; `wait_for_events` is imported from the swarm root two levels above
`skills/`.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

import wait_for_events  # noqa: E402

WAIT_TYPES = "status,handoff,question,escalation,decision_gate"
VERDICTS = ("go", "revise", "stop", "escalate")
CHECKPOINT_TAG = re.compile(r"checkpoint:\s*([A-Za-z0-9][A-Za-z0-9._-]*)")
VERDICT_LINE = re.compile(r"verdict:\s*([A-Za-z]+)", re.IGNORECASE)

EXIT_OK = 0
EXIT_REJECTED = 1
EXIT_UNKNOWN = 2
EXIT_EMPTY = 3
EXIT_UNMATCHED = 4
EXIT_TIMEOUT = 124


def _envelope(stdout: str):
    """Parse one CLI receipt: `{ok, result, _meta}` envelope or a bare result."""
    text = stdout.strip()
    if not text:
        return None
    try:
        payload = json.loads(text)
    except ValueError:
        payload = wait_for_events.parse(text)
    if not isinstance(payload, dict):
        return payload
    if "ok" in payload or "result" in payload or "error" in payload:
        return payload
    return {"ok": True, "result": payload}


def _result(payload):
    if isinstance(payload, dict) and isinstance(payload.get("result"), dict):
        return payload["result"]
    return payload if isinstance(payload, dict) else {}


class Cli:
    """One `orca` invocation at a time; transport failures are data, not crashes."""

    def __init__(self, exe: str, runner=subprocess.run):
        self.exe = exe
        self.runner = runner

    def call(self, args: list[str], timeout: float | None = None) -> dict:
        command = [self.exe, *args]
        if "--json" not in args:
            command.append("--json")
        try:
            completed = self.runner(command, capture_output=True, text=True, timeout=timeout)
        except (OSError, subprocess.TimeoutExpired) as error:
            return {"transport_error": f"{type(error).__name__}: {error}"}
        payload = _envelope(completed.stdout)
        return {
            "returncode": completed.returncode,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
            "payload": payload,
        }


def _is_bare_handle(address: str) -> bool:
    return not address.startswith(("run:", "dispatch:", "@"))


def _to_matches(requested: str, actual: str | None) -> bool:
    """The receipt's resolved mailbox must be the requested peer.

    A bare terminal handle legitimately resolves to the peer's bound `run:` or
    `dispatch:` mailbox — that is the router doing its job, not a mismatch. A
    `run:`/`dispatch:` request must come back verbatim.
    """
    if not actual:
        return False
    if actual == requested:
        return True
    return _is_bare_handle(requested) and actual.startswith(("run:", "dispatch:"))


def classify_send(receipt: dict, expected_to: str) -> dict:
    """Map one send receipt to queued / rejected / unknown. Never guesses."""
    if "transport_error" in receipt:
        return {"state": "unknown", "reason": "transport", "detail": receipt["transport_error"]}
    payload = receipt.get("payload")
    if payload is None:
        return {
            "state": "unknown",
            "reason": "receipt_unreadable",
            "detail": (receipt.get("stderr") or "").strip()[:400] or None,
            "returncode": receipt.get("returncode"),
        }
    if isinstance(payload, dict) and payload.get("ok") is False:
        error = payload.get("error") if isinstance(payload.get("error"), dict) else {}
        data = error.get("data") if isinstance(error.get("data"), dict) else {}
        return {
            "state": "rejected",
            "code": error.get("code") or "send_refused",
            "target": expected_to,
            "message": error.get("message") or "send refused without a message",
            "next_steps": data.get("nextSteps") if isinstance(data.get("nextSteps"), list) else [],
            "retry_command": (data.get("recovery") or {}).get("retryCommand")
            if isinstance(data.get("recovery"), dict)
            else None,
        }
    result = _result(payload)
    message = result.get("message") if isinstance(result.get("message"), dict) else {}
    message_id = message.get("id")
    to_handle = message.get("to_handle")
    if not isinstance(message_id, str) or not message_id:
        return {"state": "unknown", "reason": "receipt_missing_message_id"}
    if not _to_matches(expected_to, to_handle):
        return {
            "state": "unknown",
            "reason": "recipient_mismatch",
            "expected": expected_to,
            "actual": to_handle,
            "message_id": message_id,
            "detail": "the receipt names a different mailbox than requested; "
            "verify before waiting",
        }
    outcome = {
        "state": "queued",
        "message": {
            "id": message_id,
            "to_handle": to_handle,
            "run_id": message.get("run_id"),
            "thread_id": message.get("thread_id"),
            "type": message.get("type"),
        },
    }
    for key in ("delivery", "warnings", "nextSteps"):
        if key in result:
            outcome[key] = result[key]
    return outcome


def reconcile_request(cli: Cli, request_id: str) -> dict:
    """One read-only lookup of the durable mutation receipt for a lost send."""
    receipt = cli.call(["orchestration", "request-show", "--request", request_id])
    payload = receipt.get("payload")
    result = _result(payload) if isinstance(payload, dict) else {}
    state = result.get("state") if isinstance(result, dict) else None
    stored = result.get("receipt") if isinstance(result, dict) else None
    message = None
    if isinstance(stored, dict):
        candidate = _result(stored).get("message")
        if isinstance(candidate, dict):
            message = candidate
    return {"state": state or "unreadable", "method": result.get("method"), "message": message}


def _checkpoint_tags(text: str) -> set:
    return {match.group(1) for match in CHECKPOINT_TAG.finditer(text or "")}


def _verdict_of(row: dict) -> str | None:
    text = f"{row.get('subject') or ''}\n{row.get('body') or ''}"
    match = VERDICT_LINE.search(text)
    if not match:
        return None
    verdict = match.group(1).lower()
    return verdict if verdict in VERDICTS else None


def _row_summary(row: dict) -> dict:
    return {
        "id": row.get("id"),
        "from_handle": row.get("from_handle"),
        "to_handle": row.get("to_handle"),
        "type": row.get("type"),
        "subject": row.get("subject"),
        "body": row.get("body"),
        "thread_id": row.get("thread_id"),
    }


def classify_batch(rows: list, *, peer: str, checkpoint: str, thread: str | None) -> dict | None:
    """The first row that is provably the peer's answer to this checkpoint.

    A row counts only when the sender is the expected peer AND the checkpoint tag
    or the thread id ties it to this exchange; a bare `verdict:` line from anyone
    else is not a verdict for us.
    """
    for row in rows:
        if not isinstance(row, dict) or row.get("from_handle") != peer:
            continue
        # The body tag is authoritative: a reply's subject is `Re: <original>`,
        # which still names the checkpoint it answers even when the body moved
        # on. The subject tag only counts for posts that carry no body tag.
        body_tags = _checkpoint_tags(row.get("body"))
        subject_tags = _checkpoint_tags(row.get("subject"))
        if checkpoint != "any" and body_tags and checkpoint not in body_tags:
            # A body tag naming other checkpoints is authoritative: this row
            # belongs to that exchange even when the thread id coincides.
            continue
        if checkpoint == "any":
            tagged = bool(body_tags or subject_tags)
        else:
            tagged = checkpoint in body_tags or (
                not body_tags and checkpoint in subject_tags)
        threaded = bool(thread) and row.get("thread_id") == thread
        if not (tagged or threaded):
            continue
        verdict = _verdict_of(row)
        if verdict:
            return {"kind": "verdict", "verdict": verdict, "message": _row_summary(row)}
        return {"kind": "checkpoint", "message": _row_summary(row)}
    return None


def _scope_args(args) -> list[str]:
    scope = []
    if args.terminal:
        scope += ["--terminal", args.terminal]
    if args.run:
        scope += ["--run", args.run]
    return scope


def cmd_send(args, cli: Cli) -> int:
    body = args.body
    if args.body_file:
        body = Path(args.body_file).read_text(encoding="utf-8")
    if not body or not body.strip():
        print(json.dumps({"state": "rejected", "code": "empty_body",
                          "target": args.to, "message": "checkpoint body is empty"}))
        return EXIT_REJECTED
    if args.checkpoint not in _checkpoint_tags(body):
        body = f"checkpoint:{args.checkpoint}\n{body}"
    request_id = args.request_id or str(uuid.uuid4())
    argv = [
        "orchestration", "send",
        "--to", args.to,
        "--subject", f"checkpoint:{args.checkpoint}",
        "--body", body,
        "--type", args.type,
        "--retry-request", request_id,
    ]
    if args.thread_id:
        argv += ["--thread-id", args.thread_id]
    if args.sender:
        argv += ["--from", args.sender]
    receipt = cli.call(argv)
    outcome = classify_send(receipt, args.to)
    outcome["request_id"] = request_id
    if outcome["state"] == "unknown":
        lookup = reconcile_request(cli, request_id)
        outcome["reconcile"] = {"request_id": request_id, "request_state": lookup["state"]}
        stored = lookup.get("message") or {}
        if lookup["state"] == "completed" and stored.get("id"):
            if _to_matches(args.to, stored.get("to_handle")):
                outcome = {
                    "state": "queued",
                    "reconciled": True,
                    "reconcile": outcome.get("reconcile"),
                    "request_id": request_id,
                    "message": {
                        "id": stored["id"],
                        "to_handle": stored.get("to_handle"),
                        "run_id": stored.get("run_id"),
                        "thread_id": stored.get("thread_id"),
                        "type": stored.get("type"),
                    },
                }
            else:
                outcome["reason"] = "recipient_mismatch"
                outcome["actual"] = stored.get("to_handle")
    print(json.dumps(outcome, ensure_ascii=False))
    return {"queued": EXIT_OK, "rejected": EXIT_REJECTED}.get(outcome["state"], EXIT_UNKNOWN)


def cmd_await(args, cli: Cli) -> int:
    argv = [
        "orchestration", "check", "--wait",
        "--types", WAIT_TYPES,
        "--timeout-ms", str(args.timeout_ms),
        *_scope_args(args),
    ]
    started = time.monotonic()
    receipt = cli.call(argv, timeout=args.timeout_ms / 1000 + 30)
    elapsed_ms = (time.monotonic() - started) * 1000
    status, payload = wait_for_events.classify(
        receipt.get("returncode", 2), receipt.get("stdout", ""),
        elapsed_ms=elapsed_ms, timeout_ms=args.timeout_ms)
    if "transport_error" in receipt:
        status, payload = wait_for_events.USAGE_OR_TRANSPORT, None
    if status == wait_for_events.TIMEOUT:
        print(json.dumps({"state": "timeout", "timeout_ms": args.timeout_ms,
                          "detail": "no wake inside the window; re-invoke await, "
                          "a timeout is never a verdict"}, ensure_ascii=False))
        return EXIT_TIMEOUT
    if status == wait_for_events.USAGE_OR_TRANSPORT:
        detail = (receipt.get("stderr") or "").strip()[:400]
        print(json.dumps({"state": "transport", "detail": detail or None,
                          "returncode": receipt.get("returncode")}, ensure_ascii=False))
        return EXIT_UNKNOWN
    if status == wait_for_events.EMPTY:
        print(json.dumps({"state": "empty"}, ensure_ascii=False))
        return EXIT_EMPTY
    rows = wait_for_events.rows_of(payload)
    body = wait_for_events.unwrap(payload)
    delivery_id = body.get("deliveryId") if isinstance(body, dict) else None
    match = classify_batch(rows, peer=args.peer, checkpoint=args.checkpoint,
                           thread=args.thread)
    ack = None
    if delivery_id:
        ack_receipt = cli.call(["orchestration", "check", "--ack", str(delivery_id),
                                "--peek", *_scope_args(args)])
        ack_body = _result(ack_receipt.get("payload"))
        ack = {
            "delivery_id": delivery_id,
            "acknowledged": ack_body.get("acknowledged") == delivery_id
            if isinstance(ack_body, dict) else False,
        }
    output = {
        "state": match["kind"] if match else "unmatched",
        "checkpoint": args.checkpoint,
        "messages": [_row_summary(row) for row in rows if isinstance(row, dict)],
        "ack": ack,
    }
    if match:
        output["verdict"] = match.get("verdict")
        output["message"] = match["message"]
    print(json.dumps(output, ensure_ascii=False))
    if match:
        return EXIT_OK
    return EXIT_UNMATCHED


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cli", default="orca", help="orca executable (default: orca)")
    sub = parser.add_subparsers(dest="command", required=True)

    send = sub.add_parser("send", help="post a checkpoint and prove it was enqueued")
    send.add_argument("--to", required=True,
                      help="peer mailbox: terminal handle or run:/dispatch: address; "
                           "never attach the paired Run id")
    send.add_argument("--from", dest="sender", default=None,
                      help="own sender handle; the CLI normally fills this from the "
                           "calling terminal, pass it only for an explicit identity")
    send.add_argument("--checkpoint", required=True,
                      help="plan-gate | milestone | stuck-scope | pre-delivery")
    send.add_argument("--body", help="checkpoint payload text")
    send.add_argument("--body-file", help="read the checkpoint payload from this file")
    send.add_argument("--type", default="status",
                      help="message type (default: status; verdicts arrive as status too)")
    send.add_argument("--thread-id", help="thread id for this exchange; replies inherit it")
    send.add_argument("--request-id",
                      help="reuse a request id to recover a lost send idempotently")
    send.set_defaults(func=cmd_send)

    wait = sub.add_parser("await", help="one bounded wait for the peer's checkpoint answer")
    wait.add_argument("--peer", required=True, help="expected sender handle")
    wait.add_argument("--checkpoint", required=True,
                      help="plan-gate | milestone | stuck-scope | pre-delivery, or "
                           "'any' for the receiving role, which does not know the "
                           "name before the post arrives")
    wait.add_argument("--thread",
                      help="thread id sent with the checkpoint, or the sent message id "
                           "when no explicit thread was used")
    wait.add_argument("--timeout-ms", type=int, default=300_000)
    wait.add_argument("--terminal", help="own terminal handle when not inside it")
    wait.add_argument("--run", help="own bound Run id when not using the caller's")
    wait.set_defaults(func=cmd_await)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    cli = Cli(args.cli)
    return args.func(args, cli)


if __name__ == "__main__":
    raise SystemExit(main())

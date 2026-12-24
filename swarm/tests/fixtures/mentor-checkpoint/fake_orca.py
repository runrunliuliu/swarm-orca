#!/usr/bin/env python3
"""Isolated `orca orchestration` fixture for mentor-checkpoint tests.

Implements the small slice of the real CLI contract the checkpoint helper
depends on, faithfully enough to exercise the routing and receipt boundaries
rather than a stubbed success:

* `send` resolves a bare handle through the handle->Run binding table and
  refuses `recipient_run_mismatch` / `terminal_not_found` where the real router
  does; `--retry-request` replays the stored receipt instead of duplicating the
  message; `FAKE_ORCA_LOSE_SEND_RESPONSE=1` commits the send and the request
  receipt, then drops the response.
* `check` keeps one FIFO delivery per mailbox, replays it until `--ack`,
  honours `--types` as the `--wait` wake condition only, and answers a spent
  window with `timedOut: true`.
* `reply --id` answers the original sender on its resolved mailbox and inherits
  `thread_id` (or the original message id), like `message-methods.ts`.
* `request-show --request` reads the durable mutation receipt.

State lives in the JSON file named by FAKE_ORCA_STATE; every argv is appended
to `log` so tests can assert what was and was not invoked. Standard library
only.
"""

from __future__ import annotations

import json
import os
import re
import sys
import time

STATE_PATH = os.environ.get("FAKE_ORCA_STATE", "")

# Same gate as orca/src/shared/orchestration-retry-request-id.ts.
RETRY_REQUEST_ID = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
    re.IGNORECASE)


def load():
    if STATE_PATH and os.path.exists(STATE_PATH):
        with open(STATE_PATH, encoding="utf-8") as handle:
            return json.load(handle)
    return {"seq": 0, "handles": {}, "mailboxes": {}, "requests": {},
            "by_id": {}, "log": []}


def save(state):
    if not STATE_PATH:
        return
    tmp = STATE_PATH + ".tmp"
    with open(tmp, "w", encoding="utf-8") as handle:
        json.dump(state, handle)
    os.replace(tmp, STATE_PATH)


def next_id(state, prefix):
    state["seq"] += 1
    return f"{prefix}_{state['seq']}"


def mailbox(state, addr):
    return state["mailboxes"].setdefault(
        addr, {"messages": [], "deliveries": [], "next_delivery": 0})


def expose(msg):
    return {key: msg[key] for key in (
        "id", "run_id", "from_handle", "to_handle", "subject", "body", "type",
        "priority", "thread_id") if key in msg}


def emit(payload, ok=True):
    envelope = {"ok": ok, "_meta": {"runtimeId": "fake"}}
    if ok:
        envelope["result"] = payload
    else:
        envelope["error"] = payload
    print(json.dumps(envelope, ensure_ascii=False))


def fail(code, message):
    emit({"code": code, "message": message}, ok=False)
    return 1


def resolve_recipient(state, to, explicit_run=None):
    """Mirror resolveBareOrchestrationRecipient for the fixture's binding table.

    Returns (address, error_code, error_message, enqueue_only)."""
    if to.startswith("run:") or to.startswith("dispatch:"):
        bound = to.split(":", 1)[1]
        if explicit_run and explicit_run != bound:
            return None, "recipient_run_mismatch", (
                f"{to} belongs to Run {bound}, not explicitly requested Run {explicit_run}."), False
        return to, None, None, False
    if to.startswith("@"):
        return None, "invalid_argument", f"group address {to} is not fixture-supported", False
    entry = state["handles"].get(to)
    if entry is None:
        return None, "terminal_not_found", (
            f"Terminal {to} has no live pane or durable Run/Dispatch mailbox."), False
    if entry.get("run"):
        if explicit_run and explicit_run != entry["run"]:
            return None, "recipient_run_mismatch", (
                f"{to} belongs to Run {entry['run']}, not explicitly requested Run {explicit_run}."), False
        return f"run:{entry['run']}", None, None, False
    if entry.get("live"):
        if explicit_run:
            return None, "recipient_run_mismatch", (
                f"{to} has no bound Run; explicit Run {explicit_run} cannot be verified."), False
        return to, None, None, True
    return None, "terminal_not_found", (
        f"Terminal {to} has no live pane or durable Run/Dispatch mailbox."), False


def insert_message(state, *, to_addr, from_handle, subject, body, msg_type,
                   thread_id):
    msg = {
        "id": next_id(state, "msg"),
        "run_id": to_addr.split(":", 1)[1] if to_addr.startswith(("run:", "dispatch:")) else None,
        "from_handle": from_handle,
        "to_handle": to_addr,
        "subject": subject,
        "body": body,
        "type": msg_type,
        "priority": "normal",
        "thread_id": thread_id,
        "read": 0,
    }
    mailbox(state, to_addr)["messages"].append(msg["id"])
    state["by_id"][msg["id"]] = msg
    return msg


def cmd_send(state, argv):
    opts = parse(argv)
    to = opts.get("--to")
    if not to:
        return fail("invalid_argument", "send requires --to")
    retry = opts.get("--retry-request")
    if retry and not RETRY_REQUEST_ID.match(retry):
        return fail("invalid_argument",
                    "--retry-request must be a UUID in 8-4-4-4-12 hex form")
    if retry and retry in state["requests"]:
        stored = state["requests"][retry]
        emit(stored["receipt"])
        return 0
    addr, code, message, enqueue_only = resolve_recipient(
        state, to, opts.get("--run"))
    if addr is None:
        return fail(code, message)
    msg = insert_message(
        state, to_addr=addr, from_handle=opts.get("--from", "unknown"),
        subject=opts.get("--subject", ""), body=opts.get("--body", ""),
        msg_type=opts.get("--type", "status"), thread_id=opts.get("--thread-id"))
    result = {"message": expose(msg)}
    if enqueue_only:
        result["delivery"] = "enqueue_only"
        result["warnings"] = [{
            "code": "legacy_terminal_recipient", "recipient": to,
            "message": f"{to} is a live terminal-only mailbox; nothing nudges that pane."}]
        result["nextSteps"] = [
            f"Recipient side: run `orca orchestration check` in the {to} pane."]
    if os.environ.get("FAKE_ORCA_RECEIPT_NO_MESSAGE_ID") == "1":
        result["message"].pop("id", None)
    if retry:
        state["requests"][retry] = {
            "requestId": retry,
            "state": os.environ.get("FAKE_ORCA_REQUEST_STATE", "completed"),
            "method": "orchestration.send", "receipt": result}
    if os.environ.get("FAKE_ORCA_LOSE_SEND_RESPONSE") == "1":
        save(state)
        return 1
    emit(result)
    return 0


def check_mailbox(state, opts):
    if opts.get("--run"):
        return f"run:{opts['--run']}"
    if opts.get("--terminal"):
        entry = state["handles"].get(opts["--terminal"])
        if entry and entry.get("run"):
            return f"run:{entry['run']}"
        if entry and entry.get("live"):
            return opts["--terminal"]
        return None
    return os.environ.get("FAKE_ORCA_SELF_MAILBOX") or None


def pending_delivery(box):
    for delivery in box["deliveries"]:
        if not delivery["acked"]:
            return delivery
    return None


def open_delivery(state, box, message_ids):
    box["next_delivery"] += 1
    delivery = {"id": f"del_{box['next_delivery']}",
                "message_ids": list(message_ids), "acked": False}
    box["deliveries"].append(delivery)
    for mid in message_ids:
        state["by_id"][mid]["read"] = 1
    return delivery


def emit_delivery(state, box, delivery):
    rows = [expose(state["by_id"][mid]) for mid in delivery["message_ids"]]
    outstanding = any(
        not d["acked"] for other in state["mailboxes"].values() for d in other["deliveries"])
    emit({
        "messages": rows, "count": len(rows), "deliveryId": delivery["id"],
        "hasOutstandingDelivery": outstanding or not delivery["acked"]})
    return 0


def cmd_check(state, argv):
    opts = parse(argv)
    if opts.get("--ack"):
        did = opts["--ack"]
        if os.environ.get("FAKE_ORCA_ACK_FAIL") == "1":
            return fail("ack_failed", f"delivery {did} could not be acknowledged")
        for box in state["mailboxes"].values():
            for delivery in box["deliveries"]:
                if delivery["id"] == did:
                    delivery["acked"] = True
        outstanding = any(
            not d["acked"] for box in state["mailboxes"].values()
            for d in box["deliveries"])
        emit({"acknowledged": did, "messages": [], "count": 0,
              "hasOutstandingDelivery": outstanding})
        return 0
    addr = check_mailbox(state, opts)
    if addr is None:
        return fail("consumer_fenced", "no bound mailbox for this check")
    box = mailbox(state, addr)
    types = {t.strip() for t in opts.get("--types", "").split(",") if t.strip()}
    if opts.get("--wait"):
        deadline = time.monotonic() + int(opts.get("--timeout-ms", "300000")) / 1000
        while True:
            pending = pending_delivery(box)
            if pending is not None:
                return emit_delivery(state, box, pending)
            unread = [mid for mid in box["messages"]
                      if not state["by_id"][mid].get("read")]
            if unread and (not types or any(
                    state["by_id"][mid]["type"] in types for mid in unread)):
                return emit_delivery(state, box, open_delivery(state, box, unread))
            if time.monotonic() >= deadline:
                emit({"messages": [], "count": 0, "deliveryId": None,
                      "hasOutstandingDelivery": False, "timedOut": True})
                return 0
            time.sleep(0.01)
    pending = pending_delivery(box)
    if pending is not None:
        return emit_delivery(state, box, pending)
    unread = [mid for mid in box["messages"] if not state["by_id"][mid].get("read")]
    if not unread:
        emit({"messages": [], "count": 0, "deliveryId": None,
              "hasOutstandingDelivery": False})
        return 0
    return emit_delivery(state, box, open_delivery(state, box, unread))


def cmd_reply(state, argv):
    opts = parse(argv)
    original = state.get("by_id", {}).get(opts.get("--id") or "")
    if original is None:
        return fail("message_not_found", f"no message {opts.get('--id')}")
    original["read"] = 1
    addr, _, _, _ = resolve_recipient(state, original["from_handle"])
    if addr is None:
        addr = original["from_handle"]
    msg = insert_message(
        state, to_addr=addr, from_handle=opts.get("--from", original["to_handle"]),
        subject=f"Re: {original['subject']}", body=opts.get("--body", ""),
        msg_type="status", thread_id=original.get("thread_id") or original["id"])
    emit({"message": expose(msg)})
    return 0


def cmd_request_show(state, argv):
    opts = parse(argv)
    rid = opts.get("--request")
    stored = state["requests"].get(rid or "")
    if stored is None:
        emit({"requestId": rid, "state": "absent",
              "interpretation": "no durable receipt"})
        return 0
    emit(stored)
    return 0


def parse(argv):
    opts = {}
    i = 0
    while i < len(argv):
        arg = argv[i]
        if arg in ("--json", "--wait", "--peek", "--all", "--unread"):
            opts[arg.lstrip("-")] = True
            i += 1
        elif arg.startswith("--") and i + 1 < len(argv):
            opts[arg] = argv[i + 1]
            i += 2
        else:
            i += 1
    return opts


def main(argv):
    state = load()
    state["log"].append(argv)
    save(state)
    if not argv or argv[0] != "orchestration":
        code = fail("invalid_argument", "fixture only implements `orchestration`")
    else:
        command = argv[1] if len(argv) > 1 else ""
        rest = argv[2:]
        if command == "send":
            code = cmd_send(state, rest)
        elif command == "check":
            code = cmd_check(state, rest)
        elif command == "reply":
            code = cmd_reply(state, rest)
        elif command == "request-show":
            code = cmd_request_show(state, rest)
        else:
            code = fail("invalid_argument", f"unsupported command {command}")
    save(state)
    return code


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

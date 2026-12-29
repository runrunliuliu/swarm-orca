#!/usr/bin/env python3
"""Central Model Proxy entry point (issue #664 / C3a, multi-host-scaling §3.4).

Two subcommands:

* `serve` — run the HTTP proxy over a SQLite file using a JSON config that names the
  whitelisted upstream accounts (with their real keys), the per-window limits and the
  per-trial budgets. Real upstream keys live only here; a Worker only ever holds a
  short-lived Proxy Token.
* `mint-token` — provision one short-lived Proxy Token bound to `(trialId, nodeId, slotId)`
  into a `0600` file. The raw secret is written exactly once and never logged; only its
  sha256 reaches the store.

This process is the center service: no host paths, no Orca concepts, no DB credentials on the
wire (§4.2).
"""

import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from model_proxy.budget import BudgetGuard  # noqa: E402
from model_proxy.pool import UpstreamPool  # noqa: E402
from model_proxy.service import ModelProxyService, make_server  # noqa: E402
from model_proxy.store import (DEFAULT_TOKEN_TTL_SECONDS,  # noqa: E402
                               open_sqlite)


def _load_config(path):
    try:
        document = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        print(json.dumps({"ok": False, "error": "proxy_config_unreadable",
                          "details": {"reason": str(error)[:200]}}))
        return None
    if not isinstance(document, dict) or not isinstance(document.get("accounts"), list):
        print(json.dumps({"ok": False, "error": "proxy_config_invalid",
                          "details": {"reason": "accounts_required"}}))
        return None
    return document


def _control_plane_notifier(url):
    """A best-effort Control Plane hook: budget exhaustion is reported once per trial."""
    if not url:
        def _log(trial_id, state):
            sys.stderr.write(json.dumps({"ok": True, "event": "budget_exhausted",
                                         "trialId": trial_id,
                                         "budget": state}) + "\n")
        return _log

    import urllib.request

    def _post(trial_id, state):
        payload = json.dumps({"event": "budget_exhausted", "trialId": trial_id,
                              "budget": state}).encode("utf-8")
        request = urllib.request.Request(url, data=payload, method="POST",
                                         headers={"Content-Type": "application/json"})
        try:
            urllib.request.urlopen(request, timeout=10).close()
        except OSError:
            sys.stderr.write(json.dumps({"ok": False, "event": "notify_failed",
                                         "trialId": trial_id}) + "\n")
    return _post


def _serve(args):
    config = _load_config(args.config)
    if config is None:
        return 1
    store = open_sqlite(args.db)
    budget = BudgetGuard(store, on_exhausted=_control_plane_notifier(args.cp_notify_url))
    for trial_id, limit in (config.get("budgets") or {}).items():
        budget.ensure(trial_id, int(limit))
    pool = UpstreamPool(
        config["accounts"], store,
        cooldown_ms=int(config.get("cooldownMs", 30_000)),
        rpm_window_ms=int(config.get("rpmWindowMs", 60_000)),
        tpm_window_ms=int(config.get("tpmWindowMs", 60_000)))
    service = ModelProxyService(
        store, pool, budget=budget,
        estimate_tokens=int(config.get("estimateTokens", 1)),
        max_pool_retries=int(config.get("maxPoolRetries", 3)))
    server = make_server(service, host=args.bind, port=args.port)
    host, port = server.server_address[:2]
    print(json.dumps({"ok": True, "listening": "%s:%d" % (host, port),
                      "db": str(args.db), "providers": pool.providers()}))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        store.close()
    return 0


def _write_token_file(path, raw):
    """Exclusively create `path` at 0600 before any secret byte lands (no follow, no clobber)."""
    try:
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        print(json.dumps({"ok": False, "error": "proxy_token_file_exists",
                          "details": {"out": str(path)}}))
        return False
    except OSError as error:
        print(json.dumps({"ok": False, "error": "proxy_token_file_unwritable",
                          "details": {"reason": str(error)[:200]}}))
        return False
    try:
        view = memoryview((raw + "\n").encode("utf-8"))
        while view:
            view = view[os.write(fd, view):]
        os.fsync(fd)
    finally:
        os.close(fd)
    return True


def _mint_token(args):
    store = open_sqlite(args.db)
    try:
        raw = store.mint_token(args.trial, node_id=args.node, slot_id=args.slot,
                               ttl_seconds=args.ttl_seconds)
    except ValueError as error:
        store.close()
        print(json.dumps({"ok": False, "error": "proxy_token_invalid",
                          "details": {"reason": str(error)[:200]}}))
        return 1
    store.close()
    if not _write_token_file(args.out, raw):
        return 1
    print(json.dumps({"ok": True, "trialId": args.trial, "out": str(args.out),
                      "ttlSeconds": args.ttl_seconds}))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    serve = sub.add_parser("serve", help="run the central Model Proxy HTTP service")
    serve.add_argument("--config", required=True, help="JSON config with accounts/budgets")
    serve.add_argument("--db", default="model-proxy.sqlite3")
    serve.add_argument("--bind", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8090)
    serve.add_argument("--cp-notify-url", default=None,
                       help="Control Plane URL to POST a budget_exhausted event to")

    mint = sub.add_parser("mint-token",
                          help="provision a short-lived Proxy Token into a 0600 file")
    mint.add_argument("--db", default="model-proxy.sqlite3")
    mint.add_argument("--trial", required=True)
    mint.add_argument("--node", required=True)
    mint.add_argument("--slot", required=True)
    mint.add_argument("--ttl-seconds", type=int, default=DEFAULT_TOKEN_TTL_SECONDS)
    mint.add_argument("--out", required=True,
                      help="file that receives the raw token exactly once (mode 0600)")

    args = parser.parse_args(argv)
    if args.command == "serve":
        return _serve(args)
    return _mint_token(args)


if __name__ == "__main__":
    sys.exit(main())

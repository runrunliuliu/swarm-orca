#!/usr/bin/env python3
"""Remote Board service entry point (issue #665 / C1, multi-host-scaling §3.1).

Two subcommands:

* `serve` — run the HTTP service over a SQLite file (the D-level reference store; a
  Postgres deployment injects its own DB-API connect factory — see
  `remote_board.store.open_postgres` and `docs/peer-swarm/remote-board.md`);
* `mint-token` — provision one short-lived Bearer token into a `0600` file. The raw
  secret is written exactly once and never logged; only its sha256 reaches the store.

This process is the center service, not a Worker: it exposes no host paths, no Orca
concepts and no database credentials on its wire (§4.2).
"""

import argparse
import importlib
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from remote_board.service import BoardService, make_server  # noqa: E402
from remote_board.store import (DEFAULT_TOKEN_TTL_SECONDS,  # noqa: E402
                                open_postgres, open_sqlite)

# This repository is stdlib-only: no DB driver is imported here, ever. A Postgres
# deployment injects its connect factory from *outside* the repo via
# `--postgres-connect module:callable` or `SWARM_BOARD_PG_CONNECT`, where the
# callable takes the DSN and returns an autocommit DB-API connection (e.g. a
# deployment module wrapping `psycopg.connect(dsn, autocommit=True)`).
ENV_PG_CONNECT = "SWARM_BOARD_PG_CONNECT"


def _pg_connect_factory(spec):
    """Resolve `module:attribute` to a callable `factory(dsn) -> connection`."""
    module_name, sep, attr = (spec or "").partition(":")
    if not sep or not module_name or not attr:
        return None
    try:
        module = importlib.import_module(module_name)
        factory = getattr(module, attr)
    except (ImportError, AttributeError):
        return None
    return factory if callable(factory) else None


def _open_store(args):
    """SQLite by default; `--postgres-dsn` selects the Postgres dialect through an
    operator-injected connect factory — the driver itself stays outside the repo."""
    if getattr(args, "postgres_dsn", None):
        spec = getattr(args, "postgres_connect", None) \
            or os.environ.get(ENV_PG_CONNECT, "")
        factory = _pg_connect_factory(spec)
        if factory is None:
            print(json.dumps({"ok": False, "error": "peer_board_store_unavailable",
                              "details": {"reason": "pg_connect_factory_unconfigured",
                                          "env": ENV_PG_CONNECT}}))
            return None
        return open_postgres(factory, args.postgres_dsn)
    return open_sqlite(args.db)


def _serve(args):
    store = _open_store(args)
    if store is None:
        return 1
    service = BoardService(store, body_max_bytes=args.body_max_bytes,
                           title_max_bytes=args.title_max_bytes)
    server = make_server(service, host=args.bind, port=args.port)
    host, port = server.server_address[:2]
    print(json.dumps({"ok": True, "listening": "%s:%d" % (host, port),
                      "db": "postgres" if args.postgres_dsn else str(args.db)}))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        store.close()
    return 0


def _write_token_file(path, raw):
    """Exclusively create `path` at mode 0600 *before* any secret byte lands:

    `O_CREAT|O_EXCL` fails on an existing file or symlink (no follow, no clobber),
    and the creation mode is 0600 from birth — the secret is never briefly
    readable under a wider mask and never chmod'ed after the fact (mentor M1 r1).
    """
    try:
        fd = os.open(str(path), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        print(json.dumps({"ok": False, "error": "peer_board_token_file_exists",
                          "details": {"out": str(path)}}))
        return False
    except OSError as error:
        print(json.dumps({"ok": False, "error": "peer_board_token_file_unwritable",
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
    store = _open_store(args)
    if store is None:
        return 1
    try:
        raw = store.mint_token(
            args.trial, node_id=args.node, slot_id=args.slot,
            generation=args.generation, scopes=args.scopes.split(","),
            ttl_seconds=args.ttl_seconds)
    except ValueError as error:
        print(json.dumps({"ok": False, "error": "peer_board_token_invalid",
                          "details": {"reason": str(error)[:200]}}))
        return 1
    finally:
        store.close()
    if not _write_token_file(args.out, raw):
        return 1
    print(json.dumps({"ok": True, "trialId": args.trial, "out": str(args.out),
                      "scopes": args.scopes, "ttlSeconds": args.ttl_seconds}))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    serve = sub.add_parser("serve", help="run the Remote Board HTTP service")
    serve.add_argument("--db", default="remote-board.sqlite3",
                       help="SQLite database path (default: ./remote-board.sqlite3)")
    serve.add_argument("--postgres-dsn", default=None,
                       help="Postgres DSN; when set the service uses the Postgres dialect")
    serve.add_argument("--postgres-connect", default=None,
                       help="module:callable returning an autocommit DB-API connection "
                            "for the DSN (env %s); required with --postgres-dsn"
                            % ENV_PG_CONNECT)
    serve.add_argument("--bind", default="127.0.0.1")
    serve.add_argument("--port", type=int, default=8080)
    serve.add_argument("--body-max-bytes", type=int, default=65_536)
    serve.add_argument("--title-max-bytes", type=int, default=1_024)

    mint = sub.add_parser("mint-token",
                          help="provision a short-lived Bearer token into a 0600 file")
    mint.add_argument("--db", default="remote-board.sqlite3")
    mint.add_argument("--postgres-dsn", default=None,
                      help="Postgres DSN; mint against the Postgres store instead")
    mint.add_argument("--postgres-connect", default=None,
                      help="module:callable returning an autocommit DB-API connection "
                           "for the DSN (env %s); required with --postgres-dsn"
                           % ENV_PG_CONNECT)
    mint.add_argument("--trial", required=True)
    mint.add_argument("--node", required=True)
    mint.add_argument("--slot", required=True)
    mint.add_argument("--generation", type=int, required=True)
    mint.add_argument("--scopes", default="worker",
                      help="comma-separated subset of worker,observer,service")
    mint.add_argument("--ttl-seconds", type=int, default=DEFAULT_TOKEN_TTL_SECONDS)
    mint.add_argument("--out", required=True,
                      help="file that receives the raw token exactly once (mode 0600)")

    args = parser.parse_args(argv)
    if args.command == "serve":
        return _serve(args)
    return _mint_token(args)


if __name__ == "__main__":
    sys.exit(main())

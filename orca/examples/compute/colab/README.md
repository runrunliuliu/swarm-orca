# colab compute provider (template)

External compute provider for `orca compute` / `compute_*` MCP tools, backed by a
pinned [`vzxxbacq/orca-colab`](https://github.com/vzxxbacq/orca-colab) checkout.
This directory is a **template**: the main repository never vendors `orca-colab`
source. Install by copying this directory to the provider root and adding the
upstream checkout:

```text
~/.orca/compute/providers/colab/
├── provider.json     # from this directory
├── adapter.mjs       # from this directory
└── upstream/         # pinned orca-colab checkout (bin/, package.json, ...)
```

Google OAuth is **direct-only** (no third-party relay, per
`swarm/docs/design/compute-platform.md` §0/§4): set `ORCA_COLAB_CLIENT_ID` +
`ORCA_COLAB_CLIENT_SECRET`, or save `clientConfig` in
`~/.orca-colab/google-oauth.json`, and enable `colaboratory.googleapis.com`
in that GCP project. The upstream token-relay fallback must be absent — the
adapter fails closed rather than routing tokens through a third party.

**Upstream pin policy.** `upstream/` must be a checkout of
`vzxxbacq/orca-colab` pinned to the audited commit
`3541fa107396a44d0a4252cdab0d6e322aeb3626` **with the third-party
token-relay removed** (the audited delta described in the design doc §0) —
never a branch, tag, or `npx`-resolved tarball you have not reviewed. The
pinned revision is the only code that touches Google credentials and the
Colab runtime. Verify before use:

```sh
git -C upstream rev-parse HEAD        # must equal the pinned SHA
git -C upstream status --porcelain    # only the audited relay-removal diff
rg -n 'TOKEN_RELAY|DESKTOP_CLIENT_ID' upstream/bin   # no matches: relay gone
```

`orca-colab auth status --json` / `credits --json` then work with direct
Google OAuth (`clientConfig` or the env vars above); no relay endpoint is
contacted. Re-audit (`git -C upstream log -1`, diff against the previous
pin) before bumping the pin.

`adapter.mjs` speaks the oneshot transport: `<action> --json` on argv, one JSON
params object on stdin, one `{ok,data}|{ok,error}` envelope on stdout.
`ORCA_COLAB_ADAPTER_UPSTREAM` overrides the upstream CLI path (tests only).

# Devin Code Plan quota refresh without manual `/usage` — research note

Issue #294 requires attributed Devin PTY quota observations to reach rescue
priority. This note records whether the Devin CLI offers any supported way to
refresh quota/usage data without a human typing `/usage` in the TUI, so the
passive-observation path does not have to be kept longer than necessary.

Sources are public only: the installed CLI's own `--help` output and the
bundled documentation shipped at
`share/devin/docs/` of the devin-cli package (reference/commands.mdx,
reference/otel.mdx, troubleshooting.mdx, models.mdx, cloud.mdx).

## Findings

- `/usage` and `/session-stats` (`/stats`) are interactive slash commands. The
  command reference lists them under "Utilities" with no non-interactive
  equivalent, and `-p/--print` non-interactive mode accepts a prompt, not
  slash commands.
- No `devin` subcommand exposes quota or billing state. The full command
  list is: `auth`, `mcp`, `models`, `doctor`, `rules`, `skills`, `plugins`,
  `cloud`, `desktop`, `list`, `rm`, `ssh`, `forward`, `update`, `version`,
  `completion`, `migrate`, `sandbox`, `setup`, `uninstall`, `acp`, `daemon`.
  `models list` enumerates model families, not account quota;
  `auth status`/`login-status` report authentication, not usage.
- OTEL export (`reference/otel.mdx`) emits `devin.token.usage` counters —
  input/output/cacheRead/cacheCreation tokens per model — plus session and
  tool-activity metrics. The docs state these "describe observed agent
  activity, not a billing statement". They carry no credit/ACU amounts, no
  Daily/Weekly window percentages, and no reset timestamps, so they cannot
  feed the window-based rescue logic.
- `troubleshooting.mdx` points quota questions at "your organization's usage
  dashboard" — a web surface, not a CLI or local API exposed to Orca.

## Conclusion

As of devin-cli 3000.16.16 there is no supported non-interactive quota
refresh. The only in-band sources of Daily/Weekly window data are the
interactive `/usage` panel and the startup banner rendered inside the PTY,
which is why #294 keeps passive PTY observation — now gated on verified
ptyId → paneKey → hook-status evidence — as the mechanism, with unlabelled
summaries restricted to scoring and never satisfying labelled-window rescue
requirements. Revisit if a future CLI adds a usage subcommand or a billing
API; OTEL token counters are a possible supplementary signal but do not
replace window observations.

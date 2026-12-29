"""Upstream account pool: cross-machine RPM/TPM admission + 429 cooldown/sibling switch.

The pool is configuration plus policy; the *counters* are not here. `admit` delegates to
`ProxyStore.admit`, whose `BEGIN IMMEDIATE` transaction makes the window check and the
sample insertion atomic across every proxy replica sharing the store. When an upstream
answers 429, the Proxy calls `cool_down`: one replica's observation immediately stops the
other replicas from hammering the same account ("no thundering herd / no 惊群穿透"), and the
next admission falls through to the same-tier sibling.

Accounts carry the real credentials; the pool exposes `secrets()` so error bodies can be
redacted before they ever reach a Worker. `provider` is one of `metering.PROVIDERS`.
"""

from .metering import PROVIDERS

# A default per-account concurrency bound so concurrent *probes* are limited even when a
# deployment omits `maxConcurrent`: many threads cannot all dial a freshly selected account
# before the first 429 cools it. Configurable per account.
DEFAULT_MAX_CONCURRENT = 8


def _normalize(account):
    missing = [key for key in ("accountId", "provider", "baseUrl", "apiKey")
               if not account.get(key)]
    if missing:
        raise ValueError("account missing %s" % ",".join(missing))
    if account["provider"] not in PROVIDERS:
        raise ValueError("account provider unsupported: %s" % account["provider"])
    base_url = str(account["baseUrl"]).rstrip("/")
    if not base_url.startswith(("https://", "http://")):
        raise ValueError("account baseUrl must be http(s)")
    max_concurrent = account.get("maxConcurrent")
    return {
        "accountId": str(account["accountId"]),
        "provider": account["provider"],
        "tier": int(account.get("tier", 0)),
        "baseUrl": base_url,
        "apiKey": str(account["apiKey"]),
        "rpmLimit": account.get("rpmLimit"),
        "tpmLimit": account.get("tpmLimit"),
        "maxConcurrent": DEFAULT_MAX_CONCURRENT if max_concurrent is None
        else int(max_concurrent),
    }


class UpstreamPool:
    """A fixed set of upstream accounts; the only hosts the Proxy will ever dial."""

    def __init__(self, accounts, store, *, cooldown_ms=30_000,
                 rpm_window_ms=60_000, tpm_window_ms=60_000):
        self.store = store
        self.cooldown_ms = int(cooldown_ms)
        self.rpm_window_ms = int(rpm_window_ms)
        self.tpm_window_ms = int(tpm_window_ms)
        self._accounts = [_normalize(account) for account in accounts]
        self._by_id = {account["accountId"]: account for account in self._accounts}

    def providers(self):
        return sorted({account["provider"] for account in self._accounts})

    def secrets(self):
        return {account["apiKey"] for account in self._accounts}

    def candidates(self, provider, *, tier=None):
        return [{"accountId": account["accountId"], "tier": account["tier"],
                 "rpmLimit": account["rpmLimit"], "tpmLimit": account["tpmLimit"],
                 "maxConcurrent": account["maxConcurrent"]}
                for account in self._accounts
                if account["provider"] == provider
                and (tier is None or account["tier"] == tier)]

    def admit(self, provider, *, tokens, now_ms, trial_id=None, tier=None):
        """Reserve one account for `provider`, or return the store's budget/None sentinel."""
        chosen = self.store.admit(
            self.candidates(provider, tier=tier), tokens=tokens, now_ms=now_ms,
            rpm_window_ms=self.rpm_window_ms, tpm_window_ms=self.tpm_window_ms,
            trial_id=trial_id)
        if chosen is None or chosen.get("budgetExhausted"):
            return chosen
        merged = dict(self._by_id[chosen["accountId"]])
        merged["sampleId"] = chosen["sampleId"]
        merged["inflightId"] = chosen["inflightId"]
        return merged

    def cool_down(self, account, now_ms):
        self.store.mark_cooldown(account["accountId"],
                                 int(now_ms) + self.cooldown_ms)

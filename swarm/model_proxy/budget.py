"""Global trial budget breaker: 70/90 snapshot warnings, 100% hard lockout.

The used total is the metered `SUM(total_tokens)` in the shared store, so every replica
sees the same figure and `record_usage` flips the warning booleans exactly once per
crossing inside its own transaction. `blocks` is what the Proxy consults *before* dialing an
upstream — at or above 100% every new request is refused `402 budget_exhausted` and nothing
is forwarded. `after_usage` fires the Control Plane notification once, when this call is the
one that crossed 100% (the store reports `"exhausted"` in `newlyWarned`).
"""


class BudgetGuard:
    def __init__(self, store, *, on_exhausted=None):
        self.store = store
        self.on_exhausted = on_exhausted
        self.notifications = 0

    def ensure(self, trial_id, limit_tokens):
        self.store.ensure_budget(trial_id, limit_tokens)

    def state(self, trial_id):
        return self.store.budget_state(trial_id)

    def blocks(self, trial_id):
        """True when a hard limit exists and cumulative usage has reached it."""
        state = self.store.budget_state(trial_id)
        return state["limitTokens"] is not None and bool(state["exhausted"])

    def after_usage(self, trial_id, result):
        """Invoke the exhaustion callback exactly once, on the crossing call."""
        newly = result.get("newlyWarned") or []
        if "exhausted" in newly and self.on_exhausted is not None:
            self.notifications += 1
            self.on_exhausted(trial_id, result.get("budget") or self.state(trial_id))
            return True
        return False

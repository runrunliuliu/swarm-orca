"""Bounded, deterministic round-robin queue.

Fairness here is a stated rule, not an emergent property of `deque.popleft()`: every `pop` starts
at the member after the one just served, so one member's backlog cannot starve another's single
submission. Both bounds are enforced at `push` time:

* per member: queued + running must stay below `maxOutstandingPerMember`;
* per queue: queued depth must stay below `maxQueueDepth`.

The queue is process state, not evidence. The evaluator persists each submission's state and
re-enqueues unfinished admissions on recovery, so a restart loses ordering but never a candidate.
"""

from collections import deque

from .errors import refuse


class FairQueue:
    def __init__(self, *, max_queue_depth, max_outstanding_per_member):
        self.max_queue_depth = max_queue_depth
        self.max_outstanding_per_member = max_outstanding_per_member
        self._queued = {}
        self._running = {}
        self._members = []
        self._cursor = 0

    def _member(self, member):
        if member not in self._queued:
            self._queued[member] = deque()
            self._running[member] = set()
            self._members.append(member)
        return self._queued[member]

    def outstanding(self, member):
        return len(self._queued.get(member, ())) + len(self._running.get(member, ()))

    def depth(self):
        return sum(len(queue) for queue in self._queued.values())

    def check(self, member):
        """The bounds `push` enforces; callers check before doing expensive immutable storage."""
        if self.outstanding(member) >= self.max_outstanding_per_member:
            refuse("evaluator_member_limit", member=member,
                   limit=self.max_outstanding_per_member,
                   outstanding=self.outstanding(member))
        if self.depth() >= self.max_queue_depth:
            refuse("evaluator_queue_full", limit=self.max_queue_depth, depth=self.depth())

    def push(self, member, token):
        self.check(member)
        queue = self._member(member)
        if any(token in values for values in self._queued.values()):
            refuse("evaluator_queue_duplicate", token=token)
        if any(token in values for values in self._running.values()):
            refuse("evaluator_queue_duplicate", token=token)
        queue.append(token)

    def pop(self):
        """Next queued token, round-robin across members; `None` when nothing is queued."""
        if not self._members:
            return None
        start = self._cursor % len(self._members)
        for offset in range(len(self._members)):
            index = (start + offset) % len(self._members)
            member = self._members[index]
            if not self._queued[member]:
                continue
            token = self._queued[member].popleft()
            self._running[member].add(token)
            self._cursor = (index + 1) % len(self._members)
            return token
        return None

    def complete(self, member, token):
        running = self._running.get(member, set())
        running.discard(token)

    def discard(self, member, token):
        """Remove a token that was pushed but could not be admitted (store failure)."""
        for queue in self._queued.values():
            if token in queue:
                queue.remove(token)
        self.complete(member, token)

    def snapshot(self):
        return {"depth": self.depth(), "members": {
            member: {"queued": len(self._queued[member]),
                     "running": len(self._running[member])}
            for member in self._members}}

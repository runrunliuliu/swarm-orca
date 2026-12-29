"""Scheduler emergency/triage channel: emergency authorizations, permits, requests and outcomes."""
import fcntl
import os
import uuid
from pathlib import Path
import auto_evolve_capacity as occupancy
import auto_evolve_emergency as emergency
import auto_evolve_lifecycle as lifecycle
import auto_evolve_plan as planner
import auto_evolve_recovery as recovery
import auto_evolve_scheduler_fault as scheduler_fault
from auto_evolve_scheduler_common import (
    DEFAULT_MAX_SNAPSHOT_AGE_MS,
    SchedulerError,
    _at,
    _emergency_issue_ok,
    _integer,
    _json,
    _load,
    _text,
    _window_reasons,
    build_launch_request,
    normalize_launch_outcome,
    require,
)
from auto_evolve_scheduler_store import (
    _attempt_row,
    _emergency_auth_row,
    _emergency_request_row,
    _permit_row,
)

class _EmergencyMethods:
    """SchedulerStore methods for the scheduler emergency/triage channel layer."""

    def _live_emergency_request_locked(self, connection, task_key, at):
        """A pending emergency request that still holds dispatch priority.

        "Live" means pending, unexpired, bound to an issued unexpired permit
        and to an active unexpired emergency authorization. Anything less has
        already lost its priority and must not block ordinary scheduling
        (issue #569: expired requests revoke priority).
        """
        rows = connection.execute(
            "SELECT * FROM emergency_requests WHERE task_key = ? "
            "AND status = 'pending'", (task_key,)).fetchall()
        for row in rows:
            if row['expires_at'] <= at:
                continue
            permit = connection.execute(
                "SELECT 1 FROM triage_permits WHERE permit_id = ? "
                "AND status = 'issued' AND expires_at > ?",
                (row['triage_permit_id'], at)).fetchone()
            grant = connection.execute(
                'SELECT 1 FROM emergency_authorizations '
                "WHERE emergency_auth_id = ? AND status = 'active' "
                'AND deadline_at > ?',
                (row['emergency_auth_id'], at)).fetchone()
            if permit is not None and grant is not None:
                return row
        return None

    def _active_emergency_authorization(self, connection):
        return connection.execute(
            "SELECT * FROM emergency_authorizations WHERE status = 'active' "
            'ORDER BY created_at DESC LIMIT 1').fetchone()

    def _emergency_authorization_expire(self, connection, at):
        connection.execute(
            "UPDATE emergency_authorizations SET status = 'expired', "
            "updated_at = ? WHERE status = 'active' AND deadline_at <= ?",
            (at, at))

    def _expire_triage_permits(self, connection, at):
        connection.execute(
            "UPDATE triage_permits SET status = 'expired', updated_at = ? "
            "WHERE status = 'issued' AND expires_at <= ?", (at, at))

    def _expire_emergency_requests(self, connection, at):
        connection.execute(
            "UPDATE emergency_requests SET status = 'expired', updated_at = ? "
            "WHERE status = 'pending' AND expires_at <= ?", (at, at))

    def emergency_authorize(self, *, actor, reason, allowed_paths, deadline_at,
                            max_dispatches, budget=None, auto_triage=False,
                            rescue_slot=False, at=None):
        """Grant the independent emergency authorization (issue #569).

        Bound to the *current* active normal authorization: its id and
        version are pinned, its deadline caps the grant, and its provider
        identity must resolve to the trusted ``runrunliuliu/swarm-orca``
        repository. ``allowed_paths`` is validated by the L0 guard — a
        whitelist that could reach a sensitive mechanism is refused at grant
        time, not discovered at dispatch time.
        """
        at = _at(at, self.clock)
        actor = _text(actor, 'emergency_actor_required')
        reason = _text(reason, 'emergency_reason_required')
        paths = emergency.validate_allowed_paths(allowed_paths)
        deadline_at = _integer(deadline_at, 'emergency_deadline_required',
                               minimum=0)
        max_dispatches = _integer(max_dispatches,
                                  'emergency_max_dispatches_invalid',
                                  minimum=1,
                                  maximum=emergency.MAX_DISPATCHES_LIMIT)
        require(type(auto_triage) is bool and type(rescue_slot) is bool,
                'emergency_flags_invalid')
        normalized_budget = emergency.validate_budget(budget)
        require(deadline_at > at, 'emergency_deadline_in_past', deadline_at)
        if normalized_budget and normalized_budget.get('maxDispatches') \
                is not None:
            require(normalized_budget['maxDispatches'] <= max_dispatches,
                    'emergency_budget_invalid')
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            require(deadline_at <= auth['deadline_at'],
                    'emergency_deadline_exceeds_authorization')
            require(self._active_emergency_authorization(connection) is None,
                    'emergency_authorization_active')
            github = emergency.trusted_github_repo(
                _load(auth['provider_identity']))
            require(github is not None, 'emergency_repo_not_allowed')
            emergency_auth_id = 'ea-' + uuid.uuid4().hex
            connection.execute(
                '''INSERT INTO emergency_authorizations(
                       emergency_auth_id, version, auth_id, auth_version,
                       github_repo, allowed_paths, auto_triage, rescue_slot,
                       deadline_at, max_dispatches, dispatches_used, budget,
                       cost_ms_used, status, actor, reason, created_at,
                       updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, 'active',
                           ?, ?, ?, ?)''',
                (emergency_auth_id, uuid.uuid4().hex, auth['auth_id'],
                 auth['version'], github, _json(paths), int(auto_triage),
                 int(rescue_slot), deadline_at, max_dispatches,
                 None if normalized_budget is None
                 else _json(normalized_budget),
                 actor, reason, at, at))
            self._event(connection, 'emergency-authorized', at=at,
                        emergencyAuthId=emergency_auth_id,
                        authId=auth['auth_id'], githubRepo=github,
                        maxDispatches=max_dispatches,
                        autoTriage=auto_triage, rescueSlot=rescue_slot,
                        actor=actor, reason=reason)
        return self.emergency_authorization()

    def emergency_authorization(self):
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            row = self._active_emergency_authorization(connection)
            return _emergency_auth_row(row) if row is not None else None

    def emergency_authorizations(self):
        with self._transaction() as connection:
            rows = connection.execute(
                'SELECT * FROM emergency_authorizations ORDER BY rowid'
            ).fetchall()
            return [_emergency_auth_row(row) for row in rows]

    def revoke_emergency_authorization(self, *, actor, reason, at=None):
        """Revoke the active emergency grant and everything bound to it.

        Issued permits are revoked and pending requests cancelled in the same
        transaction — revocation never leaves a dispatchable remnant.
        """
        at = _at(at, self.clock)
        actor = _text(actor, 'emergency_actor_required')
        reason = _text(reason, 'emergency_reason_required')
        with self._transaction(write=True) as connection:
            row = self._active_emergency_authorization(connection)
            if row is None:
                return {'revoked': False,
                        'reason': 'no_active_emergency_authorization'}
            connection.execute(
                "UPDATE emergency_authorizations SET status = 'revoked', "
                'updated_at = ? WHERE emergency_auth_id = ?',
                (at, row['emergency_auth_id']))
            connection.execute(
                "UPDATE triage_permits SET status = 'revoked', "
                'revoked_reason = ?, updated_at = ? '
                "WHERE emergency_auth_id = ? AND status = 'issued'",
                (reason, at, row['emergency_auth_id']))
            connection.execute(
                "UPDATE emergency_requests SET status = 'cancelled', "
                'detail = ?, updated_at = ? '
                "WHERE emergency_auth_id = ? AND status = 'pending'",
                (_json({'revokedReason': reason}), at,
                 row['emergency_auth_id']))
            self._event(connection, 'emergency-authorization-revoked', at=at,
                        emergencyAuthId=row['emergency_auth_id'],
                        actor=actor, reason=reason)
            return {'revoked': True,
                    'emergencyAuthId': row['emergency_auth_id']}

    def issue_triage_permit(self, *, repo, issue, body, baseline_sha,
                            evidence_version, candidate, pass_record,
                            draft_digest, review_store_dir, verifier=None,
                            ttl_ms=emergency.PERMIT_TTL_MS, at=None):
        """Issue one one-shot auto-triage permit (self-healing.md §5.1).

        Requires the separate ``auto_triage`` grant on the active emergency
        authorization *and* the full scheduler_fault evidence chain — the
        trusted detector plus independently replayable structured evidence
        recomputed by ``scheduler_fault_admission`` — plus a persisted
        two-round review PASS re-verified from the ReviewSession store. The
        permit binds repo, issue, body digest, fault fingerprint, baseline,
        permission version and expiry; labels, titles and model output cannot
        mint one, and the ordinary planner never consumes it.
        """
        at = _at(at, self.clock)
        issue = _integer(issue, 'issue_required', minimum=1)
        body = _text(body, 'emergency_body_required')
        baseline_sha = _text(baseline_sha, 'emergency_baseline_required')
        evidence_version = _text(evidence_version,
                                 'emergency_evidence_version_required')
        draft_digest = _text(draft_digest, 'emergency_draft_digest_required')
        require(isinstance(candidate, dict), 'triage_candidate_required')
        require(isinstance(pass_record, dict), 'triage_review_pass_required')
        require(isinstance(review_store_dir, (str, Path)),
                'triage_review_store_required')
        ttl_ms = _integer(ttl_ms, 'emergency_permit_ttl_invalid',
                          minimum=1, maximum=emergency.PERMIT_TTL_MS)
        repo_id = emergency.trusted_repo(repo)
        require(repo_id is not None, 'emergency_repo_not_allowed', repo)
        admission = scheduler_fault.scheduler_fault_admission(
            candidate, verifier=verifier, evidence_version=evidence_version)
        require(admission.get('admitted') is True,
                'triage_admission_refused', admission.get('reasons'))
        fingerprint = admission.get('fingerprint')
        require(fingerprint, 'triage_fingerprint_missing')
        require(emergency.reproduction_baseline(candidate) == baseline_sha,
                'triage_baseline_mismatch',
                {'candidate': emergency.reproduction_baseline(candidate),
                 'permit': baseline_sha})
        review_reasons = scheduler_fault.verify_review_pass(
            review_store_dir, pass_record, draft_digest=draft_digest,
            evidence_version=evidence_version, baseline_sha=baseline_sha)
        require(not review_reasons, 'triage_review_invalid', review_reasons)
        digest = emergency.body_digest(body)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            ea_row = self._active_emergency_authorization(connection)
            require(ea_row is not None, 'emergency_authorization_missing')
            require(bool(ea_row['auto_triage']), 'auto_triage_not_authorized')
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            require(ea_row['auth_id'] == auth['auth_id']
                    and (ea_row['auth_version'] or None)
                    == (auth['version'] or None),
                    'emergency_auth_binding_stale')
            require(ea_row['github_repo'] == repo_id, 'triage_repo_mismatch')
            require(at < ea_row['deadline_at'],
                    'emergency_authorization_expired')
            duplicate = connection.execute(
                'SELECT permit_id FROM triage_permits WHERE repo = ? '
                'AND issue = ? AND fault_fingerprint = ? '
                "AND status = 'issued'",
                (repo_id, issue, fingerprint)).fetchone()
            require(duplicate is None, 'triage_permit_exists',
                    duplicate['permit_id'] if duplicate else None)
            expires_at = min(at + ttl_ms, ea_row['deadline_at'],
                             auth['deadline_at'])
            permission_version = emergency.permit_permission_version(
                ea_row['emergency_auth_id'], ea_row['version'],
                auth['version'])
            review_fingerprint = pass_record.get('reviewFingerprint')
            review_digest = pass_record.get('draftDigest') \
                or pass_record.get('reviewDigest')
            permit_id = 'tp-' + uuid.uuid4().hex
            connection.execute(
                '''INSERT INTO triage_permits(
                       permit_id, emergency_auth_id, repo, issue, body_digest,
                       fault_fingerprint, baseline_sha, permission_version,
                       review_fingerprint, review_digest, evidence_version,
                       issued_at, expires_at, status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued',
                           ?, ?)''',
                (permit_id, ea_row['emergency_auth_id'], repo_id, issue,
                 digest, fingerprint, baseline_sha, permission_version,
                 review_fingerprint if isinstance(review_fingerprint, str)
                 else None,
                 review_digest if isinstance(review_digest, str) else None,
                 evidence_version, at, expires_at, at, at))
            self._event(connection, 'triage-permit-issued', at=at,
                        permitId=permit_id, repo=repo_id, issue=issue,
                        faultFingerprint=fingerprint,
                        emergencyAuthId=ea_row['emergency_auth_id'])
            return _permit_row(connection.execute(
                'SELECT * FROM triage_permits WHERE permit_id = ?',
                (permit_id,)).fetchone())

    def triage_permits(self, *, repo=None, issue=None, status=None):
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_triage_permits(connection, at)
            sql = 'SELECT * FROM triage_permits'
            clauses, params = [], []
            if repo is not None:
                clauses.append('repo = ?')
                params.append(emergency.trusted_repo(repo) or repo)
            if issue is not None:
                clauses.append('issue = ?')
                params.append(_integer(issue, 'issue_required', minimum=1))
            if status is not None:
                clauses.append('status = ?')
                params.append(_text(status, 'triage_status_required'))
            if clauses:
                sql += ' WHERE ' + ' AND '.join(clauses)
            sql += ' ORDER BY rowid'
            return [_permit_row(row) for row in connection.execute(
                sql, params).fetchall()]

    def revoke_triage_permits(self, *, repo=None, issue=None, reason, at=None):
        """Revoke issued permits — manual rejection, edits, closure or an
        already-dispatched development all invalidate the one-shot grant."""
        at = _at(at, self.clock)
        reason = _text(reason, 'triage_revoke_reason_required')
        repo_id = None
        if repo is not None:
            repo_id = emergency.trusted_repo(repo)
            require(repo_id is not None, 'emergency_repo_not_allowed', repo)
        issue = None if issue is None else _integer(
            issue, 'issue_required', minimum=1)
        with self._transaction(write=True) as connection:
            sql = ("UPDATE triage_permits SET status = 'revoked', "
                   'revoked_reason = ?, updated_at = ? '
                   "WHERE status = 'issued'")
            params = [reason, at]
            if repo_id is not None:
                sql += ' AND repo = ?'
                params.append(repo_id)
            if issue is not None:
                sql += ' AND issue = ?'
                params.append(issue)
            cursor = connection.execute(sql, params)
            self._event(connection, 'triage-permits-revoked', at=at,
                        repo=repo_id, issue=issue, reason=reason,
                        count=cursor.rowcount)
            return {'revoked': cursor.rowcount}

    def record_emergency_request(self, *, event_key, domain, issue, issue_kind,
                                 fault_fingerprint, triage_permit_id, severity=0,
                                 declared_paths,
                                 ttl_ms=emergency.REQUEST_TTL_MS, detail=None,
                                 at=None):
        """Persist one emergency request bound to a live triage permit.

        One request per watchdog event (``event_key`` UNIQUE). The same fault
        fingerprint may never auto-dispatch twice: once a request for it was
        dispatched or escalated to manual, no further request is accepted —
        the channel cannot derive a next-layer rescue. The request only
        *points at* a scheduler-fault issue and can never reopen a blocked
        business issue.
        """
        at = _at(at, self.clock)
        event_key = _text(event_key, 'emergency_event_key_required')
        domain = _text(domain, 'emergency_domain_required')
        issue = _integer(issue, 'issue_required', minimum=1)
        require(issue_kind == emergency.ISSUE_KIND,
                'emergency_issue_kind_invalid', issue_kind)
        fingerprint = _text(fault_fingerprint,
                            'emergency_fingerprint_required')
        permit_id = _text(triage_permit_id, 'triage_permit_required')
        severity = _integer(severity, 'emergency_severity_invalid',
                            minimum=0, maximum=emergency.MAX_SEVERITY)
        require(isinstance(declared_paths, (list, tuple))
                and declared_paths, 'emergency_paths_required')
        paths = [emergency.normalize_repo_path(path)
                 for path in declared_paths]
        ttl_ms = _integer(ttl_ms, 'emergency_request_ttl_invalid',
                          minimum=1, maximum=emergency.REQUEST_TTL_MS)
        request_id = 'er-' + uuid.uuid4().hex
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            self._expire_emergency_requests(connection, at)
            permit = connection.execute(
                'SELECT * FROM triage_permits WHERE permit_id = ?',
                (permit_id,)).fetchone()
            require(permit is not None, 'triage_permit_missing', permit_id)
            require(permit['status'] == 'issued' and permit['expires_at'] > at,
                    'triage_permit_not_issued', permit['status'])
            require(permit['issue'] == issue
                    and permit['fault_fingerprint'] == fingerprint,
                    'triage_permit_mismatch')
            ea_row = connection.execute(
                'SELECT * FROM emergency_authorizations '
                'WHERE emergency_auth_id = ?',
                (permit['emergency_auth_id'],)).fetchone()
            require(ea_row is not None and ea_row['status'] == 'active'
                    and ea_row['deadline_at'] > at,
                    'emergency_authorization_missing')
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            require(ea_row['auth_id'] == auth['auth_id']
                    and (ea_row['auth_version'] or None)
                    == (auth['version'] or None),
                    'emergency_auth_binding_stale')
            require(permit['repo'] == ea_row['github_repo'],
                    'triage_repo_mismatch')
            existing = connection.execute(
                'SELECT request_id FROM emergency_requests '
                'WHERE event_key = ?', (event_key,)).fetchone()
            require(existing is None, 'emergency_event_exists',
                    existing['request_id'] if existing else None)
            prior = connection.execute(
                "SELECT request_id FROM emergency_requests "
                "WHERE fault_fingerprint = ? "
                "AND status IN ('dispatched', 'manual')",
                (fingerprint,)).fetchone()
            require(prior is None, 'emergency_recursion_refused',
                    prior['request_id'] if prior else None)
            pending = connection.execute(
                "SELECT request_id FROM emergency_requests "
                "WHERE fault_fingerprint = ? AND status = 'pending'",
                (fingerprint,)).fetchone()
            require(pending is None, 'emergency_duplicate',
                    pending['request_id'] if pending else None)
            task_key = lifecycle.task_key(
                auth['repo'], _load(auth['provider_identity']), issue)
            expires_at = min(at + ttl_ms, permit['expires_at'],
                             ea_row['deadline_at'], auth['deadline_at'])
            connection.execute(
                '''INSERT INTO emergency_requests(
                       request_id, event_key, domain, repo, issue, task_key,
                       fault_fingerprint, triage_permit_id,
                       emergency_auth_id, issue_kind, severity, status,
                       requested_at, expires_at, declared_paths, detail,
                       created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending',
                           ?, ?, ?, ?, ?, ?)''',
                (request_id, event_key, domain, permit['repo'], issue,
                 task_key, fingerprint, permit_id,
                 ea_row['emergency_auth_id'], emergency.ISSUE_KIND, severity,
                 at, expires_at, _json(paths),
                 None if detail is None else _json(detail), at, at))
            self._event(connection, 'emergency-request-recorded', at=at,
                        requestId=request_id, eventKey=event_key,
                        repo=permit['repo'], issue=issue,
                        faultFingerprint=fingerprint,
                        triagePermitId=permit_id, severity=severity)
            return _emergency_request_row(connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone())

    def emergency_requests(self, *, status=None):
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_emergency_requests(connection, at)
            sql = 'SELECT * FROM emergency_requests'
            params = []
            if status is not None:
                sql += ' WHERE status = ?'
                params.append(_text(status, 'emergency_status_required'))
            sql += ' ORDER BY requested_at, request_id'
            return [_emergency_request_row(row) for row in connection.execute(
                sql, params).fetchall()]

    def emergency_request(self, request_id):
        request_id = _text(request_id, 'emergency_request_required')
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_emergency_requests(connection, at)
            row = connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone()
            return _emergency_request_row(row) if row is not None else None

    def pending_emergency_request(self, *, at=None):
        """The next dispatchable emergency request, or ``None``.

        Write transaction so lapsed requests, permits and grants expire
        before selection; the independent executor picks by severity then
        waiting time without waiting for an ordinary tick (issue #569).
        """
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            self._expire_emergency_requests(connection, at)
            rows = [_emergency_request_row(row) for row in connection.execute(
                "SELECT * FROM emergency_requests WHERE status = 'pending' "
                'ORDER BY requested_at, request_id').fetchall()]
            return emergency.next_request(rows, at=at)

    def record_emergency_outcome(self, request_id, *, outcome, cost_ms=None,
                                 reason=None, at=None):
        """Close out an emergency request; failures escalate to manual.

        ``failed`` / ``timeout`` / ``overspend`` / ``unrecovered`` move a
        dispatched request to ``manual`` — the channel never derives a
        next-layer rescue. ``recovered`` resolves it, but is downgraded to
        manual when the recorded cost would exceed the grant's
        ``maxTotalCostMs`` budget. ``cancelled`` only applies while pending.
        """
        at = _at(at, self.clock)
        request_id = _text(request_id, 'emergency_request_required')
        require(outcome in emergency.EMERGENCY_OUTCOMES,
                'emergency_outcome_invalid', outcome)
        if cost_ms is not None:
            cost_ms = _integer(cost_ms, 'emergency_cost_invalid', minimum=0)
        with self._transaction(write=True) as connection:
            row = connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone()
            require(row is not None, 'emergency_request_missing', request_id)
            status = row['status']
            if status == 'pending' and outcome == 'cancelled':
                new_status = 'cancelled'
            elif status == 'dispatched':
                new_status = ('resolved' if outcome == 'recovered'
                              else 'manual')
            else:
                raise SchedulerError('emergency_outcome_invalid',
                                     {'status': status, 'outcome': outcome})
            ea_row = connection.execute(
                'SELECT * FROM emergency_authorizations '
                'WHERE emergency_auth_id = ?',
                (row['emergency_auth_id'],)).fetchone()
            budget = _load(ea_row['budget']) if ea_row is not None else None
            spent = (ea_row['cost_ms_used'] if ea_row is not None else 0) \
                + (cost_ms or 0)
            limit = (budget or {}).get('maxTotalCostMs')
            if outcome == 'overspend' or (new_status == 'resolved'
                                          and type(limit) is int
                                          and spent > limit):
                new_status = 'manual'
                reason = reason or 'budget_exceeded'
            per_dispatch = (budget or {}).get('maxCostMsPerDispatch')
            if (status == 'dispatched' and type(per_dispatch) is int
                    and cost_ms is not None and cost_ms > per_dispatch):
                # A single dispatch that overspends its own cap is an
                # overspend outcome: escalate to manual even when the
                # recovery itself is reported as successful.
                new_status = 'manual'
                reason = reason or 'dispatch_cost_exceeded'
            detail = _load(row['detail'])
            detail = {**(detail if isinstance(detail, dict) else {}),
                      'outcome': outcome, 'reason': reason}
            connection.execute(
                'UPDATE emergency_requests SET status = ?, cost_ms = ?, '
                'detail = ?, updated_at = ? WHERE request_id = ?',
                (new_status,
                 cost_ms if cost_ms is not None else row['cost_ms'],
                 _json(detail), at, request_id))
            if ea_row is not None and cost_ms:
                connection.execute(
                    'UPDATE emergency_authorizations SET cost_ms_used = '
                    'cost_ms_used + ?, updated_at = ? '
                    'WHERE emergency_auth_id = ?',
                    (cost_ms, at, ea_row['emergency_auth_id']))
            self._event(connection, 'emergency-outcome', at=at,
                        requestId=request_id, outcome=outcome,
                        status=new_status, costMs=cost_ms, reason=reason)
            return {'requestId': request_id, 'status': new_status,
                    'outcome': outcome}

    def _emergency_dispatch_refusal(self, *, request_id, issue,
                                    issue_evidence, at):
        """Durably refuse a request whose permit/issue/path checks already fail.

        Runs in its own committed transaction *before* ``reserve_emergency``'s
        dispatch transaction: a refusal raised inside that transaction would
        roll back with the error and leave the request pending forever. Only
        the determinate refusals are marked here — a dead permit, changed
        issue evidence, or an L0 path-guard failure. Everything else returns
        ``None`` and the dispatch transaction re-validates and raises its own
        error, which correctly leaves the request pending.
        """
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            self._expire_emergency_requests(connection, at)
            er = connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone()
            if er is None or er['status'] != 'pending' \
                    or er['expires_at'] <= at:
                return None
            ea_row = connection.execute(
                'SELECT * FROM emergency_authorizations '
                'WHERE emergency_auth_id = ?',
                (er['emergency_auth_id'],)).fetchone()
            if ea_row is None or ea_row['status'] != 'active' \
                    or ea_row['deadline_at'] <= at:
                return None
            auth = self._active_authorization(connection)
            if auth is None or ea_row['auth_id'] != auth['auth_id'] \
                    or (ea_row['auth_version'] or None) \
                    != (auth['version'] or None):
                return None
            permit = connection.execute(
                'SELECT * FROM triage_permits WHERE permit_id = ?',
                (er['triage_permit_id'],)).fetchone()

            def refuse(status, reason, *, revoke_permit=False):
                if revoke_permit and permit is not None:
                    connection.execute(
                        "UPDATE triage_permits SET status = 'revoked', "
                        'revoked_reason = ?, updated_at = ? '
                        'WHERE permit_id = ?',
                        (reason, at, permit['permit_id']))
                connection.execute(
                    'UPDATE emergency_requests SET status = ?, detail = ?, '
                    'updated_at = ? WHERE request_id = ?',
                    (status, _json({'refusedReason': reason}), at,
                     er['request_id']))
                self._event(connection, 'emergency-refused', at=at,
                            requestId=er['request_id'], reason=reason)

            if permit is None or permit['status'] != 'issued' \
                    or permit['expires_at'] <= at:
                refuse('refused', 'triage_permit_not_issued')
                return SchedulerError(
                    'triage_permit_not_issued',
                    permit['status'] if permit else None)
            if not (permit['emergency_auth_id']
                    == ea_row['emergency_auth_id']
                    and permit['repo'] == er['repo']
                    and permit['issue'] == issue
                    and permit['fault_fingerprint']
                    == er['fault_fingerprint']
                    and permit['permission_version']
                    == emergency.permit_permission_version(
                        ea_row['emergency_auth_id'], ea_row['version'],
                        auth['version'])):
                # A binding mismatch is not a refusal: the dispatch
                # transaction reports the precise mismatch error.
                return None
            if not _emergency_issue_ok(issue_evidence, permit, issue):
                refuse('refused', 'emergency_issue_state_invalid',
                       revoke_permit=True)
                return SchedulerError('emergency_issue_state_invalid')
            guard = emergency.guard_paths(
                _load(er['declared_paths']) or [],
                _load(ea_row['allowed_paths']))
            if not guard['ok']:
                sensitive = any(item.get('reason') == 'sensitive_path'
                                for item in guard['refused'])
                status = 'manual' if sensitive else 'refused'
                reason = ('emergency_sensitive_path' if sensitive
                          else 'emergency_path_refused')
                connection.execute(
                    'UPDATE emergency_requests SET status = ?, detail = ?, '
                    'updated_at = ? WHERE request_id = ?',
                    (status, _json({'pathGuard': guard}), at,
                     er['request_id']))
                self._event(connection, 'emergency-refused', at=at,
                            requestId=er['request_id'], reason=reason)
                return SchedulerError(reason, guard['refused'])
            return None

    def reserve_emergency(self, *, request_id, attempt_id, request, issue,
                          task_key, pool_id, runtime_id, issue_evidence,
                          retry_authorized=False, at=None, limits=None,
                          pool_snapshot=None,
                          max_age=DEFAULT_MAX_SNAPSHOT_AGE_MS):
        """Atomically dispatch one emergency request (issue #569).

        Shares ``reserve``'s transaction, unique claim, slot, generation and
        retry rules, but authorizes through the emergency grant: the normal
        authorization must still be active and match the version the grant
        bound. Before occupancy is claimed, the one-shot permit is consumed,
        the live issue evidence is re-verified, the L0 path guard runs on
        the declared fix scope, and every persisted breaker stop is honored —
        the first version has no global fuse exemption. A ``rescue_slot``
        grant may exceed only the pool concurrency limit, never the host
        total, and only inside the pool that already holds occupancy, so
        ``_parallel_constraint`` attribution is unchanged.
        """
        attempt_id = _text(attempt_id, 'attempt_id_required')
        request_id = _text(request_id, 'emergency_request_required')
        require(isinstance(request, dict), 'launch_request_required')
        require(type(retry_authorized) is bool, 'retry_authorization_invalid')
        issue = _integer(issue, 'issue_required', minimum=1)
        task_key = _text(task_key, 'task_key_required')
        require(lifecycle.TASK_KEY.fullmatch(task_key), 'invalid_task_key',
                task_key)
        pool_id = _text(pool_id, 'pool_id_required')
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        require(isinstance(issue_evidence, dict),
                'emergency_issue_evidence_required')
        # Emergency dispatch is single-mode only in this version.
        require(request.get('mentor') is None
                and request.get('launchMode') != 'mentored',
                'emergency_single_only')
        at = _at(at, self.clock)
        layer_state = recovery.layer_stop_state(
            self.state_dir, 'emergency_dispatch')
        if layer_state.get('stopped'):
            raise SchedulerError('layer_stopped', layer_state)
        refusal = self._emergency_dispatch_refusal(
            request_id=request_id, issue=issue, issue_evidence=issue_evidence,
            at=at)
        if refusal is not None:
            raise refusal
        repo = _text(request.get('repo'), 'launch_repo_required')
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            self._emergency_authorization_expire(connection, at)
            self._expire_triage_permits(connection, at)
            self._expire_emergency_requests(connection, at)
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            if at >= auth['deadline_at']:
                raise SchedulerError('authorization_expired',
                                     auth['deadline_at'])
            if auth['starts_used'] >= auth['max_starts']:
                raise SchedulerError('start_limit_reached',
                                     auth['starts_used'])
            require(auth['repo'] == repo, 'repo_not_authorized', repo)
            require(auth['runtime_id'] == runtime_id,
                    'runtime_identity_mismatch')
            require(request.get('authId', auth['auth_id']) == auth['auth_id']
                    and request.get('runtimeId') == auth['runtime_id']
                    and request.get('attemptId') == attempt_id
                    and request.get('poolId') == pool_id,
                    'request_identity_mismatch')
            require(not connection.execute(
                'SELECT 1 FROM attempts WHERE attempt_id = ?',
                (attempt_id,)).fetchone(), 'attempt_id_reused')
            authorized_identity = _load(auth['provider_identity'])
            require(request.get('providerIdentity') == authorized_identity,
                    'provider_identity_mismatch')
            require(request.get('issue', issue) == issue,
                    'issue_identity_mismatch')
            expected_task_key = lifecycle.task_key(
                auth['repo'], authorized_identity, issue)
            require(task_key == expected_task_key,
                    'task_key_identity_mismatch',
                    {'expected': expected_task_key, 'observed': task_key})
            er = connection.execute(
                'SELECT * FROM emergency_requests WHERE request_id = ?',
                (request_id,)).fetchone()
            require(er is not None, 'emergency_request_missing', request_id)
            ea_row = connection.execute(
                'SELECT * FROM emergency_authorizations '
                'WHERE emergency_auth_id = ?',
                (er['emergency_auth_id'],)).fetchone()
            require(ea_row is not None and ea_row['status'] == 'active'
                    and at < ea_row['deadline_at'],
                    'emergency_authorization_missing')
            require(ea_row['auth_id'] == auth['auth_id']
                    and (ea_row['auth_version'] or None)
                    == (auth['version'] or None),
                    'emergency_auth_binding_stale')
            require(er['status'] == 'pending',
                    'emergency_request_not_pending', er['status'])
            require(er['expires_at'] > at, 'emergency_request_expired',
                    er['expires_at'])
            require(er['attempt_id'] is None and er['dispatch_count'] == 0,
                    'emergency_already_dispatched')
            require(er['issue'] == issue, 'emergency_issue_mismatch')
            require(er['task_key'] in (None, expected_task_key),
                    'task_key_identity_mismatch')
            github = emergency.github_repo_identity(authorized_identity)
            require(github is not None and github == er['repo']
                    and github == ea_row['github_repo'],
                    'emergency_repo_mismatch')
            # Dispatch count and spent-cost ceilings are enforced bounds,
            # never opaque storage.
            require(ea_row['dispatches_used'] < ea_row['max_dispatches'],
                    'emergency_dispatch_limit')
            budget = _load(ea_row['budget']) or {}
            if budget.get('maxDispatches') is not None:
                require(ea_row['dispatches_used'] < budget['maxDispatches'],
                        'emergency_budget_exhausted')
            if budget.get('maxTotalCostMs') is not None:
                require(ea_row['cost_ms_used'] < budget['maxTotalCostMs'],
                        'emergency_budget_exhausted')
            permit = connection.execute(
                'SELECT * FROM triage_permits WHERE permit_id = ?',
                (er['triage_permit_id'],)).fetchone()

            def refuse_request(reason, *, revoke_permit=False):
                if revoke_permit and permit is not None:
                    connection.execute(
                        "UPDATE triage_permits SET status = 'revoked', "
                        'revoked_reason = ?, updated_at = ? '
                        'WHERE permit_id = ?',
                        (reason, at, permit['permit_id']))
                connection.execute(
                    'UPDATE emergency_requests SET status = ?, detail = ?, '
                    'updated_at = ? WHERE request_id = ?',
                    ('refused', _json({'refusedReason': reason}), at,
                     er['request_id']))

            if permit is None or permit['status'] != 'issued' \
                    or permit['expires_at'] <= at:
                refuse_request('triage_permit_not_issued')
                raise SchedulerError('triage_permit_not_issued',
                                     permit['status'] if permit else None)
            require(permit['emergency_auth_id'] == ea_row['emergency_auth_id']
                    and permit['repo'] == er['repo']
                    and permit['issue'] == issue
                    and permit['fault_fingerprint'] == er['fault_fingerprint'],
                    'triage_permit_mismatch')
            require(permit['permission_version']
                    == emergency.permit_permission_version(
                        ea_row['emergency_auth_id'], ea_row['version'],
                        auth['version']),
                    'triage_permit_binding_stale')
            # Live issue re-verification (self-healing.md §5.1): still open,
            # not manually rejected or closed, unchanged body and baseline,
            # and still the issue the registry binds to this fingerprint.
            if not _emergency_issue_ok(issue_evidence, permit, issue):
                refuse_request('emergency_issue_state_invalid',
                               revoke_permit=True)
                raise SchedulerError('emergency_issue_state_invalid')
            # L0 self-modification boundary on the declared fix scope:
            # sensitive paths escalate to manual, unlisted paths refuse.
            guard = emergency.guard_paths(
                _load(er['declared_paths']) or [],
                _load(ea_row['allowed_paths']))
            if not guard['ok']:
                sensitive = any(item.get('reason') == 'sensitive_path'
                                for item in guard['refused'])
                connection.execute(
                    'UPDATE emergency_requests SET status = ?, detail = ?, '
                    'updated_at = ? WHERE request_id = ?',
                    ('manual' if sensitive else 'refused',
                     _json({'pathGuard': guard}), at, er['request_id']))
                raise SchedulerError(
                    'emergency_sensitive_path' if sensitive
                    else 'emergency_path_refused', guard['refused'])
            # Circuit breakers: user_pause, consecutive_failures,
            # human_backlog, duplicate_start, unknown-outcome freezes and
            # every other persisted stop block emergency dispatch exactly
            # like an ordinary launch — no exemption in this version.
            stop = self._blocking_stop(connection, pool_id=pool_id, repo=repo,
                                       path=task_key)
            if stop is not None:
                raise SchedulerError('scheduler_paused', stop)
            # At most one emergency task per scheduling domain, and never a
            # second automatic dispatch for the same event.
            held_emergency = connection.execute(
                "SELECT COUNT(*) FROM attempts WHERE origin = 'emergency' "
                "AND (slot = 'held' OR reservation = 'held')"
            ).fetchone()[0]
            require(held_emergency == 0, 'emergency_domain_busy',
                    held_emergency)
            if 'autoEvolveCandidate' in request:
                explicit = request['autoEvolveCandidate']
                require(isinstance(explicit, dict)
                        and set(explicit) == planner.CANDIDATE_KEYS
                        and all(isinstance(v, str) and v.strip()
                                for v in explicit.values())
                        and all(explicit[k] == request.get(k)
                                for k in ('agent', 'profile', 'modelId',
                                          'poolId')),
                        'request_identity_mismatch')
            held = self._held_locked(connection)
            scope = _load(auth['scope'])
            capacity = occupancy.capacity(scope, held, limits,
                                          pool_id=pool_id)
            if capacity['reason'] == 'concurrency_full' \
                    and ea_row['rescue_slot']:
                # The rescue slot bypasses only the pool concurrency limit,
                # never the host total, and only inside the pool that
                # already holds occupancy — so _parallel_constraint sees
                # the same single pool and in_flight attribution holds.
                host_limit = (limits or {}).get('maxActive')
                external = (limits or {}).get('currentActive', 0)
                if (capacity['poolId'] == pool_id
                        and type(host_limit) in (int, float)
                        and len(held) + external < host_limit):
                    capacity['reason'] = None
                    capacity['rescueSlot'] = True
            require(not capacity['reason'], capacity['reason'], capacity)
            constraint = self._parallel_constraint(connection, held, pool_id)
            require(not held or (constraint is not None
                                 and pool_snapshot is not None),
                    'in_flight_unattributed', capacity)
            if pool_snapshot is not None:
                reasons = _window_reasons(
                    pool_snapshot, scope, at, max_age, pool_id=pool_id,
                    constraint=constraint)
                require(not reasons,
                        reasons[0]['code'] if reasons else None, reasons)
            used_slots = {row['slotNumber'] for row in held}
            slot_number = next(number for number in range(1, len(held) + 2)
                               if number not in used_slots)
            claim = connection.execute(
                "SELECT attempt_id FROM attempts WHERE task_key = ? "
                "AND claim IN ('held', 'manual') LIMIT 1",
                (task_key,)).fetchone()
            if claim is not None:
                raise SchedulerError('claim_held', claim['attempt_id'])
            pending_emergency = self._live_emergency_request_locked(
                connection, task_key, at)
            if pending_emergency is not None \
                    and pending_emergency['request_id'] != request_id:
                raise SchedulerError('emergency_request_pending',
                                     pending_emergency['request_id'])
            generation_row = connection.execute(
                'SELECT send_status FROM issue_generations WHERE task_key = ?',
                (task_key,)).fetchone()
            if (generation_row is not None
                    and generation_row['send_status'] in (
                        'reserved', 'started', 'pending_reconcile')):
                raise SchedulerError('reconcile_required',
                                     generation_row['send_status'])
            unversioned = connection.execute(
                'SELECT attempt_id FROM attempts WHERE task_key = ? '
                'AND generation IS NULL LIMIT 1', (task_key,)).fetchone()
            if unversioned is not None:
                raise SchedulerError('unversioned_attempt',
                                     unversioned['attempt_id'])
            terminal = self._latest_terminal_locked(connection, task_key)
            if (terminal is not None and not retry_authorized
                    and not terminal['allow_auto_retry']):
                raise SchedulerError('retry_not_allowed',
                                     terminal['attempt_id'])
            generation = connection.execute(
                'SELECT COALESCE(MAX(generation), 0) + 1 FROM attempts '
                'WHERE task_key = ?', (task_key,)).fetchone()[0]
            intent_digest = lifecycle.digest(lifecycle.canonical(request))
            connection.execute(
                '''INSERT INTO attempts(
                       attempt_id, auth_id, task_key, issue, repo, origin,
                       state, claim, slot, reservation, allow_auto_retry,
                       counted, refunded, ever_started, slot_number,
                       generation, pool_id, request, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, 'emergency', 'Reserved', 'held',
                           'held', 'held', NULL, 1, 0, 0, ?, ?, ?, ?, ?, ?)''',
                (attempt_id, auth['auth_id'], task_key, issue, repo,
                 slot_number, generation, pool_id, _json(request), at, at))
            if terminal is not None:
                evidence_digest = lifecycle.digest(lifecycle.canonical({
                    'attemptId': terminal['attempt_id'], 'state': terminal['state'],
                    'allowAutoRetry': terminal['allow_auto_retry'],
                    'updatedAt': terminal['updated_at']}))
                connection.execute(
                    '''INSERT INTO issue_retries(
                           retry_id, task_key, prev_attempt_id,
                           target_generation, authorization_id,
                           authorization_version, evidence_digest, status,
                           claimed_attempt_id, created_at, consumed_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, NULL)''',
                    ('retry:' + attempt_id, task_key, terminal['attempt_id'],
                     generation, auth['auth_id'], auth['version'],
                     evidence_digest, attempt_id, at))
            connection.execute(
                '''INSERT INTO issue_generations(
                       task_key, repo, issue, generation, current_attempt_id,
                       intent_digest, send_status, created_at, updated_at)
                   VALUES (?, ?, ?, ?, NULL, ?, 'reserved', ?, ?)
                   ON CONFLICT(task_key) DO UPDATE SET
                       generation = excluded.generation,
                       intent_digest = excluded.intent_digest,
                       send_status = 'reserved',
                       updated_at = excluded.updated_at''',
                (task_key, repo, issue, generation, intent_digest, at, at))
            # One commit consumes the shared start quota *and* the emergency
            # dispatch count exactly once — a raced loser never reaches here.
            connection.execute(
                'UPDATE authorizations SET starts_used = starts_used + 1, '
                'updated_at = ? WHERE auth_id = ?', (at, auth['auth_id']))
            connection.execute(
                'UPDATE emergency_authorizations SET dispatches_used = '
                'dispatches_used + 1, updated_at = ? '
                'WHERE emergency_auth_id = ?',
                (at, ea_row['emergency_auth_id']))
            connection.execute(
                "UPDATE emergency_requests SET status = 'dispatched', "
                'task_key = ?, dispatched_at = ?, attempt_id = ?, '
                'dispatch_count = 1, updated_at = ? WHERE request_id = ?',
                (task_key, at, attempt_id, at, er['request_id']))
            connection.execute(
                "UPDATE triage_permits SET status = 'consumed', "
                'consumed_by = ?, updated_at = ? WHERE permit_id = ?',
                (er['request_id'], at, permit['permit_id']))
            self._event(connection, 'emergency-dispatched', at=at,
                        requestId=er['request_id'], attemptId=attempt_id,
                        taskKey=task_key, issue=issue, poolId=pool_id,
                        emergencyAuthId=ea_row['emergency_auth_id'],
                        rescueSlot=bool(ea_row['rescue_slot']))
            self._event(connection, 'reserved', attempt_id=attempt_id, at=at,
                        taskKey=task_key, issue=issue, poolId=pool_id,
                        authId=auth['auth_id'], origin='emergency')
            return {**_attempt_row(self._attempt_locked(connection, attempt_id)),
                    'emergency': {'requestId': er['request_id'],
                                  'eventKey': er['event_key'],
                                  'emergencyAuthId': ea_row['emergency_auth_id'],
                                  'rescueSlot': bool(ea_row['rescue_slot'])}}

    def emergency_tick(self, *, launch, runtime_id, recommended=None,
                       issue_evidence=None, limits=None, pool_snapshot=None,
                       max_age=DEFAULT_MAX_SNAPSHOT_AGE_MS, at=None,
                       attempt_id=None):
        """One independent emergency dispatch round (issue #569).

        The emergency executor's only entry point, independent of the
        ordinary refill ``tick``: it shares the same ``writer.lock`` lease —
        ``O_NOFOLLOW`` open plus ``LOCK_EX|LOCK_NB``, busy means
        ``writer_busy`` — so an emergency dispatch and a normal round can
        never overlap. Inside the lease it serializes select ->
        ``reserve_emergency`` -> ``start`` -> ``launch`` ->
        ``record_launch``/``_apply_outcome``. No SQLite transaction is held
        across the launch RPC: ``reserve_emergency`` commits the claim
        before ``launch`` runs, exactly like ``_round``. The request stays
        ``dispatched`` after this call; recording its outcome through
        ``record_emergency_outcome`` is the reconciler's later step, so an
        unknown or failed launch result can never re-dispatch — a dispatched
        request is never pending again and the fault fingerprint refuses
        recursion.

        ``recommended`` is the trusted policy's candidate for the scheduler
        fault issue (dict, or callable ``(request_row) -> dict``);
        ``issue_evidence`` is the freshly read live issue facts (dict or
        callable); ``pool_snapshot`` is the fresh quota snapshot for the
        candidate pool (dict or callable). ``limits`` mirrors ``reserve``'s
        concurrency limits. Everything is re-validated inside
        ``reserve_emergency``'s own transaction.
        """
        require(callable(launch), 'launch_adapter_required')
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        fd = os.open(self.directory / 'writer.lock',
                     os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return {'action': 'no_launch', 'reason': 'writer_busy'}
            round_started = self.clock()
            result = self._emergency_round(
                launch, runtime_id, recommended=recommended,
                issue_evidence=issue_evidence, limits=limits,
                pool_snapshot=pool_snapshot, max_age=max_age, at=at,
                attempt_id=attempt_id)
            round_finished = self.clock()
            result.setdefault('roundStartedAt', round_started)
            result['roundFinishedAt'] = round_finished
            result['roundDurationMs'] = round_finished - round_started
            return result
        finally:
            os.close(fd)

    def _emergency_round(self, launch, runtime_id, *, recommended,
                         issue_evidence, limits, pool_snapshot, max_age,
                         at, attempt_id):
        at = _at(at, self.clock)
        layer_state = recovery.layer_stop_state(
            self.state_dir, 'emergency_dispatch')
        if layer_state.get('stopped'):
            return {'action': 'no_launch', 'reason': 'layer_stopped',
                    'detail': layer_state, 'at': at}
        selected = self.pending_emergency_request(at=at)
        if selected is None:
            return {'action': 'no_launch', 'reason': 'no_emergency_request',
                    'at': at}
        auth = self.authorization()
        if auth is None:
            return {'action': 'no_launch', 'reason': 'authorization_missing',
                    'requestId': selected['requestId'], 'at': at}
        candidate = recommended(selected) if callable(recommended) \
            else recommended
        require(isinstance(candidate, dict), 'emergency_candidate_required')
        evidence = issue_evidence(selected) if callable(issue_evidence) \
            else issue_evidence
        require(isinstance(evidence, dict),
                'emergency_issue_evidence_required')
        snapshot = pool_snapshot(selected) if callable(pool_snapshot) \
            else pool_snapshot
        issue = selected['issue']
        candidate_attempt = attempt_id or uuid.uuid4().hex
        request = build_launch_request(auth, candidate, issue,
                                       candidate_attempt)
        try:
            reserved = self.reserve_emergency(
                request_id=selected['requestId'],
                attempt_id=candidate_attempt, request=request, issue=issue,
                task_key=selected['taskKey'] or request['taskKey'],
                pool_id=request.get('poolId'), runtime_id=runtime_id,
                issue_evidence=evidence, at=at, limits=limits,
                pool_snapshot=snapshot, max_age=max_age)
        except SchedulerError as error:
            return {'action': 'no_launch', 'reason': error.code,
                    'detail': error.detail, 'requestId': selected['requestId'],
                    'at': self.clock()}
        try:
            started = self.start(candidate_attempt, at=self.clock())
        except SchedulerError as error:
            # The launch was never sent: release the reservation like
            # ``_round`` and move the request to manual so the channel does
            # not wait forever on an outcome that can never arrive.
            aborted = self.abort_reservation(
                candidate_attempt, reason='start_refused_' + error.code,
                proof='launch_not_sent:' + error.code, allow_auto_retry=True,
                at=self.clock())
            self.record_emergency_outcome(
                selected['requestId'], outcome='failed',
                reason='start_refused_' + error.code, at=self.clock())
            return {'action': 'no_launch',
                    'reason': 'start_refused_' + error.code,
                    'detail': error.detail, 'attemptId': candidate_attempt,
                    'aborted': aborted, 'requestId': selected['requestId'],
                    'at': self.clock()}
        if started.get('duplicate'):
            return {'action': 'no_launch', 'reason': 'duplicate_start',
                    'attemptId': candidate_attempt,
                    'requestId': selected['requestId'], 'at': self.clock()}
        try:
            outcome = launch(request)
        except Exception as error:
            outcome = {'status': 'unknown', 'reason': 'launch_outcome_unknown',
                       'evidence': {'error': type(error).__name__}}
        try:
            normalized = normalize_launch_outcome(outcome)
        except SchedulerError:
            normalized = normalize_launch_outcome(None)
        self.record_launch(candidate_attempt, normalized, at=self.clock())
        final = self._apply_outcome(candidate_attempt, normalized,
                                    at=self.clock())
        return {'action': 'launched', 'reason': final['state'],
                'attemptId': candidate_attempt, 'state': final['state'],
                'refunded': final.get('refunded', False),
                'occupancy': final.get('occupancy'), 'launch': normalized,
                'requestId': selected['requestId'],
                'emergency': reserved.get('emergency'), 'at': self.clock()}


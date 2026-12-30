"""Scheduler authorization lifecycle: grants, renewals, revocation, pause/resume and runtime rebind."""
import uuid
import auto_evolve_lifecycle as lifecycle
import auto_evolve_recovery as recovery
from auto_evolve_scheduler_common import (
    AUTHORIZATION_MAX_MS,
    DEFAULT_MAX_STARTS,
    LAUNCH_MODES,
    MAX_STARTS,
    RUNTIME_MISMATCH_STOP_REASON,
    STOP_CODES,
    STOP_SCOPES,
    SchedulerError,
    _at,
    _integer,
    _json,
    _load,
    _normalize_scope,
    _provider_identity,
    _text,
    require,
)
from auto_evolve_scheduler_store import (
    _authorization_row,
    _stop_row,
)

class _AuthorizationMethods:
    """SchedulerStore methods for the scheduler authorization lifecycle layer."""

    def _active_authorization(self, connection):
        return connection.execute(
            'SELECT * FROM authorizations WHERE status = ? ORDER BY granted_at DESC LIMIT 1',
            ('active',)).fetchone()

    @staticmethod
    def _authorization_by_id(connection, auth_id):
        return connection.execute(
            'SELECT * FROM authorizations WHERE auth_id = ?', (auth_id,)).fetchone()

    @staticmethod
    def _same_grant_boundary(row_a, row_b):
        """repo/providerIdentity/writeScope/launchMode all equal.

        A superseded link may change the clock, the start budget and the
        scope/budget parameters — those are re-authorized explicitly and
        audited on the renewal event, and live resume blockers re-check them.
        The identity boundary must match exactly so a renewal can never
        silently re-point the grant at another repo, provider, write scope
        or launch shape.
        """
        return (row_a['repo'] == row_b['repo']
                and _load(row_a['provider_identity']) == _load(row_b['provider_identity'])
                and row_a['write_scope'] == row_b['write_scope']
                and row_a['launch_mode'] == row_b['launch_mode'])

    @staticmethod
    def _superseded_link(connection, auth_id):
        """Latest audited supersession event for ``auth_id`` -> detail or None."""
        row = connection.execute(
            """SELECT detail FROM events
               WHERE kind = 'authorization_superseded'
                 AND json_extract(detail, '$.authId') = ?
               ORDER BY seq DESC LIMIT 1""",
            (auth_id,)).fetchone()
        if row is None:
            return None
        detail = _load(row['detail'])
        return detail if isinstance(detail, dict) else None

    def _authorization_chain_end(self, connection, auth_id):
        """Terminal row reachable from ``auth_id`` via audited superseded
        links, or ``None`` for unknown, tampered or boundary-broken ids."""
        row = self._authorization_by_id(connection, auth_id)
        if row is None:
            return None
        seen = set()
        for _ in range(16):
            if row['auth_id'] in seen:
                return None
            seen.add(row['auth_id'])
            if row['status'] != 'superseded':
                return row
            link = self._superseded_link(connection, row['auth_id'])
            successor_id = (link or {}).get('supersededBy')
            successor = (self._authorization_by_id(connection, successor_id)
                         if successor_id else None)
            if successor is None or not self._same_grant_boundary(row, successor):
                return None
            if (link.get('repo') != successor['repo']
                    or link.get('providerIdentity')
                    != _load(successor['provider_identity'])
                    or link.get('writeScope') != successor['write_scope']
                    or link.get('launchMode') != successor['launch_mode']):
                return None
            row = successor
        return None

    def resolve_authorization(self, auth_id):
        """Active, unexpired authorization reachable from ``auth_id``.

        Follows ``authorization_superseded`` events from a ``superseded`` row
        to its successor, requiring every hop to keep the grant boundary
        (repo, provider identity, write scope, launch mode). Read-only
        stores never run ``_expire_due``, so the terminal row's deadline is
        checked against the store clock here. Returns the
        ``_authorization_row`` of the reachable ``active`` row, or ``None``
        for unknown, revoked, expired or boundary-widened ids.
        """
        if not auth_id:
            return None
        with self._transaction() as connection:
            row = self._authorization_chain_end(connection, auth_id)
            if (row is None or row['status'] != 'active'
                    or row['deadline_at'] <= self.clock()):
                return None
            return _authorization_row(row)

    def authorization_renewable(self, auth_id):
        """True when ``auth_id``'s audited chain ends at a grant an operator
        can still renew — ``active`` or ``expired``. Revoked, missing,
        tampered or boundary-broken lineages are not renewable (#719)."""
        if not auth_id:
            return False
        with self._transaction() as connection:
            row = self._authorization_chain_end(connection, auth_id)
        return row is not None and row['status'] in ('active', 'expired')

    def authorization_runtime_ok(self, attempt_id, original_runtime_id,
                                 from_auth_id, active_auth):
        """Audited runtime lineage from the attempt's launch runtime to ``active_auth``.

        Each hop is either the per-authorization ``authorization_runtime_rebound``
        chain (``runtime_rebound``) or an ``authorization_superseded`` link whose
        recorded ``previousRuntimeId``/``runtimeId`` transition the renewal
        itself authorizes. Fails closed on any missing or inconsistent link.
        """
        if not from_auth_id or not isinstance(active_auth, dict):
            return False
        with self._transaction() as connection:
            row = self._authorization_by_id(connection, from_auth_id)
            if row is None:
                return False
            start_runtime = original_runtime_id
            seen = set()
            for _ in range(16):
                if row['auth_id'] in seen:
                    return False
                seen.add(row['auth_id'])
                if not self._runtime_rebound_locked(
                        connection, attempt_id, start_runtime,
                        _authorization_row(row)):
                    return False
                if (row['auth_id'] == active_auth.get('authId')
                        and row['runtime_id'] == active_auth.get('runtimeId')):
                    return True
                if row['status'] != 'superseded':
                    return False
                link = self._superseded_link(connection, row['auth_id'])
                successor_id = (link or {}).get('supersededBy')
                successor = (self._authorization_by_id(connection, successor_id)
                             if successor_id else None)
                if (successor is None
                        or not self._same_grant_boundary(row, successor)
                        or link.get('previousRuntimeId') != row['runtime_id']
                        or not link.get('runtimeId')):
                    return False
                start_runtime = link['runtimeId']
                row = successor
            return False

    def _expire_due(self, connection, at):
        row = self._active_authorization(connection)
        if row is not None and at >= row['deadline_at']:
            connection.execute(
                'UPDATE authorizations SET status = ?, updated_at = ? WHERE auth_id = ?',
                ('expired', at, row['auth_id']))
            self._event(connection, 'authorization-expired', at=at,
                        authId=row['auth_id'], deadlineAt=row['deadline_at'])
            return True
        return False

    def _prepare_authorization(self, *, repo, provider_identity, runtime_id, deadline_at,
                               max_starts, version, source, launch_mode, write_scope,
                               budget, scope, at):
        repo = _text(repo, 'authorization_repo_required')
        require(repo.startswith('id:') and len(repo) > 3, 'explicit_repo_id_required', repo)
        identity = _provider_identity(provider_identity)
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        at = _at(at, self.clock)
        deadline_at = _integer(deadline_at, 'authorization_deadline_required', minimum=0)
        require(deadline_at > at, 'authorization_deadline_in_past', deadline_at)
        require(deadline_at - at <= AUTHORIZATION_MAX_MS,
                'authorization_too_long', deadline_at - at)
        max_starts = _integer(max_starts, 'authorization_max_starts_invalid',
                              minimum=1, maximum=MAX_STARTS)
        require(launch_mode in LAUNCH_MODES, 'authorization_launch_mode_invalid',
                launch_mode)
        require(write_scope == 'worktree', 'authorization_write_scope_invalid', write_scope)
        normalized_scope = _normalize_scope(scope)
        value = {
            'authId': uuid.uuid4().hex, 'version': version, 'source': source, 'repo': repo,
            'providerIdentity': identity, 'runtimeId': runtime_id,
            'launchMode': launch_mode, 'writeScope': write_scope, 'budget': budget,
            'grantedAt': at, 'deadlineAt': deadline_at, 'maxStarts': max_starts,
            'startsUsed': 0, 'scope': normalized_scope,
        }
        return at, value

    def _insert_authorization(self, connection, value, at):
        connection.execute(
            '''INSERT INTO authorizations(
                   auth_id, version, source, repo, provider_identity, runtime_id,
                   launch_mode, write_scope, budget, granted_at, deadline_at,
                   max_starts, starts_used, status, scope, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?, ?)''',
            (value['authId'], value['version'], value['source'], value['repo'],
             _json(value['providerIdentity']), value['runtimeId'],
             value['launchMode'], value['writeScope'],
             None if value['budget'] is None else _json(value['budget']),
             at, value['deadlineAt'], value['maxStarts'], _json(value['scope']), at, at))
        connection.execute(
            '''UPDATE stops SET active = 0, cleared_at = ?, cleared_by = 'authorize',
                   clear_reason = 'new explicit authorization', clear_evidence = ?
               WHERE scope = 'global' AND code = 'authorization_expired' AND active = 1''',
            (at, _json({'authId': value['authId']})))
        self._event(connection, 'authorized', at=at, **value)

    def authorize(self, *, repo, provider_identity, runtime_id, deadline_at,
                  max_starts=DEFAULT_MAX_STARTS, version=None, source='operator',
                  launch_mode='single', write_scope='worktree', budget=None, scope=None,
                  at=None):
        """Record one explicit night authorization; never renews an old one.

        ``launch_mode`` defaults to ``single``; only an explicit ``mentored``
        grant additionally permits paired Worker/Mentor launches (issue #526).
        Any other mode is refused rather than recorded as a different
        execution shape. ``runtime_id`` binds the night to the original runtime
        so a later tick cannot silently run on another one.
        """
        at, value = self._prepare_authorization(
            repo=repo, provider_identity=provider_identity, runtime_id=runtime_id,
            deadline_at=deadline_at, max_starts=max_starts, version=version,
            source=source, launch_mode=launch_mode, write_scope=write_scope,
            budget=budget, scope=scope, at=at)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            if self._active_authorization(connection) is not None:
                raise SchedulerError('authorization_active', value['authId'])
            self._insert_authorization(connection, value, at)
        return value

    def renew_authorization(self, *, previous_auth_id, repo, provider_identity, runtime_id,
                            deadline_at, max_starts, launch_mode, write_scope, budget,
                            scope, at=None, before_commit=None):
        """Replace a renewable authorization in one transaction.

        ``previous_auth_id`` must still be the active row, or none may be
        active (the previous row expired). The previous row is marked
        ``superseded`` — not ``revoked`` — with an ``authorization_superseded``
        audit event, so in-flight attempts can prove the renewal chain while
        an explicit operator revoke stays fail-closed. The new grant must
        keep the previous grant's boundary (repo, provider identity, write
        scope, launch mode); the clock, start budget and scope/budget
        parameters may change — they are re-authorized explicitly and the
        live resume blockers re-check them. An optional ``before_commit``
        callback runs inside the
        transaction; if it raises, the supersede and insert roll back
        together so a failed side effect leaves the prior authorization
        intact.
        """
        at, value = self._prepare_authorization(
            repo=repo, provider_identity=provider_identity, runtime_id=runtime_id,
            deadline_at=deadline_at, max_starts=max_starts, version=None,
            source='operator', launch_mode=launch_mode, write_scope=write_scope,
            budget=budget, scope=scope, at=at)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._active_authorization(connection)
            if row is not None:
                require(row['auth_id'] == previous_auth_id,
                        'authorization_changed', row['auth_id'])
            previous = self._authorization_by_id(connection, previous_auth_id)
            require(previous is not None
                    and previous['status'] in ('active', 'expired'),
                    'authorization_not_renewable', previous_auth_id)
            require(previous['repo'] == value['repo']
                    and _load(previous['provider_identity']) == value['providerIdentity']
                    and previous['write_scope'] == value['writeScope']
                    and previous['launch_mode'] == value['launchMode'],
                    'authorization_boundary_widened', previous_auth_id)
            connection.execute(
                'UPDATE authorizations SET status = ?, updated_at = ? WHERE auth_id = ?',
                ('superseded', at, previous['auth_id']))
            self._event(
                connection, 'authorization_superseded', at=at,
                authId=previous['auth_id'], supersededBy=value['authId'],
                repo=previous['repo'],
                providerIdentity=_load(previous['provider_identity']),
                previousRuntimeId=previous['runtime_id'],
                runtimeId=value['runtimeId'],
                launchMode=previous['launch_mode'],
                writeScope=previous['write_scope'],
                actor='operator', reason='authorization renewal confirmed')
            self._insert_authorization(connection, value, at)
            if before_commit is not None:
                before_commit(value)
        return value

    def authorization(self):
        at = self.clock()
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._active_authorization(connection)
            return _authorization_row(row) if row is not None else None

    def latest_authorization(self, *, repo=None):
        """Latest authorization row for ``repo`` (or the store), any status.

        Read-only stores never expire rows; writable stores expire the active
        authorization first so a past-deadline row reports ``expired``.
        """
        at = self.clock()
        with self._transaction(write=not self.read_only) as connection:
            if not self.read_only:
                self._expire_due(connection, at)
            sql = 'SELECT * FROM authorizations'
            params = []
            if repo is not None:
                sql += ' WHERE repo = ?'
                params.append(repo)
            sql += ' ORDER BY granted_at DESC, rowid DESC LIMIT 1'
            row = connection.execute(sql, params).fetchone()
            return _authorization_row(row) if row is not None else None

    def revoke_authorization(self, auth_id=None, *, actor, reason, at=None):
        """Explicitly revoke the active authorization before its deadline.

        Marks the active authorization ``status = 'revoked'`` and records an
        ``authorization_revoked`` audit event so an operator can issue a fresh
        authorization without waiting for natural expiry or editing SQLite.
        """
        actor = _text(actor, 'revoke_actor_required')
        reason = _text(reason, 'revoke_reason_required')
        if auth_id is not None:
            auth_id = _text(auth_id, 'authorization_id_required')
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._active_authorization(connection)
            require(row is not None, 'authorization_not_active', auth_id)
            if auth_id is not None:
                require(row['auth_id'] == auth_id, 'authorization_id_mismatch',
                        {'expected': auth_id, 'actual': row['auth_id']})
            connection.execute(
                'UPDATE authorizations SET status = ?, updated_at = ? WHERE auth_id = ?',
                ('revoked', at, row['auth_id']))
            self._event(
                connection, 'authorization_revoked', at=at,
                authId=row['auth_id'], repo=row['repo'],
                runtimeId=row['runtime_id'], actor=actor, reason=reason)
            return {
                'revoked': True,
                'authId': row['auth_id'],
                'repo': row['repo'],
                'providerIdentity': _load(row['provider_identity']),
                'runtimeId': row['runtime_id'],
                'actor': actor,
                'reason': reason,
                'revokedAt': at,
                'status': 'revoked',
            }

    def rebind_runtime(self, *, runtime_id, actor, reason, expected_repo,
                       expected_provider_identity, at=None):
        """Rebind the active authorization to a new process runtimeId.

        Fail-closed: requires an active, non-expired authorization whose
        ``repo`` and ``provider_identity`` exactly match the caller's live
        ``expected_repo`` and ``expected_provider_identity``, and refuses if
        any unrelated active global stop exists. Never extends ``deadline_at``
        or resets ``starts_used``. If an active global ``config_mismatch``
        stop with reason ``runtime differs from authorization`` is present, it
        is cleared in the same transaction with ``clear_reason = 'runtime_rebound'``.
        """
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        actor = _text(actor, 'rebind_actor_required')
        reason = _text(reason, 'rebind_reason_required')
        expected_repo = _text(expected_repo, 'authorization_repo_required')
        require(expected_repo.startswith('id:') and len(expected_repo) > 3,
                'explicit_repo_id_required', expected_repo)
        expected_identity = _provider_identity(expected_provider_identity)
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._active_authorization(connection)
            require(row is not None and row['deadline_at'] > at,
                    'authorization_not_active')
            require(row['repo'] == expected_repo, 'authorization_repo_mismatch',
                    {'expected': expected_repo, 'actual': row['repo']})
            actual_identity = _load(row['provider_identity'])
            require(actual_identity == expected_identity,
                    'provider_identity_mismatch',
                    {'expected': expected_identity, 'actual': actual_identity})
            global_stops = connection.execute(
                "SELECT * FROM stops WHERE scope = 'global' AND active = 1 ORDER BY stop_id"
            ).fetchall()
            mismatch_stop_ids = []
            for stop in global_stops:
                if (stop['code'] == 'config_mismatch'
                        and stop['reason'] == RUNTIME_MISMATCH_STOP_REASON):
                    mismatch_stop_ids.append(stop['stop_id'])
                else:
                    raise SchedulerError(
                        'blocking_global_stop',
                        {'code': stop['code'], 'reason': stop['reason']})
            previous_runtime_id = row['runtime_id']
            connection.execute(
                'UPDATE authorizations SET runtime_id = ?, updated_at = ? WHERE auth_id = ?',
                (runtime_id, at, row['auth_id']))
            stop_cleared = False
            if mismatch_stop_ids:
                clear_evidence = _json({
                    'authId': row['auth_id'],
                    'previousRuntimeId': previous_runtime_id,
                    'runtimeId': runtime_id,
                    'reason': reason,
                })
                connection.execute(
                    '''UPDATE stops
                          SET active = 0, cleared_at = ?, cleared_by = ?,
                              clear_reason = 'runtime_rebound', clear_evidence = ?
                        WHERE scope = 'global'
                          AND code = 'config_mismatch'
                          AND reason = ?
                          AND active = 1''',
                    (at, actor, clear_evidence, RUNTIME_MISMATCH_STOP_REASON))
                stop_cleared = True
            self._event(
                connection, 'authorization_runtime_rebound', at=at,
                authId=row['auth_id'], repo=row['repo'],
                providerIdentity=expected_identity,
                previousRuntimeId=previous_runtime_id, runtimeId=runtime_id,
                actor=actor, reason=reason, stopCleared=stop_cleared)
            updated = _authorization_row(self._active_authorization(connection))
            return {
                'rebound': True,
                'authId': updated['authId'],
                'repo': updated['repo'],
                'providerIdentity': updated['providerIdentity'],
                'previousRuntimeId': previous_runtime_id,
                'runtimeId': updated['runtimeId'],
                'deadlineAt': updated['deadlineAt'],
                'startsUsed': updated['startsUsed'],
                'maxStarts': updated['maxStarts'],
                'actor': actor,
                'reason': reason,
                'reboundAt': at,
                'stopCleared': stop_cleared,
            }

    def _runtime_rebound_locked(self, connection, attempt_id, original, auth):
        events = connection.execute("""
            SELECT detail FROM events
            WHERE kind = 'authorization_runtime_rebound' AND seq > (
                SELECT seq FROM events WHERE kind = 'reserved' AND attempt_id = ?)
            ORDER BY seq""", (attempt_id,))
        current = original
        for event in events:
            detail = _load(event['detail'])
            if not isinstance(detail, dict):
                return False
            if detail.get('authId') != auth['authId']:
                continue
            if (detail.get('previousRuntimeId') != current
                    or not detail.get('runtimeId')
                    or detail.get('repo') != auth['repo']
                    or detail.get('providerIdentity') != auth['providerIdentity']):
                return False
            current = detail['runtimeId']
        return current == auth['runtimeId']

    def runtime_rebound(self, attempt_id, original, auth):
        """Follow only this grant's audited rebinds since the attempt was reserved."""
        with self._transaction() as connection:
            return self._runtime_rebound_locked(connection, attempt_id, original, auth)

    def record_runtime_recovery(self, attempt_id, *, runtime_id,
                                previous_runtime_id, evidence=None, at=None):
        """Adopt one in-flight attempt after an authorization runtime rebind.

        Fail-closed inside one transaction: the attempt must be non-terminal,
        belong to the *active* authorization that now runs on ``runtime_id``
        (same ``auth_id``, repo and provider identity), and its persisted
        request must still name ``previous_runtime_id``. The original
        ``request`` JSON is never rewritten; the recovery decision and its
        evidence ride on the ``worktree`` receipt as ``runtimeRecovery`` and
        an ``runtime_recovery`` event, so a later tick or restart can re-derive
        the adoption without trusting caller claims. Occupancy is untouched:
        adoption only lets the current runtime keep observing the recorded
        workspace/terminal — settlement still goes through the normal gates.
        """
        runtime_id = _text(runtime_id, 'runtime_identity_required')
        previous_runtime_id = _text(previous_runtime_id, 'runtime_identity_required')
        require(previous_runtime_id != runtime_id, 'runtime_recovery_not_needed')
        evidence = evidence if isinstance(evidence, dict) else {}
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            self._expire_due(connection, at)
            row = self._attempt_locked(connection, attempt_id)
            require(row['state'] not in lifecycle.TERMINAL_STATES,
                    'attempt_terminal', row['state'])
            auth = self._active_authorization(connection)
            require(auth is not None, 'authorization_missing')
            require(auth['runtime_id'] == runtime_id,
                    'runtime_recovery_runtime_mismatch',
                    {'authorized': auth['runtime_id'], 'observed': runtime_id})
            require(row['auth_id'] == auth['auth_id'], 'authorization_changed')
            require(auth['repo'] == row['repo'], 'repo_not_authorized', row['repo'])
            request = _load(row['request']) or {}
            require(request.get('runtimeId') == previous_runtime_id,
                    'runtime_recovery_previous_mismatch',
                    {'expected': previous_runtime_id,
                     'actual': request.get('runtimeId')})
            require(request.get('providerIdentity') == _load(auth['provider_identity']),
                    'provider_identity_mismatch')
            known = _load(row['worktree']) or {}
            require(known.get('id') and known.get('agentTerminalHandle'),
                    'launch_binding_missing')
            recovery = known.get('runtimeRecovery') or {}
            duplicate = (recovery.get('runtimeId') == runtime_id
                         and recovery.get('previousRuntimeId') == previous_runtime_id)
            if not duplicate:
                connection.execute(
                    'UPDATE attempts SET worktree = ?, updated_at = ? '
                    'WHERE attempt_id = ?',
                    (_json({**known, 'runtimeRecovery': {
                        'runtimeId': runtime_id,
                        'previousRuntimeId': previous_runtime_id,
                        'at': at, 'evidence': evidence}}), at, attempt_id))
            self._event(connection, 'runtime_recovery', attempt_id=attempt_id, at=at,
                        runtimeId=runtime_id, previousRuntimeId=previous_runtime_id,
                        state=row['state'], duplicate=duplicate, evidence=evidence)
            return {'attemptId': attempt_id, 'adopted': True, 'duplicate': duplicate,
                    'state': row['state'], 'runtimeId': runtime_id,
                    'previousRuntimeId': previous_runtime_id}

    def _pause_locked(self, connection, *, scope, target='', code, reason,
                      evidence=None, recovery_basis=None, at=None):
        existing = connection.execute(
            'SELECT * FROM stops WHERE scope = ? AND target = ? AND active = 1',
            (scope, target)).fetchone()
        if existing is not None:
            if existing['code'] != code:
                self._event(connection, 'additional-stop', scope=scope, target=target,
                            code=code, reason=reason, evidence=evidence, at=at)
            return {**_stop_row(existing), 'duplicate': True}
        cursor = connection.execute(
            '''INSERT INTO stops(scope, target, code, reason, evidence,
                                 recovery_basis, active, triggered_at)
               VALUES (?, ?, ?, ?, ?, ?, 1, ?)''',
            (scope, target, code, reason, None if evidence is None else _json(evidence),
             recovery_basis, at))
        stop = connection.execute('SELECT * FROM stops WHERE stop_id = ?',
                                  (cursor.lastrowid,)).fetchone()
        self._event(connection, 'paused', at=at, stop=_stop_row(stop))
        return {**_stop_row(stop), 'duplicate': False}

    def pause(self, *, scope, target='', code, reason, evidence=None,
              recovery_basis=None, at=None):
        """Persist a stop. The first trigger is kept; repeats are duplicates."""
        require(scope in STOP_SCOPES, 'stop_scope_invalid', scope)
        require(code in STOP_CODES, 'stop_code_invalid', code)
        reason = _text(reason, 'stop_reason_required')
        target = target or ''
        if scope != 'global':
            require(bool(target), 'stop_target_required', scope)
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            return self._pause_locked(connection, scope=scope, target=target, code=code,
                                      reason=reason, evidence=evidence,
                                      recovery_basis=recovery_basis, at=at)

    def resume(self, *, scope, target='', actor, reason, recovery_basis,
               recheck, stop_id=None, at=None):
        """Clear one stop only after an explicit actor and a positive re-read.

        ``recheck`` is required and must return ``True`` or a mapping whose
        ``ok`` is exactly ``True``. A raw fact mapping, ``{'ok': False}`` or an
        elapsed time is not recovery evidence. When ``stop_id`` is given, the
        stop cleared inside the transaction must be that exact row: a stop
        that replaced it after the caller's eligibility check is refused.
        """
        require(scope in STOP_SCOPES, 'stop_scope_invalid', scope)
        require(callable(recheck), 'resume_recheck_required', scope)
        actor = _text(actor, 'resume_actor_required')
        reason = _text(reason, 'resume_reason_required')
        recovery_basis = _text(recovery_basis, 'resume_recovery_basis_required')
        if stop_id is not None:
            require(type(stop_id) is int, 'resume_stop_id_invalid', stop_id)
        target = target or ''
        at = _at(at, self.clock)
        with self._transaction(write=True) as connection:
            stop = connection.execute(
                'SELECT * FROM stops WHERE scope = ? AND target = ? AND active = 1',
                (scope, target)).fetchone()
            if stop is None:
                return {'resumed': False, 'reason': 'no_active_stop',
                        'scope': scope, 'target': target}
            require(stop_id is None or stop['stop_id'] == stop_id,
                    'resume_stop_changed', scope)
            evidence = recheck()
            require(evidence is True or (isinstance(evidence, dict)
                                         and evidence.get('ok') is True),
                    'resume_recheck_failed', scope)
            connection.execute(
                '''UPDATE stops SET active = 0, cleared_at = ?, cleared_by = ?,
                       clear_reason = ?, clear_evidence = ?, recovery_basis = ?
                   WHERE stop_id = ?''',
                (at, actor, reason,
                 None if evidence is True else _json(evidence), recovery_basis,
                 stop['stop_id']))
            self._event(connection, 'resumed', at=at, code=stop['code'], scope=scope, target=target,
                        stopId=stop['stop_id'], actor=actor, reason=reason,
                        recoveryBasis=recovery_basis, recheck=evidence)
            return {'resumed': True, 'scope': scope, 'target': target,
                    'actor': actor, 'recoveryBasis': recovery_basis,
                    'recheck': evidence}

    def active_stops(self):
        with self._transaction() as connection:
            rows = connection.execute(
                'SELECT * FROM stops WHERE active = 1 ORDER BY stop_id').fetchall()
            return [_stop_row(row) for row in rows]

    def _blocking_stop(self, connection, *, pool_id=None, repo=None, path=None):
        rows = connection.execute(
            'SELECT * FROM stops WHERE active = 1 ORDER BY stop_id').fetchall()
        for row in rows:
            if row['scope'] == 'global':
                return _stop_row(row)
            if row['scope'] == 'user':
                return _stop_row(row)
            if row['scope'] == 'pool' and pool_id is not None and row['target'] == pool_id:
                return _stop_row(row)
            if row['scope'] == 'repo' and repo is not None and row['target'] == repo:
                return _stop_row(row)
            if row['scope'] == 'path' and path is not None and row['target'] == path:
                return _stop_row(row)
        return None


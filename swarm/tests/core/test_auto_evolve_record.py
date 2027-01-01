"""The record CLI: exit codes and the gate it refuses to bypass."""

import contextlib
import hashlib
import io
import json
import unittest

import auto_evolve_record as record
from auto_evolve_fixture import LifecycleCase, change, verification


class RecordCliTests(LifecycleCase):
    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = record.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def common(self, command, ref, **extra):
        values = {'state-dir': str(self.root), 'task-key': ref['taskKey'],
                  'attempt-id': ref['attemptId']}
        values.update({key.replace('_', '-'): value for key, value in extra.items()
                       if value is not None})
        argv = [command]
        for key, value in values.items():
            if isinstance(value, bool):
                if value:
                    argv.append('--' + key)
            else:
                argv.extend(['--' + key, str(value)])
        return argv

    def evidence_file(self, name, value):
        path = self.root / name
        path.write_text(json.dumps(value))
        return str(path)

    def test_check_archive_reports_effective_gate_without_writes(self):
        from core.test_auto_evolve_taskflow import commit_file, git

        repo = self.root / 'repo'
        repo.mkdir()
        git(repo, 'init')
        git(repo, 'config', 'user.email', 'test@example.com')
        git(repo, 'config', 'user.name', 'Test')
        base = commit_file(repo, 'app.py', 'base', 'base')
        head = commit_file(repo, 'app.py', 'changed', 'change')
        path = self.root / 'test.log'
        path.write_bytes(b'ok')
        log = {'path': str(path), 'sha256': hashlib.sha256(b'ok').hexdigest()}
        good = verification(head, log=log)
        failed = verification(head, 1)
        stale = verification(base)
        missing = dict(log, path=str(self.root / 'missing'))
        changed = dict(log, sha256='0' * 64)

        def snapshot():
            return {p: p.stat().st_mtime_ns for p in self.root.rglob('*')}

        for records, reason in (
                ([good], None),
                ([failed, good], None),
                ([good, failed, good], 'verification_failed'),
                ([good, dict(failed, command='other')], 'verification_failed'),
                ([stale], 'verification_stale'),
                ([good, dict(good, log=missing)], 'verification_log_missing'),
                ([good, dict(good, log=changed)], 'verification_log_changed'),
                ([good, dict(good, passed=False)], 'verification_passed_contradicts_exit_code')):
            with self.subTest(records=records):
                self.evidence_file('verification.json', records)
                before = snapshot()
                code, out, err = self.run_cli('check-archive', '--worktree', str(repo),
                                              '--base-ref', base, '--archive-dir', str(self.root))
                self.assertEqual(snapshot(), before)
                self.assertEqual(code, int(bool(reason)), err)
                result = json.loads(out)
                self.assertEqual(result['headSha'], head)
                self.assertEqual(result['reason'], reason)
                if reason:
                    index = 0 if reason == 'verification_stale' else 1
                    entry, = result['offending']
                    self.assertEqual(entry['index'], index)
                    self.assertEqual(entry['command'], records[index]['command'])

    def test_happy_path_and_merge_is_separate(self):
        ref = self.running()
        code, _, err = self.run_cli(*self.common(
            'record-change', ref, evidence=self.evidence_file('change.json', change())))
        self.assertEqual(code, 0, err)
        code, _, err = self.run_cli(*self.common(
            'record-verification', ref,
            evidence=self.evidence_file('verification.json', verification())))
        self.assertEqual(code, 0, err)
        code, out, err = self.run_cli(*self.common('submit-for-review', ref))
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)['attempts'][0]['state'], 'ReadyForReview')
        code, _, err = self.run_cli(*self.common(
            'record-review', ref, verdict='accepted', reviewer='reviewer',
            reviewed_head='c' * 40))
        self.assertEqual(code, 0, err)
        code, out, err = self.run_cli(*self.common('record-merge', ref, not_merged=True))
        self.assertEqual(code, 0, err)
        attempt = json.loads(out)['attempts'][0]
        self.assertEqual(attempt['state'], 'Accepted')
        self.assertEqual(attempt['completion']['review'], 'accepted')
        self.assertIs(attempt['completion']['merged'], False)

    def test_state_dir_policy_enables_non_swarm_docs_and_empty_selection(self):
        import auto_evolve_project_policy as project_policy

        custom = {
            'docsOnlyRoots': ['guides/'],
            'emptySelection': {'exitCode': 5, 'commandContains': ['pytest', '--collect-only']},
        }
        project_policy.save_for_state_dir(self.root, custom)
        ref = self.running()
        code, _, err = self.run_cli(*self.common(
            'record-change', ref,
            evidence=self.evidence_file(
                'change.json', change(changedPaths=[{'path': 'guides/setup.md'}]))))
        self.assertEqual(code, 0, err)
        code, _, err = self.run_cli(*self.common(
            'record-verification', ref,
            evidence=self.evidence_file(
                'verification.json',
                verification(command='pytest --collect-only', exitCode=5, passed=False))))
        self.assertEqual(code, 0, err)
        code, out, err = self.run_cli(*self.common('submit-for-review', ref))
        self.assertEqual(code, 0, err)
        self.assertEqual(json.loads(out)['attempts'][0]['state'], 'ReadyForReview')
        code, out, err = self.run_cli(*self.common(
            'record-review', ref, verdict='accepted', reviewer='reviewer',
            reviewed_head='c' * 40))
        self.assertEqual(code, 0, err)
        attempt = json.loads(out)['attempts'][0]
        self.assertEqual(attempt['state'], 'Accepted')
        self.assertEqual(attempt['completion']['verification'], 'passed')
        self.assertTrue(attempt['gates']['accepted']['ok'])

    def test_missing_verification_exits_nonzero_and_keeps_state(self):
        ref = self.running()
        self.assertEqual(self.run_cli(*self.common(
            'record-change', ref, evidence=self.evidence_file('change.json', change())))[0], 0)
        code, _, err = self.run_cli(*self.common('submit-for-review', ref))
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(err)['error']['code'], 'verification_missing')
        code, out, _ = self.run_cli('status', '--state-dir', str(self.root),
                                    '--task-key', ref['taskKey'])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)['attempts'][0]['state'], 'Validating')

    def test_unknown_attempt_is_refused(self):
        ref = self.running()
        code, _, err = self.run_cli(*self.common(
            'record-change', ref, attempt_id='missing-attempt',
            evidence=self.evidence_file('change.json', change())))
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(err)['error']['code'], 'attempt_not_found')

    def test_release_claim_reports_the_receipt(self):
        ref = self.reserve()
        code, out, err = self.run_cli('release-claim', '--state-dir', str(self.root),
                                      '--task-key', ref['taskKey'], '--reason', 'manual')
        self.assertEqual(code, 0, err)
        self.assertIs(json.loads(out)['released'], True)

    def test_task_key_matches_the_ledger_key(self):
        ref = self.running()
        code, out, _ = self.run_cli(
            'task-key', '--repo', 'id:repo-test', '--issue', '123',
            '--host', 'github.com', '--owner', 'example', '--repo-name', 'project')
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out)['taskKey'], ref['taskKey'])

    def test_unknown_command_is_a_refusal_not_a_crash(self):
        code, _, err = self.run_cli('status', '--state-dir', 'relative', '--task-key', 'x')
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(err)['error']['code'], 'absolute_state_dir_required')


if __name__ == '__main__':
    unittest.main()

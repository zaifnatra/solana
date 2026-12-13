"""All passing evidence here is synthetic unit-test data, never a live readiness claim."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from cutover import preflight

NOW = datetime(2030, 1, 20, 12, tzinfo=timezone.utc)


def stamp(value):
    return value.isoformat().replace('+00:00', 'Z')


class PreflightTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        report = b'SYNTHETIC UNIT TEST EVIDENCE ONLY\n'
        (self.root / 'report.txt').write_bytes(report)
        common = {'status': 'passed', 'completed_at': stamp(NOW - timedelta(minutes=10)),
                  'report': {'path': 'report.txt', 'sha256': hashlib.sha256(report).hexdigest()}}
        binding = {'commit': 'a' * 40, 'image': 'ghcr.io/mtl/service@sha256:' + 'b' * 64,
                   'importer_sha256': 'c' * 64}
        self.bundle = {'format': 1,
            'candidate': {**binding, 'hostname': 'trade.mtlminted.com', 'cluster_id': 'cluster-123',
                          'database_host': 'private-db.db.ondigitalocean.com',
                          'database_ipv4': '10.10.0.3', 'database_port': 25060, 'pool_size': 8},
            'build': {**deepcopy(common), **binding},
            'network': {**deepcopy(common), 'cluster_id': 'cluster-123',
                        'database_host': 'private-db.db.ondigitalocean.com', 'database_ipv4': '10.10.0.3',
                        'database_port': 25060, 'ca_sha256': 'd' * 64,
                        **dict.fromkeys(('private_dns_verified', 'tls_hostname_verified',
                                         'trusted_sources_verified', 'egress_allowlist_verified',
                                         'host_access_blocked', 'metrics_unpublished'), True)},
            'backup': {**deepcopy(common), 'cluster_id': 'cluster-123', 'dump_sha256': 'e' * 64},
            'restore': {**deepcopy(common), 'cluster_id': 'cluster-123', 'dump_sha256': 'e' * 64,
                        'audit_ok': True, 'duration_seconds': 600},
            'pitr': {**deepcopy(common), 'cluster_id': 'cluster-123', 'audit_ok': True,
                     'rpo_seconds': 200, 'duration_seconds': 600},
            'import_rehearsal': {**deepcopy(common), **binding, 'production_backup_sha256': 'f' * 64,
                                 'audit_ok': True, 'duration_seconds': 300, 'production_backup_copy': True},
            'smoke': {**deepcopy(common), **binding, 'disposable_database': True, 'passed': True},
            'monitoring': {**deepcopy(common), 'hostname': 'trade.mtlminted.com',
                           'started_at': stamp(NOW - timedelta(days=8)),
                           'ended_at': stamp(NOW - timedelta(minutes=15)),
                           'continuous': True, 'alert_drill_passed': True},
            'maintenance': {'starts_at': stamp(NOW + timedelta(hours=1)),
                            'ends_at': stamp(NOW + timedelta(hours=1, minutes=30)),
                            'announced_at': stamp(NOW - timedelta(days=1)),
                            'operator': 'test operator', 'change_reference': 'change-123'},
        }

    def errors(self):
        return preflight.validate(self.bundle, self.root, NOW)

    def test_complete_synthetic_bundle_passes(self):
        self.assertEqual([], self.errors())

    def test_each_gate_is_required(self):
        for section in preflight.SCHEMAS:
            with self.subTest(section=section):
                original = self.bundle.pop(section)
                self.assertTrue(self.errors())
                self.bundle[section] = original
        for section in ('build', 'network', 'backup', 'restore', 'pitr', 'import_rehearsal', 'smoke', 'monitoring'):
            with self.subTest(section=section):
                self.bundle[section]['status'] = 'pending'
                self.assertTrue(self.errors())
                self.bundle[section]['status'] = 'passed'

    def test_binding_mismatches_are_blocked(self):
        for section in ('build', 'smoke', 'import_rehearsal'):
            for field in preflight.BINDING:
                with self.subTest(section=section, field=field):
                    original = self.bundle[section][field]
                    self.bundle[section][field] = 'wrong'
                    self.assertTrue(self.errors())
                    self.bundle[section][field] = original
        for section in ('network', 'backup', 'restore', 'pitr'):
            self.bundle[section]['cluster_id'] = 'wrong'
            self.assertTrue(self.errors())
            self.bundle[section]['cluster_id'] = 'cluster-123'

    def test_expired_and_future_reports_are_blocked(self):
        for section in ('build', 'network', 'backup', 'restore', 'pitr', 'import_rehearsal', 'smoke', 'monitoring'):
            for delta in (timedelta(days=-100), timedelta(seconds=1)):
                with self.subTest(section=section, delta=delta):
                    old = self.bundle[section]['completed_at']
                    self.bundle[section]['completed_at'] = stamp(NOW + delta)
                    self.assertTrue(self.errors())
                    self.bundle[section]['completed_at'] = old

    def test_rehearsal_and_smoke_cannot_predate_candidate_build(self):
        for section in ('import_rehearsal', 'smoke'):
            original = self.bundle[section]['completed_at']
            self.bundle[section]['completed_at'] = stamp(NOW - timedelta(hours=1))
            self.assertTrue(self.errors())
            self.bundle[section]['completed_at'] = original

    def test_baseline_requires_seven_days_and_current_coverage(self):
        self.bundle['monitoring']['started_at'] = stamp(NOW - timedelta(days=6))
        self.assertTrue(self.errors())
        self.bundle['monitoring']['started_at'] = stamp(NOW - timedelta(days=8))
        self.bundle['monitoring']['ended_at'] = stamp(NOW - timedelta(hours=2))
        self.assertTrue(self.errors())

    def test_bounds_and_booleans_fail_closed(self):
        changes = [('pitr', 'rpo_seconds', 301), ('pitr', 'duration_seconds', 14401),
                   ('restore', 'audit_ok', 1), ('restore', 'dump_sha256', '0' * 64),
                   ('import_rehearsal', 'duration_seconds', 1201),
                   ('import_rehearsal', 'production_backup_copy', False),
                   ('smoke', 'disposable_database', False), ('candidate', 'pool_size', True), ('candidate', 'pool_size', 9),
                   ('candidate', 'database_port', '25060'), ('candidate', 'image', 'mtl:latest'),
                   ('candidate', 'hostname', 'example.com'), ('candidate', 'hostname', None),
                   ('candidate', 'database_host', '10.0.0.1'), ('candidate', 'database_ipv4', '8.8.8.8'),
                   ('candidate', 'database_ipv4', 167772161), ('candidate', 'database_ipv4', '127.0.0.1'),
                   ('candidate', 'database_ipv4', '172.30.252.10'),
                   ('candidate', 'database_ipv4', '172.30.251.10'),
                   ('network', 'egress_allowlist_verified', False), ('network', 'host_access_blocked', False)]
        for section, field, value in changes:
            with self.subTest(section=section, field=field, value=value):
                old = self.bundle[section][field]
                self.bundle[section][field] = value
                self.assertTrue(self.errors())
                self.bundle[section][field] = old

    def test_window_must_be_announced_current_and_thirty_minutes(self):
        for field, value in (('starts_at', stamp(NOW - timedelta(hours=2))),
                             ('ends_at', stamp(NOW - timedelta(hours=1))),
                             ('ends_at', stamp(NOW + timedelta(hours=2))),
                             ('announced_at', stamp(NOW + timedelta(minutes=1))),
                             ('operator', ''), ('change_reference', None)):
            old = self.bundle['maintenance'][field]
            self.bundle['maintenance'][field] = value
            self.assertTrue(self.errors())
            self.bundle['maintenance'][field] = old

    def test_backup_budget_matches_twenty_six_hour_restore_limit(self):
        self.bundle['backup']['completed_at'] = stamp(NOW - timedelta(hours=26))
        self.assertEqual([], self.errors())
        self.bundle['backup']['completed_at'] = stamp(NOW - timedelta(hours=26, seconds=1))
        self.assertTrue(self.errors())

    def test_window_reserves_rehearsal_time_and_ten_minutes(self):
        self.bundle['maintenance']['starts_at'] = stamp(NOW - timedelta(minutes=15))
        self.bundle['maintenance']['ends_at'] = stamp(NOW + timedelta(minutes=15))
        self.assertEqual([], self.errors())
        self.bundle['maintenance']['starts_at'] = stamp(NOW - timedelta(minutes=15, seconds=1))
        self.bundle['maintenance']['ends_at'] = stamp(NOW + timedelta(minutes=15) - timedelta(seconds=1))
        self.assertTrue(self.errors())

    def test_report_hash_missing_escape_symlink_and_size_are_blocked(self):
        record = self.bundle['build']['report']
        record['sha256'] = '0' * 64
        self.assertTrue(self.errors())
        record['sha256'] = self.bundle['smoke']['report']['sha256']
        with tempfile.TemporaryDirectory() as external:
            outside = Path(external) / 'report.txt'
            outside.write_bytes((self.root / 'report.txt').read_bytes())
            (self.root / 'link.txt').symlink_to(outside)
            for path in ('missing.txt', '../report.txt', str(outside), 'link.txt', '\x00'):
                record['path'] = path
                self.assertTrue(self.errors())
        record['path'] = 'report.txt'
        (self.root / 'report.txt').write_bytes(b'')
        self.assertTrue(self.errors())
        with (self.root / 'report.txt').open('wb') as report:
            report.truncate(4 * 1024 * 1024 + 1)
        self.assertTrue(self.errors())

    def test_unknown_fields_and_malformed_values_never_echo_contents(self):
        self.bundle['candidate']['database_url'] = 'SECRET-CONNECTION-STRING'
        self.assertNotIn('SECRET', str(self.errors()))
        self.assertTrue(self.errors())
        for section in preflight.SCHEMAS:
            original = self.bundle[section]
            self.bundle[section] = None
            self.assertTrue(self.errors())
            self.bundle[section] = original

    def test_example_is_blocked_by_cli_without_secrets_or_tracebacks(self):
        script = Path(preflight.__file__)
        result = subprocess.run([sys.executable, str(script), str(script.with_name('evidence.example.json'))],
                                capture_output=True, text=True, check=False)
        self.assertEqual(1, result.returncode)
        self.assertIn('BLOCKED', result.stderr)
        self.assertNotIn('Traceback', result.stderr)
        self.assertNotIn('checks passed', result.stdout)

    def test_cli_rejects_duplicate_keys_and_invalid_json_without_echo(self):
        path = self.root / 'bad.json'
        for value in ('{"format":1,"format":1}', 'NaN', '{"SECRET":"value"', '[]'):
            path.write_text(value)
            result = subprocess.run([sys.executable, preflight.__file__, str(path)],
                                    capture_output=True, text=True, check=False)
            self.assertEqual(1, result.returncode)
            self.assertNotIn('SECRET', result.stderr)
            self.assertNotIn('Traceback', result.stderr)


if __name__ == '__main__':
    unittest.main()

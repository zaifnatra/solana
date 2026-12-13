"""Failure-path tests for PostgreSQL backup jobs; no cloud credentials required."""
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest
import uuid
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("database_backup", Path(__file__).parent / "database" / "backup.py")
backup = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backup)


class Store:
    prefix = "postgres/v1"

    def __init__(self, fail=None):
        self.objects = {}
        self.calls = []
        self.fail = fail

    def upload(self, path, key):
        self.calls.append(key)
        if len(self.calls) == self.fail:
            raise backup.JobError("injected upload failure")
        self.objects[key] = Path(path).read_bytes()

    def download(self, key, path):
        Path(path).write_bytes(self.objects[key])


class BackupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="mtl-backup-tests-")
        self.addCleanup(self.temp.cleanup)
        self.work = Path(self.temp.name)
        self.env = {"MTL_BACKUP_STATE_DIR": str(self.work / "state"),
                    "MTL_BACKUP_WORK_DIR": str(self.work)}

    def fake_command(self, args, **_kwargs):
        if args[0] == "pg_dump":
            Path(args[args.index("--file") + 1]).write_bytes(b"PGDMP-test-fixture")
        return b""

    def make_dump(self, store):
        with patch.object(backup, "run", self.fake_command), patch.object(backup, "database_env", return_value={}):
            backup.dump({}, self.work, store, 1024)

    def test_upload_marker_is_last_and_failed_upload_keeps_previous_backup(self):
        for failure in (1, 2, 3):
            with self.subTest(failure=failure):
                store = Store(fail=failure)
                store.objects[store.prefix + "/latest.json"] = b"previous"
                with self.assertRaises(backup.JobError):
                    self.make_dump(store)
                self.assertEqual(store.objects[store.prefix + "/latest.json"], b"previous")
        store = Store()
        self.make_dump(store)
        self.assertTrue(store.calls[0].endswith(".dump"))
        self.assertEqual(store.calls[-1], "postgres/v1/latest.json")
        manifest = json.loads(store.objects[store.calls[-1]])
        backup.validate_manifest(manifest, store.prefix, 1024)
        self.assertEqual(manifest["sha256"], backup.digest(self.work / "backup.dump"))

    def test_restore_refuses_corrupted_dump_before_starting_database(self):
        store = Store()
        self.make_dump(store)
        store.objects[store.calls[0]] = b"corrupted"
        with patch.object(backup, "temporary_postgres") as start:
            with self.assertRaises(backup.JobError):
                backup.restore({}, self.work, store, 1024)
            start.assert_not_called()

    def test_manifest_rejects_outside_keys_bad_hashes_sizes_and_timestamps(self):
        store = Store()
        self.make_dump(store)
        manifest = json.loads(store.objects[store.calls[-1]])
        for change in ({"key": "../secret"}, {"key": "s3://other/file"}, {"sha256": "bad"},
                       {"bytes": True}, {"bytes": 0}, {"bytes": 1025}, {"created_at": -1},
                       {"created_at": int(time.time()) + 3600}, {"version": 2}):
            with self.subTest(change=change), self.assertRaises(backup.JobError):
                backup.validate_manifest(dict(manifest, **change), store.prefix, 1024)

    def test_restore_requires_a_fresh_dump_and_successful_audit(self):
        store = Store()
        self.make_dump(store)
        manifest = json.loads(store.objects[store.calls[-1]])
        old = dict(manifest, created_at=int(time.time()) - 27 * 3600)
        store.objects[store.calls[-1]] = json.dumps(old).encode()
        with self.assertRaises(backup.JobError):
            backup.restore({}, self.work, store, 1024)
        store.objects[store.calls[-1]] = json.dumps(manifest).encode()
        calls = []

        @contextlib.contextmanager
        def local(_work):
            yield {"PGHOST": "/tmp/isolated"}

        def commands(args, **kwargs):
            calls.append((args, kwargs))
            if args[0] == "mtl-audit":
                raise backup.JobError("audit failed")

        with patch.object(backup, "temporary_postgres", local), patch.object(backup, "run", commands):
            with self.assertRaises(backup.JobError):
                backup.restore({}, self.work, store, 1024)
        self.assertIn("--single-transaction", calls[0][0])
        self.assertEqual(calls[-1][0], ["mtl-audit", "check-db"])
        self.assertIn("host=/tmp/isolated", calls[-1][1]["env"]["MTL_DATABASE_URL"])

    def test_failure_metrics_keep_last_success_and_do_not_include_secrets(self):
        state = self.work / "state"
        state.mkdir()
        backup.atomic_json(state / "dump.json", {"last_success": 1234, "success": 1})
        with patch.object(backup, "Storage"), patch.object(backup, "dump", side_effect=backup.JobError("private-password")):
            with self.assertRaises(backup.JobError):
                backup.job("dump", self.env)
        record = backup.read_json(state / "dump.json")
        self.assertEqual(record["last_success"], 1234)
        self.assertEqual(record["success"], 0)
        output = backup.metrics(state)
        self.assertNotIn("private-password", output)
        self.assertIn('mtl_database_job_last_success{job_type="dump"} 1234', output)
        self.assertGreater(record["last_attempt"], 0)

    def test_overlapping_jobs_fail_before_running_or_changing_status(self):
        state = self.work / "state"
        state.mkdir()
        with (state / "job.lock").open("w") as held:
            backup.fcntl.flock(held, backup.fcntl.LOCK_EX)
            with self.assertRaises(backup.JobError), patch.object(backup, "Storage") as storage:
                backup.job("restore", self.env)
            storage.assert_not_called()
            self.assertFalse((state / "restore.json").exists())

    def test_pgpass_is_private_and_dump_cannot_disable_tls_or_use_writer_role(self):
        secret = self.work / "secret"
        secret.write_text("private-password")
        ca = self.work / "ca.crt"
        ca.write_text("test CA")
        env = dict(PGHOST="private.example", PGDATABASE="mtl", PGUSER="mtl_audit",
                   PGSSLMODE="verify-full", PGSSLROOTCERT=str(ca), MTL_PGPASS_FILE=str(secret),
                   PGPASSWORD="discard", PGSERVICE="discard")
        result = backup.database_env(env, self.work)
        self.assertNotIn("PGPASSWORD", result)
        self.assertNotIn("PGSERVICE", result)
        self.assertEqual(Path(result["PGPASSFILE"]).stat().st_mode & 0o777, 0o600)
        for change in ({"PGSSLMODE": "disable"}, {"PGUSER": "mtl_owner"}):
            with self.assertRaises(backup.JobError):
                backup.database_env(dict(env, **change), self.work)

    def test_r2_requires_https_scoped_credentials_and_no_embedded_auth(self):
        credentials = self.work / "aws"
        credentials.write_text("[default]\naws_access_key_id=test\naws_secret_access_key=test\n")
        env = dict(MTL_R2_ENDPOINT="https://" + "a" * 32 + ".r2.cloudflarestorage.com",
                   MTL_R2_BUCKET="mtl-backups", AWS_SHARED_CREDENTIALS_FILE=str(credentials),
                   AWS_ACCESS_KEY_ID="unexpected", AWS_SECRET_ACCESS_KEY="unexpected")
        store = backup.Storage(env)
        self.assertNotIn("AWS_SECRET_ACCESS_KEY", store.env)
        for endpoint in ("http://example.test", "https://user:pass@example.test", "https://example.test"):
            with self.assertRaises(backup.JobError):
                backup.Storage(dict(env, MTL_R2_ENDPOINT=endpoint))

    def test_restore_cleanup_runs_on_failed_restore(self):
        calls = []
        with patch.object(backup, "run", side_effect=lambda args, **kwargs: calls.append(args)):
            with self.assertRaises(RuntimeError):
                with backup.temporary_postgres(self.work):
                    raise RuntimeError("restore failure")
        self.assertEqual(calls[-1][-1], "stop")
        self.assertIn("listen_addresses=''", calls[1][calls[1].index("-o") + 1])

    def test_numeric_metrics_cannot_inject_labels_or_nonfinite_samples(self):
        backup.atomic_json(self.work / "dump.json", {"success": "private\nmetric 1", "last_success": -1})
        output = backup.metrics(self.work)
        self.assertNotIn("private", output)
        self.assertIn('mtl_database_job_success{job_type="dump"} 0', output)

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose is validated in CI")
    def test_database_compose_override_resolves_without_credentials(self):
        env = dict(os.environ, MTL_IMAGE="mtl:ci", MTL_DOMAIN="example.test",
                   ACME_EMAIL="test@example.test", GRAFANA_CLOUD_PROM_USER="0",
                   GRAFANA_CLOUD_PROM_URL="https://metrics.example.test/api/prom/push",
                   MTL_PGHOST="private.example.test",
                   MTL_R2_ENDPOINT="https://" + "a" * 32 + ".r2.cloudflarestorage.com")
        subprocess.run(["docker", "compose", "-f", "compose.production.yaml",
                        "-f", "compose.monitoring-agents.yaml", "-f", "deploy/database/compose.yaml",
                        "config", "--quiet"], env=env, cwd=Path(__file__).resolve().parents[1], check=True)

    @unittest.skipUnless(shutil.which("docker"), "PostgreSQL 18 container acceptance runs in CI")
    def test_worker_image_restores_a_real_trade_without_network_or_credentials(self):
        tag = "mtl-recovery-test-" + uuid.uuid4().hex
        app, worker = tag + "-app", tag + "-worker"
        root = Path(__file__).resolve().parents[1]

        def checked(args, timeout):
            result = subprocess.run(args, cwd=root, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, timeout=timeout, text=True)
            self.assertEqual(result.returncode, 0, result.stdout[-6000:])
            return result.stdout

        try:
            checked(["docker", "build", "-t", app, "."], 1200)
            checked(["docker", "build", "-f", "deploy/database/Dockerfile", "--target", "verify",
                     "--build-arg", "MTL_IMAGE=" + app, "-t", worker, "."], 600)
            output = checked(["docker", "run", "--rm", "--network", "none", "--read-only",
                              "--tmpfs", "/tmp:size=256m,nosuid,noexec", "--memory", "512m",
                              "--cpus", "0.5", "--pids-limit", "96", "--cap-drop", "ALL",
                              "--security-opt", "no-new-privileges:true", worker], 180)
            self.assertIn('"populated_dump_restore_audit": "passed"', output)
        finally:
            subprocess.run(["docker", "image", "rm", worker, app], cwd=root,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60)


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Verify roles and a populated dump/restore using two throwaway local clusters.

Requires PostgreSQL binaries, mtl-service and mtl-audit on PATH. No remote database,
cloud access, Docker daemon or user database is used. R2 is a local file adapter.
"""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
import uuid

import backup


class LocalObjects:
    prefix = "postgres/v1"

    def __init__(self, root):
        self.root = root

    def upload(self, path, key):
        target = self.root / key
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, target)

    def download(self, key, path):
        shutil.copyfile(self.root / key, path)


def main():
    started = time.monotonic()
    repo = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory(prefix="mtl-recovery-") as directory:
        root = Path(directory)
        source = root / "source"
        source.mkdir()
        with backup.temporary_postgres(source) as admin:
            def sql(statement=None, file=None, role=None, env=admin):
                args = ["psql", "-X", "-v", "ON_ERROR_STOP=1", "-At"]
                if role:
                    args += ["-c", f"SET ROLE {role}"]
                if file:
                    args += ["-f", str(file)]
                if statement:
                    args += ["-c", statement]
                return backup.run(args, env=env)

            sql("CREATE ROLE local_operator LOGIN CREATEROLE; ALTER DATABASE restore OWNER TO local_operator")
            # Match a managed operator: CREATEROLE and database ownership, no SU.
            sql(file=repo / "deploy/database/roles.sql", env=dict(admin, PGUSER="local_operator"))
            sql(role="mtl_owner", file=repo / "service/migrations/pg/005_baseline.sql")
            sql(role="mtl_owner", file=repo / "deploy/database/grants.sql")
            # These cluster-wide counters remain readable without pg_monitor;
            # filtering pg_stat_activity details would hide other users' rows.
            observed = sql("SELECT COALESCE(sum(numbackends),0) FROM pg_stat_database",
                           env=dict(admin, PGUSER="mtl_monitor"))
            if int(observed.strip()) < 1:
                raise backup.JobError("monitor cannot observe connection count")
            for role, statement in (
                ("mtl_app", "CREATE TABLE forbidden(id int)"),
                ("mtl_app", "INSERT INTO schema_migrations(version) VALUES(6)"),
                ("mtl_audit", "UPDATE markets SET supply=1"),
                ("mtl_monitor", "SELECT token_hash FROM accounts"),
            ):
                try:
                    sql(statement, env=dict(admin, PGUSER=role))
                except backup.JobError:
                    pass
                else:
                    raise backup.JobError("role isolation failed")

            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            app_env = dict(admin, MTL_DATABASE_URL=f"host={admin['PGHOST']} port=55432 user=mtl_app dbname=restore sslmode=disable",
                           MTL_ALLOW_INSECURE_LOCAL_DB="1", MTL_BIND=f"127.0.0.1:{port}",
                           MTL_DATABASE_POOL_SIZE="2")
            app_env.pop("MTL_METRICS_BIND", None)
            app_env.pop("MTL_DATABASE_CA_FILE", None)
            service = subprocess.Popen(["mtl-service"], env=app_env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                base = f"http://127.0.0.1:{port}"
                for _ in range(100):
                    try:
                        with urllib.request.urlopen(base + "/readyz", timeout=1):
                            break
                    except urllib.error.URLError:
                        if service.poll() is not None:
                            raise backup.JobError("fixture service failed")
                        time.sleep(0.1)
                else:
                    raise backup.JobError("fixture startup timeout")

                def post(path, body, token=None):
                    headers = {"Content-Type": "application/json"}
                    if token:
                        headers["Authorization"] = f"Bearer {token}"
                    request = urllib.request.Request(base + path, data=json.dumps(body).encode(), headers=headers)
                    with urllib.request.urlopen(request, timeout=10) as response:
                        return json.load(response)

                token = post("/api/v1/sessions", {})["token"]
                post("/api/v1/orders", {"symbol": "ECHO", "side": "buy", "quantity": 3,
                     "limit_lamports": 100_000_000_000, "expires_at": int(time.time()) + 30,
                     "idempotency_key": str(uuid.uuid4())}, token)
            finally:
                service.terminate()
                try:
                    service.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    service.kill()
                    service.wait()

            dump_work = root / "dump"
            restore_work = root / "restore"
            dump_work.mkdir()
            restore_work.mkdir()
            pgpass = root / "pgpass"
            pgpass.write_text("# Local Unix socket fixture uses trust auth.\n")
            ca = root / "ca.crt"
            ca.write_text("# SSL is not used for this isolated Unix socket fixture.\n")
            env = dict(admin, PGUSER="mtl_audit", PGSSLMODE="verify-full", PGSSLROOTCERT=str(ca),
                       MTL_PGPASS_FILE=str(pgpass))
            objects = LocalObjects(root / "objects")
            backup.dump(env, dump_work, objects, 10 * 1024**2)
            backup.restore(env, restore_work, objects, 10 * 1024**2)
    print(json.dumps({"roles": "passed", "populated_dump_restore_audit": "passed",
                      "r2_transport": "local adapter only", "seconds": round(time.monotonic() - started, 2)}))


if __name__ == "__main__":
    main()

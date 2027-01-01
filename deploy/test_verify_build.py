"""Runs scripts/verify-build.sh with stand-in build tools. No container or compiler runs."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts/verify-build.sh"
OTHER_ID = "6u5WSFkQrEFdKPXe8HsBfKVBkqMJj5ztDjj3Zw8hP7H1"

# The stand-in "build" output is the program source, so the hash follows the program ID.
# Like the real container, it leaves target/ unwritable for the host user.
SOLANA_VERIFY = r"""#!/usr/bin/env bash
set -euo pipefail
case $1 in
  --version) echo 'solana-verify 0.6.2' ;;
  build)
    echo "$*" >> "$CALLS"
    mkdir -p target/deploy
    cp programs/sol_proj/src/lib.rs target/deploy/sol_proj.so
    if [[ -n ${DRIFT:-} ]]; then echo "$PWD" >> target/deploy/sol_proj.so; fi
    chmod 555 target ;;
  get-executable-hash) python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read()).hexdigest())' "$2" ;;
esac
"""
ANCHOR = r"""#!/usr/bin/env bash
set -euo pipefail
[[ $1 == --version ]] && { echo 'anchor-cli 0.32.3'; exit; }
mkdir -p target/idl
id=$(grep -oE 'declare_id!\("[^"]+' programs/sol_proj/src/lib.rs | cut -d'"' -f2)
while [[ $1 != --out ]]; do shift; done
printf '{"address":"%s"}' "${IDL_ID:-$id}" > "$2"
"""
# Stands in for root inside the container.
DOCKER = r"""#!/usr/bin/env bash
for arg; do [[ $arg == *:/cleanup ]] && chmod -R u+w "${arg%:/cleanup}"; done
"""


class VerifyBuild(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name).resolve()
        for name, body in (("solana-verify", SOLANA_VERIFY), ("anchor", ANCHOR), ("docker", DOCKER)):
            path = self.base / "bin" / name
            path.parent.mkdir(exist_ok=True)
            path.write_text(body)
            path.chmod(0o755)
        (self.base / "tmp").mkdir()
        self.output = self.base / "output"

    def run_script(self, *args, **env):
        path = f"{self.base / 'bin'}{os.pathsep}{os.environ['PATH']}"
        return subprocess.run(
            ["bash", str(SCRIPT), str(self.output), *args], capture_output=True, text=True, check=False,
            env={**os.environ, "PATH": path, "TMPDIR": str(self.base / "tmp"),
                 "CALLS": str(self.base / "calls"), **env})

    def assert_failed(self, result, message):
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(message, result.stderr)
        self.assertEqual(list(self.output.iterdir()), [])

    def test_matching_builds_publish_the_artifact(self):
        result = self.run_script("")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual({p.name for p in self.output.iterdir()}, {"sol_proj.so", "sol_proj.json", "build.json"})
        metadata = json.loads((self.output / "build.json").read_text())
        head = subprocess.check_output(["git", "-C", str(ROOT), "rev-parse", "HEAD"], text=True).strip()
        self.assertEqual(metadata["commit"], head)
        self.assertEqual(metadata["architecture"], "v3")
        calls = (self.base / "calls").read_text().splitlines()
        self.assertEqual(len(calls), 2)
        for call in calls:
            self.assertIn("--arch v3", call)
            self.assertIn(metadata["image"], call)
        self.assertEqual(list((self.base / "tmp").iterdir()), [], "temporary files were left behind")

    def test_program_id_override_reaches_the_build_and_idl(self):
        result = self.run_script(OTHER_ID)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads((self.output / "build.json").read_text())["program_id"], OTHER_ID)
        self.assertEqual(json.loads((self.output / "sol_proj.json").read_text())["address"], OTHER_ID)
        source = (self.output / "sol_proj.so").read_text()
        self.assertEqual(re.findall(r'declare_id!\("([^"]+)"\)', source), [OTHER_ID])

    def test_different_builds_publish_nothing(self):
        self.assert_failed(self.run_script(DRIFT="1"), "different executable hashes")

    def test_idl_for_another_program_publishes_nothing(self):
        self.assert_failed(self.run_script(IDL_ID=OTHER_ID), "does not match the build")

    def test_invalid_program_ids_are_rejected(self):
        for value in ("not-base58!", "1" * 31, "z" * 44, OTHER_ID + '");'):
            with self.subTest(value=value):
                self.assert_failed(self.run_script(value), "public program ID")

    def test_output_directory_must_be_empty(self):
        self.output.mkdir()
        (self.output / "old").write_text("keep")
        result = self.run_script()
        self.assertEqual(result.returncode, 2)
        self.assertEqual((self.output / "old").read_text(), "keep")


if __name__ == "__main__":
    unittest.main()

"""Offline unit, CLI, and cross-tool consistency tests for scout/devnet (v2)."""

from __future__ import annotations

import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from scout.devnet import (
    DEVNET_GENESIS_HASH,
    FROZEN_IDL_SHA256_V2,
    FROZEN_PROGRAM_ID_V2,
    MAINNET_GENESIS_HASH,
    SNAPSHOT_SCHEMA_VERSION,
    build_archive_proof,
    canonicalize_snapshot,
    classify_incident,
    derive_config_pda,
    derive_season_pda,
    rehearse_season_reset,
    validate_idl_document,
    validate_manifest,
    validate_snapshot,
    validate_snapshot_against_manifest,
    verify_archive_proof,
    verify_observed_cluster_state,
    verify_rollback_posture,
)
from scout.devnet.cli import main as cli_main

ROOT = Path(__file__).resolve().parents[2]
FIXTURES = Path(__file__).resolve().parent / "fixtures"
CHECKED_IN_IDL = ROOT / "scout/programs/scout_game/idl/scout_game.json"


def load_fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


class DevnetV2Test(unittest.TestCase):
    def test_checked_in_idl_matches_pinned_v2_contract(self) -> None:
        raw = CHECKED_IN_IDL.read_bytes()
        parsed = json.loads(raw.decode("utf-8"))
        res = validate_idl_document(
            parsed,
            expected_program_id=FROZEN_PROGRAM_ID_V2,
            raw_bytes=raw,
            expected_idl_sha256=FROZEN_IDL_SHA256_V2,
        )
        self.assertTrue(res["ok"], res["errors"])

        # Forbidden instruction name is rejected.
        bad_idl = copy.deepcopy(parsed)
        bad_idl["instructions"].append({"name": "transfer_badge"})
        bad_res = validate_idl_document(bad_idl, expected_program_id=FROZEN_PROGRAM_ID_V2)
        self.assertFalse(bad_res["ok"])
        self.assertTrue(any("forbidden instruction" in e for e in bad_res["errors"]))

    def test_fixtures_validate_cleanly(self) -> None:
        s1_man = load_fixture("season-1-manifest.v2.json")
        s1_obs = load_fixture("season-1-observed.v2.json")
        s1_snap = load_fixture("season-1-snapshot.v2.json")
        s2_man = load_fixture("season-2-manifest.v2.json")
        s2_snap = load_fixture("season-2-fresh-snapshot.v2.json")

        self.assertTrue(validate_manifest(s1_man, idl_path=CHECKED_IN_IDL)["ok"])
        self.assertTrue(validate_manifest(s2_man, idl_path=CHECKED_IN_IDL)["ok"])
        self.assertTrue(verify_observed_cluster_state(s1_man, s1_obs)["ok"])
        self.assertTrue(validate_snapshot_against_manifest(s1_snap, s1_man)["ok"])
        self.assertTrue(validate_snapshot_against_manifest(s2_snap, s2_man)["ok"])

        # Verify rollback posture on frozen Season 1.
        rb = verify_rollback_posture(s1_man, s1_snap, s1_obs)
        self.assertTrue(rb["ok"], rb["errors"])
        self.assertEqual(rb["existing_badges_preserved"], 3)

        # Verify scheduled rollover rehearsal from Season 1 -> Season 2.
        reset = rehearse_season_reset(
            s1_man, s1_snap, s2_man, s2_snap, reset_reason="scheduled_rollover"
        )
        self.assertTrue(reset["ok"], reset["errors"])
        self.assertTrue(verify_archive_proof(reset["archive_proof"], s1_snap)["ok"])

    def test_manifest_requires_two_free_badges(self) -> None:
        base = load_fixture("season-1-manifest.v2.json")
        for limit in ("1", "3"):
            for field in ("season", "limits"):
                manifest = copy.deepcopy(base)
                manifest[field]["free_badge_limit"] = limit
                result = validate_manifest(manifest)
                self.assertFalse(result["ok"])
                self.assertIn(f"{field}.free_badge_limit must be 2", result["errors"])

    def test_refuses_mainnet_testnet_and_unknown_networks(self) -> None:
        base = load_fixture("season-1-manifest.v2.json")

        for bad_cluster in ("mainnet", "mainnet-beta", "testnet", "staging", "customnet"):
            m = copy.deepcopy(base)
            m["cluster"] = bad_cluster
            res = validate_manifest(m)
            self.assertFalse(res["ok"], f"cluster {bad_cluster} should be rejected")

        m_mainnet_genesis = copy.deepcopy(base)
        m_mainnet_genesis["genesis_hash"] = MAINNET_GENESIS_HASH
        res = validate_manifest(m_mainnet_genesis)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Forbidden genesis_hash" in e for e in res["errors"]))

        snap = load_fixture("season-1-snapshot.v2.json")
        snap["cluster"] = "unknown-net"
        self.assertFalse(validate_snapshot(snap)["ok"])

    def test_refuses_authority_collision_and_pda_mismatch(self) -> None:
        m = load_fixture("season-1-manifest.v2.json")
        m["authorities"]["extra_approver"] = m["authorities"]["approver"]
        res = validate_manifest(m)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Authority separation" in e for e in res["errors"]))

        m2 = load_fixture("season-1-manifest.v2.json")
        m2["pdas"]["season"] = derive_season_pda(FROZEN_PROGRAM_ID_V2, 99)[0]
        res2 = validate_manifest(m2)
        self.assertFalse(res2["ok"])
        self.assertTrue(any("pdas.season mismatch" in e for e in res2["errors"]))

        cfg_pda, _ = derive_config_pda(FROZEN_PROGRAM_ID_V2)
        self.assertEqual(cfg_pda, load_fixture("season-1-manifest.v2.json")["pdas"]["config"])

    def test_snapshot_invariants_reject_gaps_limits_and_tampering(self) -> None:
        snap = load_fixture("season-1-snapshot.v2.json")
        self.assertEqual(snap["schemaVersion"], SNAPSHOT_SCHEMA_VERSION)

        # Tampered hash fails.
        tampered = copy.deepcopy(snap)
        tampered["snapshotSha256"] = "0" * 64
        self.assertFalse(validate_snapshot(tampered)["ok"])

        # Badge numbering gap fails.
        gap = copy.deepcopy(snap)
        gap["badges"][0]["number"] = "5"
        gap = canonicalize_snapshot(gap)
        self.assertFalse(gap["invariants"]["ok"])
        self.assertTrue(any("numbering gap" in e for e in gap["invariants"]["errors"]))

        # Free badge limit exceeded fails.
        over = copy.deepcopy(snap)
        over["players"][0]["freeBadgesUsed"] = "3"
        over = canonicalize_snapshot(over)
        self.assertFalse(over["invariants"]["ok"])
        self.assertTrue(any("exceeded freeBadgeLimit" in e for e in over["invariants"]["errors"]))

        for limit in ("1", "3"):
            wrong_limit = copy.deepcopy(snap)
            wrong_limit["season"]["freeBadgeLimit"] = limit
            result = canonicalize_snapshot(wrong_limit)
            self.assertFalse(result["invariants"]["ok"])
            self.assertIn("season.freeBadgeLimit must be 2", result["invariants"]["errors"])

    def test_incident_triage_and_archive_proof(self) -> None:
        s1_man = load_fixture("season-1-manifest.v2.json")
        s1_obs = load_fixture("season-1-observed.v2.json")
        s1_snap = load_fixture("season-1-snapshot.v2.json")

        self.assertEqual(classify_incident(s1_man, s1_obs)["classification"], "healthy")

        outage = {**s1_obs, "rpc_reachable": False}
        res_outage = classify_incident(s1_man, outage)
        self.assertEqual(res_outage["classification"], "rpc_outage")
        self.assertFalse(res_outage["auto_reissue_allowed"])

        missing = {**s1_obs, "account_missing": True}
        self.assertEqual(classify_incident(s1_man, missing)["classification"], "missing_account")

        mainnet_obs = {**s1_obs, "genesis_hash": MAINNET_GENESIS_HASH}
        self.assertEqual(
            classify_incident(s1_man, mainnet_obs)["classification"], "forbidden_genesis"
        )

        # Unconfirmed genesis change requires operator confirmation.
        other_genesis = "11111111111111111111111111111112"
        changed = {**s1_obs, "genesis_hash": other_genesis}
        self.assertEqual(
            classify_incident(s1_man, changed)["classification"], "genesis_changed_unconfirmed"
        )
        confirmed = classify_incident(
            s1_man, changed, operator_confirmed_genesis=other_genesis
        )
        self.assertEqual(confirmed["classification"], "genesis_reset_confirmed")
        self.assertTrue(confirmed["reset_confirmed"])

        # Archive proof fails when season is not paused (unless unplanned_reset=True).
        running_snap = copy.deepcopy(s1_snap)
        running_snap["season"]["backingPaused"] = False
        running_snap = canonicalize_snapshot(running_snap)
        self.assertFalse(build_archive_proof(s1_man, running_snap)["ok"])
        unplanned = build_archive_proof(s1_man, running_snap, unplanned_reset=True)
        self.assertTrue(unplanned["ok"])
        self.assertEqual(unplanned["archive"]["status"], "archived_unplanned_reset_evidence")

    def test_snapshot_hash_matches_js_validator_implementation(self) -> None:
        snap_path = FIXTURES / "season-1-snapshot.v2.json"
        js_check = subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                (
                    "import { readFileSync } from 'node:fs';"
                    "import { validateSnapshot } from './scout/validator/src/snapshot.js';"
                    "const s = JSON.parse(readFileSync(process.argv[1], 'utf8'));"
                    "const r = validateSnapshot(s);"
                    "console.log(JSON.stringify(r));"
                    "process.exit(r.ok ? 0 : 1);"
                ),
                str(snap_path),
            ],
            cwd=ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(js_check.returncode, 0, js_check.stderr + js_check.stdout)
        parsed = json.loads(js_check.stdout)
        self.assertEqual(parsed["snapshotSha256"], load_fixture("season-1-snapshot.v2.json")["snapshotSha256"])

    def test_cli_commands_succeed_on_v2_fixtures(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_archive = Path(tmp) / "archive.json"
            self.assertEqual(
                cli_main(
                    [
                        "validate-manifest",
                        "--manifest",
                        str(FIXTURES / "season-1-manifest.v2.json"),
                        "--idl",
                        str(CHECKED_IN_IDL),
                    ]
                ),
                0,
            )
            self.assertEqual(
                cli_main(
                    [
                        "validate-snapshot",
                        "--snapshot",
                        str(FIXTURES / "season-1-snapshot.v2.json"),
                        "--manifest",
                        str(FIXTURES / "season-1-manifest.v2.json"),
                    ]
                ),
                0,
            )
            self.assertEqual(
                cli_main(
                    [
                        "verify-observed",
                        "--manifest",
                        str(FIXTURES / "season-1-manifest.v2.json"),
                        "--observed",
                        str(FIXTURES / "season-1-observed.v2.json"),
                    ]
                ),
                0,
            )
            self.assertEqual(
                cli_main(
                    [
                        "rehearse-reset",
                        "--prev-manifest",
                        str(FIXTURES / "season-1-manifest.v2.json"),
                        "--prev-snapshot",
                        str(FIXTURES / "season-1-snapshot.v2.json"),
                        "--next-manifest",
                        str(FIXTURES / "season-2-manifest.v2.json"),
                        "--next-snapshot",
                        str(FIXTURES / "season-2-fresh-snapshot.v2.json"),
                        "--reason",
                        "scheduled_rollover",
                        "--out-archive",
                        str(out_archive),
                    ]
                ),
                0,
            )
            self.assertTrue(out_archive.is_file())
            self.assertEqual(
                cli_main(
                    [
                        "check-rollback",
                        "--manifest",
                        str(FIXTURES / "season-1-manifest.v2.json"),
                        "--snapshot",
                        str(FIXTURES / "season-1-snapshot.v2.json"),
                        "--observed",
                        str(FIXTURES / "season-1-observed.v2.json"),
                    ]
                ),
                0,
            )

        # Ensure devnet genesis constant matches Solana Devnet.
        self.assertEqual(DEVNET_GENESIS_HASH, "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG")


if __name__ == "__main__":
    unittest.main()

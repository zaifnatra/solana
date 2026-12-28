"""Offline unit and rehearsal tests for scout/devnet (#98).

Requires zero network access, zero Solana CLI invocations, and zero third-party packages.
"""

from __future__ import annotations

import copy
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from scout.devnet import (
    DEVNET_GENESIS_HASH,
    DEVNET_RPC,
    FROZEN_IDL_SHA256_V1,
    FROZEN_PROGRAM_ID_V1,
    INITIAL_GRANT,
    MAINNET_GENESIS_HASH,
    build_archive_proof,
    buy_cost,
    canonicalize_snapshot,
    classify_incident,
    fee,
    rehearse_season_reset,
    reserve_for_supply,
    sell_refund,
    validate_idl_document,
    validate_manifest,
    validate_snapshot,
    validate_snapshot_against_manifest,
    verify_archive_proof,
    verify_conservation,
    verify_observed_cluster_state,
    verify_rollback_posture,
)
from scout.devnet import cli
from scout.devnet.constants import (
    REQUIRED_ACCOUNTS_V1,
    REQUIRED_EVENTS_V1,
    REQUIRED_INSTRUCTIONS_V1,
    TESTNET_GENESIS_HASH,
    U64_MAX,
)

FIXTURES = Path(__file__).resolve().parent / "fixtures"


def load_fixture(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text(encoding="utf-8"))


def make_valid_idl(program_id: str = FROZEN_PROGRAM_ID_V1) -> dict:
    return {
        "address": program_id,
        "metadata": {"name": "scout_game", "version": "0.1.0", "spec": "0.1.0"},
        "instructions": [{"name": name} for name in sorted(REQUIRED_INSTRUCTIONS_V1)],
        "accounts": [{"name": name} for name in sorted(REQUIRED_ACCOUNTS_V1)],
        "events": [{"name": name} for name in sorted(REQUIRED_EVENTS_V1)],
    }


class CurveAndGoldenVectorTests(unittest.TestCase):
    def test_matches_v1_golden_vectors(self):
        # First unit buy & sell round-trip (#96 golden vector)
        self.assertEqual(buy_cost(0, 1), 500_000)
        self.assertEqual(fee(500_000), 25_000)
        self.assertEqual(sell_refund(1, 1), 500_000)
        self.assertEqual(INITIAL_GRANT - 525_000 + 475_000, 9_999_950_000)

        # Additional golden points from #96 vectors/v1.json
        self.assertEqual(buy_cost(0, 10), 50_000_000)
        self.assertEqual(buy_cost(7, 13), 175_500_000)
        self.assertEqual(buy_cost(999, 25), 25_287_500_000)
        self.assertEqual(buy_cost(99_999, 1), 99_999_500_000)
        self.assertEqual(sell_refund(100_000, 100_000), 5_000_000_000_000_000)
        self.assertEqual(reserve_for_supply(10), 50_000_000)
        self.assertEqual(reserve_for_supply(0), 0)

    def test_overflow_and_underflow_return_none(self):
        self.assertIsNone(buy_cost(U64_MAX, 1))
        self.assertIsNone(buy_cost(0, U64_MAX))
        self.assertIsNone(sell_refund(5, 6))
        self.assertIsNone(buy_cost(-1, 1))


class ManifestValidationTests(unittest.TestCase):
    def setUp(self):
        self.manifest = load_fixture("season-1-manifest.v1.json")
        self.observed = load_fixture("season-1-observed.v1.json")

    def test_valid_devnet_fixture_passes(self):
        res = validate_manifest(self.manifest)
        self.assertTrue(res["ok"], res["errors"])
        self.assertRegex(res["manifest_sha256"], r"^[0-9a-f]{64}$")

    def test_rejects_mainnet_testnet_and_unsupported_clusters(self):
        cases = [
            ("cluster", "mainnet"),
            ("cluster", "mainnet-beta"),
            ("cluster", "testnet"),
            ("cluster", "customnet"),
            ("rpc_url", "https://api.mainnet-beta.solana.com"),
            ("rpc_url", "https://custom-rpc.example.com"),
            ("genesis_hash", MAINNET_GENESIS_HASH),
            ("genesis_hash", TESTNET_GENESIS_HASH),
            ("genesis_hash", "1" * 44),
        ]
        for field, bad_value in cases:
            m = copy.deepcopy(self.manifest)
            m[field] = bad_value
            res = validate_manifest(m)
            self.assertFalse(res["ok"], f"Expected failure for {field}={bad_value}")

    def test_localnet_requires_explicit_opt_in_and_loopback_rpc(self):
        m = copy.deepcopy(self.manifest)
        m["cluster"] = "localnet"
        m["rpc_url"] = "http://127.0.0.1:18899"
        m["genesis_hash"] = "LocNet11111111111111111111111111111111111111"

        self.assertFalse(validate_manifest(m, allow_localnet=False)["ok"])
        self.assertTrue(validate_manifest(m, allow_localnet=True)["ok"])

        # Localnet must still reject mainnet genesis, devnet genesis, and non-loopback RPC
        for field, val in [
            ("genesis_hash", MAINNET_GENESIS_HASH),
            ("genesis_hash", DEVNET_GENESIS_HASH),
            ("rpc_url", DEVNET_RPC),
            ("rpc_url", "http://192.168.1.5:8899"),
        ]:
            bad = copy.deepcopy(m)
            bad[field] = val
            self.assertFalse(validate_manifest(bad, allow_localnet=True)["ok"])

    def test_rejects_authority_collisions_and_legacy_program_id(self):
        # Authority reuse
        m = copy.deepcopy(self.manifest)
        m["authorities"]["approver"] = m["authorities"]["admin"]
        res = validate_manifest(m)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Authority separation" in e for e in res["errors"]))

        # Program ID colliding with authority
        m2 = copy.deepcopy(self.manifest)
        m2["authorities"]["fee_sponsor"] = m2["program_id"]
        res2 = validate_manifest(m2)
        self.assertFalse(res2["ok"])
        self.assertTrue(any("distinct" in e for e in res2["errors"]))

        # Legacy artist program ID reuse
        res3 = validate_manifest(self.manifest, legacy_program_id=self.manifest["program_id"])
        self.assertFalse(res3["ok"])
        self.assertTrue(any("legacy artist" in e for e in res3["errors"]))

    def test_rejects_secret_like_keys_and_raw_keypair_bytes(self):
        m = copy.deepcopy(self.manifest)
        m["payer_keypair"] = "deploy/devnet-state/keys/payer.json"
        res = validate_manifest(m)
        self.assertFalse(res["ok"])
        self.assertTrue(any("secret-like" in e for e in res["errors"]))

        m2 = copy.deepcopy(self.manifest)
        m2["notes"] = list(range(64))
        res2 = validate_manifest(m2)
        self.assertFalse(res2["ok"])
        self.assertTrue(any("64-byte keypair" in e for e in res2["errors"]))

    def test_rejects_idl_sha256_mismatch_and_abi_violations(self):
        m = copy.deepcopy(self.manifest)
        m["idl_sha256"] = "0" * 64
        res = validate_manifest(m)
        self.assertFalse(res["ok"])
        self.assertTrue(any("idl_sha256 mismatch" in e for e in res["errors"]))

        # On-disk IDL validation (good, missing ix, forbidden ix, wrong address, wrong digest)
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            idl = make_valid_idl(self.manifest["program_id"])
            idl_bytes = json.dumps(idl).encode("utf-8")
            idl_path = tmp_dir / "scout_game.json"
            idl_path.write_bytes(idl_bytes)
            idl_digest = hashlib.sha256(idl_bytes).hexdigest()

            bin_path = tmp_dir / "scout_game.so"
            bin_bytes = b"mock-elf-binary"
            bin_path.write_bytes(bin_bytes)
            bin_digest = hashlib.sha256(bin_bytes).hexdigest()

            m_ok = copy.deepcopy(self.manifest)
            m_ok["idl_sha256"] = idl_digest
            m_ok["binary_sha256"] = bin_digest
            res_ok = validate_manifest(
                m_ok,
                expected_idl_sha256=idl_digest,
                idl_path=idl_path,
                binary_path=bin_path,
            )
            self.assertTrue(res_ok["ok"], res_ok["errors"])

            # Forbidden instruction in IDL
            bad_idl = copy.deepcopy(idl)
            bad_idl["instructions"].append({"name": "withdraw_fees"})
            res_bad = validate_idl_document(bad_idl, expected_program_id=self.manifest["program_id"])
            self.assertFalse(res_bad["ok"])
            self.assertTrue(any("forbidden instruction" in e for e in res_bad["errors"]))

            # Missing required instruction
            bad_idl2 = copy.deepcopy(idl)
            bad_idl2["instructions"] = [ix for ix in bad_idl2["instructions"] if ix["name"] != "sell"]
            res_bad2 = validate_idl_document(bad_idl2, expected_program_id=self.manifest["program_id"])
            self.assertFalse(res_bad2["ok"])
            self.assertTrue(any("missing required v1 instructions" in e for e in res_bad2["errors"]))

            # Binary digest mismatch
            bin_path.write_bytes(b"tampered-binary")
            res_bin = validate_manifest(
                m_ok,
                expected_idl_sha256=idl_digest,
                idl_path=idl_path,
                binary_path=bin_path,
            )
            self.assertFalse(res_bin["ok"])
            self.assertTrue(any("binary sha256 mismatch" in e for e in res_bin["errors"]))

    def test_verify_observed_cluster_state_fails_closed_on_any_mismatch(self):
        self.assertTrue(verify_observed_cluster_state(self.manifest, self.observed)["ok"])

        mutations = [
            lambda o: o.update(genesis_hash=MAINNET_GENESIS_HASH),
            lambda o: o.update(program_id="9" * 44),
            lambda o: o.update(program_executable=False),
            lambda o: o.update(upgrade_authority="9" * 44),
            lambda o: o.update(idl_sha256="a" * 64),
            lambda o: o["config"].update(admin="9" * 44),
            lambda o: o["config"].update(approver="9" * 44),
            lambda o: o["config"].update(enroller="9" * 44),
            lambda o: o["config"].update(pending_admin="9" * 44),
            lambda o: o["config"].update(address="9" * 44),
        ]
        for mutate in mutations:
            obs = copy.deepcopy(self.observed)
            mutate(obs)
            self.assertFalse(verify_observed_cluster_state(self.manifest, obs)["ok"])


class SnapshotSchemaV1Tests(unittest.TestCase):
    def setUp(self):
        self.manifest = load_fixture("season-1-manifest.v1.json")
        self.snapshot = load_fixture("season-1-snapshot.v1.json")

    def test_valid_snapshot_fixture_passes_and_binds_to_manifest(self):
        res = validate_snapshot(self.snapshot)
        self.assertTrue(res["ok"], res["errors"])
        self.assertEqual(res["snapshotSha256"], self.snapshot["snapshotSha256"])

        bound = validate_snapshot_against_manifest(self.snapshot, self.manifest)
        self.assertTrue(bound["ok"], bound["errors"])

    def test_canonicalize_is_order_independent_and_deterministic(self):
        shuffled = copy.deepcopy(self.snapshot)
        shuffled["markets"] = list(reversed(shuffled["markets"]))
        shuffled["players"] = list(reversed(shuffled["players"]))
        shuffled["positions"] = list(reversed(shuffled["positions"]))
        rebuilt = canonicalize_snapshot(shuffled)
        self.assertEqual(rebuilt["snapshotSha256"], self.snapshot["snapshotSha256"])

    def test_rejects_snapshot_tampering_orphans_duplicates_and_conservation_breaks(self):
        # Tampered digest
        s = copy.deepcopy(self.snapshot)
        s["snapshotSha256"] = "0" * 64
        self.assertFalse(validate_snapshot(s)["ok"])

        # Non-string slot
        s = copy.deepcopy(self.snapshot)
        s["slot"] = 310000050
        self.assertFalse(validate_snapshot(s)["ok"])

        # Mainnet genesis in snapshot
        s = copy.deepcopy(self.snapshot)
        s["genesisHash"] = MAINNET_GENESIS_HASH
        s = canonicalize_snapshot(s)
        self.assertFalse(validate_snapshot(s)["ok"])

        # Orphan zero-quantity position must be rejected
        s = copy.deepcopy(self.snapshot)
        s["positions"].append(
            {
                "market": "unknown-startup",
                "player": s["players"][0]["signer"],
                "address": "GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG",
                "quantity": "0",
            }
        )
        res = verify_conservation(s)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Orphan position" in e for e in res["errors"]))

        # Duplicate market startupId
        s = copy.deepcopy(self.snapshot)
        s["markets"].append(copy.deepcopy(s["markets"][0]))
        self.assertFalse(verify_conservation(s)["ok"])

        # Reserve mismatch vs curve
        s = copy.deepcopy(self.snapshot)
        s["markets"][0]["reserve"] = "50000001"
        s["players"][0]["balance"] = str(int(s["players"][0]["balance"]) - 1)
        res = verify_conservation(s)
        self.assertFalse(res["ok"])
        self.assertTrue(any("reserve mismatch" in e for e in res["errors"]))

        # Fee sink mismatch
        s = copy.deepcopy(self.snapshot)
        s["season"]["feeSink"] = "2950001"
        s["players"][0]["balance"] = str(int(s["players"][0]["balance"]) - 1)
        res = verify_conservation(s)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Fee sink mismatch" in e for e in res["errors"]))

        # Stored season counter mismatches (players, available, reserve)
        s = copy.deepcopy(self.snapshot)
        s["season"]["players"] = "99"
        res = verify_conservation(s)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Season players count mismatch" in e for e in res["errors"]))

        s = copy.deepcopy(self.snapshot)
        s["season"]["available"] = "1"
        res = verify_conservation(s)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Season available mismatch" in e for e in res["errors"]))

        s = copy.deepcopy(self.snapshot)
        s["season"]["reserve"] = "1"
        res = verify_conservation(s)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Season reserve mismatch" in e for e in res["errors"]))

        # Manifest binding mismatch (wrong programId)
        m = copy.deepcopy(self.manifest)
        m["program_id"] = "9" * 44
        self.assertFalse(validate_snapshot_against_manifest(self.snapshot, m)["ok"])


class ResetAndRollbackRehearsalTests(unittest.TestCase):
    def setUp(self):
        self.m1 = load_fixture("season-1-manifest.v1.json")
        self.s1 = load_fixture("season-1-snapshot.v1.json")
        self.m2 = load_fixture("season-2-manifest.v1.json")
        self.s2 = load_fixture("season-2-fresh-snapshot.v1.json")
        self.obs1 = load_fixture("season-1-observed.v1.json")

    def test_incident_triage_never_allows_auto_remint(self):
        outage = classify_incident(self.m1, {"rpc_reachable": False})
        self.assertEqual(outage["classification"], "rpc_outage")
        self.assertEqual(outage["action"], "freeze_and_investigate")
        self.assertFalse(outage["auto_remint_allowed"])
        self.assertFalse(outage["reset_confirmed"])

        missing = classify_incident(
            self.m1, {"rpc_reachable": True, "genesis_hash": DEVNET_GENESIS_HASH, "account_missing": True}
        )
        self.assertEqual(missing["classification"], "missing_account")
        self.assertEqual(missing["action"], "freeze_and_investigate")
        self.assertFalse(missing["auto_remint_allowed"])
        self.assertFalse(missing["reset_confirmed"])

        mainnet = classify_incident(self.m1, {"rpc_reachable": True, "genesis_hash": MAINNET_GENESIS_HASH})
        self.assertEqual(mainnet["classification"], "forbidden_genesis")
        self.assertEqual(mainnet["action"], "abort_fail_closed")
        self.assertFalse(mainnet["auto_remint_allowed"])

        reset = classify_incident(
            self.m1, {"rpc_reachable": True, "genesis_hash": "NewDevnetGen11111111111111111111111111111111"}
        )
        self.assertEqual(reset["classification"], "genesis_changed")
        self.assertTrue(reset["reset_confirmed"])
        self.assertFalse(reset["auto_remint_allowed"])

        healthy = classify_incident(self.m1, self.obs1)
        self.assertEqual(healthy["classification"], "healthy")

    def test_scheduled_rollover_rehearsal_and_archive_verification(self):
        res = rehearse_season_reset(
            self.m1, self.s1, self.m2, self.s2, reset_reason="scheduled_rollover"
        )
        self.assertTrue(res["ok"], res["errors"])
        archive = res["archive_proof"]
        self.assertEqual(archive["status"], "archived_evidence")
        self.assertFalse(archive["live_on_chain"])
        self.assertEqual(archive["snapshot_sha256"], self.s1["snapshotSha256"])

        self.assertTrue(verify_archive_proof(archive, self.s1)["ok"])

        # Tampered archive fails
        bad_archive = copy.deepcopy(archive)
        bad_archive["live_on_chain"] = True
        self.assertFalse(verify_archive_proof(bad_archive, self.s1)["ok"])

    def test_cluster_genesis_reset_rehearsal_on_localnet(self):
        m1 = copy.deepcopy(self.m1)
        m1["cluster"] = "localnet"
        m1["rpc_url"] = "http://127.0.0.1:18899"
        m1["genesis_hash"] = "LocGenA1111111111111111111111111111111111111"
        s1_raw = copy.deepcopy(self.s1)
        s1_raw["cluster"] = "localnet"
        s1_raw["genesisHash"] = m1["genesis_hash"]
        s1 = canonicalize_snapshot(s1_raw)

        m2 = copy.deepcopy(self.m2)
        m2["cluster"] = "localnet"
        m2["rpc_url"] = "http://127.0.0.1:18899"
        m2["genesis_hash"] = "LocGenB2222222222222222222222222222222222222"
        m2["season"]["slot_high_water_mark"] = "1"
        s2_raw = copy.deepcopy(self.s2)
        s2_raw["cluster"] = "localnet"
        s2_raw["genesisHash"] = m2["genesis_hash"]
        s2_raw["slot"] = "10"
        s2 = canonicalize_snapshot(s2_raw)

        res = rehearse_season_reset(
            m1, s1, m2, s2, reset_reason="cluster_genesis_reset", allow_localnet=True
        )
        self.assertTrue(res["ok"], res["errors"])
        self.assertTrue(res["transition_summary"]["genesis_changed"])

        # Same genesis must fail for cluster_genesis_reset
        m2_same = copy.deepcopy(m2)
        m2_same["genesis_hash"] = m1["genesis_hash"]
        s2_same = canonicalize_snapshot({**s2_raw, "genesisHash": m1["genesis_hash"]})
        res_same = rehearse_season_reset(
            m1, s1, m2_same, s2_same, reset_reason="cluster_genesis_reset", allow_localnet=True
        )
        self.assertFalse(res_same["ok"])

    def test_rehearsal_rejects_unfrozen_prev_season_id_reuse_and_carryover(self):
        # Unfrozen prior season
        s1_unfrozen = canonicalize_snapshot(
            {**copy.deepcopy(self.s1), "season": {**self.s1["season"], "buysPaused": False}}
        )
        res = rehearse_season_reset(self.m1, s1_unfrozen, self.m2, self.s2)
        self.assertFalse(res["ok"])
        self.assertTrue(any("buysPaused=true" in e for e in res["errors"]))

        # Reused season_id
        m2_dup = copy.deepcopy(self.m2)
        m2_dup["season"]["season_id"] = "1"
        s2_dup = canonicalize_snapshot(
            {**copy.deepcopy(self.s2), "season": {**self.s2["season"], "seasonId": "1"}}
        )
        res2 = rehearse_season_reset(self.m1, self.s1, m2_dup, s2_dup)
        self.assertFalse(res2["ok"])
        self.assertTrue(any("strictly greater" in e for e in res2["errors"]))

        # Carried-over / auto-reminted player with non-zero sequence in fresh season
        s2_carry = canonicalize_snapshot(
            {
                **copy.deepcopy(self.s2),
                "season": {
                    **self.s2["season"],
                    "players": "1",
                    "available": str(INITIAL_GRANT),
                    "totalGrants": str(INITIAL_GRANT),
                },
                "players": [
                    {
                        "signer": "PlayerAlpha111111111111111111111111111111111",
                        "address": "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC",
                        "balance": str(INITIAL_GRANT),
                        "sequence": "3",
                    }
                ],
            }
        )
        res3 = rehearse_season_reset(self.m1, self.s1, self.m2, s2_carry)
        self.assertFalse(res3["ok"])
        self.assertTrue(any("sequence 0" in e for e in res3["errors"]))

    def test_rollback_posture_verification(self):
        res = verify_rollback_posture(self.m1, self.s1)
        self.assertTrue(res["ok"], res["errors"])
        self.assertEqual(res["open_positions_eligible_for_exit"], 2)

        m_unpaused = copy.deepcopy(self.m1)
        m_unpaused["season"]["enrollment_paused"] = False
        self.assertFalse(verify_rollback_posture(m_unpaused, self.s1)["ok"])

    def test_build_archive_rejects_slot_regression(self):
        m_high = copy.deepcopy(self.m1)
        m_high["season"]["slot_high_water_mark"] = "999999999"
        res = build_archive_proof(m_high, self.s1)
        self.assertFalse(res["ok"])
        self.assertTrue(any("regressed" in e for e in res["errors"]))


class CliTests(unittest.TestCase):
    def _run_cli(self, argv: list[str]) -> tuple[int, dict]:
        buf = io.StringIO()
        with patch("sys.stdout", buf):
            code = cli.main(argv)
        return code, json.loads(buf.getvalue())

    def test_cli_subcommands_with_fixtures(self):
        m1 = str(FIXTURES / "season-1-manifest.v1.json")
        s1 = str(FIXTURES / "season-1-snapshot.v1.json")
        o1 = str(FIXTURES / "season-1-observed.v1.json")
        m2 = str(FIXTURES / "season-2-manifest.v1.json")
        s2 = str(FIXTURES / "season-2-fresh-snapshot.v1.json")

        code, out = self._run_cli(["validate-manifest", "--manifest", m1])
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])

        code, out = self._run_cli(["validate-snapshot", "--snapshot", s1, "--manifest", m1])
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])

        code, out = self._run_cli(["verify-observed", "--manifest", m1, "--observed", o1])
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])

        code, out = self._run_cli(["triage", "--manifest", m1, "--observed", o1])
        self.assertEqual(code, 0)
        self.assertEqual(out["classification"], "healthy")

        with tempfile.TemporaryDirectory() as tmp:
            archive_out = Path(tmp) / "archive.json"
            code, out = self._run_cli(
                [
                    "rehearse-reset",
                    "--prev-manifest",
                    m1,
                    "--prev-snapshot",
                    s1,
                    "--next-manifest",
                    m2,
                    "--next-snapshot",
                    s2,
                    "--reason",
                    "scheduled_rollover",
                    "--out-archive",
                    str(archive_out),
                ]
            )
            self.assertEqual(code, 0)
            self.assertTrue(out["ok"])
            self.assertTrue(archive_out.is_file())

        code, out = self._run_cli(["check-rollback", "--manifest", m1, "--snapshot", s1])
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])

        # check-local-rpc must refuse public devnet URL before any network call
        with patch("urllib.request.urlopen", side_effect=AssertionError("Network call must not happen")):
            code, out = self._run_cli(["check-local-rpc", "--manifest", m1])
        self.assertEqual(code, 1)
        self.assertFalse(out["ok"])


if __name__ == "__main__":
    unittest.main()

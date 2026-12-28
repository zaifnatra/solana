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
    DEFAULT_PUBKEY,
    DEVNET_GENESIS_HASH,
    DEVNET_RPC,
    FROZEN_IDL_SHA256_V1,
    FROZEN_PROGRAM_ID_V1,
    INITIAL_GRANT,
    MAINNET_GENESIS_HASH,
    b58decode_32,
    build_archive_proof,
    buy_cost,
    canonicalize_snapshot,
    classify_incident,
    derive_config_pda,
    derive_season_pda,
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


class PdaAndBase58Tests(unittest.TestCase):
    def test_derives_exact_solana_pdas_for_frozen_program(self):
        cfg, _ = derive_config_pda(FROZEN_PROGRAM_ID_V1)
        s1, _ = derive_season_pda(FROZEN_PROGRAM_ID_V1, 1)
        s2, _ = derive_season_pda(FROZEN_PROGRAM_ID_V1, 2)
        self.assertEqual(cfg, "Az9yASPABPHmiYjJKvQVL3eztj2wwMCkAGKR7uVxDtEk")
        self.assertEqual(s1, "9GV8TDQzzNfM76rBCfFwkbs1qeMRMHaTkvwtQ2u7f9gd")
        self.assertEqual(s2, "xwRZFmZXayg3X4k5ap6KTmZajA7igQV4PLwmB4JTdEN")

    def test_base58_rejects_overflow_and_short_keys(self):
        # 44 'z' chars exceeds 32 bytes (256 bits)
        with self.assertRaises(ValueError):
            b58decode_32("z" * 44)
        with self.assertRaises(ValueError):
            b58decode_32("oops")
        with self.assertRaises(ValueError):
            derive_season_pda(FROZEN_PROGRAM_ID_V1, 0)
        self.assertEqual(len(b58decode_32(DEFAULT_PUBKEY)), 32)


class CurveAndGoldenVectorTests(unittest.TestCase):
    def test_matches_v1_golden_vectors(self):
        self.assertEqual(buy_cost(0, 1), 500_000)
        self.assertEqual(fee(500_000), 25_000)
        self.assertEqual(sell_refund(1, 1), 500_000)
        self.assertEqual(INITIAL_GRANT - 525_000 + 475_000, 9_999_950_000)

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

    def test_pins_program_id_derives_pdas_and_rejects_season_zero(self):
        # Unpinned arbitrary program_id fails by default even without --idl
        m = copy.deepcopy(self.manifest)
        m["program_id"] = "7" * 44
        res = validate_manifest(m)
        self.assertFalse(res["ok"])
        self.assertTrue(any("program_id mismatch against pinned v1" in e for e in res["errors"]))

        # Wrong config PDA or non-32-byte 'z'*44 PDA fails
        for bad_pda in ("7" * 44, "z" * 44):
            m_cfg = copy.deepcopy(self.manifest)
            m_cfg["pdas"]["config"] = bad_pda
            self.assertFalse(validate_manifest(m_cfg)["ok"])

        # Wrong season PDA fails
        m_sea = copy.deepcopy(self.manifest)
        m_sea["pdas"]["season"] = "8" * 44
        res_sea = validate_manifest(m_sea)
        self.assertFalse(res_sea["ok"])
        self.assertTrue(any("pdas.season mismatch" in e for e in res_sea["errors"]))

        # season_id == 0 is rejected (matching scout_game)
        m_zero = copy.deepcopy(self.manifest)
        m_zero["season"]["season_id"] = "0"
        res_zero = validate_manifest(m_zero)
        self.assertFalse(res_zero["ok"])
        self.assertTrue(any("season_id must be >= 1" in e for e in res_zero["errors"]))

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
            ("genesis_hash", "z" * 44),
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
        m["genesis_hash"] = "3C9v5SNLihKckTV3YX5Vd8tCX9Zy8DAkmeinc8dSiV7a"

        self.assertFalse(validate_manifest(m, allow_localnet=False)["ok"])
        self.assertTrue(validate_manifest(m, allow_localnet=True)["ok"])

        for field, val in [
            ("genesis_hash", MAINNET_GENESIS_HASH),
            ("genesis_hash", DEVNET_GENESIS_HASH),
            ("rpc_url", DEVNET_RPC),
            ("rpc_url", "http://192.168.1.5:8899"),
        ]:
            bad = copy.deepcopy(m)
            bad[field] = val
            self.assertFalse(validate_manifest(bad, allow_localnet=True)["ok"])

        # Retired Devnet genesis hashes are also refused for localnet manifests
        retired_gen = m["genesis_hash"]
        self.assertFalse(
            validate_manifest(
                m,
                allow_localnet=True,
                allowed_retired_devnet_genesis_hashes={retired_gen},
            )["ok"]
        )

    def test_rejects_authority_collisions_and_legacy_program_id(self):
        m = copy.deepcopy(self.manifest)
        m["authorities"]["approver"] = m["authorities"]["admin"]
        res = validate_manifest(m)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Authority separation" in e for e in res["errors"]))

        m2 = copy.deepcopy(self.manifest)
        m2["authorities"]["fee_sponsor"] = m2["program_id"]
        res2 = validate_manifest(m2)
        self.assertFalse(res2["ok"])
        self.assertTrue(any("distinct" in e for e in res2["errors"]))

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

            bad_idl = copy.deepcopy(idl)
            bad_idl["instructions"].append({"name": "withdraw_fees"})
            res_bad = validate_idl_document(bad_idl, expected_program_id=self.manifest["program_id"])
            self.assertFalse(res_bad["ok"])
            self.assertTrue(any("forbidden instruction" in e for e in res_bad["errors"]))

            bad_idl2 = copy.deepcopy(idl)
            bad_idl2["instructions"] = [ix for ix in bad_idl2["instructions"] if ix["name"] != "sell"]
            res_bad2 = validate_idl_document(bad_idl2, expected_program_id=self.manifest["program_id"])
            self.assertFalse(res_bad2["ok"])
            self.assertTrue(any("missing required v1 instructions" in e for e in res_bad2["errors"]))

            bin_path.write_bytes(b"tampered-binary")
            res_bin = validate_manifest(
                m_ok,
                expected_idl_sha256=idl_digest,
                idl_path=idl_path,
                binary_path=bin_path,
            )
            self.assertFalse(res_bin["ok"])
            self.assertTrue(any("binary sha256 mismatch" in e for e in res_bin["errors"]))

    def test_verify_observed_checks_binary_hash_owner_commitment_and_default_pending_admin(self):
        # Fixture uses on-chain DEFAULT_PUBKEY (1111...) for unset pending_admin; must pass
        self.assertEqual(self.observed["config"]["pending_admin"], DEFAULT_PUBKEY)
        self.assertTrue(verify_observed_cluster_state(self.manifest, self.observed)["ok"])

        # null pending_admin also passes
        obs_null = copy.deepcopy(self.observed)
        obs_null["config"]["pending_admin"] = None
        self.assertTrue(verify_observed_cluster_state(self.manifest, obs_null)["ok"])

        mutations = [
            lambda o: o.update(commitment="confirmed"),
            lambda o: o.pop("commitment"),
            lambda o: o.pop("slot"),
            lambda o: o.update(slot="1"),
            lambda o: o.pop("idl_sha256"),
            lambda o: o.pop("season"),
            lambda o: o.update(genesis_hash=MAINNET_GENESIS_HASH),
            lambda o: o.update(genesis_hash="oops"),
            lambda o: o.update(program_id="9" * 44),
            lambda o: o.update(program_executable=False),
            lambda o: o.update(program_binary_sha256="b" * 64),
            lambda o: o.pop("program_binary_sha256"),
            lambda o: o.update(upgrade_authority="9" * 44),
            lambda o: o.update(idl_sha256="a" * 64),
            lambda o: o["config"].update(owner="9" * 44),
            lambda o: o["config"].pop("owner"),
            lambda o: o["config"].update(admin="9" * 44),
            lambda o: o["config"].update(approver="9" * 44),
            lambda o: o["config"].update(enroller="9" * 44),
            lambda o: o["config"].update(pending_admin="9" * 44),
            lambda o: o["config"].update(address="9" * 44),
            lambda o: o["season"].update(owner="9" * 44),
        ]
        for mutate in mutations:
            obs = copy.deepcopy(self.observed)
            mutate(obs)
            self.assertFalse(verify_observed_cluster_state(self.manifest, obs)["ok"])

        # Removing all four (commitment, slot, idl_sha256, season) must fail closed in both verify-observed & triage
        stripped = copy.deepcopy(self.observed)
        for field in ("commitment", "slot", "idl_sha256", "season"):
            stripped.pop(field)
        self.assertFalse(verify_observed_cluster_state(self.manifest, stripped)["ok"])
        self.assertEqual(
            classify_incident(self.manifest, stripped)["classification"],
            "program_or_authority_mismatch",
        )

        # Explicit pre-season opt-in permits missing season only when commitment, slot, and idl_sha256 are present
        obs_pre = copy.deepcopy(self.observed)
        obs_pre.pop("season")
        self.assertFalse(verify_observed_cluster_state(self.manifest, obs_pre)["ok"])
        self.assertTrue(
            verify_observed_cluster_state(self.manifest, obs_pre, require_season=False)["ok"]
        )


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

    def test_rejects_unknown_snapshot_fields_silently_dropped_previously(self):
        s_top = copy.deepcopy(self.snapshot)
        s_top["extraTop"] = 123
        res_top = validate_snapshot(s_top)
        self.assertFalse(res_top["ok"])
        self.assertTrue(any("Unexpected snapshot top-level fields" in e for e in res_top["errors"]))

        s_sea = copy.deepcopy(self.snapshot)
        s_sea["season"]["extraSeason"] = "drift"
        res_sea = validate_snapshot(s_sea)
        self.assertFalse(res_sea["ok"])
        self.assertTrue(any("Unexpected snapshot season fields" in e for e in res_sea["errors"]))

    def test_rejects_snapshot_tampering_orphans_duplicates_and_conservation_breaks(self):
        s = copy.deepcopy(self.snapshot)
        s["snapshotSha256"] = "0" * 64
        self.assertFalse(validate_snapshot(s)["ok"])

        s = copy.deepcopy(self.snapshot)
        s["slot"] = 310000050
        self.assertFalse(validate_snapshot(s)["ok"])

        s = copy.deepcopy(self.snapshot)
        s["genesisHash"] = MAINNET_GENESIS_HASH
        s = canonicalize_snapshot(s)
        self.assertFalse(validate_snapshot(s)["ok"])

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

        s = copy.deepcopy(self.snapshot)
        s["markets"].append(copy.deepcopy(s["markets"][0]))
        self.assertFalse(verify_conservation(s)["ok"])

        s = copy.deepcopy(self.snapshot)
        s["markets"][0]["reserve"] = "50000001"
        s["players"][0]["balance"] = str(int(s["players"][0]["balance"]) - 1)
        res = verify_conservation(s)
        self.assertFalse(res["ok"])
        self.assertTrue(any("reserve mismatch" in e for e in res["errors"]))

        s = copy.deepcopy(self.snapshot)
        s["season"]["feeSink"] = "2950001"
        s["players"][0]["balance"] = str(int(s["players"][0]["balance"]) - 1)
        res = verify_conservation(s)
        self.assertFalse(res["ok"])
        self.assertTrue(any("Fee sink mismatch" in e for e in res["errors"]))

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

    def test_incident_triage_strict_genesis_and_explicit_operator_confirmation(self):
        outage = classify_incident(self.m1, {"rpc_reachable": False})
        self.assertEqual(outage["classification"], "rpc_outage")
        self.assertFalse(outage["auto_remint_allowed"])
        self.assertFalse(outage["reset_confirmed"])

        missing = classify_incident(
            self.m1, {"rpc_reachable": True, "genesis_hash": DEVNET_GENESIS_HASH, "account_missing": True}
        )
        self.assertEqual(missing["classification"], "missing_account")
        self.assertFalse(missing["reset_confirmed"])

        # Malformed / non-32-byte genesis string must NEVER confirm a reset
        for bad_gen in ("oops", "z" * 44):
            inv = classify_incident(self.m1, {"rpc_reachable": True, "genesis_hash": bad_gen})
            self.assertEqual(inv["classification"], "invalid_genesis")
            self.assertEqual(inv["action"], "abort_fail_closed")
            self.assertFalse(inv["reset_confirmed"])

        mainnet = classify_incident(self.m1, {"rpc_reachable": True, "genesis_hash": MAINNET_GENESIS_HASH})
        self.assertEqual(mainnet["classification"], "forbidden_genesis")
        self.assertFalse(mainnet["reset_confirmed"])

        # Single observation of valid distinct 32-byte genesis does NOT confirm reset
        distinct_gen = "3C9v5SNLihKckTV3YX5Vd8tCX9Zy8DAkmeinc8dSiV7a"
        unconfirmed = classify_incident(self.m1, {"rpc_reachable": True, "genesis_hash": distinct_gen})
        self.assertEqual(unconfirmed["classification"], "genesis_changed_unconfirmed")
        self.assertFalse(unconfirmed["reset_confirmed"])
        self.assertTrue(unconfirmed["operator_approval_required"])

        # Explicit operator confirmation matching the validated distinct genesis confirms reset
        confirmed = classify_incident(
            self.m1,
            {"rpc_reachable": True, "genesis_hash": distinct_gen},
            operator_confirmed_genesis=distinct_gen,
        )
        self.assertEqual(confirmed["classification"], "genesis_reset_confirmed")
        self.assertTrue(confirmed["reset_confirmed"])
        self.assertFalse(confirmed["auto_remint_allowed"])

        # Invalid or non-object manifest must fail closed BEFORE confirming a reset
        bad_manifest = copy.deepcopy(self.m1)
        bad_manifest["program_id"] = "7" * 44
        inv_man = classify_incident(
            bad_manifest,
            {"rpc_reachable": True, "genesis_hash": distinct_gen},
            operator_confirmed_genesis=distinct_gen,
        )
        self.assertEqual(inv_man["classification"], "invalid_manifest")
        self.assertFalse(inv_man["reset_confirmed"])

        non_obj_man = classify_incident(["not", "an", "object"], self.obs1)
        self.assertEqual(non_obj_man["classification"], "invalid_manifest")
        self.assertFalse(non_obj_man["reset_confirmed"])

        healthy = classify_incident(self.m1, self.obs1)
        self.assertEqual(healthy["classification"], "healthy")

    def test_fresh_enrolled_player_requires_next_sequence_1(self):
        # Freshly enrolled player with next_sequence == 1 PASSES (matches scout_game enroll)
        s2_enrolled = canonicalize_snapshot(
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
                        "sequence": "1",
                    }
                ],
            }
        )
        res_ok = rehearse_season_reset(
            self.m1, self.s1, self.m2, s2_enrolled, reset_reason="scheduled_rollover"
        )
        self.assertTrue(res_ok["ok"], res_ok["errors"])

        # Impossible sequence 0 and carried-over sequence 3 both FAIL
        for bad_seq in ("0", "3"):
            s2_bad = canonicalize_snapshot(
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
                            "sequence": bad_seq,
                        }
                    ],
                }
            )
            res_bad = rehearse_season_reset(self.m1, self.s1, self.m2, s2_bad)
            self.assertFalse(res_bad["ok"], f"Expected failure for sequence={bad_seq}")
            self.assertTrue(any("next_sequence 1" in e for e in res_bad["errors"]))

    def test_scheduled_rollover_rehearsal_and_cross_season_change_approval(self):
        res = rehearse_season_reset(
            self.m1, self.s1, self.m2, self.s2, reset_reason="scheduled_rollover"
        )
        self.assertTrue(res["ok"], res["errors"])
        archive = res["archive_proof"]
        self.assertEqual(archive["status"], "archived_evidence")
        self.assertEqual(archive["archive_kind"], "frozen_final")
        self.assertFalse(archive["live_on_chain"])
        self.assertTrue(verify_archive_proof(archive, self.s1)["ok"])

        # Authority/binary drift between seasons fails closed unless explicitly approved
        m2_changed = copy.deepcopy(self.m2)
        m2_changed["authorities"]["admin"] = "88888888888888888888888888888888888888888888"
        m2_changed["binary_sha256"] = "e" * 64
        res_drift = rehearse_season_reset(self.m1, self.s1, m2_changed, self.s2)
        self.assertFalse(res_drift["ok"])
        self.assertIn("authorities.admin", res_drift["detected_changes"])
        self.assertIn("binary_sha256", res_drift["detected_changes"])
        self.assertTrue(any("Unapproved cross-season changes" in e for e in res_drift["errors"]))

        res_approved = rehearse_season_reset(
            self.m1,
            self.s1,
            m2_changed,
            self.s2,
            approved_changes={"authorities.admin", "binary_sha256"},
        )
        self.assertTrue(res_approved["ok"], res_approved["errors"])
        self.assertEqual(
            res_approved["transition_summary"]["approved_changes"],
            ["authorities.admin", "binary_sha256"],
        )

    def test_unplanned_cluster_genesis_reset_archives_running_snapshot(self):
        gen_a = "3C9v5SNLihKckTV3YX5Vd8tCX9Zy8DAkmeinc8dSiV7a"
        gen_b = "9GV8TDQzzNfM76rBCfFwkbs1qeMRMHaTkvwtQ2u7f9gd"

        m1 = copy.deepcopy(self.m1)
        m1["cluster"] = "localnet"
        m1["rpc_url"] = "http://127.0.0.1:18899"
        m1["genesis_hash"] = gen_a
        s1_running = canonicalize_snapshot(
            {
                **copy.deepcopy(self.s1),
                "cluster": "localnet",
                "genesisHash": gen_a,
                "season": {**self.s1["season"], "buysPaused": False},
            }
        )

        m2 = copy.deepcopy(self.m2)
        m2["cluster"] = "localnet"
        m2["rpc_url"] = "http://127.0.0.1:18899"
        m2["genesis_hash"] = gen_b
        m2["season"]["slot_high_water_mark"] = "1"
        s2 = canonicalize_snapshot(
            {**copy.deepcopy(self.s2), "cluster": "localnet", "genesisHash": gen_b, "slot": "10"}
        )

        # Without unplanned_reset=True or without approving genesis_hash -> fails closed
        self.assertFalse(
            rehearse_season_reset(
                m1, s1_running, m2, s2, reset_reason="cluster_genesis_reset", allow_localnet=True
            )["ok"]
        )
        self.assertFalse(
            rehearse_season_reset(
                m1,
                s1_running,
                m2,
                s2,
                reset_reason="cluster_genesis_reset",
                allow_localnet=True,
                unplanned_reset=True,
            )["ok"]
        )

        # With unplanned_reset=True AND explicit genesis_hash approval -> succeeds with unplanned archive status
        res = rehearse_season_reset(
            m1,
            s1_running,
            m2,
            s2,
            reset_reason="cluster_genesis_reset",
            allow_localnet=True,
            unplanned_reset=True,
            approved_changes={"genesis_hash"},
        )
        self.assertTrue(res["ok"], res["errors"])
        self.assertEqual(res["archive_proof"]["status"], "archived_unplanned_reset_evidence")
        self.assertEqual(res["archive_proof"]["archive_kind"], "pre_reset_running_snapshot")
        self.assertFalse(res["archive_proof"]["live_on_chain"])
        self.assertTrue(verify_archive_proof(res["archive_proof"], s1_running)["ok"])

        # unplanned_reset=True is forbidden for scheduled_rollover
        self.assertFalse(
            rehearse_season_reset(
                self.m1, self.s1, self.m2, self.s2, reset_reason="scheduled_rollover", unplanned_reset=True
            )["ok"]
        )

    def test_devnet_unplanned_reset_with_retired_devnet_genesis(self):
        retired_devnet_genesis = "3C9v5SNLihKckTV3YX5Vd8tCX9Zy8DAkmeinc8dSiV7a"

        m1_retired = copy.deepcopy(self.m1)
        m1_retired["genesis_hash"] = retired_devnet_genesis
        s1_running = canonicalize_snapshot(
            {
                **copy.deepcopy(self.s1),
                "genesisHash": retired_devnet_genesis,
                "season": {**self.s1["season"], "buysPaused": False},
            }
        )

        # Standalone validate_manifest still rejects the retired Devnet genesis
        self.assertFalse(validate_manifest(m1_retired)["ok"])

        # Without grandfathered retired hash, Devnet reset fails closed
        self.assertFalse(
            rehearse_season_reset(
                m1_retired,
                s1_running,
                self.m2,
                self.s2,
                reset_reason="cluster_genesis_reset",
                unplanned_reset=True,
                approved_changes={"genesis_hash"},
            )["ok"]
        )

        # With reviewed retired Devnet genesis for prev_manifest ONLY, active target pinned to DEVNET_GENESIS_HASH passes
        res = rehearse_season_reset(
            m1_retired,
            s1_running,
            self.m2,
            self.s2,
            reset_reason="cluster_genesis_reset",
            unplanned_reset=True,
            approved_changes={"genesis_hash"},
            retired_devnet_genesis_hashes={retired_devnet_genesis},
        )
        self.assertTrue(res["ok"], res["errors"])
        self.assertEqual(res["archive_proof"]["status"], "archived_unplanned_reset_evidence")
        self.assertEqual(res["archive_proof"]["genesis_hash"], retired_devnet_genesis)
        self.assertFalse(res["archive_proof"]["live_on_chain"])
        self.assertTrue(res["transition_summary"]["genesis_changed"])
        self.assertTrue(verify_archive_proof(res["archive_proof"], s1_running)["ok"])

        # Retired Devnet genesis must NEVER be accepted for next_manifest
        m2_retired = copy.deepcopy(self.m2)
        m2_retired["genesis_hash"] = retired_devnet_genesis
        s2_retired = canonicalize_snapshot({**copy.deepcopy(self.s2), "genesisHash": retired_devnet_genesis})
        self.assertFalse(
            rehearse_season_reset(
                self.m1,
                self.s1,
                m2_retired,
                s2_retired,
                reset_reason="cluster_genesis_reset",
                unplanned_reset=True,
                approved_changes={"genesis_hash"},
                retired_devnet_genesis_hashes={retired_devnet_genesis},
            )["ok"]
        )

        # Mainnet genesis is rejected even if mistakenly placed in retired_devnet_genesis_hashes
        m1_main = copy.deepcopy(self.m1)
        m1_main["genesis_hash"] = MAINNET_GENESIS_HASH
        self.assertFalse(
            validate_manifest(
                m1_main, allowed_retired_devnet_genesis_hashes={MAINNET_GENESIS_HASH}
            )["ok"]
        )

    def test_rollback_proves_on_chain_enrollment_paused_and_rejects_stale_slots(self):
        res = verify_rollback_posture(self.m1, self.s1, self.obs1)
        self.assertTrue(res["ok"], res["errors"])
        self.assertEqual(res["open_positions_eligible_for_exit"], 2)

        # Missing observed state fails closed
        self.assertFalse(verify_rollback_posture(self.m1, self.s1, None)["ok"])

        # On-chain enrollment still open fails even if manifest says paused
        obs_open = copy.deepcopy(self.obs1)
        obs_open["season"]["enrollment_paused"] = False
        res_open = verify_rollback_posture(self.m1, self.s1, obs_open)
        self.assertFalse(res_open["ok"])
        self.assertTrue(any("enrollment_paused is not true" in e for e in res_open["errors"]))

        # Non-finalized commitment fails
        obs_conf = copy.deepcopy(self.obs1)
        obs_conf["commitment"] = "confirmed"
        self.assertFalse(verify_rollback_posture(self.m1, self.s1, obs_conf)["ok"])

        # Stale snapshot at slot 1 (< slot_high_water_mark 310000000) fails
        s1_stale = canonicalize_snapshot({**copy.deepcopy(self.s1), "slot": "1"})
        res_stale = verify_rollback_posture(self.m1, s1_stale, self.obs1)
        self.assertFalse(res_stale["ok"])
        self.assertTrue(any("Stale rollback snapshot" in e for e in res_stale["errors"]))

        # Stale observed slot fails
        obs_stale = copy.deepcopy(self.obs1)
        obs_stale["slot"] = "1"
        res_obs_stale = verify_rollback_posture(self.m1, self.s1, obs_stale)
        self.assertFalse(res_obs_stale["ok"])
        self.assertTrue(any("Stale observed state" in e for e in res_obs_stale["errors"]))

        # Snapshot slot much newer than observed slot must fail same-slot check
        s1_newer = canonicalize_snapshot({**copy.deepcopy(self.s1), "slot": "311000050"})
        res_mismatch = verify_rollback_posture(self.m1, s1_newer, self.obs1)
        self.assertFalse(res_mismatch["ok"])
        self.assertTrue(any("must match observed state slot" in e for e in res_mismatch["errors"]))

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

    def test_cli_subcommands_triage_exit_codes_and_devnet_pin_enforcement(self):
        m1 = str(FIXTURES / "season-1-manifest.v1.json")
        s1 = str(FIXTURES / "season-1-snapshot.v1.json")
        o1 = str(FIXTURES / "season-1-observed.v1.json")
        m2 = str(FIXTURES / "season-2-manifest.v1.json")
        s2 = str(FIXTURES / "season-2-fresh-snapshot.v1.json")

        code, out = self._run_cli(["validate-manifest", "--manifest", m1])
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])

        # --no-pin-idl and --no-pin-program must be rejected for Devnet manifests
        for flag in ("--no-pin-idl", "--no-pin-program"):
            code, out = self._run_cli(["validate-manifest", "--manifest", m1, flag])
            self.assertEqual(code, 1)
            self.assertFalse(out["ok"])

        code, out = self._run_cli(["validate-snapshot", "--snapshot", s1, "--manifest", m1])
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])

        code, out = self._run_cli(["verify-observed", "--manifest", m1, "--observed", o1])
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])

        # triage exits 0 ONLY for healthy; exits 1 for every incident
        code, out = self._run_cli(["triage", "--manifest", m1, "--observed", o1])
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])
        self.assertEqual(out["classification"], "healthy")

        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            for name, payload in [
                ("outage.json", {"rpc_reachable": False}),
                ("missing.json", {"rpc_reachable": True, "genesis_hash": DEVNET_GENESIS_HASH, "account_missing": True}),
                ("oops.json", {"rpc_reachable": True, "genesis_hash": "oops"}),
                ("unconfirmed.json", {"rpc_reachable": True, "genesis_hash": "3C9v5SNLihKckTV3YX5Vd8tCX9Zy8DAkmeinc8dSiV7a"}),
                ("non_obj.json", ["not", "an", "object"]),
            ]:
                p = tmp_dir / name
                p.write_text(json.dumps(payload), encoding="utf-8")
                code, out = self._run_cli(["triage", "--manifest", m1, "--observed", str(p)])
                self.assertEqual(code, 1, f"Expected exit 1 for {name}")
                self.assertFalse(out["ok"], f"Expected ok=False for {name}")

            # Non-object manifest in triage, verify-observed, and check-rollback returns clean JSON exit 1
            bad_man_path = tmp_dir / "bad_manifest.json"
            bad_man_path.write_text('["not", "a", "dict"]', encoding="utf-8")
            code, out = self._run_cli(["triage", "--manifest", str(bad_man_path), "--observed", o1])
            self.assertEqual(code, 1)
            self.assertFalse(out["ok"])
            self.assertEqual(out["classification"], "invalid_manifest")

            code, out = self._run_cli(
                ["verify-observed", "--manifest", str(bad_man_path), "--observed", o1]
            )
            self.assertEqual(code, 1)
            self.assertFalse(out["ok"])

            code, out = self._run_cli(
                [
                    "check-rollback",
                    "--manifest",
                    str(bad_man_path),
                    "--snapshot",
                    s1,
                    "--observed",
                    o1,
                ]
            )
            self.assertEqual(code, 1)
            self.assertFalse(out["ok"])

            # verify-observed --pre-season allows omitted season while default rejects it
            obs_pre_path = tmp_dir / "obs_pre.json"
            obs_pre_data = load_fixture("season-1-observed.v1.json")
            obs_pre_data.pop("season")
            obs_pre_path.write_text(json.dumps(obs_pre_data), encoding="utf-8")
            code, out = self._run_cli(["verify-observed", "--manifest", m1, "--observed", str(obs_pre_path)])
            self.assertEqual(code, 1)
            self.assertFalse(out["ok"])
            code, out = self._run_cli(
                ["verify-observed", "--manifest", m1, "--observed", str(obs_pre_path), "--pre-season"]
            )
            self.assertEqual(code, 0)
            self.assertTrue(out["ok"])

            archive_out = tmp_dir / "archive.json"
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

        code, out = self._run_cli(
            ["check-rollback", "--manifest", m1, "--snapshot", s1, "--observed", o1]
        )
        self.assertEqual(code, 0)
        self.assertTrue(out["ok"])

        with patch("urllib.request.urlopen", side_effect=AssertionError("Network call must not happen")):
            code, out = self._run_cli(["check-local-rpc", "--manifest", m1])
        self.assertEqual(code, 1)
        self.assertFalse(out["ok"])


if __name__ == "__main__":
    unittest.main()

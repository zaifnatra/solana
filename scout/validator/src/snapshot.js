// Deterministic snapshot canonicalization, strict schema validation, and
// conservation invariant verifier shared with offline Devnet / reset rehearsal (#98).
import { createHash } from 'node:crypto';
import { INITIAL_GRANT, U64_MAX, reserveForSupply } from './curve.js';

export const SNAPSHOT_SCHEMA_VERSION = 1;

export function asciiCompare(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
}

function requireNonEmptyString(value, label) {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new Error(`Missing or invalid required string for ${label}`);
    }
    return value;
}

function requireBoolean(value, label) {
    if (typeof value !== 'boolean') {
        throw new Error(`Missing or invalid required boolean for ${label}`);
    }
    return value;
}

function requireHexSha256(value, label) {
    if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
        throw new Error(`Invalid SHA-256 hex string for ${label}`);
    }
    return value;
}

function parseU64(value, label) {
    let n;
    if (typeof value === 'bigint') {
        n = value;
    } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
        n = BigInt(value);
    } else if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
        n = BigInt(value);
    } else {
        throw new Error(`Invalid canonical u64 integer for ${label}: ${String(value)}`);
    }
    if (n < 0n || n > U64_MAX) {
        throw new Error(`u64 out of range for ${label}: ${n.toString()}`);
    }
    return n;
}

/**
 * Verifies all structural, uniqueness, orphan, and accounting invariants for a season snapshot:
 * 1. Non-empty required fields and valid u64 integers (slot, supply, reserve, fees, balance, etc.).
 * 2. No duplicate market startupIds/addresses, player signers/addresses, or position (market, player)/addresses.
 * 3. No orphan positions (unknown market or unknown player), including zero-quantity positions.
 * 4. For every market: market.supply === sum(position.quantity for market).
 * 5. For every market: market.reserve === buyCost(0, market.supply).
 * 6. Season aggregate counters match sums:
 *    - season.players === players.length
 *    - season.available === sum(player.balance)
 *    - season.reserve === sum(market.reserve)
 *    - season.feeSink === sum(market.fees)
 * 7. Season conservation: season.available + season.reserve + season.feeSink === season.totalGrants.
 * 8. Grant consistency: season.totalGrants === players.length * initialGrant.
 */
export function verifyConservation(snapshot, { initialGrant = INITIAL_GRANT } = {}) {
    const errors = [];

    if (!snapshot || typeof snapshot !== 'object') {
        return { ok: false, errors: ['Snapshot must be an object'], totals: null };
    }

    const pushErr = (msg) => errors.push(msg);

    let seasonPlayers = 0n;
    let seasonAvailable = 0n;
    let seasonReserve = 0n;
    let feeSink = 0n;
    let totalGrants = 0n;
    try {
        requireNonEmptyString(snapshot.cluster, 'cluster');
        requireNonEmptyString(snapshot.genesisHash, 'genesisHash');
        parseU64(snapshot.slot, 'slot');
        requireNonEmptyString(snapshot.programId, 'programId');
        requireHexSha256(snapshot.idlSha256, 'idlSha256');
        if (!snapshot.season || typeof snapshot.season !== 'object') {
            throw new Error('Missing required object for season');
        }
        requireNonEmptyString(snapshot.season.seasonId, 'season.seasonId');
        parseU64(snapshot.season.seasonId, 'season.seasonId');
        requireNonEmptyString(snapshot.season.address, 'season.address');
        requireBoolean(snapshot.season.buysPaused, 'season.buysPaused');
        seasonPlayers = parseU64(snapshot.season.players, 'season.players');
        seasonAvailable = parseU64(snapshot.season.available, 'season.available');
        seasonReserve = parseU64(snapshot.season.reserve, 'season.reserve');
        feeSink = parseU64(snapshot.season.feeSink, 'season.feeSink');
        totalGrants = parseU64(snapshot.season.totalGrants, 'season.totalGrants');
    } catch (err) {
        pushErr(err.message);
    }

    if (!Array.isArray(snapshot.markets)) pushErr('Missing required array for markets');
    if (!Array.isArray(snapshot.players)) pushErr('Missing required array for players');
    if (!Array.isArray(snapshot.positions)) pushErr('Missing required array for positions');

    const markets = Array.isArray(snapshot.markets) ? snapshot.markets : [];
    const players = Array.isArray(snapshot.players) ? snapshot.players : [];
    const positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];

    const marketIds = new Set();
    const marketAddresses = new Set();
    for (const m of markets) {
        try {
            const id = requireNonEmptyString(m?.startupId, 'market.startupId');
            const addr = requireNonEmptyString(m?.address, `market(${id}).address`);
            if (marketIds.has(id)) pushErr(`Duplicate market startupId: ${id}`);
            if (marketAddresses.has(addr)) pushErr(`Duplicate market address: ${addr}`);
            marketIds.add(id);
            marketAddresses.add(addr);
        } catch (err) {
            pushErr(err.message);
        }
    }

    const playerSigners = new Set();
    const playerAddresses = new Set();
    let totalBalances = 0n;
    for (const p of players) {
        try {
            const signer = requireNonEmptyString(p?.signer, 'player.signer');
            const addr = requireNonEmptyString(p?.address, `player(${signer}).address`);
            if (playerSigners.has(signer)) pushErr(`Duplicate player signer: ${signer}`);
            if (playerAddresses.has(addr)) pushErr(`Duplicate player address: ${addr}`);
            playerSigners.add(signer);
            playerAddresses.add(addr);
            const bal = parseU64(p.balance, `player(${signer}).balance`);
            parseU64(p.sequence, `player(${signer}).sequence`);
            totalBalances += bal;
        } catch (err) {
            pushErr(err.message);
        }
    }

    const positionKeys = new Set();
    const positionAddresses = new Set();
    const positionSumsByMarket = new Map();
    for (const pos of positions) {
        try {
            const mId = requireNonEmptyString(pos?.market, 'position.market');
            const pSigner = requireNonEmptyString(pos?.player, 'position.player');
            const addr = requireNonEmptyString(pos?.address, `position(${mId},${pSigner}).address`);
            const key = `${mId}\0${pSigner}`;
            if (positionKeys.has(key)) {
                pushErr(`Duplicate position key: market=${mId} player=${pSigner}`);
            }
            if (positionAddresses.has(addr)) {
                pushErr(`Duplicate position address: ${addr}`);
            }
            positionKeys.add(key);
            positionAddresses.add(addr);

            const qty = parseU64(pos.quantity, `position(${mId},${pSigner}).quantity`);

            // Reject orphan positions even when quantity is 0.
            if (!marketIds.has(mId)) {
                pushErr(`Orphan position for unknown market ${mId} (player=${pSigner}, quantity=${qty})`);
            }
            if (!playerSigners.has(pSigner)) {
                pushErr(`Orphan position for unknown player ${pSigner} (market=${mId}, quantity=${qty})`);
            }
            positionSumsByMarket.set(mId, (positionSumsByMarket.get(mId) ?? 0n) + qty);
        } catch (err) {
            pushErr(err.message);
        }
    }

    let totalReserves = 0n;
    let totalMarketFees = 0n;
    for (const m of markets) {
        try {
            const id = requireNonEmptyString(m?.startupId, 'market.startupId');
            const supply = parseU64(m.supply, `market(${id}).supply`);
            const reserve = parseU64(m.reserve, `market(${id}).reserve`);
            const marketFees = parseU64(m.fees, `market(${id}).fees`);
            if (m.maxSupply !== undefined) {
                parseU64(m.maxSupply, `market(${id}).maxSupply`);
            }
            if (m.active !== undefined) {
                requireBoolean(m.active, `market(${id}).active`);
            }

            const expectedReserve = reserveForSupply(supply);
            if (expectedReserve === null || reserve !== expectedReserve) {
                pushErr(
                    `Market ${id} reserve mismatch: on-chain=${reserve}, expected=${expectedReserve} for supply=${supply}`,
                );
            }

            const summedPositions = positionSumsByMarket.get(id) ?? 0n;
            if (supply !== summedPositions) {
                pushErr(
                    `Market ${id} supply mismatch: market.supply=${supply}, sum(positions)=${summedPositions}`,
                );
            }
            totalReserves += reserve;
            totalMarketFees += marketFees;
        } catch (err) {
            pushErr(err.message);
        }
    }

    if (seasonPlayers !== BigInt(players.length)) {
        pushErr(
            `Season players count mismatch: season.players=${seasonPlayers} !== players.length=${players.length}`,
        );
    }

    if (seasonAvailable !== totalBalances) {
        pushErr(
            `Season available mismatch: season.available=${seasonAvailable} !== sum(player.balance)=${totalBalances}`,
        );
    }

    if (seasonReserve !== totalReserves) {
        pushErr(
            `Season reserve mismatch: season.reserve=${seasonReserve} !== sum(market.reserve)=${totalReserves}`,
        );
    }

    if (totalMarketFees !== feeSink) {
        pushErr(
            `Fee sink mismatch: sum(market.fees)=${totalMarketFees} !== season.feeSink=${feeSink}`,
        );
    }

    const expectedTotalGrants = BigInt(players.length) * parseU64(initialGrant, 'initialGrant');
    if (totalGrants !== expectedTotalGrants) {
        pushErr(
            `Total grants mismatch: season.totalGrants=${totalGrants}, players(${players.length})*grant=${expectedTotalGrants}`,
        );
    }

    const accounted = totalBalances + totalReserves + feeSink;
    if (accounted !== totalGrants) {
        pushErr(
            `Season conservation violation: balances(${totalBalances}) + reserves(${totalReserves}) + feeSink(${feeSink}) = ${accounted} !== totalGrants(${totalGrants})`,
        );
    }

    return {
        ok: errors.length === 0,
        errors,
        totals: {
            players: players.length,
            markets: markets.length,
            positions: positions.length,
            totalBalances: totalBalances.toString(),
            totalReserves: totalReserves.toString(),
            totalMarketFees: totalMarketFees.toString(),
            feeSink: feeSink.toString(),
            totalGrants: totalGrants.toString(),
            accounted: accounted.toString(),
        },
    };
}

function buildCanonicalBody(raw) {
    if (!raw || typeof raw !== 'object') {
        throw new Error('Snapshot input must be an object');
    }
    const cluster = requireNonEmptyString(raw.cluster, 'cluster');
    const genesisHash = requireNonEmptyString(raw.genesisHash, 'genesisHash');
    const slot = parseU64(raw.slot, 'slot').toString();
    const programId = requireNonEmptyString(raw.programId, 'programId');
    const idlSha256 = requireHexSha256(raw.idlSha256, 'idlSha256');

    if (!raw.season || typeof raw.season !== 'object') {
        throw new Error('Missing required object for season');
    }
    const season = {
        seasonId: parseU64(raw.season.seasonId, 'season.seasonId').toString(),
        address: requireNonEmptyString(raw.season.address, 'season.address'),
        buysPaused: requireBoolean(raw.season.buysPaused, 'season.buysPaused'),
        players: parseU64(raw.season.players, 'season.players').toString(),
        available: parseU64(raw.season.available, 'season.available').toString(),
        reserve: parseU64(raw.season.reserve, 'season.reserve').toString(),
        feeSink: parseU64(raw.season.feeSink, 'season.feeSink').toString(),
        totalGrants: parseU64(raw.season.totalGrants, 'season.totalGrants').toString(),
    };

    if (!Array.isArray(raw.markets)) throw new Error('Missing required array for markets');
    if (!Array.isArray(raw.players)) throw new Error('Missing required array for players');
    if (!Array.isArray(raw.positions)) throw new Error('Missing required array for positions');

    const markets = raw.markets
        .map((m) => {
            const startupId = requireNonEmptyString(m?.startupId, 'market.startupId');
            const entry = {
                startupId,
                address: requireNonEmptyString(m?.address, `market(${startupId}).address`),
                supply: parseU64(m?.supply, `market(${startupId}).supply`).toString(),
                reserve: parseU64(m?.reserve, `market(${startupId}).reserve`).toString(),
                fees: parseU64(m?.fees, `market(${startupId}).fees`).toString(),
            };
            if (m.maxSupply !== undefined) {
                entry.maxSupply = parseU64(m.maxSupply, `market(${startupId}).maxSupply`).toString();
            }
            if (m.active !== undefined) {
                entry.active = requireBoolean(m.active, `market(${startupId}).active`);
            }
            return entry;
        })
        .sort((a, b) => asciiCompare(a.startupId, b.startupId));

    const players = raw.players
        .map((p) => {
            const signer = requireNonEmptyString(p?.signer, 'player.signer');
            return {
                signer,
                address: requireNonEmptyString(p?.address, `player(${signer}).address`),
                balance: parseU64(p?.balance, `player(${signer}).balance`).toString(),
                sequence: parseU64(p?.sequence, `player(${signer}).sequence`).toString(),
            };
        })
        .sort((a, b) => asciiCompare(a.signer, b.signer));

    const positions = raw.positions
        .map((pos) => {
            const market = requireNonEmptyString(pos?.market, 'position.market');
            const player = requireNonEmptyString(pos?.player, 'position.player');
            return {
                market,
                player,
                address: requireNonEmptyString(pos?.address, `position(${market},${player}).address`),
                quantity: parseU64(pos?.quantity, `position(${market},${player}).quantity`).toString(),
            };
        })
        .sort((a, b) => asciiCompare(a.market, b.market) || asciiCompare(a.player, b.player));

    return {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        cluster,
        genesisHash,
        slot,
        programId,
        idlSha256,
        season,
        markets,
        players,
        positions,
    };
}

/**
 * Produces a deterministic, JSON-safe snapshot object with ASCII-sorted arrays,
 * canonical decimal-string u64 values (including `slot`), conservation check,
 * and canonical SHA-256 digest. Throws on missing/malformed required fields.
 */
export function canonicalizeSnapshot(raw, options = {}) {
    const body = buildCanonicalBody(raw);
    const conservation = verifyConservation(body, options);
    const canonicalJson = JSON.stringify(body);
    const snapshotSha256 = createHash('sha256').update(canonicalJson).digest('hex');

    return {
        ...body,
        conservation,
        snapshotSha256,
    };
}

/**
 * Strict consumer validator for serialized snapshots (e.g. #98 Devnet/reset rehearsal).
 * Fails closed on schema version mismatch, missing fields, non-canonical ordering/types,
 * duplicate/orphan entries, conservation failure, or snapshotSha256 digest mismatch.
 */
export function validateSnapshot(snapshot, options = {}) {
    const errors = [];
    if (!snapshot || typeof snapshot !== 'object') {
        return { ok: false, errors: ['Snapshot must be a JSON object'] };
    }
    if (snapshot.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) {
        errors.push(
            `Unsupported schemaVersion: expected ${SNAPSHOT_SCHEMA_VERSION}, got ${String(snapshot.schemaVersion)}`,
        );
    }
    if (typeof snapshot.slot !== 'string' || !/^(0|[1-9]\d*)$/.test(snapshot.slot)) {
        errors.push(`slot must be a canonical u64 decimal string, got ${typeof snapshot.slot}`);
    }

    let recomputed;
    try {
        recomputed = canonicalizeSnapshot(snapshot, options);
    } catch (err) {
        errors.push(err.message);
        return { ok: false, errors };
    }

    if (!recomputed.conservation.ok) {
        errors.push(...recomputed.conservation.errors);
    }

    if (snapshot.snapshotSha256 !== recomputed.snapshotSha256) {
        errors.push(
            `snapshotSha256 mismatch: expected ${recomputed.snapshotSha256}, got ${String(snapshot.snapshotSha256)}`,
        );
    }

    return {
        ok: errors.length === 0,
        errors,
        snapshotSha256: recomputed.snapshotSha256,
        totals: recomputed.conservation.totals,
    };
}

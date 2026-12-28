// Deterministic snapshot canonicalization and conservation invariant verifier.
import { createHash } from 'node:crypto';
import { INITIAL_GRANT, reserveForSupply } from './curve.js';

export const SNAPSHOT_SCHEMA_VERSION = 1;

function asBigInt(value, label) {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
    if (typeof value === 'string' && /^-?\d+$/.test(value)) return BigInt(value);
    throw new Error(`Invalid integer value for ${label}: ${String(value)}`);
}

/**
 * Verifies all on-chain accounting invariants for a season snapshot:
 * 1. Non-negative balances, supplies, reserves, fee sink, and grants.
 * 2. For every market: market.supply === sum(position.quantity for market).
 * 3. For every market: market.reserve === buyCost(0, market.supply).
 * 4. Season conservation: sum(player.balance) + sum(market.reserve) + feeSink === totalGrants.
 * 5. Grant consistency: totalGrants === players.length * initialGrant (when playerCount matches).
 */
export function verifyConservation(snapshot, { initialGrant = INITIAL_GRANT } = {}) {
    const errors = [];
    const markets = snapshot.markets ?? [];
    const players = snapshot.players ?? [];
    const positions = snapshot.positions ?? [];
    const season = snapshot.season ?? {};

    const feeSink = asBigInt(season.feeSink ?? 0n, 'season.feeSink');
    const totalGrants = asBigInt(season.totalGrants ?? 0n, 'season.totalGrants');

    if (feeSink < 0n) errors.push(`Negative season feeSink: ${feeSink}`);
    if (totalGrants < 0n) errors.push(`Negative season totalGrants: ${totalGrants}`);

    const positionSumsByMarket = new Map();
    for (const pos of positions) {
        const qty = asBigInt(pos.quantity, `position(${pos.market},${pos.player}).quantity`);
        if (qty < 0n) {
            errors.push(`Negative position quantity for market=${pos.market} player=${pos.player}: ${qty}`);
        }
        const prev = positionSumsByMarket.get(pos.market) ?? 0n;
        positionSumsByMarket.set(pos.market, prev + qty);
    }

    let totalReserves = 0n;
    const marketIds = new Set();
    for (const m of markets) {
        marketIds.add(m.startupId);
        const supply = asBigInt(m.supply, `market(${m.startupId}).supply`);
        const reserve = asBigInt(m.reserve, `market(${m.startupId}).reserve`);
        if (supply < 0n) errors.push(`Negative supply for market ${m.startupId}: ${supply}`);
        if (reserve < 0n) errors.push(`Negative reserve for market ${m.startupId}: ${reserve}`);

        const expectedReserve = reserveForSupply(supply);
        if (expectedReserve === null || reserve !== expectedReserve) {
            errors.push(
                `Market ${m.startupId} reserve mismatch: on-chain=${reserve}, expected=${expectedReserve} for supply=${supply}`,
            );
        }

        const summedPositions = positionSumsByMarket.get(m.startupId) ?? 0n;
        if (supply !== summedPositions) {
            errors.push(
                `Market ${m.startupId} supply mismatch: market.supply=${supply}, sum(positions)=${summedPositions}`,
            );
        }
        totalReserves += reserve;
    }

    for (const [marketId, qty] of positionSumsByMarket.entries()) {
        if (!marketIds.has(marketId) && qty !== 0n) {
            errors.push(`Orphan position quantity ${qty} for unknown market ${marketId}`);
        }
    }

    let totalBalances = 0n;
    for (const p of players) {
        const bal = asBigInt(p.balance, `player(${p.signer}).balance`);
        if (bal < 0n) errors.push(`Negative balance for player ${p.signer}: ${bal}`);
        totalBalances += bal;
    }

    const expectedTotalGrants = BigInt(players.length) * asBigInt(initialGrant, 'initialGrant');
    if (totalGrants !== expectedTotalGrants) {
        errors.push(
            `Total grants mismatch: season.totalGrants=${totalGrants}, players(${players.length})*grant=${expectedTotalGrants}`,
        );
    }

    const accounted = totalBalances + totalReserves + feeSink;
    if (accounted !== totalGrants) {
        errors.push(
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
            feeSink: feeSink.toString(),
            totalGrants: totalGrants.toString(),
            accounted: accounted.toString(),
        },
    };
}

/**
 * Produces a deterministic, JSON-safe snapshot object with sorted arrays and
 * decimal string microcredit values, plus a canonical SHA-256 digest.
 */
export function canonicalizeSnapshot(raw) {
    const markets = [...(raw.markets ?? [])]
        .map((m) => ({
            startupId: String(m.startupId),
            address: String(m.address),
            supply: asBigInt(m.supply, 'market.supply').toString(),
            reserve: asBigInt(m.reserve, 'market.reserve').toString(),
            maxSupply: m.maxSupply !== undefined ? asBigInt(m.maxSupply, 'market.maxSupply').toString() : undefined,
            active: m.active !== undefined ? Boolean(m.active) : undefined,
        }))
        .sort((a, b) => a.startupId.localeCompare(b.startupId));

    const players = [...(raw.players ?? [])]
        .map((p) => ({
            signer: String(p.signer),
            address: String(p.address),
            balance: asBigInt(p.balance, 'player.balance').toString(),
            sequence: asBigInt(p.sequence ?? 0n, 'player.sequence').toString(),
        }))
        .sort((a, b) => a.signer.localeCompare(b.signer));

    const positions = [...(raw.positions ?? [])]
        .map((pos) => ({
            market: String(pos.market),
            player: String(pos.player),
            address: String(pos.address),
            quantity: asBigInt(pos.quantity, 'position.quantity').toString(),
        }))
        .sort((a, b) => a.market.localeCompare(b.market) || a.player.localeCompare(b.player));

    const body = {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        cluster: String(raw.cluster ?? 'localnet'),
        genesisHash: raw.genesisHash ? String(raw.genesisHash) : null,
        slot: raw.slot !== undefined ? Number(raw.slot) : null,
        programId: String(raw.programId),
        idlSha256: String(raw.idlSha256),
        season: {
            seasonId: String(raw.season?.seasonId ?? ''),
            address: String(raw.season?.address ?? ''),
            buysPaused: Boolean(raw.season?.buysPaused ?? false),
            feeSink: asBigInt(raw.season?.feeSink ?? 0n, 'season.feeSink').toString(),
            totalGrants: asBigInt(raw.season?.totalGrants ?? 0n, 'season.totalGrants').toString(),
        },
        markets,
        players,
        positions,
    };

    const conservation = verifyConservation(body);
    const canonicalJson = JSON.stringify(body);
    const snapshotSha256 = createHash('sha256').update(canonicalJson).digest('hex');

    return {
        ...body,
        conservation,
        snapshotSha256,
    };
}

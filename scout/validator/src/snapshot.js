import { createHash } from 'node:crypto';

export const SNAPSHOT_SCHEMA_VERSION = 2;
export const U64_MAX = (1n << 64n) - 1n;
export const I64_MIN = -(1n << 63n);
export const I64_MAX = (1n << 63n) - 1n;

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

function parseI64(value, label) {
    let n;
    if (typeof value === 'bigint') {
        n = value;
    } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
        n = BigInt(value);
    } else if (typeof value === 'string' && /^-?(0|[1-9]\d*)$/.test(value)) {
        n = BigInt(value);
    } else {
        throw new Error(`Invalid canonical i64 integer for ${label}: ${String(value)}`);
    }
    if (n < I64_MIN || n > I64_MAX) {
        throw new Error(`i64 out of range for ${label}: ${n.toString()}`);
    }
    return n;
}

function requireBadgeKind(value, label) {
    if (value !== 'free' && value !== 'bought') {
        throw new Error(`Invalid badge kind for ${label}: expected "free" or "bought", got ${String(value)}`);
    }
    return value;
}

export function verifyBadgeInvariants(snapshot) {
    const errors = [];
    if (!snapshot || typeof snapshot !== 'object') {
        return { ok: false, errors: ['Snapshot must be an object'], totals: null };
    }
    const pushErr = (msg) => errors.push(msg);

    let seasonIdStr = '';
    let freeBadgeLimit = 0n;
    let seasonPlayers = 0n;
    let seasonFreeBadges = 0n;
    let seasonExtraBadges = 0n;

    try {
        requireNonEmptyString(snapshot.cluster, 'cluster');
        requireNonEmptyString(snapshot.genesisHash, 'genesisHash');
        parseU64(snapshot.slot, 'slot');
        requireNonEmptyString(snapshot.programId, 'programId');
        requireHexSha256(snapshot.idlSha256, 'idlSha256');
        if (!snapshot.season || typeof snapshot.season !== 'object') {
            throw new Error('Missing required object for season');
        }
        seasonIdStr = parseU64(snapshot.season.seasonId, 'season.seasonId').toString();
        requireNonEmptyString(snapshot.season.address, 'season.address');
        freeBadgeLimit = parseU64(snapshot.season.freeBadgeLimit, 'season.freeBadgeLimit');
        if (freeBadgeLimit === 0n) {
            pushErr('season.freeBadgeLimit must be >= 1');
        }
        requireBoolean(snapshot.season.enrollmentPaused, 'season.enrollmentPaused');
        requireBoolean(snapshot.season.backingPaused, 'season.backingPaused');
        requireBoolean(snapshot.season.extraBadgesEnabled, 'season.extraBadgesEnabled');
        seasonPlayers = parseU64(snapshot.season.players, 'season.players');
        seasonFreeBadges = parseU64(snapshot.season.freeBadges, 'season.freeBadges');
        seasonExtraBadges = parseU64(snapshot.season.extraBadges, 'season.extraBadges');
    } catch (err) {
        pushErr(err.message);
    }

    if (!Array.isArray(snapshot.startups)) pushErr('Missing required array for startups');
    if (!Array.isArray(snapshot.players)) pushErr('Missing required array for players');
    if (!Array.isArray(snapshot.badges)) pushErr('Missing required array for badges');

    const startups = Array.isArray(snapshot.startups) ? snapshot.startups : [];
    const players = Array.isArray(snapshot.players) ? snapshot.players : [];
    const badges = Array.isArray(snapshot.badges) ? snapshot.badges : [];

    const startupMap = new Map();
    const startupAddresses = new Set();
    for (const st of startups) {
        try {
            const id = requireNonEmptyString(st?.startupId, 'startup.startupId');
            const addr = requireNonEmptyString(st?.address, `startup(${id}).address`);
            if (startupMap.has(id)) pushErr(`Duplicate startup startupId: ${id}`);
            if (startupAddresses.has(addr)) pushErr(`Duplicate startup address: ${addr}`);
            startupAddresses.add(addr);
            requireBoolean(st.backingEnabled, `startup(${id}).backingEnabled`);
            const badgeCount = parseU64(st.badgeCount, `startup(${id}).badgeCount`);
            const freeBadges = parseU64(st.freeBadges, `startup(${id}).freeBadges`);
            const extraBadges = parseU64(st.extraBadges, `startup(${id}).extraBadges`);
            if (freeBadges + extraBadges !== badgeCount) {
                pushErr(
                    `Startup ${id} count mismatch: freeBadges(${freeBadges}) + extraBadges(${extraBadges}) !== badgeCount(${badgeCount})`,
                );
            }
            startupMap.set(id, { badgeCount, freeBadges, extraBadges });
        } catch (err) {
            pushErr(err.message);
        }
    }

    const playerMap = new Map();
    const playerAddresses = new Set();
    let sumPlayerFree = 0n;
    let sumPlayerExtra = 0n;
    for (const p of players) {
        try {
            const signer = requireNonEmptyString(p?.signer, 'player.signer');
            const addr = requireNonEmptyString(p?.address, `player(${signer}).address`);
            if (playerMap.has(signer)) pushErr(`Duplicate player signer: ${signer}`);
            if (playerAddresses.has(addr)) pushErr(`Duplicate player address: ${addr}`);
            playerAddresses.add(addr);
            const freeUsed = parseU64(p.freeBadgesUsed, `player(${signer}).freeBadgesUsed`);
            const extraUsed = parseU64(p.extraBadgesUsed, `player(${signer}).extraBadgesUsed`);
            if (freeBadgeLimit > 0n && freeUsed > freeBadgeLimit) {
                pushErr(
                    `Player ${signer} exceeded freeBadgeLimit: used=${freeUsed} > limit=${freeBadgeLimit}`,
                );
            }
            sumPlayerFree += freeUsed;
            sumPlayerExtra += extraUsed;
            playerMap.set(signer, { freeUsed, extraUsed });
        } catch (err) {
            pushErr(err.message);
        }
    }

    const badgeKeys = new Set();
    const badgeAddresses = new Set();
    const startupBadgeNumbers = new Map();
    const startupKindCounts = new Map();
    const playerSeasonCounts = new Map();

    for (const b of badges) {
        try {
            const stId = requireNonEmptyString(b?.startupId, 'badge.startupId');
            const wallet = requireNonEmptyString(b?.wallet, 'badge.wallet');
            const addr = requireNonEmptyString(b?.address, `badge(${stId},${wallet}).address`);
            const key = `${stId}\0${wallet}`;
            if (badgeKeys.has(key)) pushErr(`Duplicate badge key: startupId=${stId} wallet=${wallet}`);
            if (badgeAddresses.has(addr)) pushErr(`Duplicate badge address: ${addr}`);
            badgeKeys.add(key);
            badgeAddresses.add(addr);

            const bSeasonId = parseU64(b.seasonId, `badge(${stId},${wallet}).seasonId`).toString();
            const number = parseU64(b.number, `badge(${stId},${wallet}).number`);
            const kind = requireBadgeKind(b.kind, `badge(${stId},${wallet}).kind`);
            parseI64(b.backedAt, `badge(${stId},${wallet}).backedAt`);
            parseU64(b.backedSlot, `badge(${stId},${wallet}).backedSlot`);

            if (!startupMap.has(stId)) {
                pushErr(`Orphan badge for unknown startup ${stId} (wallet=${wallet})`);
            }
            if (bSeasonId === seasonIdStr) {
                if (!playerMap.has(wallet)) {
                    pushErr(`Orphan badge in season ${seasonIdStr} for unknown player ${wallet}`);
                } else {
                    const cur = playerSeasonCounts.get(wallet) ?? { free: 0n, bought: 0n };
                    if (kind === 'free') cur.free += 1n;
                    else cur.bought += 1n;
                    playerSeasonCounts.set(wallet, cur);
                }
            }

            if (!startupBadgeNumbers.has(stId)) startupBadgeNumbers.set(stId, []);
            startupBadgeNumbers.get(stId).push(number);

            const stCur = startupKindCounts.get(stId) ?? { free: 0n, bought: 0n };
            if (kind === 'free') stCur.free += 1n;
            else stCur.bought += 1n;
            startupKindCounts.set(stId, stCur);
        } catch (err) {
            pushErr(err.message);
        }
    }

    for (const [stId, st] of startupMap.entries()) {
        const nums = (startupBadgeNumbers.get(stId) ?? []).slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const counts = startupKindCounts.get(stId) ?? { free: 0n, bought: 0n };
        if (BigInt(nums.length) !== st.badgeCount) {
            pushErr(`Startup ${stId} badgeCount=${st.badgeCount} !== badges.length=${nums.length}`);
        }
        if (counts.free !== st.freeBadges) {
            pushErr(`Startup ${stId} freeBadges=${st.freeBadges} !== counted=${counts.free}`);
        }
        if (counts.bought !== st.extraBadges) {
            pushErr(`Startup ${stId} extraBadges=${st.extraBadges} !== counted=${counts.bought}`);
        }
        for (let i = 0; i < nums.length; i++) {
            const expected = BigInt(i + 1);
            if (nums[i] !== expected) {
                pushErr(`Startup ${stId} badge numbering gap/duplicate: expected ${expected}, got ${nums[i]}`);
                break;
            }
        }
    }

    for (const [signer, p] of playerMap.entries()) {
        const counted = playerSeasonCounts.get(signer) ?? { free: 0n, bought: 0n };
        if (p.freeUsed !== counted.free) {
            pushErr(`Player ${signer} freeBadgesUsed=${p.freeUsed} !== counted=${counted.free}`);
        }
        if (p.extraUsed !== counted.bought) {
            pushErr(`Player ${signer} extraBadgesUsed=${p.extraUsed} !== counted=${counted.bought}`);
        }
    }

    if (seasonPlayers !== BigInt(players.length)) {
        pushErr(`Season players mismatch: season.players=${seasonPlayers} !== players.length=${players.length}`);
    }
    if (seasonFreeBadges !== sumPlayerFree) {
        pushErr(`Season freeBadges mismatch: season.freeBadges=${seasonFreeBadges} !== sum(player.freeBadgesUsed)=${sumPlayerFree}`);
    }
    if (seasonExtraBadges !== sumPlayerExtra) {
        pushErr(`Season extraBadges mismatch: season.extraBadges=${seasonExtraBadges} !== sum(player.extraBadgesUsed)=${sumPlayerExtra}`);
    }

    const totalStartupBadges = Array.from(startupMap.values()).reduce((acc, s) => acc + s.badgeCount, 0n);

    return {
        ok: errors.length === 0,
        errors,
        totals: {
            players: players.length,
            startups: startups.length,
            badges: badges.length,
            seasonFreeBadges: seasonFreeBadges.toString(),
            seasonExtraBadges: seasonExtraBadges.toString(),
            totalStartupBadges: totalStartupBadges.toString(),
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
        freeBadgeLimit: parseU64(raw.season.freeBadgeLimit, 'season.freeBadgeLimit').toString(),
        enrollmentPaused: requireBoolean(raw.season.enrollmentPaused, 'season.enrollmentPaused'),
        backingPaused: requireBoolean(raw.season.backingPaused, 'season.backingPaused'),
        extraBadgesEnabled: requireBoolean(raw.season.extraBadgesEnabled, 'season.extraBadgesEnabled'),
        players: parseU64(raw.season.players, 'season.players').toString(),
        freeBadges: parseU64(raw.season.freeBadges, 'season.freeBadges').toString(),
        extraBadges: parseU64(raw.season.extraBadges, 'season.extraBadges').toString(),
    };

    if (!Array.isArray(raw.startups)) throw new Error('Missing required array for startups');
    if (!Array.isArray(raw.players)) throw new Error('Missing required array for players');
    if (!Array.isArray(raw.badges)) throw new Error('Missing required array for badges');

    const startups = raw.startups
        .map((st) => {
            const startupId = requireNonEmptyString(st?.startupId, 'startup.startupId');
            return {
                startupId,
                address: requireNonEmptyString(st?.address, `startup(${startupId}).address`),
                backingEnabled: requireBoolean(st?.backingEnabled, `startup(${startupId}).backingEnabled`),
                badgeCount: parseU64(st?.badgeCount, `startup(${startupId}).badgeCount`).toString(),
                freeBadges: parseU64(st?.freeBadges, `startup(${startupId}).freeBadges`).toString(),
                extraBadges: parseU64(st?.extraBadges, `startup(${startupId}).extraBadges`).toString(),
            };
        })
        .sort((a, b) => asciiCompare(a.startupId, b.startupId));

    const players = raw.players
        .map((p) => {
            const signer = requireNonEmptyString(p?.signer, 'player.signer');
            return {
                signer,
                address: requireNonEmptyString(p?.address, `player(${signer}).address`),
                freeBadgesUsed: parseU64(p?.freeBadgesUsed, `player(${signer}).freeBadgesUsed`).toString(),
                extraBadgesUsed: parseU64(p?.extraBadgesUsed, `player(${signer}).extraBadgesUsed`).toString(),
            };
        })
        .sort((a, b) => asciiCompare(a.signer, b.signer));

    const badges = raw.badges
        .map((b) => {
            const startupId = requireNonEmptyString(b?.startupId, 'badge.startupId');
            const wallet = requireNonEmptyString(b?.wallet, 'badge.wallet');
            return {
                startupId,
                wallet,
                address: requireNonEmptyString(b?.address, `badge(${startupId},${wallet}).address`),
                seasonId: parseU64(b?.seasonId, `badge(${startupId},${wallet}).seasonId`).toString(),
                number: parseU64(b?.number, `badge(${startupId},${wallet}).number`).toString(),
                kind: requireBadgeKind(b?.kind, `badge(${startupId},${wallet}).kind`),
                backedAt: parseI64(b?.backedAt, `badge(${startupId},${wallet}).backedAt`).toString(),
                backedSlot: parseU64(b?.backedSlot, `badge(${startupId},${wallet}).backedSlot`).toString(),
            };
        })
        .sort((a, b) => asciiCompare(a.startupId, b.startupId) || asciiCompare(a.wallet, b.wallet));

    return {
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        cluster,
        genesisHash,
        slot,
        programId,
        idlSha256,
        season,
        startups,
        players,
        badges,
    };
}

export function canonicalizeSnapshot(raw) {
    const body = buildCanonicalBody(raw);
    const invariants = verifyBadgeInvariants(body);
    const canonicalJson = JSON.stringify(body);
    const snapshotSha256 = createHash('sha256').update(canonicalJson).digest('hex');

    return {
        ...body,
        invariants,
        snapshotSha256,
    };
}

export function validateSnapshot(snapshot) {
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
        recomputed = canonicalizeSnapshot(snapshot);
    } catch (err) {
        errors.push(err.message);
        return { ok: false, errors };
    }

    if (!recomputed.invariants.ok) {
        errors.push(...recomputed.invariants.errors);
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
        totals: recomputed.invariants.totals,
    };
}

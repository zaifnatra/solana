import * as anchor from '@coral-xyz/anchor';
import {
    Connection,
    Keypair,
    LAMPORTS_PER_SOL,
    PublicKey,
    SYSVAR_CLOCK_PUBKEY,
    SystemProgram,
} from '@solana/web3.js';
import { assertIdlHasSymbols } from './idl.js';
import { assertLocalGenesisHash, assertLocalRpcUrl } from './ports.js';
import {
    badgePda,
    configPda,
    enrollmentPda,
    opaqueId32,
    playerPda,
    programDataPda,
    seasonPda,
    startupPda,
} from './pda.js';
import { canonicalizeSnapshot } from './snapshot.js';

const { AnchorProvider, BN, EventParser, Program } = anchor.BN ? anchor : anchor.default;

export const REQUIRED_INSTRUCTIONS = [
    'initialize_config',
    'set_roles',
    'propose_admin',
    'accept_admin',
    'create_season',
    'set_season_pauses',
    'set_season_extra_badges',
    'register_startup',
    'set_startup',
    'enroll',
    'back',
    'back_extra',
];

export const REQUIRED_ACCOUNTS = [
    'Config',
    'Season',
    'Startup',
    'Player',
    'Enrollment',
    'Badge',
];

export const REQUIRED_EVENTS = [
    'ConfigChanged',
    'SeasonChanged',
    'StartupChanged',
    'PlayerEnrolled',
    'BadgeMinted',
];

export function keypairWallet(kp) {
    return {
        publicKey: kp.publicKey,
        async signTransaction(tx) {
            if ('version' in tx) tx.sign([kp]);
            else tx.partialSign(kp);
            return tx;
        },
        async signAllTransactions(txs) {
            return Promise.all(txs.map((tx) => this.signTransaction(tx)));
        },
    };
}

function toBigIntField(val) {
    if (typeof val === 'bigint') return val;
    if (typeof val === 'number') return BigInt(val);
    if (val && typeof val.toString === 'function') return BigInt(val.toString());
    throw new Error(`Cannot convert field to BigInt: ${String(val)}`);
}

function decodeBadgeKind(kindObj) {
    if (kindObj && typeof kindObj === 'object') {
        if ('free' in kindObj) return 'free';
        if ('bought' in kindObj) return 'bought';
    }
    throw new Error(`Unexpected BadgeKind encoding: ${JSON.stringify(kindObj)}`);
}

function extractErrorCode(err, idl) {
    if (err?.error?.errorCode?.code) return err.error.errorCode.code;
    const msg = String(err?.message ?? err);
    const customMatch = msg.match(/custom program error:\s*0x([0-9a-fA-F]+)/);
    if (customMatch) {
        const codeNum = parseInt(customMatch[1], 16);
        const found = (idl.errors ?? []).find((e) => e.code === codeNum);
        if (found?.name) return found.name;
        return `Custom(${codeNum})`;
    }
    const anchorMatch = msg.match(/Error Code:\s*([A-Za-z0-9_]+)/);
    if (anchorMatch) return anchorMatch[1];
    return msg;
}

export function createGameClient({
    idl,
    idlSha256,
    rpcUrl,
    upgradeAuthority,
    payer = Keypair.generate(),
    admin = Keypair.generate(),
    approver = Keypair.generate(),
    enroller = Keypair.generate(),
    extraApprover = Keypair.generate(),
}) {
    assertLocalRpcUrl(rpcUrl);
    assertIdlHasSymbols(idl, {
        instructions: REQUIRED_INSTRUCTIONS,
        accounts: REQUIRED_ACCOUNTS,
        events: REQUIRED_EVENTS,
    });

    const connection = new Connection(rpcUrl, 'confirmed');
    const provider = new AnchorProvider(connection, keypairWallet(payer), {
        commitment: 'confirmed',
        preflightCommitment: 'confirmed',
    });
    const program = new Program(idl, provider);
    const programId = program.programId;
    const eventParser = new EventParser(programId, program.coder);
    const config = configPda(programId);
    const programData = programDataPda(programId);

    async function fund(pubkey, sol = 5) {
        const sig = await connection.requestAirdrop(pubkey, Math.round(sol * LAMPORTS_PER_SOL));
        const latest = await connection.getLatestBlockhash('confirmed');
        await connection.confirmTransaction({ signature: sig, ...latest }, 'confirmed');
    }

    async function programDeployed() {
        const info = await connection.getAccountInfo(programId, 'confirmed').catch(() => null);
        return Boolean(info?.executable);
    }

    async function chainTime() {
        const clock = await connection.getAccountInfo(SYSVAR_CLOCK_PUBKEY, 'confirmed');
        if (!clock || clock.data.length < 40) throw new Error('Chain clock sysvar unavailable');
        return Number(clock.data.readBigInt64LE(32));
    }

    async function genesisHashBytes() {
        const hashStr = await connection.getGenesisHash();
        assertLocalGenesisHash(hashStr);
        return {
            base58: hashStr,
            bytes: Array.from(new PublicKey(hashStr).toBytes()),
        };
    }

    async function measure(action, run) {
        let sig;
        try {
            sig = await run();
            let tx = null;
            for (let attempt = 0; attempt < 25 && !tx; attempt++) {
                tx = await connection.getTransaction(sig, {
                    commitment: 'confirmed',
                    maxSupportedTransactionVersion: 0,
                });
                if (!tx) await new Promise((resolve) => setTimeout(resolve, 100));
            }
            if (!tx) throw new Error('Confirmed transaction details unavailable');
            if (tx.meta?.err) throw new Error(`Transaction failed: ${JSON.stringify(tx.meta.err)}`);
            const events = [];
            for (const ev of eventParser.parseLogs(tx.meta?.logMessages ?? [])) {
                events.push(ev);
            }
            return {
                ok: true,
                action,
                sig,
                slot: tx.slot,
                cu: tx.meta?.computeUnitsConsumed ?? 0,
                events,
            };
        } catch (err) {
            return {
                ok: false,
                action,
                ...(sig ? { sig } : {}),
                error: extractErrorCode(err, idl),
                rawError: String(err?.message ?? err),
            };
        }
    }

    function dedupSigners(list) {
        const seen = new Set();
        const out = [];
        for (const kp of list) {
            if (!kp) continue;
            const key = kp.publicKey.toBase58();
            if (key === payer.publicKey.toBase58()) continue;
            if (!seen.has(key)) {
                seen.add(key);
                out.push(kp);
            }
        }
        return out;
    }

    const initializeConfig = ({
        genesisHash,
        adminPk = admin.publicKey,
        approverPk = approver.publicKey,
        enrollerPk = enroller.publicKey,
        extraApproverPk = extraApprover.publicKey,
        signer = upgradeAuthority,
        accounts = {},
    }) =>
        measure('initializeConfig', () =>
            program.methods
                .initializeConfig(
                    Array.from(genesisHash),
                    adminPk,
                    approverPk,
                    enrollerPk,
                    extraApproverPk,
                )
                .accountsStrict({
                    upgradeAuthority: signer.publicKey,
                    config,
                    program: programId,
                    programData,
                    systemProgram: SystemProgram.programId,
                    ...accounts,
                })
                .signers(dedupSigners([signer]))
                .rpc(),
        );

    const setRoles = ({
        approverPk = approver.publicKey,
        enrollerPk = enroller.publicKey,
        extraApproverPk = extraApprover.publicKey,
        signer = admin,
        accounts = {},
    }) =>
        measure('setRoles', () =>
            program.methods
                .setRoles(approverPk, enrollerPk, extraApproverPk)
                .accountsStrict({
                    admin: signer.publicKey,
                    config,
                    ...accounts,
                })
                .signers(dedupSigners([signer]))
                .rpc(),
        );

    const proposeAdmin = ({ nextPk, signer = admin, accounts = {} }) =>
        measure('proposeAdmin', () =>
            program.methods
                .proposeAdmin(nextPk)
                .accountsStrict({
                    admin: signer.publicKey,
                    config,
                    ...accounts,
                })
                .signers(dedupSigners([signer]))
                .rpc(),
        );

    const acceptAdmin = ({ signer, accounts = {} }) =>
        measure('acceptAdmin', () =>
            program.methods
                .acceptAdmin()
                .accountsStrict({
                    pendingAdmin: signer.publicKey,
                    config,
                    ...accounts,
                })
                .signers(dedupSigners([signer]))
                .rpc(),
        );

    const createSeason = ({
        seasonId,
        startsAt,
        endsAt,
        freeBadgeLimit = 2,
        signer = admin,
        payerKp = payer,
        accounts = {},
    }) =>
        measure('createSeason', () => {
            const season = seasonPda(programId, seasonId);
            return program.methods
                .createSeason(
                    new BN(String(seasonId)),
                    new BN(String(startsAt)),
                    new BN(String(endsAt)),
                    new BN(String(freeBadgeLimit)),
                )
                .accountsStrict({
                    payer: payerKp.publicKey,
                    admin: signer.publicKey,
                    config,
                    season,
                    systemProgram: SystemProgram.programId,
                    ...accounts,
                })
                .signers(dedupSigners([payerKp, signer]))
                .rpc();
        });

    const setSeasonPauses = ({
        seasonId,
        enrollmentPaused,
        backingPaused,
        signer = admin,
        accounts = {},
    }) =>
        measure('setSeasonPauses', () => {
            const season = seasonPda(programId, seasonId);
            return program.methods
                .setSeasonPauses(Boolean(enrollmentPaused), Boolean(backingPaused))
                .accountsStrict({
                    admin: signer.publicKey,
                    config,
                    season,
                    ...accounts,
                })
                .signers(dedupSigners([signer]))
                .rpc();
        });

    const setSeasonExtraBadges = ({
        seasonId,
        extraBadgesEnabled,
        signer = admin,
        accounts = {},
    }) =>
        measure('setSeasonExtraBadges', () => {
            const season = seasonPda(programId, seasonId);
            return program.methods
                .setSeasonExtraBadges(Boolean(extraBadgesEnabled))
                .accountsStrict({
                    admin: signer.publicKey,
                    config,
                    season,
                    ...accounts,
                })
                .signers(dedupSigners([signer]))
                .rpc();
        });

    const registerStartup = ({
        startupId,
        signer = approver,
        payerKp = payer,
        accounts = {},
    }) =>
        measure('registerStartup', () => {
            const idBytes = opaqueId32(startupId);
            const startup = startupPda(programId, idBytes);
            return program.methods
                .registerStartup(Array.from(idBytes))
                .accountsStrict({
                    payer: payerKp.publicKey,
                    approver: signer.publicKey,
                    config,
                    startup,
                    systemProgram: SystemProgram.programId,
                    ...accounts,
                })
                .signers(dedupSigners([payerKp, signer]))
                .rpc();
        });

    const setStartup = ({
        startupId,
        backingEnabled,
        signer = approver,
        accounts = {},
    }) =>
        measure('setStartup', () => {
            const idBytes = opaqueId32(startupId);
            const startup = startupPda(programId, idBytes);
            return program.methods
                .setStartup(Boolean(backingEnabled))
                .accountsStrict({
                    approver: signer.publicKey,
                    config,
                    startup,
                    ...accounts,
                })
                .signers(dedupSigners([signer]))
                .rpc();
        });

    const enroll = ({
        seasonId,
        walletKp,
        enrollmentId,
        enrollerKp = enroller,
        payerKp = payer,
        accounts = {},
    }) =>
        measure('enroll', () => {
            const enrollBytes = opaqueId32(enrollmentId);
            const season = seasonPda(programId, seasonId);
            const player = playerPda(programId, season, walletKp.publicKey);
            const enrollment = enrollmentPda(programId, season, enrollBytes);
            return program.methods
                .enroll(Array.from(enrollBytes))
                .accountsStrict({
                    payer: payerKp.publicKey,
                    wallet: walletKp.publicKey,
                    enroller: enrollerKp.publicKey,
                    config,
                    season,
                    player,
                    enrollment,
                    systemProgram: SystemProgram.programId,
                    ...accounts,
                })
                .signers(dedupSigners([payerKp, walletKp, enrollerKp]))
                .rpc();
        });

    const back = ({
        seasonId,
        walletKp,
        startupId,
        payerKp = payer,
        accounts = {},
    }) =>
        measure('back', () => {
            const idBytes = opaqueId32(startupId);
            const season = seasonPda(programId, seasonId);
            const startup = startupPda(programId, idBytes);
            const player = playerPda(programId, season, walletKp.publicKey);
            const badge = badgePda(programId, startup, walletKp.publicKey);
            return program.methods
                .back()
                .accountsStrict({
                    payer: payerKp.publicKey,
                    wallet: walletKp.publicKey,
                    season,
                    startup,
                    player,
                    badge,
                    systemProgram: SystemProgram.programId,
                    ...accounts,
                })
                .signers(dedupSigners([payerKp, walletKp]))
                .rpc();
        });

    const backExtra = ({
        seasonId,
        walletKp,
        startupId,
        extraApproverKp = extraApprover,
        payerKp = payer,
        accounts = {},
    }) =>
        measure('backExtra', () => {
            const idBytes = opaqueId32(startupId);
            const season = seasonPda(programId, seasonId);
            const startup = startupPda(programId, idBytes);
            const player = playerPda(programId, season, walletKp.publicKey);
            const badge = badgePda(programId, startup, walletKp.publicKey);
            return program.methods
                .backExtra()
                .accountsStrict({
                    payer: payerKp.publicKey,
                    wallet: walletKp.publicKey,
                    extraApprover: extraApproverKp.publicKey,
                    config,
                    season,
                    startup,
                    player,
                    badge,
                    systemProgram: SystemProgram.programId,
                    ...accounts,
                })
                .signers(dedupSigners([payerKp, walletKp, extraApproverKp]))
                .rpc();
        });

    async function fetchConfig() {
        return program.account.config.fetch(config);
    }

    async function fetchSeason(seasonId) {
        return program.account.season.fetch(seasonPda(programId, seasonId));
    }

    async function fetchStartup(startupId) {
        return program.account.startup.fetch(startupPda(programId, startupId));
    }

    async function fetchPlayer(seasonId, walletPk) {
        const season = seasonPda(programId, seasonId);
        return program.account.player.fetch(playerPda(programId, season, walletPk));
    }

    async function fetchBadge(startupId, walletPk) {
        const startup = startupPda(programId, startupId);
        const addr = badgePda(programId, startup, walletPk);
        const info = await connection.getAccountInfo(addr, 'confirmed');
        if (!info) return null;
        return program.account.badge.fetch(addr);
    }

    async function captureRawAccounts(pubkeys) {
        const infos = await connection.getMultipleAccountsInfo(pubkeys, 'confirmed');
        return infos.map((info) =>
            info
                ? {
                      lamports: info.lamports,
                      owner: info.owner.toBase58(),
                      data: info.data.toString('base64'),
                  }
                : null,
        );
    }

    async function snapshotSeason({ seasonId, startupIds, playerWallets }) {
        const genesisHash = await connection.getGenesisHash();
        assertLocalGenesisHash(genesisHash);

        const seasonAddr = seasonPda(programId, seasonId);
        const startupAddrs = startupIds.map((id) => startupPda(programId, id));
        const playerAddrs = playerWallets.map((w) => playerPda(programId, seasonAddr, w));
        const badgeMeta = [];
        for (let si = 0; si < startupIds.length; si++) {
            for (let pi = 0; pi < playerWallets.length; pi++) {
                badgeMeta.push({
                    si,
                    walletPk: playerWallets[pi],
                    addr: badgePda(programId, startupAddrs[si], playerWallets[pi]),
                });
            }
        }

        const allAddrs = [
            seasonAddr,
            ...startupAddrs,
            ...playerAddrs,
            ...badgeMeta.map((b) => b.addr),
        ];
        const resp = await connection.getMultipleAccountsInfoAndContext(allAddrs, 'confirmed');
        const slot = BigInt(resp.context.slot).toString();
        const infos = resp.value;

        let cursor = 0;
        const seasonInfo = infos[cursor++];
        if (!seasonInfo) throw new Error(`Season account ${seasonAddr.toBase58()} not found`);
        const seasonAcc = program.coder.accounts.decode('season', seasonInfo.data);

        const startups = [];
        const startupHexIds = [];
        for (let i = 0; i < startupAddrs.length; i++) {
            const info = infos[cursor++];
            if (!info) throw new Error(`Startup account ${startupAddrs[i].toBase58()} not found`);
            const acc = program.coder.accounts.decode('startup', info.data);
            const hexId = Buffer.from(acc.startupId).toString('hex');
            startupHexIds.push(hexId);
            startups.push({
                startupId: hexId,
                address: startupAddrs[i].toBase58(),
                backingEnabled: Boolean(acc.backingEnabled),
                badgeCount: toBigIntField(acc.badgeCount),
                freeBadges: toBigIntField(acc.freeBadges),
                extraBadges: toBigIntField(acc.extraBadges),
            });
        }

        const players = [];
        for (let i = 0; i < playerAddrs.length; i++) {
            const info = infos[cursor++];
            if (!info) throw new Error(`Player account ${playerAddrs[i].toBase58()} not found`);
            const acc = program.coder.accounts.decode('player', info.data);
            players.push({
                signer: playerWallets[i].toBase58(),
                address: playerAddrs[i].toBase58(),
                freeBadgesUsed: toBigIntField(acc.freeBadgesUsed),
                extraBadgesUsed: toBigIntField(acc.extraBadgesUsed),
            });
        }

        const badges = [];
        for (const meta of badgeMeta) {
            const info = infos[cursor++];
            if (!info) continue;
            const acc = program.coder.accounts.decode('badge', info.data);
            badges.push({
                startupId: startupHexIds[meta.si],
                wallet: meta.walletPk.toBase58(),
                address: meta.addr.toBase58(),
                seasonId: toBigIntField(acc.seasonId),
                number: toBigIntField(acc.number),
                kind: decodeBadgeKind(acc.kind),
                backedAt: toBigIntField(acc.backedAt),
                backedSlot: toBigIntField(acc.backedSlot),
            });
        }

        return canonicalizeSnapshot({
            cluster: 'localnet',
            genesisHash,
            slot,
            programId: programId.toBase58(),
            idlSha256,
            season: {
                seasonId: BigInt(seasonId).toString(),
                address: seasonAddr.toBase58(),
                freeBadgeLimit: toBigIntField(seasonAcc.freeBadgeLimit),
                enrollmentPaused: Boolean(seasonAcc.enrollmentPaused),
                backingPaused: Boolean(seasonAcc.backingPaused),
                extraBadgesEnabled: Boolean(seasonAcc.extraBadgesEnabled),
                players: toBigIntField(seasonAcc.players),
                freeBadges: toBigIntField(seasonAcc.freeBadges),
                extraBadges: toBigIntField(seasonAcc.extraBadges),
            },
            startups,
            players,
            badges,
        });
    }

    return {
        connection,
        provider,
        program,
        programId,
        idlSha256,
        config,
        programData,
        payer,
        admin,
        approver,
        enroller,
        extraApprover,
        upgradeAuthority,
        fund,
        programDeployed,
        chainTime,
        genesisHashBytes,
        initializeConfig,
        setRoles,
        proposeAdmin,
        acceptAdmin,
        createSeason,
        setSeasonPauses,
        setSeasonExtraBadges,
        registerStartup,
        setStartup,
        enroll,
        back,
        backExtra,
        fetchConfig,
        fetchSeason,
        fetchStartup,
        fetchPlayer,
        fetchBadge,
        captureRawAccounts,
        snapshotSeason,
    };
}

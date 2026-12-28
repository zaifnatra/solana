// IDL-driven local-validator client for the standalone scout_game program.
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
    configPda,
    enrollmentPda,
    marketPda,
    opaqueId32,
    playerPda,
    positionPda,
    programDataPda,
    seasonPda,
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
    'register_market',
    'set_market',
    'enroll',
    'buy',
    'sell',
];

export const REQUIRED_ACCOUNTS = [
    'Config',
    'Season',
    'Market',
    'Player',
    'Enrollment',
    'Position',
];

export const REQUIRED_EVENTS = [
    'ConfigChanged',
    'SeasonChanged',
    'MarketChanged',
    'PlayerEnrolled',
    'TradeExecuted',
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

function pickField(obj, ...names) {
    for (const name of names) {
        if (obj && obj[name] !== undefined && obj[name] !== null) return obj[name];
    }
    throw new Error(`Expected one of [${names.join(', ')}] in account keys [${Object.keys(obj ?? {}).join(', ')}]`);
}

function toBigIntField(val) {
    if (typeof val === 'bigint') return val;
    if (typeof val === 'number') return BigInt(val);
    if (val && typeof val.toString === 'function') return BigInt(val.toString());
    throw new Error(`Cannot convert field to BigInt: ${String(val)}`);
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
        signer = upgradeAuthority,
        accounts = {},
    }) =>
        measure('initializeConfig', () =>
            program.methods
                .initializeConfig(Array.from(genesisHash), adminPk, approverPk, enrollerPk)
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
        signer = admin,
        accounts = {},
    }) =>
        measure('setRoles', () =>
            program.methods
                .setRoles(approverPk, enrollerPk)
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
        signer = admin,
        payerKp = payer,
        accounts = {},
    }) =>
        measure('createSeason', () => {
            const season = seasonPda(programId, seasonId);
            return program.methods
                .createSeason(new BN(String(seasonId)), new BN(String(startsAt)), new BN(String(endsAt)))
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
        buysPaused,
        signer = admin,
        accounts = {},
    }) =>
        measure('setSeasonPauses', () => {
            const season = seasonPda(programId, seasonId);
            return program.methods
                .setSeasonPauses(Boolean(enrollmentPaused), Boolean(buysPaused))
                .accountsStrict({
                    admin: signer.publicKey,
                    config,
                    season,
                    ...accounts,
                })
                .signers(dedupSigners([signer]))
                .rpc();
        });

    const registerMarket = ({
        seasonId,
        startupId,
        maxSupply,
        signer = approver,
        payerKp = payer,
        accounts = {},
    }) =>
        measure('registerMarket', () => {
            const idBytes = opaqueId32(startupId);
            const season = seasonPda(programId, seasonId);
            const market = marketPda(programId, season, idBytes);
            return program.methods
                .registerMarket(Array.from(idBytes), new BN(String(maxSupply)))
                .accountsStrict({
                    payer: payerKp.publicKey,
                    approver: signer.publicKey,
                    config,
                    season,
                    market,
                    systemProgram: SystemProgram.programId,
                    ...accounts,
                })
                .signers(dedupSigners([payerKp, signer]))
                .rpc();
        });

    const setMarket = ({
        seasonId,
        startupId,
        buysEnabled,
        maxSupply,
        signer = approver,
        accounts = {},
    }) =>
        measure('setMarket', () => {
            const idBytes = opaqueId32(startupId);
            const season = seasonPda(programId, seasonId);
            const market = marketPda(programId, season, idBytes);
            return program.methods
                .setMarket(Boolean(buysEnabled), new BN(String(maxSupply)))
                .accountsStrict({
                    approver: signer.publicKey,
                    config,
                    season,
                    market,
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

    const buy = ({
        seasonId,
        walletKp,
        startupId,
        amount,
        maxDebit,
        expiresAt,
        sequence,
        payerKp = payer,
        accounts = {},
    }) =>
        measure('buy', () => {
            const idBytes = opaqueId32(startupId);
            const season = seasonPda(programId, seasonId);
            const market = marketPda(programId, season, idBytes);
            const player = playerPda(programId, season, walletKp.publicKey);
            const position = positionPda(programId, market, player);
            return program.methods
                .buy(
                    new BN(String(amount)),
                    new BN(String(maxDebit)),
                    new BN(String(expiresAt)),
                    new BN(String(sequence)),
                )
                .accountsStrict({
                    payer: payerKp.publicKey,
                    wallet: walletKp.publicKey,
                    season,
                    market,
                    player,
                    position,
                    systemProgram: SystemProgram.programId,
                    ...accounts,
                })
                .signers(dedupSigners([payerKp, walletKp]))
                .rpc();
        });

    const sell = ({
        seasonId,
        walletKp,
        startupId,
        amount,
        minReceipt,
        expiresAt,
        sequence,
        accounts = {},
    }) =>
        measure('sell', () => {
            const idBytes = opaqueId32(startupId);
            const season = seasonPda(programId, seasonId);
            const market = marketPda(programId, season, idBytes);
            const player = playerPda(programId, season, walletKp.publicKey);
            const position = positionPda(programId, market, player);
            return program.methods
                .sell(
                    new BN(String(amount)),
                    new BN(String(minReceipt)),
                    new BN(String(expiresAt)),
                    new BN(String(sequence)),
                )
                .accountsStrict({
                    wallet: walletKp.publicKey,
                    season,
                    market,
                    player,
                    position,
                    ...accounts,
                })
                .signers(dedupSigners([walletKp]))
                .rpc();
        });

    async function fetchConfig() {
        return program.account.config.fetch(config);
    }

    async function fetchSeason(seasonId) {
        return program.account.season.fetch(seasonPda(programId, seasonId));
    }

    async function fetchMarket(seasonId, startupId) {
        const season = seasonPda(programId, seasonId);
        return program.account.market.fetch(marketPda(programId, season, startupId));
    }

    async function fetchPlayer(seasonId, walletPk) {
        const season = seasonPda(programId, seasonId);
        return program.account.player.fetch(playerPda(programId, season, walletPk));
    }

    async function fetchPosition(seasonId, startupId, walletPk) {
        const season = seasonPda(programId, seasonId);
        const market = marketPda(programId, season, startupId);
        const player = playerPda(programId, season, walletPk);
        const addr = positionPda(programId, market, player);
        const info = await connection.getAccountInfo(addr, 'confirmed');
        if (!info) return null;
        return program.account.position.fetch(addr);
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
        const marketAddrs = startupIds.map((id) => marketPda(programId, seasonAddr, id));
        const playerAddrs = playerWallets.map((w) => playerPda(programId, seasonAddr, w));
        const positionMeta = [];
        for (let mi = 0; mi < startupIds.length; mi++) {
            for (let pi = 0; pi < playerWallets.length; pi++) {
                positionMeta.push({
                    mi,
                    pi,
                    walletPk: playerWallets[pi],
                    addr: positionPda(programId, marketAddrs[mi], playerAddrs[pi]),
                });
            }
        }

        // Single atomic RPC call so slot and every account come from one consistent point in time.
        const allAddrs = [
            seasonAddr,
            ...marketAddrs,
            ...playerAddrs,
            ...positionMeta.map((p) => p.addr),
        ];
        const resp = await connection.getMultipleAccountsInfoAndContext(allAddrs, 'confirmed');
        const slot = BigInt(resp.context.slot).toString();
        const infos = resp.value;

        let cursor = 0;
        const seasonInfo = infos[cursor++];
        if (!seasonInfo) throw new Error(`Season account ${seasonAddr.toBase58()} not found`);
        const seasonAcc = program.coder.accounts.decode('season', seasonInfo.data);

        const markets = [];
        const marketHexIds = [];
        for (let i = 0; i < marketAddrs.length; i++) {
            const info = infos[cursor++];
            if (!info) throw new Error(`Market account ${marketAddrs[i].toBase58()} not found`);
            const acc = program.coder.accounts.decode('market', info.data);
            const onChainStartupHex = Buffer.from(acc.startupId).toString('hex');
            marketHexIds.push(onChainStartupHex);
            markets.push({
                startupId: onChainStartupHex,
                address: marketAddrs[i].toBase58(),
                supply: toBigIntField(pickField(acc, 'supply', 'tokenSupply')),
                reserve: toBigIntField(pickField(acc, 'reserve')),
                fees: toBigIntField(pickField(acc, 'fees', 'feeSink', 'totalFees')),
                maxSupply: toBigIntField(pickField(acc, 'maxSupply')),
                active: Boolean(pickField(acc, 'buysEnabled', 'active')),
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
                balance: toBigIntField(pickField(acc, 'available', 'balance', 'credits')),
                sequence: toBigIntField(pickField(acc, 'nextSequence', 'sequence')),
            });
        }

        const positions = [];
        for (const meta of positionMeta) {
            const info = infos[cursor++];
            if (!info) continue;
            const acc = program.coder.accounts.decode('position', info.data);
            positions.push({
                market: marketHexIds[meta.mi],
                player: meta.walletPk.toBase58(),
                address: meta.addr.toBase58(),
                quantity: toBigIntField(pickField(acc, 'units', 'quantity', 'amount')),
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
                buysPaused: Boolean(pickField(seasonAcc, 'buysPaused')),
                players: toBigIntField(pickField(seasonAcc, 'players')),
                available: toBigIntField(pickField(seasonAcc, 'available')),
                reserve: toBigIntField(pickField(seasonAcc, 'reserve')),
                feeSink: toBigIntField(pickField(seasonAcc, 'fees', 'feeSink', 'totalFees')),
                totalGrants: toBigIntField(pickField(seasonAcc, 'granted', 'totalGrants')),
            },
            markets,
            players,
            positions,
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
        registerMarket,
        setMarket,
        enroll,
        buy,
        sell,
        fetchConfig,
        fetchSeason,
        fetchMarket,
        fetchPlayer,
        fetchPosition,
        captureRawAccounts,
        snapshotSeason,
    };
}

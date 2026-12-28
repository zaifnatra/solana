// PDA derivation helpers matching scout_game v1 ABI seeds.
import { createHash } from 'node:crypto';
import { Buffer } from 'buffer';
import { PublicKey } from '@solana/web3.js';

export const UPGRADEABLE_LOADER_ID = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');

export function u64Le(value) {
    const n = typeof value === 'bigint' ? value : BigInt(value);
    if (n < 0n || n > (1n << 64n) - 1n) {
        throw new Error(`Value out of u64 range: ${value}`);
    }
    const buf = Buffer.alloc(8);
    buf.writeBigUInt64LE(n, 0);
    return buf;
}

export function opaqueId32(input) {
    if (Buffer.isBuffer(input)) {
        if (input.length !== 32) throw new Error(`Expected 32-byte ID, got ${input.length}`);
        return input;
    }
    if (input instanceof Uint8Array) {
        if (input.length !== 32) throw new Error(`Expected 32-byte ID, got ${input.length}`);
        return Buffer.from(input);
    }
    return createHash('sha256').update(String(input)).digest();
}

export function configPda(programId) {
    return PublicKey.findProgramAddressSync([Buffer.from('config-v1')], programId)[0];
}

export function seasonPda(programId, seasonId) {
    return PublicKey.findProgramAddressSync([Buffer.from('season-v1'), u64Le(seasonId)], programId)[0];
}

export function marketPda(programId, seasonPk, startupId) {
    return PublicKey.findProgramAddressSync(
        [Buffer.from('market-v1'), seasonPk.toBuffer(), opaqueId32(startupId)],
        programId,
    )[0];
}

export function playerPda(programId, seasonPk, walletPk) {
    return PublicKey.findProgramAddressSync(
        [Buffer.from('player-v1'), seasonPk.toBuffer(), walletPk.toBuffer()],
        programId,
    )[0];
}

export function enrollmentPda(programId, seasonPk, enrollmentId) {
    return PublicKey.findProgramAddressSync(
        [Buffer.from('enrollment-v1'), seasonPk.toBuffer(), opaqueId32(enrollmentId)],
        programId,
    )[0];
}

export function positionPda(programId, marketPk, playerPk) {
    return PublicKey.findProgramAddressSync(
        [Buffer.from('position-v1'), marketPk.toBuffer(), playerPk.toBuffer()],
        programId,
    )[0];
}

export function programDataPda(programId) {
    return PublicKey.findProgramAddressSync([programId.toBuffer()], UPGRADEABLE_LOADER_ID)[0];
}

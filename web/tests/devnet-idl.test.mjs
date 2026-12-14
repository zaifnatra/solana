import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { PublicKey, SystemProgram } from '@solana/web3.js';
import { fixture } from './devnet-fixtures.mjs';
import {
  ASSOCIATED_PROGRAM,
  TOKEN_PROGRAM,
  decodeMarket,
  encodeTrade,
  tokenAddress,
  tradeInstruction,
} from '../src/devnet/client.js';

const IDL_ENV = 'MTL_ENGINE_IDL';
const idlPath = process.env[IDL_ENV]?.trim() || '';
const isCI = process.env.CI === 'true' || process.env.CI === '1';

let cachedIdl;

function loadIdl(t) {
  if (!idlPath) {
    t.skip(
      `${IDL_ENV} is not set; skipping generated Anchor IDL parity checks (set ${IDL_ENV} to engine/target/idl/sol_proj.json after anchor build).`,
    );
    return null;
  }
  if (!existsSync(idlPath)) {
    if (isCI) {
      assert.fail(`${IDL_ENV} points to a missing IDL file in CI: ${idlPath}`);
    }
    t.skip(
      `${IDL_ENV} file not found at ${idlPath}; skipping generated Anchor IDL parity checks (run anchor build in engine/ first).`,
    );
    return null;
  }
  if (!cachedIdl) {
    cachedIdl = JSON.parse(readFileSync(idlPath, 'utf8'));
  }
  return cachedIdl;
}

function toSnakeCase(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

function normalizeType(type) {
  if (type === 'publicKey') return 'pubkey';
  return type;
}

function sha256Prefix(preimage) {
  return createHash('sha256').update(preimage).digest().subarray(0, 8);
}

function instructionDiscriminator(instruction) {
  if (Array.isArray(instruction.discriminator)) {
    assert.equal(
      instruction.discriminator.length,
      8,
      `IDL instruction ${instruction.name} discriminator must be 8 bytes`,
    );
    return Buffer.from(instruction.discriminator);
  }
  // Pre-0.30 Anchor IDLs omit discriminators; derive using Anchor's global namespace hash.
  return sha256Prefix(`global:${toSnakeCase(instruction.name)}`);
}

function accountDiscriminator(account) {
  if (Array.isArray(account.discriminator)) {
    assert.equal(
      account.discriminator.length,
      8,
      `IDL account ${account.name} discriminator must be 8 bytes`,
    );
    return Buffer.from(account.discriminator);
  }
  // Pre-0.30 Anchor IDLs omit discriminators; derive using Anchor's account namespace hash.
  return sha256Prefix(`account:${account.name}`);
}

function flattenAccounts(accounts) {
  const result = [];
  for (const item of accounts || []) {
    if (Array.isArray(item.accounts)) {
      result.push(...flattenAccounts(item.accounts));
      continue;
    }
    result.push({
      name: toSnakeCase(item.name),
      writable: Boolean(item.writable ?? item.isMut ?? false),
      signer: Boolean(item.signer ?? item.isSigner ?? false),
      address: item.address,
    });
  }
  return result;
}

function findInstruction(idl, expectedName) {
  const match = (idl.instructions || []).find((ix) => toSnakeCase(ix.name) === expectedName);
  assert.ok(match, `IDL is missing instruction ${expectedName}`);
  return match;
}

function findAccountLayout(idl, accountName) {
  const account = (idl.accounts || []).find((entry) => entry.name === accountName);
  assert.ok(account, `IDL is missing account ${accountName}`);
  // Anchor 0.30+ stores account struct definitions in top-level idl.types; older IDLs inline them.
  const structType =
    account.type ?? (idl.types || []).find((entry) => entry.name === accountName)?.type;
  assert.ok(
    structType && structType.kind === 'struct' && Array.isArray(structType.fields),
    `IDL is missing struct layout for account ${accountName}`,
  );
  return { account, structType };
}

function decodePrimitive(buffer, offset, rawType) {
  const type = normalizeType(rawType);
  switch (type) {
    case 'bool':
      assert.ok(offset + 1 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [buffer.readUInt8(offset) !== 0, offset + 1];
    case 'u8':
      assert.ok(offset + 1 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [buffer.readUInt8(offset), offset + 1];
    case 'i8':
      assert.ok(offset + 1 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [buffer.readInt8(offset), offset + 1];
    case 'u16':
      assert.ok(offset + 2 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [buffer.readUInt16LE(offset), offset + 2];
    case 'i16':
      assert.ok(offset + 2 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [buffer.readInt16LE(offset), offset + 2];
    case 'u32':
      assert.ok(offset + 4 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [buffer.readUInt32LE(offset), offset + 4];
    case 'i32':
      assert.ok(offset + 4 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [buffer.readInt32LE(offset), offset + 4];
    case 'u64':
      assert.ok(offset + 8 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [buffer.readBigUInt64LE(offset), offset + 8];
    case 'i64':
      assert.ok(offset + 8 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [buffer.readBigInt64LE(offset), offset + 8];
    case 'pubkey':
      assert.ok(offset + 32 <= buffer.length, `Truncated ${type} at offset ${offset}`);
      return [new PublicKey(buffer.subarray(offset, offset + 32)), offset + 32];
    default:
      assert.fail(`Unsupported IDL primitive type: ${JSON.stringify(rawType)}`);
  }
}

function encodePrimitive(rawType, value) {
  const type = normalizeType(rawType);
  switch (type) {
    case 'u8': {
      const out = Buffer.alloc(1);
      out.writeUInt8(Number(value), 0);
      return out;
    }
    case 'u64': {
      const out = Buffer.alloc(8);
      out.writeBigUInt64LE(BigInt(value), 0);
      return out;
    }
    case 'i64': {
      const out = Buffer.alloc(8);
      out.writeBigInt64LE(BigInt(value), 0);
      return out;
    }
    case 'pubkey':
      return Buffer.from(value.toBuffer());
    default:
      assert.fail(`Unsupported IDL primitive type: ${JSON.stringify(rawType)}`);
  }
}

const TRADE_SPECS = [
  {
    side: 'buy',
    instruction: 'buy_token_bounded',
    traderAccount: 'buyer',
    args: [
      { name: 'amount', type: 'u64', value: 0x8102030405060708n },
      { name: 'max_total_lamports', type: 'u64', value: 0x9102030405060708n },
      { name: 'expires_at', type: 'i64', value: 0x0102030405060708n },
    ],
  },
  {
    side: 'sell',
    instruction: 'sell_token_bounded',
    traderAccount: 'seller',
    args: [
      { name: 'amount', type: 'u64', value: 0x8203040506070809n },
      { name: 'min_total_lamports', type: 'u64', value: 0x9203040506070809n },
      { name: 'expires_at', type: 'i64', value: 0x0203040506070809n },
    ],
  },
];

const FIXED_PROGRAM_ACCOUNTS = new Set([
  'system_program',
  'token_program',
  'associated_token_program',
]);

test('devnet trade instructions match generated IDL discriminators, argument order and types', (t) => {
  const idl = loadIdl(t);
  if (!idl) return;

  const f = fixture();
  for (const spec of TRADE_SPECS) {
    const idlIx = findInstruction(idl, spec.instruction);
    const [amountArg, limitArg, expiryArg] = spec.args;
    const instruction = tradeInstruction(
      f.manifest,
      f.market,
      f.wallet.publicKey,
      spec.side,
      { quantity: amountArg.value, total: limitArg.value },
      expiryArg.value,
    );
    const directEncoded = encodeTrade(spec.side, amountArg.value, limitArg.value, expiryArg.value);
    assert.deepEqual(instruction.data, directEncoded);

    assert.deepEqual(
      Buffer.from(instruction.data.subarray(0, 8)),
      instructionDiscriminator(idlIx),
      `${spec.instruction} 8-byte discriminator mismatch`,
    );

    const idlArgs = (idlIx.args || []).map((arg) => ({
      name: toSnakeCase(arg.name),
      type: normalizeType(arg.type),
    }));
    const expectedArgs = spec.args.map(({ name, type }) => ({ name, type }));
    assert.deepEqual(idlArgs, expectedArgs, `${spec.instruction} argument order or types changed`);

    let offset = 8;
    const decoded = [];
    for (const arg of idlIx.args || []) {
      const [value, nextOffset] = decodePrimitive(instruction.data, offset, arg.type);
      decoded.push({ name: toSnakeCase(arg.name), value });
      offset = nextOffset;
    }
    assert.equal(
      offset,
      instruction.data.length,
      `${spec.instruction} encoded data length does not match IDL arguments`,
    );
    assert.deepEqual(
      decoded,
      spec.args.map(({ name, value }) => ({ name, value })),
      `${spec.instruction} serialized argument bytes do not match IDL order`,
    );

    // High-bit sentinels above confirm slots 0 and 1 are unsigned u64; reject 2^63 for signed i64 expiry.
    assert.throws(() => encodeTrade(spec.side, 1n, 1n, 1n << 63n));
  }
});

test('devnet trade instructions match generated IDL account order and writable/signer flags', (t) => {
  const idl = loadIdl(t);
  if (!idl) return;

  const f = fixture();
  for (const spec of TRADE_SPECS) {
    const idlIx = findInstruction(idl, spec.instruction);
    const idlAccounts = flattenAccounts(idlIx.accounts);
    const instruction = tradeInstruction(
      f.manifest,
      f.market,
      f.wallet.publicKey,
      spec.side,
      { quantity: 1n, total: 1000n },
      1700000000,
    );

    const keyRoles = new Map([
      [f.wallet.publicKey.toBase58(), spec.traderAccount],
      [f.market.profile.toBase58(), 'artist_profile'],
      [f.market.mint.toBase58(), 'token_mint'],
      [tokenAddress(f.wallet.publicKey, f.market).toBase58(), 'user_token_account'],
      [f.manifest.fee.toBase58(), 'platform_wallet'],
      [SystemProgram.programId.toBase58(), 'system_program'],
      [TOKEN_PROGRAM.toBase58(), 'token_program'],
      [ASSOCIATED_PROGRAM.toBase58(), 'associated_token_program'],
    ]);

    const actualAccounts = instruction.keys.map((meta, index) => {
      const role = keyRoles.get(meta.pubkey.toBase58());
      assert.ok(
        role,
        `${spec.instruction} key[${index}] (${meta.pubkey.toBase58()}) is not a recognized fixture account`,
      );
      return {
        name: role,
        writable: meta.isWritable,
        signer: meta.isSigner,
      };
    });

    const expectedAccounts = idlAccounts.map(({ name, writable, signer }) => ({
      name,
      writable,
      signer,
    }));

    assert.deepEqual(
      actualAccounts,
      expectedAccounts,
      `${spec.instruction} accounts or writable/signer flags diverge from IDL`,
    );

    idlAccounts.forEach((acc, index) => {
      if (acc.address && FIXED_PROGRAM_ACCOUNTS.has(acc.name)) {
        assert.equal(
          instruction.keys[index].pubkey.toBase58(),
          acc.address,
          `${spec.instruction} fixed program address mismatch for ${acc.name}`,
        );
      }
    });
  }
});

test('ArtistProfile account discriminator and layout match decodeMarket', (t) => {
  const idl = loadIdl(t);
  if (!idl) return;

  const f = fixture();
  const { account, structType } = findAccountLayout(idl, 'ArtistProfile');
  const discriminator = accountDiscriminator(account);

  const idlFields = structType.fields.map((field) => ({
    name: toSnakeCase(field.name),
    type: normalizeType(field.type),
  }));
  assert.deepEqual(
    idlFields,
    [
      { name: 'authority', type: 'pubkey' },
      { name: 'token_mint', type: 'pubkey' },
      { name: 'token_supply', type: 'u64' },
      { name: 'profile_bump', type: 'u8' },
    ],
    'ArtistProfile field order or types diverge from client.js decodeMarket',
  );

  const fieldValues = {
    authority: f.market.authority,
    token_mint: f.market.mint,
    token_supply: 42n,
    profile_bump: f.market.bump,
  };
  const parts = [discriminator];
  const fieldOffsets = new Map();
  let offset = discriminator.length;
  for (const field of structType.fields) {
    const fieldName = toSnakeCase(field.name);
    fieldOffsets.set(fieldName, offset);
    const encoded = encodePrimitive(field.type, fieldValues[fieldName]);
    parts.push(encoded);
    offset += encoded.length;
  }
  const encodedProfile = Buffer.concat(parts);

  const decoded = decodeMarket(
    f.manifest,
    f.market,
    { ...f.profileInfo, data: encodedProfile },
    f.mintInfo,
  );
  assert.equal(decoded.supply, 42n);

  assert.throws(
    () =>
      decodeMarket(
        f.manifest,
        f.market,
        { ...f.profileInfo, data: encodedProfile.subarray(0, encodedProfile.length - 1) },
        f.mintInfo,
      ),
    'decodeMarket must reject buffers shorter than the IDL layout',
  );

  for (let i = 0; i < 8; i += 1) {
    const mutated = Buffer.from(encodedProfile);
    mutated[i] ^= 0xff;
    assert.throws(
      () => decodeMarket(f.manifest, f.market, { ...f.profileInfo, data: mutated }, f.mintInfo),
      `decodeMarket must verify ArtistProfile discriminator byte ${i}`,
    );
  }

  for (const fieldName of ['authority', 'token_mint', 'profile_bump']) {
    const mutated = Buffer.from(encodedProfile);
    mutated[fieldOffsets.get(fieldName)] ^= 0x01;
    assert.throws(
      () => decodeMarket(f.manifest, f.market, { ...f.profileInfo, data: mutated }, f.mintInfo),
      `decodeMarket must read ArtistProfile.${fieldName} at IDL offset ${fieldOffsets.get(fieldName)}`,
    );
  }
});

// Loads and validates a generated Anchor IDL JSON file from disk.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function loadIdl(idlPath) {
    const raw = readFileSync(idlPath, 'utf8');
    const idl = JSON.parse(raw);
    if (!idl || typeof idl !== 'object') {
        throw new Error(`Invalid IDL JSON at ${idlPath}`);
    }
    const address = idl.address ?? idl.metadata?.address;
    if (!address || typeof address !== 'string') {
        throw new Error(`IDL at ${idlPath} is missing program address`);
    }
    if (!Array.isArray(idl.instructions) || idl.instructions.length === 0) {
        throw new Error(`IDL at ${idlPath} has no instructions`);
    }
    const idlSha256 = createHash('sha256').update(raw).digest('hex');
    return { idl, address, idlSha256, rawLength: raw.length };
}

export function normalizeName(name) {
    return String(name).replaceAll('_', '').toLowerCase();
}

export function assertIdlHasSymbols(idl, { instructions = [], accounts = [], events = [] } = {}) {
    const ixNames = new Set((idl.instructions ?? []).map((i) => normalizeName(i.name)));
    const accNames = new Set((idl.accounts ?? []).map((a) => normalizeName(a.name)));
    const evNames = new Set((idl.events ?? []).map((e) => normalizeName(e.name)));

    const missing = [];
    for (const name of instructions) {
        if (!ixNames.has(normalizeName(name))) missing.push(`instruction:${name}`);
    }
    for (const name of accounts) {
        if (!accNames.has(normalizeName(name))) missing.push(`account:${name}`);
    }
    for (const name of events) {
        if (!evNames.has(normalizeName(name))) missing.push(`event:${name}`);
    }
    if (missing.length > 0) {
        throw new Error(`IDL is missing required symbols: ${missing.join(', ')}`);
    }
}

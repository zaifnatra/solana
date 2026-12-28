// Port availability checks (TCP + UDP) so the isolated runner always refuses
// occupied ports (including 0.0.0.0 and :: wildcard listeners on macOS) and
// self-overlapping validator port allocations without disturbing unrelated processes.
import dgram from 'node:dgram';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

function canBindTcp(port, host, extra = {}) {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.unref();
        server.once('error', (err) => {
            if (host === '::' && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) {
                resolve(true);
                return;
            }
            resolve(false);
        });
        server.once('listening', () => {
            server.close(() => resolve(true));
        });
        server.listen({ port, host, ...extra });
    });
}

function isTcpListening(port, host) {
    return new Promise((resolve) => {
        const socket = net.createConnection({ port, host });
        socket.setTimeout(150);
        const done = (listening) => {
            socket.destroy();
            resolve(listening);
        };
        socket.once('connect', () => done(true));
        socket.once('timeout', () => done(false));
        socket.once('error', () => done(false));
    });
}

function canBindUdp(port, type, address, ipv6Only = false) {
    return new Promise((resolve) => {
        let socket;
        try {
            socket = dgram.createSocket({ type, reuseAddr: false, ipv6Only });
        } catch (err) {
            if (type === 'udp6' && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) {
                resolve(true);
                return;
            }
            resolve(false);
            return;
        }
        socket.unref();
        socket.once('error', (err) => {
            try {
                socket.close();
            } catch {
                // ignore
            }
            if (type === 'udp6' && (err.code === 'EAFNOSUPPORT' || err.code === 'EADDRNOTAVAIL')) {
                resolve(true);
                return;
            }
            resolve(false);
        });
        socket.once('listening', () => {
            socket.close(() => resolve(true));
        });
        socket.bind({ port, address, exclusive: true });
    });
}

export async function isPortFree(port, host = '127.0.0.1') {
    // Active probe catches wildcard listeners (0.0.0.0 / ::) that macOS allows
    // a narrower 127.0.0.1 bind to coexist with.
    if (await isTcpListening(port, '127.0.0.1')) return false;
    if (await isTcpListening(port, '::1')) return false;
    if (!(await canBindTcp(port, host))) return false;
    if (host !== '0.0.0.0' && !(await canBindTcp(port, '0.0.0.0'))) return false;
    if (!(await canBindTcp(port, '::', { ipv6Only: true }))) return false;
    return true;
}

export async function isUdpPortFree(port, host = '127.0.0.1') {
    if (!(await canBindUdp(port, 'udp4', host))) return false;
    if (host !== '0.0.0.0' && !(await canBindUdp(port, 'udp4', '0.0.0.0'))) return false;
    if (!(await canBindUdp(port, 'udp6', '::', true))) return false;
    return true;
}

export async function findOccupiedPorts(ports, host = '127.0.0.1') {
    const occupied = [];
    for (const port of ports) {
        const free = await isPortFree(port, host);
        if (!free) occupied.push(port);
    }
    return occupied;
}

export async function assertPortsFree(ports, host = '127.0.0.1') {
    const occupied = await findOccupiedPorts(ports, host);
    if (occupied.length > 0) {
        const err = new Error(
            `Refusing to start validator: port(s) already in use on ${host}: ${occupied.join(', ')}`,
        );
        err.code = 'PORTS_OCCUPIED';
        err.occupied = occupied;
        throw err;
    }
}

export function parsePortRange(rangeStr) {
    const match = String(rangeStr ?? '').match(/^(\d+)-(\d+)$/);
    if (!match) {
        throw new Error(`Invalid dynamic port range "${rangeStr}". Expected MIN-MAX (e.g. 19101-19165).`);
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || end <= start) {
        throw new Error(`Dynamic port range out of bounds: ${rangeStr}`);
    }
    return { start, end };
}

/**
 * Preflights all ports required by solana-test-validator:
 * - TCP on rpcPort, wsPort (rpcPort + 1), faucetPort
 * - TCP + UDP on gossipPort and every port in [dynamicStart, dynamicEnd)
 * Also rejects self-overlapping port allocations before launching anything.
 */
export async function assertValidatorPortsFree({
    rpcPort,
    wsPort = rpcPort + 1,
    faucetPort,
    gossipPort,
    dynamicStart,
    dynamicEnd,
    host = '127.0.0.1',
}) {
    const named = [
        ['SCOUT_RPC_PORT', rpcPort],
        ['WS (SCOUT_RPC_PORT+1)', wsPort],
        ['SCOUT_FAUCET_PORT', faucetPort],
        ['SCOUT_GOSSIP_PORT', gossipPort],
    ];
    for (const [label, port] of named) {
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            throw new Error(`Invalid port for ${label}: ${String(port)}`);
        }
    }
    if (
        !Number.isInteger(dynamicStart) ||
        !Number.isInteger(dynamicEnd) ||
        dynamicStart < 1 ||
        dynamicEnd > 65535 ||
        dynamicEnd - dynamicStart < 25
    ) {
        throw new Error(
            `SCOUT_DYNAMIC_PORT_RANGE (${dynamicStart}-${dynamicEnd}) must provide at least 25 ports in 1..65535.`,
        );
    }

    // Check for self-overlaps among named ports and dynamic range [dynamicStart, dynamicEnd).
    const seen = new Map();
    for (const [label, port] of named) {
        if (seen.has(port)) {
            const err = new Error(
                `Conflicting validator port configuration: ${label} (${port}) collides with ${seen.get(port)} (${port}). Override with disjoint SCOUT_*_PORT env vars.`,
            );
            err.code = 'PORTS_OVERLAP';
            throw err;
        }
        seen.set(port, label);
        if (port >= dynamicStart && port < dynamicEnd) {
            const err = new Error(
                `Conflicting validator port configuration: ${label} (${port}) falls inside SCOUT_DYNAMIC_PORT_RANGE (${dynamicStart}-${dynamicEnd}). Override SCOUT_DYNAMIC_PORT_RANGE or ${label}.`,
            );
            err.code = 'PORTS_OVERLAP';
            throw err;
        }
    }

    const occupied = [];
    for (const [label, port] of [
        ['rpc', rpcPort],
        ['ws', wsPort],
        ['faucet', faucetPort],
    ]) {
        if (!(await isPortFree(port, host))) {
            occupied.push({ label, port, protocol: 'tcp' });
        }
    }

    // Gossip binds both UDP and TCP; dynamic ports bind UDP and/or TCP.
    if (!(await isPortFree(gossipPort, host))) {
        occupied.push({ label: 'gossip', port: gossipPort, protocol: 'tcp' });
    }
    if (!(await isUdpPortFree(gossipPort, host))) {
        occupied.push({ label: 'gossip', port: gossipPort, protocol: 'udp' });
    }

    for (let port = dynamicStart; port < dynamicEnd; port++) {
        if (!(await isPortFree(port, host))) {
            occupied.push({ label: 'dynamic', port, protocol: 'tcp' });
        }
        if (!(await isUdpPortFree(port, host))) {
            occupied.push({ label: 'dynamic', port, protocol: 'udp' });
        }
    }

    if (occupied.length > 0) {
        const preview = occupied
            .slice(0, 8)
            .map((o) => `${o.label}:${o.port}/${o.protocol}`)
            .join(', ');
        const suffix = occupied.length > 8 ? ` (+${occupied.length - 8} more)` : '';
        const err = new Error(
            `Refusing to start validator: port(s) already in use on ${host}: ${preview}${suffix}. ` +
                `Set disjoint SCOUT_RPC_PORT, SCOUT_FAUCET_PORT, SCOUT_GOSSIP_PORT, and SCOUT_DYNAMIC_PORT_RANGE.`,
        );
        err.code = 'PORTS_OCCUPIED';
        err.occupied = occupied;
        throw err;
    }
}

export function assertLocalRpcUrl(rpcUrl) {
    let parsed;
    try {
        parsed = new URL(rpcUrl);
    } catch {
        throw new Error(`Invalid RPC URL: ${rpcUrl}`);
    }
    const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !allowedHosts.has(parsed.hostname)) {
        throw new Error(
            `Refusing non-local RPC URL "${rpcUrl}". This harness only runs against a local validator.`,
        );
    }
    return parsed;
}

// Known public Solana cluster genesis hashes (refused even over localhost tunnels).
export const PUBLIC_GENESIS_HASHES = new Map([
    ['5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d', 'mainnet-beta'],
    ['EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG', 'devnet'],
    ['4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY', 'testnet'],
]);

export function assertLocalGenesisHash(genesisHash) {
    const cluster = PUBLIC_GENESIS_HASHES.get(genesisHash);
    if (cluster) {
        throw new Error(
            `Refusing public cluster genesis hash (${cluster}: ${genesisHash}). Local validator only.`,
        );
    }
}

// CLI mode:
//   node src/ports.js --check-ports 18899,18900,19900
//   node src/ports.js --check-validator --rpc-port 18899 --faucet-port 19900 --gossip-port 19100 --dynamic-range 19101-19165
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const argVal = (flag) => {
        const i = process.argv.indexOf(flag);
        return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : null;
    };

    if (process.argv.includes('--check-validator')) {
        try {
            const rpcPort = Number(argVal('--rpc-port'));
            const faucetPort = Number(argVal('--faucet-port'));
            const gossipPort = Number(argVal('--gossip-port'));
            const { start: dynamicStart, end: dynamicEnd } = parsePortRange(argVal('--dynamic-range'));
            await assertValidatorPortsFree({
                rpcPort,
                faucetPort,
                gossipPort,
                dynamicStart,
                dynamicEnd,
            });
            process.exit(0);
        } catch (err) {
            console.error(err.message);
            process.exit(2);
        }
    }

    const portsArg = argVal('--check-ports');
    if (!portsArg) {
        console.error(
            'Usage: node src/ports.js --check-ports <p1,p2,...> | --check-validator --rpc-port <p> --faucet-port <p> --gossip-port <p> --dynamic-range <min-max>',
        );
        process.exit(2);
    }
    const ports = portsArg
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535);
    if (ports.length === 0) {
        console.error('No valid ports supplied');
        process.exit(2);
    }
    try {
        await assertPortsFree(ports);
        process.exit(0);
    } catch (err) {
        console.error(err.message);
        process.exit(2);
    }
}

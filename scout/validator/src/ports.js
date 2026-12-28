// Port availability checks so the isolated runner always refuses occupied ports
// without disturbing any unrelated processes.
import net from 'node:net';
import { pathToFileURL } from 'node:url';

export function isPortFree(port, host = '127.0.0.1') {
    return new Promise((resolve) => {
        const server = net.createServer();
        server.unref();
        server.once('error', () => resolve(false));
        server.once('listening', () => {
            server.close(() => resolve(true));
        });
        server.listen(port, host);
    });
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

// CLI mode: node src/ports.js --check-ports 18899,18900,19900
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const idx = process.argv.indexOf('--check-ports');
    if (idx === -1 || !process.argv[idx + 1]) {
        console.error('Usage: node src/ports.js --check-ports <port1,port2,...>');
        process.exit(2);
    }
    const ports = process.argv[idx + 1]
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

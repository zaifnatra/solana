// Pure integer bonding-curve math in microcredits, matching
// engine/programs/sol_proj/src/curve.rs unchanged.
//
// 1 credit = 1,000,000 microcredits.
// Initial grant = 10,000 whole credits = 10,000,000,000 microcredits.

export const MICROCREDITS_PER_CREDIT = 1_000_000n;
export const INITIAL_GRANT = 10_000_000_000n;
export const SLOPE_MICROCREDITS = 1_000_000n;
export const FEE_BPS = 500n;
export const BPS_DENOMINATOR = 10_000n;
export const U64_MAX = (1n << 64n) - 1n;

function toU64(value) {
    const n = typeof value === 'bigint' ? value : BigInt(value);
    if (n < 0n || n > U64_MAX) return null;
    return n;
}

export function area(loInput, hiInput) {
    const lo = toU64(loInput);
    const hi = toU64(hiInput);
    if (lo === null || hi === null || hi < lo) return null;
    const diff = hi * hi - lo * lo;
    const total = (SLOPE_MICROCREDITS * diff) / 2n;
    if (total > U64_MAX) return null;
    return total;
}

export function buyCost(supplyInput, amountInput) {
    const supply = toU64(supplyInput);
    const amount = toU64(amountInput);
    if (supply === null || amount === null) return null;
    const next = supply + amount;
    if (next > U64_MAX) return null;
    return area(supply, next);
}

export function sellRefund(supplyInput, amountInput) {
    const supply = toU64(supplyInput);
    const amount = toU64(amountInput);
    if (supply === null || amount === null || amount > supply) return null;
    return area(supply - amount, supply);
}

export function fee(grossInput) {
    const gross = toU64(grossInput);
    if (gross === null) return null;
    return (gross * FEE_BPS) / BPS_DENOMINATOR;
}

export function quoteBuy(supplyInput, amountInput) {
    const gross = buyCost(supplyInput, amountInput);
    if (gross === null) return null;
    const feeAmount = fee(gross);
    if (feeAmount === null) return null;
    const total = gross + feeAmount;
    if (total > U64_MAX) return null;
    return { gross, fee: feeAmount, total };
}

export function quoteSell(supplyInput, amountInput) {
    const gross = sellRefund(supplyInput, amountInput);
    if (gross === null) return null;
    const feeAmount = fee(gross);
    if (feeAmount === null) return null;
    const net = gross - feeAmount;
    return { gross, fee: feeAmount, net };
}

export function reserveForSupply(supplyInput) {
    return buyCost(0n, supplyInput);
}

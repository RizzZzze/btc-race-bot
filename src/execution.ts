// Pool-depth-aware cross-bar TWAP execution and dynamic slippage guard.
// Exploits the replay physics where each new bar resets constant-product pool
// depth (o_depth), cutting quadratic price impact across consecutive bars while
// preserving 1-bar immediate unwinds on urgent risk-off triggers.

import { BPS, type BarsState, type OrderInput } from '../vendor/makefun-bars.ts';

export interface ExecutionConfig {
  entryTranches: number;
  exitTranches: number;
  targetImpactBps: number;
  entryMaxSlipCapBps: number;
  normalExitMaxSlipCapBps: number;
  urgentExitMaxSlipCapBps: number;
}

/** Estimate single-leg price impact in bps using the SDK's exact multi-hop formula. */
export function estimateImpactBps(state: BarsState, symbol: string, amountQuoteUnits: bigint): number {
  const imp = state.impactBps(symbol, amountQuoteUnits);
  return imp === null ? 50 : Number(imp);
}

/** Estimate round-trip friction in bps for an entry executed in entryTranches slices. */
export function estimateTwapRoundTripBps(
  state: BarsState,
  symbol: string,
  entryTranches: number,
): number {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const tranche = state.equity / BigInt(Math.max(1, entryTranches));
  const size = tranche > minNotional ? tranche : minNotional;
  const impBps = estimateImpactBps(state, symbol, size);
  const feeBps = state.hello.fees.fee_bps;
  const slipBps = state.hello.fees.slippage_bps;
  return 2 * (feeBps + slipBps + impBps);
}

/** Compute the largest single-bar buy tranche bounded by both tranche count and pool depth. */
function computeBuyTrancheCap(
  state: BarsState,
  symbol: string,
  cfg: ExecutionConfig,
): bigint {
  const trancheCap = state.equity / BigInt(Math.max(1, cfg.entryTranches));
  const depth = state.depthAt(symbol);
  if (depth === null || depth.length === 0) return trancheCap;

  // Use shallowest hop depth as conservative impact budget
  let minDepth = depth[0]!;
  for (let i = 1; i < depth.length; i++) {
    if (depth[i]! < minDepth) minDepth = depth[i]!;
  }
  const maxImpactNotional = (minDepth * BigInt(cfg.targetImpactBps)) / BPS;
  const minFloor = state.equity / 6n;
  const depthBound = maxImpactNotional > minFloor ? maxImpactNotional : minFloor;
  return trancheCap < depthBound ? trancheCap : depthBound;
}

export function buildTargetOrders(
  state: BarsState,
  symbol: string,
  targetFrac: number,
  urgentExit: boolean,
  vol1mBps: number,
  cfg: ExecutionConfig,
  slipRetryBoostBps = 0,
): OrderInput[] {
  const close = state.close(symbol);
  if (close === null) return [];

  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const slipBps = state.hello.fees.slippage_bps;
  const held = state.positions.get(symbol);
  const qty = held?.qty ?? 0n;
  const posVal = state.value(symbol, qty, close);

  const targetBps = BigInt(Math.max(0, Math.min(10_000, Math.round(targetFrac * 10_000))));
  const desiredVal = (state.equity * targetBps) / BPS;
  const deltaVal = desiredVal - posVal;

  // 1. Target long accumulation (initial scout or staged scale-up across bars)
  if (targetFrac > 0 && deltaVal >= minNotional && state.cash >= minNotional) {
    const weightRoom = state.weightRoom(symbol);
    const available = state.cash < weightRoom ? state.cash : weightRoom;
    if (available < minNotional) return [];

    const perBarCap = computeBuyTrancheCap(state, symbol, cfg);
    let buyAmt = deltaVal;
    if (buyAmt > perBarCap && deltaVal > perBarCap + minNotional) {
      buyAmt = perBarCap;
    }
    if (buyAmt > available) buyAmt = available;

    // Sweep tiny remaining dust cash only when targeting full 100% allocation
    if (targetFrac >= 0.999 && available - buyAmt < minNotional && available <= perBarCap + minNotional * 2n) {
      buyAmt = available;
    }
    if (buyAmt < minNotional) return [];

    const estImp = estimateImpactBps(state, symbol, buyAmt);
    const maxSlip = Math.min(
      cfg.entryMaxSlipCapBps,
      Math.max(45, Math.ceil(estImp + slipBps + vol1mBps * 4 + 15 + slipRetryBoostBps)),
    );
    return [{ side: 'buy', symbol, notional_quote_units: buyAmt, max_slippage_bps: maxSlip }];
  }

  // 2. Partial profit trim OR full unwind (urgent 1-bar or paced multi-bar TWAP)
  if (qty > 0n && (targetFrac === 0 || deltaVal <= -minNotional)) {
    let sellQty = qty;
    if (targetFrac > 0) {
      // Partial trim toward targetFrac (e.g., 50% profit-lock tier)
      const trimVal = posVal - desiredVal;
      if (posVal <= 0n || trimVal < minNotional) return [];
      sellQty = (qty * trimVal) / posVal;
      if (sellQty <= 0n || sellQty >= qty) return [];
      const sellVal = state.value(symbol, sellQty, close);
      const remVal = state.value(symbol, qty - sellQty, close);
      if (sellVal < minNotional || remVal < minNotional) return [];
    } else if (!urgentExit && cfg.exitTranches > 1) {
      const trancheQty = qty / BigInt(cfg.exitTranches);
      const trancheVal = state.value(symbol, trancheQty, close);
      const remVal = state.value(symbol, qty - trancheQty, close);
      if (trancheVal >= minNotional && remVal >= minNotional && posVal > state.equity / 3n) {
        sellQty = trancheQty;
      }
    }

    const sellNotional = state.value(symbol, sellQty, close);
    const estImp = estimateImpactBps(state, symbol, sellNotional);
    const maxSlip = urgentExit
      ? Math.min(
          cfg.urgentExitMaxSlipCapBps,
          Math.max(120, Math.ceil(estImp + slipBps + vol1mBps * 8 + 40 + slipRetryBoostBps)),
        )
      : Math.min(
          cfg.normalExitMaxSlipCapBps,
          Math.max(60, Math.ceil(estImp + slipBps + vol1mBps * 5 + 20 + slipRetryBoostBps)),
        );

    return [{ side: 'sell', symbol, qty: sellQty, max_slippage_bps: maxSlip }];
  }

  return [];
}

/**
 * Hardened minimal-notional compliance order builder for pure bear regimes where
 * zero trend entries occurred. Widens slippage tolerance automatically across
 * retry attempts after `no_bar` or `max_slippage` rejections.
 */
export function buildComplianceOrder(
  state: BarsState,
  symbol: string,
  qtyHeld: bigint,
  retryCount: number,
): OrderInput[] {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const slipBoost = Math.min(400, retryCount * 80);

  if (qtyHeld === 0n) {
    const tinyNotional = minNotional + 150_000n;
    const weightRoom = state.weightRoom(symbol);
    const avail = state.cash < weightRoom ? state.cash : weightRoom;
    if (avail < tinyNotional) return [];
    return [
      {
        side: 'buy',
        symbol,
        notional_quote_units: tinyNotional,
        max_slippage_bps: Math.min(800, 250 + slipBoost),
      },
    ];
  }

  return [
    {
      side: 'sell',
      symbol,
      qty: qtyHeld,
      max_slippage_bps: Math.min(1000, 400 + slipBoost),
    },
  ];
}

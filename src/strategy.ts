// Regime-adaptive strictly causal BTC trading strategy.
// Combines multi-horizon trend alignment, dual-horizon Kaufman efficiency and
// structural range filtering, staged scout-to-full conviction sizing, early-session
// breakout detection, two-tier profit-locking trailing stops, flash-drop protection,
// adaptive cross-bar TWAP execution, and hardened guardrail compliance.

import { BPS, type BarsState, type Batch, type OrderInput } from '../vendor/makefun-bars.ts';
import {
  buildComplianceOrder,
  buildTargetOrders,
  estimateTwapRoundTripBps,
  type ExecutionConfig,
} from './execution.ts';
import { CausalIndicators, type IndicatorConfig } from './indicators.ts';

export interface StrategyConfig {
  indicators: IndicatorConfig;
  execution: ExecutionConfig;
  minWarmupBars: number;
  minEfficiencyRatio: number;
  minEfficiencyLong: number;
  minPriceVsSlowBps: number;
  minMedSlowBps: number;
  minRangePos: number;
  minRangeBps: number;
  minHurdleBps: number;
  costHurdleMult: number;
  volHurdleMult: number;
  entrySpreadFrac: number;
  entryMomFrac: number;
  exitSpreadFrac: number;
  exitPriceFrac: number;
  minTrailBps: number;
  maxTrailBps: number;
  trailVolMult: number;
  flashDropMinBps: number;
  flashVolMult: number;
  minHoldBars: number;
  cooldownBars: number;
  maxUpperWickBps: number;
  maxShortSpikeBps: number;
  scoutFrac: number;
  scaleUpProfitBps: number;
  fullConvictionMedSlowBps: number;
  staleFailBars: number;
  staleFailLossBps: number;
  staleFailTrailCapBps: number;
  tierProfitBps: number;
  tier2TrailMult: number;
  tier2TrailCapBps: number;
  earlyMinBars: number;
  earlyMaxBars: number;
  earlyWindow: number;
  earlyMinEr: number;
  earlyMinRetBps: number;
  resumeMinMedSlowBps: number;
  circuitBreakerDdBps: number;
  lastEntrySeq: number;
  complianceStartSeq: number;
  complianceEndSeq: number;
  lastOrderableSeq: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  indicators: {
    fastSpan: 35,
    medSpan: 110,
    slowSpan: 240,
    volSpan: 60,
    erWindow: 50,
    erLongWindow: 120,
    rangeWindow: 120,
  },
  execution: {
    entryTranches: 4,
    exitTranches: 2,
    targetImpactBps: 4,
    entryMaxSlipCapBps: 200,
    normalExitMaxSlipCapBps: 250,
    urgentExitMaxSlipCapBps: 500,
  },
  minWarmupBars: 35,
  minEfficiencyRatio: 0.22,
  minEfficiencyLong: 0.16,
  minPriceVsSlowBps: 20,
  minMedSlowBps: -5,
  minRangePos: 0.78,
  minRangeBps: 70,
  minHurdleBps: 36,
  costHurdleMult: 1.4,
  volHurdleMult: 0.65,
  entrySpreadFrac: 0.65,
  entryMomFrac: 1.0,
  exitSpreadFrac: 0.45,
  exitPriceFrac: 0.35,
  minTrailBps: 75,
  maxTrailBps: 140,
  trailVolMult: 1.55,
  flashDropMinBps: 65,
  flashVolMult: 2.8,
  minHoldBars: 15,
  cooldownBars: 20,
  maxUpperWickBps: 18,
  maxShortSpikeBps: 85,
  scoutFrac: 0.50,
  scaleUpProfitBps: 35,
  fullConvictionMedSlowBps: 45,
  staleFailBars: 35,
  staleFailLossBps: -30,
  staleFailTrailCapBps: 65,
  tierProfitBps: 100,
  tier2TrailMult: 1.60,
  tier2TrailCapBps: 185,
  earlyMinBars: 25,
  earlyMaxBars: 210,
  earlyWindow: 45,
  earlyMinEr: 0.28,
  earlyMinRetBps: 45,
  resumeMinMedSlowBps: 28,
  circuitBreakerDdBps: 800,
  lastEntrySeq: 1415,
  complianceStartSeq: 1410,
  complianceEndSeq: 1438,
  lastOrderableSeq: 1438,
};

const SQRT_15 = Math.sqrt(15);

export class RegimeAdaptiveStrategy {
  readonly cfg: StrategyConfig;
  readonly indicators: CausalIndicators;
  symbol = 'CBBTC';

  peakEquity = 0n;
  inTradePeakClose = 0;
  entryRefClose = 0;
  entrySeq = -1;
  lastExitSeq = -999;
  targetFrac = 0;
  hasConfirmed = false;
  trimmedProfit = false;
  urgentExit = false;
  filledTrades = 0;
  slipRejectStreak = 0;
  complianceActive = false;
  complianceRetries = 0;

  constructor(cfg: StrategyConfig = DEFAULT_CONFIG) {
    this.cfg = cfg;
    this.indicators = new CausalIndicators(cfg.indicators);
  }

  onHello(state: BarsState): void {
    const first = state.hello.symbols[0];
    if (first !== undefined) this.symbol = first.symbol;
    this.peakEquity = state.equity;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        this.filledTrades++;
        this.slipRejectStreak = 0;
        if (this.complianceActive && f.side === 'sell') {
          this.complianceActive = false;
          this.complianceRetries = 0;
        }
      } else if (f.status === 'rejected') {
        if (f.reason === 'max_slippage') {
          this.slipRejectStreak++;
        }
        if (this.complianceActive && (f.reason === 'no_bar' || f.reason === 'max_slippage')) {
          this.complianceRetries++;
        }
      }
    }
    if (state.equity > this.peakEquity) this.peakEquity = state.equity;

    const bar = batch.bars.find((b) => b.symbol === this.symbol);
    if (bar === undefined) {
      // Missing bar: preserve internal state cleanly and wait for a live bar
      return [];
    }

    const snap = this.indicators.update(bar);
    if (state.warmingUp) return [];

    const scoredSeq = batch.seq - state.warmupBars;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const held = state.positions.get(this.symbol);
    const qty = held?.qty ?? 0n;
    const posVal = state.value(this.symbol, qty);
    const isHolding = qty > 0n && posVal >= minNotional;

    if (isHolding) {
      if (snap.close > this.inTradePeakClose) this.inTradePeakClose = snap.close;
    } else if (this.targetFrac === 0) {
      this.inTradePeakClose = 0;
      this.entryRefClose = 0;
      this.hasConfirmed = false;
      this.trimmedProfit = false;
    }

    // Never emit orders past lastOrderableSeq (the final bar always rejects `after_end`)
    if (scoredSeq > this.cfg.lastOrderableSeq) return [];

    // Guardrail failsafe: if zero trades filled near end of a 24h window (pure bear),
    // execute a minimal-notional compliance round trip with automatic retry across
    // `no_bar` and `max_slippage` rejections until filled before the final bar.
    if (scoredSeq >= this.cfg.complianceStartSeq && scoredSeq <= this.cfg.complianceEndSeq) {
      if (this.filledTrades === 0 && qty === 0n) {
        this.complianceActive = true;
        return buildComplianceOrder(state, this.symbol, 0n, this.complianceRetries);
      }
      if (this.complianceActive && qty > 0n) {
        return buildComplianceOrder(state, this.symbol, qty, this.complianceRetries);
      }
    }

    if (snap.barsSeen < this.cfg.minWarmupBars) return [];

    const acctDdBps =
      this.peakEquity > 0n
        ? Number(((this.peakEquity - state.equity) * BPS) / this.peakEquity)
        : 0;

    // Hard account drawdown circuit breaker well inside the 25% tournament guardrail
    if (acctDdBps >= this.cfg.circuitBreakerDdBps && (isHolding || this.targetFrac > 0)) {
      this.targetFrac = 0;
      this.urgentExit = true;
      this.lastExitSeq = batch.seq;
    }

    // Decoupled signal hurdle: clears both real TWAP friction and rolling 60m noise
    const rtTwapCostBps = estimateTwapRoundTripBps(state, this.symbol, this.cfg.execution.entryTranches);
    const signalHurdleBps = Math.max(
      this.cfg.minHurdleBps,
      rtTwapCostBps * this.cfg.costHurdleMult,
      snap.vol60mBps * this.cfg.volHurdleMult,
    );

    // 1. Exit & two-tier profit-locking evaluation (risk-first priority)
    if (isHolding || this.targetFrac > 0) {
      const holdBars = this.entrySeq >= 0 ? batch.seq - this.entrySeq : 999;
      const ddFromPeakBps =
        this.inTradePeakClose > 0
          ? ((this.inTradePeakClose - snap.close) / this.inTradePeakClose) * 10_000
          : 0;
      const unrealizedBps =
        this.entryRefClose > 0
          ? ((snap.close - this.entryRefClose) / this.entryRefClose) * 10_000
          : 0;

      let baseTrailBps = Math.max(
        this.cfg.minTrailBps,
        Math.min(this.cfg.maxTrailBps, this.cfg.trailVolMult * snap.vol60mBps),
      );
      const flashDropBps = Math.max(
        this.cfg.flashDropMinBps,
        this.cfg.flashVolMult * snap.vol1mBps * SQRT_15,
      );

      // Tighten stop on stale unconfirmed scout entries whose short trend turned negative
      if (
        !this.hasConfirmed &&
        holdBars >= this.cfg.staleFailBars &&
        unrealizedBps < this.cfg.staleFailLossBps &&
        snap.fastMedSpreadBps < 0
      ) {
        baseTrailBps = Math.min(baseTrailBps, this.cfg.staleFailTrailCapBps);
      }

      const hitFlash = snap.ret15mBps <= -flashDropBps;
      const hitTrendBreak =
        holdBars >= this.cfg.minHoldBars &&
        snap.fastMedSpreadBps < -this.cfg.exitSpreadFrac * signalHurdleBps &&
        snap.priceVsMedBps < -this.cfg.exitPriceFrac * signalHurdleBps;

      if (
        this.hasConfirmed &&
        unrealizedBps >= this.cfg.tierProfitBps &&
        snap.medSlowSpreadBps >= 15
      ) {
        // Tier 1: lock half of open profit at baseTrail while keeping 50% core exposure
        if (!this.trimmedProfit && this.inTradePeakClose > 0 && ddFromPeakBps >= baseTrailBps) {
          this.targetFrac = 0.50;
          this.trimmedProfit = true;
          this.urgentExit = true;
        }
        // Tier 2: full unwind on wider trail, structural breakdown, or severe flash crash
        const wideTrailBps = Math.min(this.cfg.tier2TrailCapBps, baseTrailBps * this.cfg.tier2TrailMult);
        if (
          (this.inTradePeakClose > 0 && ddFromPeakBps >= wideTrailBps) ||
          hitTrendBreak ||
          (hitFlash && snap.ret15mBps <= -flashDropBps * 1.15)
        ) {
          this.targetFrac = 0;
          this.urgentExit = true;
          this.lastExitSeq = batch.seq;
        }
      } else {
        const hitTrail = this.inTradePeakClose > 0 && ddFromPeakBps >= baseTrailBps;
        if (hitTrail || hitFlash) {
          this.targetFrac = 0;
          this.urgentExit = true;
          this.lastExitSeq = batch.seq;
        } else if (hitTrendBreak) {
          this.targetFrac = 0;
          this.urgentExit = snap.ret15mBps < -25;
          this.lastExitSeq = batch.seq;
        }
      }
    }

    // 2. Staged scale-up: scout -> full conviction, or trimmed 50% -> 100% on bull resumption
    if (
      this.targetFrac > 0 &&
      this.targetFrac < 1.0 &&
      scoredSeq < this.cfg.lastEntrySeq &&
      acctDdBps < this.cfg.circuitBreakerDdBps
    ) {
      const unrealizedBps =
        this.entryRefClose > 0
          ? ((snap.close - this.entryRefClose) / this.entryRefClose) * 10_000
          : 0;
      if (!this.trimmedProfit) {
        const confirmed =
          (unrealizedBps >= this.cfg.scaleUpProfitBps &&
            snap.fastMedSpreadBps > 10 &&
            snap.ret15mBps > -10) ||
          (snap.medSlowSpreadBps >= this.cfg.fullConvictionMedSlowBps &&
            snap.fastMedSpreadBps > this.cfg.entrySpreadFrac * signalHurdleBps * 1.2 &&
            unrealizedBps > 15);
        if (confirmed) {
          this.targetFrac = 1.0;
          this.hasConfirmed = true;
        }
      } else if (
        snap.close > snap.emaFast &&
        snap.fastMedSpreadBps > 10 &&
        snap.ret30mBps > 25 &&
        snap.ret15mBps > 5 &&
        snap.efficiencyRatio >= this.cfg.minEfficiencyRatio
      ) {
        this.targetFrac = 1.0;
        this.trimmedProfit = false;
        this.inTradePeakClose = snap.close;
      }
    }

    // 3. Entry evaluation (core structural trend, early-session breakout, or bull resumption)
    const inCooldown = batch.seq - this.lastExitSeq < this.cfg.cooldownBars;
    if (
      this.targetFrac === 0 &&
      !inCooldown &&
      acctDdBps < this.cfg.circuitBreakerDdBps &&
      scoredSeq < this.cfg.lastEntrySeq
    ) {
      const noExhaustionClimax =
        snap.upperWickBps < this.cfg.maxUpperWickBps &&
        snap.ret15mBps < this.cfg.maxShortSpikeBps;

      const trendUp =
        snap.fastMedSpreadBps > this.cfg.entrySpreadFrac * signalHurdleBps &&
        snap.priceVsMedBps > 0;
      const efficient =
        snap.efficiencyRatio >= this.cfg.minEfficiencyRatio &&
        snap.efficiencyLong >= this.cfg.minEfficiencyLong;
      const momentumConfirmed =
        snap.ret45mBps > this.cfg.entryMomFrac * signalHurdleBps &&
        snap.ret15mBps > -10;
      const structuralBreakout =
        (snap.barsSeen < 45 || snap.priceVsSlowBps >= this.cfg.minPriceVsSlowBps) &&
        (snap.barsSeen < 90 ||
          snap.medSlowSpreadBps >= this.cfg.minMedSlowBps ||
          snap.ret120mBps >= signalHurdleBps * 1.4) &&
        (snap.barsSeen < 45 ||
          (snap.rangePos >= this.cfg.minRangePos && snap.rangeBps >= this.cfg.minRangeBps));

      const coreSignal =
        trendUp && efficient && momentumConfirmed && noExhaustionClimax && structuralBreakout;

      // Early-session breakout detector (Hours 0-3.5)
      let earlySignal = false;
      if (snap.barsSeen >= this.cfg.earlyMinBars && snap.barsSeen <= this.cfg.earlyMaxBars) {
        const earlyRet = this.indicators.horizonReturnBps(this.cfg.earlyWindow);
        const earlyEr = this.indicators.efficiencyAt(this.cfg.earlyWindow);
        if (
          earlyEr >= this.cfg.earlyMinEr &&
          earlyRet >= Math.max(this.cfg.earlyMinRetBps, signalHurdleBps * 1.1) &&
          snap.rangePos >= 0.88 &&
          snap.fastMedSpreadBps > 8 &&
          snap.priceVsSlowBps > 20 &&
          noExhaustionClimax
        ) {
          earlySignal = true;
        }
      }

      // Bull trend-resumption re-entry after a pullback exit while slow trend stays bullish
      let resumeSignal = false;
      if (snap.barsSeen >= 120 && this.lastExitSeq > 0) {
        if (
          snap.medSlowSpreadBps >= this.cfg.resumeMinMedSlowBps &&
          snap.priceVsSlowBps >= 25 &&
          snap.close > snap.emaFast &&
          snap.fastMedSpreadBps > 5 &&
          snap.ret30mBps >= Math.max(25, signalHurdleBps * 0.75) &&
          snap.ret15mBps > 0 &&
          snap.efficiencyRatio >= this.cfg.minEfficiencyRatio &&
          snap.rangePos >= 0.70 &&
          noExhaustionClimax
        ) {
          resumeSignal = true;
        }
      }

      if (coreSignal || earlySignal || resumeSignal) {
        const strongMacro =
          !earlySignal &&
          snap.medSlowSpreadBps >= this.cfg.fullConvictionMedSlowBps &&
          snap.efficiencyLong >= this.cfg.minEfficiencyLong + 0.05;
        this.targetFrac = strongMacro ? 1.0 : this.cfg.scoutFrac;
        this.hasConfirmed = this.targetFrac >= 0.99;
        this.trimmedProfit = false;
        this.urgentExit = false;
        this.entrySeq = batch.seq;
        this.inTradePeakClose = snap.close;
        this.entryRefClose = snap.close;
      }
    }

    // 4. Emit cross-bar TWAP accumulation, partial profit trim, or urgent risk-off exit
    const slipRetryBoostBps = Math.min(240, this.slipRejectStreak * 60);
    return buildTargetOrders(
      state,
      this.symbol,
      this.targetFrac,
      this.urgentExit,
      snap.vol1mBps,
      this.cfg.execution,
      slipRetryBoostBps,
    );
  }
}

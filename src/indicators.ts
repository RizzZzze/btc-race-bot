// Causal streaming market state indicators for 1-minute on-chain OHLC bars.
// Uses standard deterministic float64 arithmetic with adaptive warmup so signals
// remain well-defined even without a pre-window warmup phase.

import type { Bar } from '../vendor/makefun-bars.ts';

export interface IndicatorConfig {
  fastSpan: number;
  medSpan: number;
  slowSpan: number;
  volSpan: number;
  erWindow: number;
  erLongWindow: number;
  rangeWindow: number;
}

export interface MarketSnapshot {
  barsSeen: number;
  close: number;
  open: number;
  high: number;
  low: number;
  emaFast: number;
  emaMed: number;
  emaSlow: number;
  vol1mBps: number;
  vol60mBps: number;
  efficiencyRatio: number;
  efficiencyLong: number;
  fastMedSpreadBps: number;
  medSlowSpreadBps: number;
  priceVsMedBps: number;
  priceVsSlowBps: number;
  ret15mBps: number;
  ret30mBps: number;
  ret45mBps: number;
  ret90mBps: number;
  ret120mBps: number;
  rangePos: number;
  rangeBps: number;
  upperWickBps: number;
  lowerWickBps: number;
}

const SQRT_60 = Math.sqrt(60);
const MAX_HISTORY = 360;

export class CausalIndicators {
  readonly cfg: IndicatorConfig;
  readonly alphaFast: number;
  readonly alphaMed: number;
  readonly alphaSlow: number;
  readonly alphaVol: number;

  barsSeen = 0;
  emaFast = 0;
  emaMed = 0;
  emaSlow = 0;
  emaVar = 36; // Initial 1m variance estimate (~6 bps^2)
  readonly closes: number[] = [];
  readonly absMoves: number[] = [];

  constructor(cfg: IndicatorConfig) {
    this.cfg = cfg;
    this.alphaFast = 2 / (cfg.fastSpan + 1);
    this.alphaMed = 2 / (cfg.medSpan + 1);
    this.alphaSlow = 2 / (cfg.slowSpan + 1);
    this.alphaVol = 2 / (cfg.volSpan + 1);
  }

  update(bar: Bar): MarketSnapshot {
    const o = Number(bar.o);
    const h = Number(bar.h);
    const l = Number(bar.l);
    const c = Number(bar.c);
    this.barsSeen++;

    if (this.barsSeen === 1) {
      this.emaFast = c;
      this.emaMed = c;
      this.emaSlow = c;
      this.emaVar = 36;
    } else {
      const prevC = this.closes[this.closes.length - 1]!;
      const retBps = prevC > 0 ? ((c - prevC) / prevC) * 10_000 : 0;
      this.absMoves.push(Math.abs(c - prevC));
      if (this.absMoves.length > MAX_HISTORY) this.absMoves.shift();

      const ef = this.barsSeen < this.cfg.fastSpan ? 2 / (this.barsSeen + 1) : this.alphaFast;
      const em = this.barsSeen < this.cfg.medSpan ? 2 / (this.barsSeen + 1) : this.alphaMed;
      const es = this.barsSeen < this.cfg.slowSpan ? 2 / (this.barsSeen + 1) : this.alphaSlow;

      this.emaFast += ef * (c - this.emaFast);
      this.emaMed += em * (c - this.emaMed);
      this.emaSlow += es * (c - this.emaSlow);
      this.emaVar = (1 - this.alphaVol) * this.emaVar + this.alphaVol * (retBps * retBps);
    }

    this.closes.push(c);
    if (this.closes.length > MAX_HISTORY) this.closes.shift();

    const vol1mBps = Math.max(3.5, Math.sqrt(this.emaVar));
    const vol60mBps = vol1mBps * SQRT_60;

    const efficiencyRatio = this.efficiencyAt(this.cfg.erWindow);
    const efficiencyLong = this.efficiencyAt(this.cfg.erLongWindow);

    const fastMedSpreadBps = this.emaMed > 0 ? ((this.emaFast - this.emaMed) / this.emaMed) * 10_000 : 0;
    const medSlowSpreadBps = this.emaSlow > 0 ? ((this.emaMed - this.emaSlow) / this.emaSlow) * 10_000 : 0;
    const priceVsMedBps = this.emaMed > 0 ? ((c - this.emaMed) / this.emaMed) * 10_000 : 0;
    const priceVsSlowBps = this.emaSlow > 0 ? ((c - this.emaSlow) / this.emaSlow) * 10_000 : 0;

    const { hi: rHigh, lo: rLow } = this.rollingRange(this.cfg.rangeWindow);
    const rangeBps = rLow > 0 ? ((rHigh - rLow) / rLow) * 10_000 : 0;
    const rangePos = rHigh > rLow ? (c - rLow) / (rHigh - rLow) : 0.5;

    const bodyTop = o > c ? o : c;
    const bodyBot = o < c ? o : c;
    const upperWickBps = c > 0 ? ((h - bodyTop) / c) * 10_000 : 0;
    const lowerWickBps = c > 0 ? ((bodyBot - l) / c) * 10_000 : 0;

    return {
      barsSeen: this.barsSeen,
      close: c,
      open: o,
      high: h,
      low: l,
      emaFast: this.emaFast,
      emaMed: this.emaMed,
      emaSlow: this.emaSlow,
      vol1mBps,
      vol60mBps,
      efficiencyRatio,
      efficiencyLong,
      fastMedSpreadBps,
      medSlowSpreadBps,
      priceVsMedBps,
      priceVsSlowBps,
      ret15mBps: this.horizonReturnBps(15),
      ret30mBps: this.horizonReturnBps(30),
      ret45mBps: this.horizonReturnBps(45),
      ret90mBps: this.horizonReturnBps(90),
      ret120mBps: this.horizonReturnBps(120),
      rangePos,
      rangeBps,
      upperWickBps,
      lowerWickBps,
    };
  }

  /** Kaufman Efficiency Ratio over min(window, available history) bars. */
  efficiencyAt(window: number): number {
    const w = Math.min(window, this.closes.length - 1);
    if (w < 10) return 0;
    const now = this.closes[this.closes.length - 1]!;
    const prev = this.closes[this.closes.length - 1 - w]!;
    const netMove = Math.abs(now - prev);
    let sumAbs = 0;
    const start = Math.max(0, this.absMoves.length - w);
    for (let i = start; i < this.absMoves.length; i++) {
      sumAbs += this.absMoves[i]!;
    }
    return sumAbs > 0 ? netMove / sumAbs : 0;
  }

  /** Close-to-close return in bps over min(lookback, available history) bars. */
  horizonReturnBps(lookback: number): number {
    const w = Math.min(lookback, this.closes.length - 1);
    if (w < 5) return 0;
    const now = this.closes[this.closes.length - 1]!;
    const prev = this.closes[this.closes.length - 1 - w]!;
    return prev > 0 ? ((now - prev) / prev) * 10_000 : 0;
  }

  /** Rolling close high and low over the most recent `window` bars. */
  rollingRange(window: number): { hi: number; lo: number } {
    const start = Math.max(0, this.closes.length - window);
    let hi = -Infinity;
    let lo = Infinity;
    for (let i = start; i < this.closes.length; i++) {
      const v = this.closes[i]!;
      if (v > hi) hi = v;
      if (v < lo) lo = v;
    }
    return { hi, lo };
  }
}

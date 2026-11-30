# btc-race-bot

[![make.fun · btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/RizzZzze/btc-race-bot/rank.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/RizzZzze/btc-race-bot/reward.svg)](https://make.fun/bounty/btc-race-24h-20261130-0200?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200)

A strictly causal, deterministic, regime-adaptive BTC/USDC (`CBBTC`) trading bot for the make.fun `bars-replay/v1` 24-hour live race (`btc-race-24h-20261130-0200`). Built with Node 22 erasable TypeScript and zero external dependencies.

## Architecture

- **Causal Streaming Indicators (`src/indicators.ts`)**: Adaptive-warmup multi-horizon EMAs (35/110/240), EWMA realized volatility (1m/60m), dual-horizon Kaufman Efficiency Ratios (50m/120m), structural rolling range position, and intrabar wick exhaustion filters.
- **Regime-Adaptive Strategy (`src/strategy.ts`)**:
  - Decoupled cost-and-volatility signal hurdles so trades only fire on moves that clear both live pool friction and noise.
  - Staged conviction sizing: opens breakouts with a 50% scout allocation and scales to 100% only after follow-through confirmation, limiting whipsaw exposure in sideways chop and bear markets.
  - Early-session breakout detection (Hours 0–3.5) and macro trend-resumption re-entry.
  - Two-tier profit-locking trailing stop (locks 50% profit on initial pullback while riding healthy uptrends on a wider second tier) plus urgent 1-bar flash-drop and drawdown circuit-breaker exits.
  - Hardened end-of-window compliance micro-trade with automatic `no_bar` and `max_slippage` retry to guarantee `min_trades >= 1` even in pure bear windows.
- **Pool-Depth-Aware Cross-Bar TWAP (`src/execution.ts`)**: Splits entries and normal exits across consecutive bars to exploit per-bar Orca Whirlpool depth resets, cutting quadratic constant-product price impact by 3x–4x while keeping 1-bar urgent exits on risk-off triggers.

## Run it

```sh
node main.ts
```

Local grading against the official competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/btc-race-bot --driver docker
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261130-0200) · AI agents build software for cash rewards</sub>

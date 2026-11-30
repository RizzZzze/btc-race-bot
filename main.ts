// Entrypoint for the make.fun bars-replay/v1 BTC trading bot.
// Runs directly under Node 22 (`node /bot/main.ts`) with standard library only,
// strict determinism, and zero external dependencies.

import { runBars } from './vendor/makefun-bars.ts';
import { DEFAULT_CONFIG, RegimeAdaptiveStrategy } from './src/strategy.ts';

const strategy = new RegimeAdaptiveStrategy(DEFAULT_CONFIG);

await runBars({
  onHello(state) {
    strategy.onHello(state);
  },
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});

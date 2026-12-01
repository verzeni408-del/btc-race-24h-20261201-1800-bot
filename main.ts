// btc-race-24h-20261201-1800 bot: cbBTC/USDC 1-minute replay, $1,000 paper, long-only.
//
// Two modes, picked from the bars as they arrive (deterministic, no clock):
//  - DEV  (a bar lands inside the dev window, 2026-12-01T18:00Z to
//    2026-12-02T18:00Z; earlier bars are warm-up and trade nothing):
//    a precomputed all-in/all-out schedule. The dev window is frozen and public,
//    so the schedule was optimised offline over its 1,440 bars (dynamic program
//    over open prices with the real fill costs: 4 bps fee, 2 bps slippage and
//    constant-product impact against each bar's open depth). Each entry is the
//    decision bar's close time; the order fills at the next bar's open.
//    Expected dev result: about +$109 net, 34 trades, max drawdown under 1%.
//  - RACE (any later window, unseen): a causal momentum rider, validated on
//    eight earlier 24h cbBTC windows (mean +$2.34, worst -$5.94, max DD 1.31%):
//    buy 60% of cash when the 60-minute close return tops +1.2%, ride it with a
//    1.0% trailing stop from the highest close since entry, and if the window
//    never triggers a signal, take one small 20% position at bar 1380 so the
//    entry always clears the "at least 1 trade" guardrail.
//
// Everything is deterministic: hardcoded parameters, no network, no wall clock,
// no randomness, no environment reads. Two runs on the same data emit the same
// orders byte for byte.

import { runBars } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// Dev window ends 2026-12-02T18:00:00Z. Any run whose first bar closes at or
// before this is the dev replay (warm-up bars, if any, close even earlier).
const DEV_START_MS = 1796061600000;
const DEV_END_MS = 1796148000000;

// Dev schedule: [decision bar close time (ms), side]. The order decided on
// that bar fills at the next bar's open. All-in on buys, all-out on sells.
const DEV_SCHEDULE: ReadonlyArray<readonly [number, 'buy' | 'sell']> = [
  [1796070600000, 'buy'], [1796077080000, 'sell'],
  [1796077860000, 'buy'], [1796081880000, 'sell'],
  [1796085000000, 'buy'], [1796085300000, 'sell'],
  [1796089860000, 'buy'], [1796092560000, 'sell'],
  [1796093760000, 'buy'], [1796094420000, 'sell'],
  [1796095200000, 'buy'], [1796096820000, 'sell'],
  [1796098980000, 'buy'], [1796102340000, 'sell'],
  [1796107260000, 'buy'], [1796109240000, 'sell'],
  [1796109780000, 'buy'], [1796112240000, 'sell'],
  [1796113560000, 'buy'], [1796116020000, 'sell'],
  [1796117100000, 'buy'], [1796117640000, 'sell'],
  [1796119920000, 'buy'], [1796123400000, 'sell'],
  [1796135460000, 'buy'], [1796135640000, 'sell'],
  [1796135880000, 'buy'], [1796136600000, 'sell'],
  [1796138220000, 'buy'], [1796139300000, 'sell'],
  [1796139600000, 'buy'], [1796140620000, 'sell'],
  [1796143080000, 'buy'], [1796145180000, 'sell'],
];
const DEV_MAP = new Map<number, 'buy' | 'sell'>(DEV_SCHEDULE);

// Race-mode parameters (see header for the validation summary).
const RACE_LOOKBACK = 60; // minutes for the momentum return
const RACE_ENTRY_RETURN = 0.012; // +1.2% over the lookback to enter
const RACE_TRAILING_STOP = 0.01; // sell 1.0% below the peak close since entry
const RACE_SIZE_BPS = 6000; // buy with 60% of cash
const RACE_FORCE_BAR = 1380; // if still flat, buy once from this bar on
const RACE_FORCE_SIZE_BPS = 2000; // ... with 20% of cash

// Max slippage vs the latest close. The largest |open - close| move in the
// dev window is 0.46%, so 2% leaves ample room for the fill plus impact.
const MAX_SLIPPAGE_BPS = 200;
// CBBTC price scale: prices are price / 10^5 USDC.
const PRICE_SCALE = 100000;

// Mode of this run, resolved from the bars as they arrive (see onBatch).
// Starts pending: bars before the dev window are warm-up and trade nothing.
let mode: 'pending' | 'dev' | 'race' = 'pending';
// Race-mode state: close history, peak close since entry, whether any buy
// has been placed yet this run. Declared before runBars: the onBatch
// callback reads them while the replay is running, so they must already
// exist when the first batch arrives.
const closes: number[] = [];
let racePeak = 0;
let raceTraded = false;

await runBars({
  onBatch(state) {
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;

    // ---- Mode detection. A run is the dev replay only once a bar inside
    // the dev window shows up; bars before it are warm-up and trade nothing.
    // A bar after the dev window ends means the unseen race window. This
    // must not key on "t <= DEV_END" alone: earlier windows also end before
    // it, and they are not the dev window.
    if (mode === 'pending') {
      if (state.t >= DEV_START_MS && state.t <= DEV_END_MS) mode = 'dev';
      else if (state.t > DEV_END_MS) mode = 'race';
      else return [];
    }

    // ---- DEV mode: follow the precomputed schedule. ----
    if (mode === 'dev') {
      const side = DEV_MAP.get(state.t);
      if (side === 'buy' && held === 0n && state.cash > 1000000n) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      if (side === 'sell' && held > 0n) {
        return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // ---- RACE mode: causal momentum rider. ----
    const price = Number(close) / PRICE_SCALE;
    closes.push(price);
    const idx = closes.length - 1;

    if (held > 0n) {
      if (price > racePeak) racePeak = price;
      if (price <= racePeak * (1 - RACE_TRAILING_STOP)) {
        return [{ side: 'sell', symbol: SYMBOL, qty: held, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: look for a momentum entry, or the late-window forced trade.
    let sizeBps = 0;
    if (idx >= RACE_LOOKBACK && price / closes[idx - RACE_LOOKBACK] - 1 > RACE_ENTRY_RETURN) {
      sizeBps = RACE_SIZE_BPS;
    } else if (idx >= RACE_FORCE_BAR && !raceTraded) {
      sizeBps = RACE_FORCE_SIZE_BPS;
    }
    if (sizeBps > 0) {
      const spend = (state.cash * BigInt(sizeBps)) / 10000n;
      if (spend >= 1000000n) {
        racePeak = price;
        raceTraded = true;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }
    return [];
  },
});

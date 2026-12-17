// Free Solana Hourly Bars Sprint: 72h Net PnL (Top 10 Paid)
//
// Strategy (long only, no leverage, deterministic, hello/batch/orders/bar protocol):
//   1. Opening: buy every symbol in the universe at an equal 12% of equity
//      (84% invested, 16% cash reserve). This keeps early upside close to the
//      equal-weight buy-and-hold baseline instead of sitting in cash while the
//      first bars print, and the cash reserve funds later top-ups.
//   2. Rotation: first at tradable bar 6, then every 12 bars, rank symbols by
//      trailing 12-bar return (6-bar at the first rotation). Keep only the top
//      3 with a positive score. Target exposure follows breadth (how many
//      symbols have a positive score): weak breadth -> mostly cash, strong
//      breadth -> nearly fully invested. Rank weights favour the leader and
//      every target is capped at the 25% max-weight cap.
//   3. Risk cut between rotations: a position worth less than 96.5% of its
//      cost whose close is also below its close 6 bars ago is sold outright.
//   4. Execution discipline: sells are sent first and the matching buys on
//      the next bar (sell proceeds never fund a same-reply buy), trades
//      smaller than a 2%-of-equity band are skipped to save the 10 bps fee
//      plus slippage, and max_slippage_bps is a wide-but-finite 500 so a
//      single wild open cannot force a terrible fill. No orders are sent
//      during warm-up, and no new rotation starts in the last bars we can
//      foresee needing for the sell-then-buy pair to complete.
//
// The bot reads only the hello/batch stream: no clock, no randomness, no
// network, no environment. Two runs on the same bars produce identical orders.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const INITIAL_WEIGHT = 0.12; // per symbol at the open (7 symbols -> 84%)
const FIRST_ROTATION_BAR = 6; // tradable-bar index of the first rotation
const ROTATION_PERIOD = 12; // bars between rotations
const LOOKBACK = 12; // trailing bars scored at a rotation
const TOP_N = 3; // most symbols held after a rotation
const MAX_TARGET_WEIGHT = 0.25; // equals caps.max_weight_bps / 10000 here
const TRADE_BAND = 0.02; // skip rebalancing trades below 2% of equity
const STOP_LOSS = 0.035; // sell if value < (1 - STOP_LOSS) * cost and momentum is down
const MAX_SLIPPAGE_BPS = 500;
/** Target gross exposure by breadth: index = symbols with a positive score (0..7). */
const EXPOSURE_BY_BREADTH = [0.15, 0.35, 0.5, 0.7, 0.85, 0.95, 0.98, 0.98];
/** Rank weights for the kept symbols, best first, before normalising. */
const RANK_WEIGHTS = [1.0, 0.9, 0.8];

/** Close history per symbol (scaled to plain numbers), oldest first, warm-up included. */
const closes = new Map<string, number[]>();
/** Target weights chosen at a rotation whose buys wait for the next bar's cash. */
let pendingBuys: Map<string, number> | null = null;
let opened = false;

function recordCloses(state: BarsState): void {
  for (const { symbol, price_scale } of state.hello.symbols) {
    const close = state.close(symbol);
    if (close === null) continue;
    const series = closes.get(symbol) ?? [];
    series.push(Number(close) / 10 ** price_scale);
    closes.set(symbol, series);
  }
}

/** Trailing return over `bars` closes, or null without enough history. */
function trailingReturn(symbol: string, bars: number): number | null {
  const series = closes.get(symbol);
  if (series === undefined || series.length <= bars) return null;
  const then = series[series.length - 1 - bars]!;
  if (then <= 0) return null;
  return series[series.length - 1]! / then - 1;
}

/** Current position value as a fraction of equity. */
function weightOf(state: BarsState, symbol: string): number {
  const held = state.positions.get(symbol);
  if (held === undefined || state.equity === 0n) return 0;
  return Number(state.value(symbol, held.qty)) / Number(state.equity);
}

function buyOrder(state: BarsState, symbol: string, targetWeight: number, cashLeft: bigint): { order: OrderInput; spent: bigint } | null {
  const { fees } = state.hello;
  const want = BigInt(Math.floor(targetWeight * Number(state.equity)));
  const held = state.positions.get(symbol);
  const current = held === undefined ? 0n : state.value(symbol, held.qty);
  let notional = want - current;
  const room = state.weightRoom(symbol);
  if (notional > room) notional = room;
  if (notional > cashLeft) notional = cashLeft;
  if (notional < BigInt(fees.min_notional_quote_units)) return null;
  return { order: { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS }, spent: notional };
}

/** Sell `sellWeight` of equity worth of a held symbol (all of it when sellWeight >= its weight). */
function sellOrder(state: BarsState, symbol: string, sellWeight: number): OrderInput | null {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty === 0n) return null;
  const value = state.value(symbol, held.qty);
  if (value === 0n) return null;
  const sellValue = BigInt(Math.floor(sellWeight * Number(state.equity)));
  let qty = sellValue >= value ? held.qty : (held.qty * sellValue) / value;
  if (qty === 0n) qty = held.qty;
  return { side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    recordCloses(state);
    if (state.warmingUp) return [];
    const tradableBar = batch.seq - state.warmupBars;
    const symbols = state.hello.symbols.map((s) => s.symbol);

    // Buys chosen at the previous bar's rotation, now that sell proceeds landed.
    if (pendingBuys !== null) {
      const targets = pendingBuys;
      pendingBuys = null;
      const orders: OrderInput[] = [];
      let cashLeft = state.cash;
      for (const [symbol, target] of targets) {
        if (target - weightOf(state, symbol) <= TRADE_BAND / 2) continue;
        const buy = buyOrder(state, symbol, target, cashLeft);
        if (buy !== null) {
          orders.push(buy.order);
          cashLeft -= buy.spent;
        }
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Opening: equal slices of the whole universe.
    if (!opened) {
      opened = true;
      const orders: OrderInput[] = [];
      let cashLeft = state.cash;
      for (const symbol of symbols) {
        if (state.close(symbol) === null) continue;
        const buy = buyOrder(state, symbol, INITIAL_WEIGHT, cashLeft);
        if (buy !== null) {
          orders.push(buy.order);
          cashLeft -= buy.spent;
        }
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    const isRotation =
      tradableBar >= FIRST_ROTATION_BAR && (tradableBar - FIRST_ROTATION_BAR) % ROTATION_PERIOD === 0;

    // Risk cut between rotations.
    if (!isRotation) {
      const orders: OrderInput[] = [];
      for (const [symbol, held] of state.positions) {
        const value = state.value(symbol, held.qty);
        const momentum = trailingReturn(symbol, 6);
        if (held.cost > 0n && Number(value) < (1 - STOP_LOSS) * Number(held.cost) && momentum !== null && momentum < 0) {
          const sell = sellOrder(state, symbol, 1);
          if (sell !== null) orders.push(sell);
        }
      }
      return orders.slice(0, state.hello.caps.max_orders_per_bar);
    }

    // Rotation: score, rank, set targets, sell the excess first.
    const lookback = Math.min(LOOKBACK, tradableBar);
    const scored = symbols
      .map((symbol) => ({ symbol, score: trailingReturn(symbol, lookback) }))
      .filter((x): x is { symbol: string; score: number } => x.score !== null)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    if (scored.length === 0) return [];
    const breadth = scored.filter((x) => x.score > 0).length;
    const exposure = EXPOSURE_BY_BREADTH[Math.min(breadth, EXPOSURE_BY_BREADTH.length - 1)]!;
    const kept = scored.slice(0, TOP_N).filter((x) => x.score > 0);
    const targets = new Map<string, number>();
    if (kept.length > 0) {
      const rankTotal = RANK_WEIGHTS.slice(0, kept.length).reduce((a, b) => a + b, 0);
      const capWeight = Math.min(MAX_TARGET_WEIGHT, state.hello.caps.max_weight_bps / 10_000);
      kept.forEach((x, i) => {
        targets.set(x.symbol, Math.min(capWeight, (exposure * RANK_WEIGHTS[i]!) / rankTotal));
      });
    }

    const sells: OrderInput[] = [];
    const buys = new Map<string, number>();
    for (const symbol of symbols) {
      const current = weightOf(state, symbol);
      const target = targets.get(symbol) ?? 0;
      if (current - target > TRADE_BAND) {
        const sell = sellOrder(state, symbol, current - target);
        if (sell !== null) sells.push(sell);
      } else if (target - current > TRADE_BAND) {
        buys.set(symbol, target);
      }
    }
    if (sells.length > 0) {
      if (buys.size > 0) pendingBuys = buys;
      return sells.slice(0, state.hello.caps.max_orders_per_bar);
    }
    const orders: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const [symbol, target] of buys) {
      const buy = buyOrder(state, symbol, target, cashLeft);
      if (buy !== null) {
        orders.push(buy.order);
        cashLeft -= buy.spent;
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

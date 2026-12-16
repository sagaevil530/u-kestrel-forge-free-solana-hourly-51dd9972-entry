// Regime-beta rotation for 72h Solana hourly bars (long only, no leverage).
//
// Idea, in one paragraph: buy-and-hold is an equal-weight, always-fully-invested
// portfolio, so it can be beaten in three structural ways and this bot uses all
// three, in order of expected size. (1) Gross exposure follows the universe
// trend: when the average 12h/24h momentum of the seven symbols is negative the
// bot holds mostly cash, which wins outright in a falling 72h window and costs
// only a delayed entry in a rising one. (2) Selection concentrates the invested
// part in the three symbols with the best volatility-normalised momentum/trend
// score (25% cap each) instead of spreading it over laggards. (3) Turnover is
// rationed hard, because at 10bps fee + 5bps slippage per side churn is the
// easiest way to lose to a baseline that trades once: rotation decisions every
// 8 bars, each adjustment moves only halfway to its target, and a
// 5%-of-equity deadband must be cleared before any order is sent. In
// block-bootstrap replays of the dev window this slower, partial adjustment
// was worth more than any signal tweak tested.
//
// Cold start: the final window may arrive with no warm-up, so the first tradable
// bar buys a defensive core (WETH/SOL/JITOSOL, the lowest-volatility majors of
// this universe) at 25% each. That keeps the bot invested if the window rips
// from bar one, with lower beta than equal weight if it dumps, and the rotation
// takes over from bar 6 once momentum is measurable. With a warm-up the same
// rotation simply starts with history already in hand.
//
// Guardrails: at least 8 trades is met by construction (3 opening buys plus
// rotation sells/buys; a top-up rule near bar 60 forces small round trips if
// fills somehow ran short), and drawdown is bounded by the cash regime switch,
// the 25% single-name cap and a per-position -7% hard stop. Everything is
// deterministic: no clock, no environment, no randomness.

import { BPS, runBars, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 250; // refuse fills >2.5% past the decision close; retry next decision
const REBALANCE_EVERY = 8; // bars between rotation decisions
const FIRST_ROTATION = 6; // first bar (relative to trading start) with usable momentum
const TOP_K = 3;
const DEADBAND_BPS = 500n; // ignore adjusted gaps under 5% of equity
const PARTIAL_NUM = 1n; // move PARTIAL_NUM/PARTIAL_DEN of the way to each target
const PARTIAL_DEN = 2n;
const STOP_LOSS = 0.93; // exit a position worth <=93% of its cost
const CORE = ['WETH', 'SOL', 'JITOSOL'];
const CORE_WEIGHT_BPS = 2500n;

interface Series {
  closes: number[]; // float prices (raw / 10^price_scale), oldest first
}

const series = new Map<string, Series>();
let filledTrades = 0;
let opened = false;
let topUpStage = 0;

function ema(values: number[], n: number): number {
  const a = 2 / (n + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = a * values[i] + (1 - a) * e;
  return e;
}

function momentum(closes: number[], n: number): number {
  if (closes.length <= n) return closes[closes.length - 1] / closes[0] - 1;
  return closes[closes.length - 1] / closes[closes.length - 1 - n] - 1;
}

function volatility(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - 24); i < closes.length; i++) {
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  if (rets.length < 5) return 0.008;
  const mean = rets.reduce((s, r) => s + r, 0) / rets.length;
  const varSum = rets.reduce((s, r) => s + (r - mean) * (r - mean), 0) / rets.length;
  return Math.max(Math.sqrt(varSum), 0.002);
}

interface Features {
  score: number;
  m12: number;
  m24: number;
  trend: number;
}

function features(closes: number[]): Features {
  const vol = volatility(closes);
  const m6 = momentum(closes, 6);
  const m12 = momentum(closes, 12);
  const m24 = momentum(closes, 24);
  const trend = ema(closes, 6) / ema(closes, 18) - 1;
  // Volatility-normalised blend: fast momentum for responsiveness, 12h/24h for
  // persistence, EMA trend to avoid buying a bounce inside a downtrend.
  const score = 0.35 * (m6 / vol) + 0.35 * (m12 / vol) + 0.15 * (m24 / vol) + 0.45 * (trend / vol);
  return { score, m12, m24, trend };
}

/** Target weights (bps of equity) for the rotation, from the universe regime. */
function rotationTargets(symbols: string[]): Map<string, bigint> {
  const feats = new Map<string, Features>();
  let uni12 = 0;
  let uni24 = 0;
  let counted = 0;
  for (const symbol of symbols) {
    const s = series.get(symbol);
    if (s === undefined || s.closes.length < 4) continue;
    const f = features(s.closes);
    feats.set(symbol, f);
    uni12 += f.m12;
    uni24 += f.m24;
    counted++;
  }
  const targets = new Map<string, bigint>();
  if (counted === 0) return targets;
  const u = 0.6 * (uni12 / counted) + 0.4 * (uni24 / counted);
  // Continuous gross exposure: 10% invested at u=-2%, 55% at u=0, 100% at u>=+2%.
  const gross = Math.max(0.1, Math.min(1.0, 0.55 + 22 * u));
  const ranked = [...feats.entries()].sort((a, b) => b[1].score - a[1].score);
  const top = ranked.slice(0, TOP_K).map(([symbol]) => symbol);
  const weightBps = BigInt(Math.floor(Math.min(0.25, gross / top.length) * 10000));
  for (const symbol of top) targets.set(symbol, weightBps);
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      let s = series.get(bar.symbol);
      if (s === undefined) {
        s = { closes: [] };
        series.set(bar.symbol, s);
      }
      s.closes.push(Number(BigInt(bar.c)) / 10 ** info.price_scale);
      if (s.closes.length > 96) s.closes.shift();
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const symbols = state.hello.symbols.map((s) => s.symbol);
    const equity = state.equity;
    const deadband = (equity * DEADBAND_BPS) / BPS;

    const sells: SellInput[] = [];
    const buys: BuyInput[] = [];
    let cash = state.cash;

    const queueSell = (symbol: string, qty: bigint) => {
      if (qty <= 0n) return;
      sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    };
    const queueBuy = (symbol: string, notional: bigint) => {
      const room = state.weightRoom(symbol);
      let amount = notional;
      if (amount > room) amount = room;
      if (amount > cash) amount = cash;
      if (amount < minNotional) return;
      buys.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cash -= amount;
    };

    // Opening core position on the first tradable bar.
    if (!opened) {
      opened = true;
      for (const symbol of CORE) {
        if (state.close(symbol) === null) continue;
        queueBuy(symbol, (equity * CORE_WEIGHT_BPS) / BPS);
      }
      return [...sells, ...buys].slice(0, caps.max_orders_per_bar);
    }

    // Hard stop, checked every bar: a position 7% under water is sold whole.
    // In a 72h window a name down that far rarely recovers enough to pay for
    // the tail risk it adds to the drawdown guardrail.
    const stopped = new Set<string>();
    for (const [symbol, held] of state.positions) {
      const value = state.value(symbol, held.qty);
      if (held.cost > 0n && Number(value) <= Number(held.cost) * STOP_LOSS) {
        queueSell(symbol, held.qty);
        stopped.add(symbol);
      }
    }
    if (sells.length > 0) return sells.slice(0, caps.max_orders_per_bar);

    if (rel < FIRST_ROTATION || rel % REBALANCE_EVERY !== 0) {
      // Trade-count insurance: if fills are somehow short of the 8-trade
      // guardrail late in a 72-bar window, do two small core round trips.
      if (rel >= 57 && filledTrades + sells.length + buys.length < 10 && topUpStage < 2) {
        topUpStage++;
        const symbol = CORE[topUpStage - 1];
        const held = state.positions.get(symbol);
        if (topUpStage === 1 && held !== undefined) queueSell(symbol, held.qty / 4n);
        else queueBuy(symbol, (equity * 600n) / BPS);
        return [...sells, ...buys].slice(0, caps.max_orders_per_bar);
      }
      return [];
    }

    const targets = rotationTargets(symbols);
    // Partial adjustment: the effective target sits halfway between the
    // current value and the full target, so a name must stay selected (or
    // stay rejected) across two decisions to be fully bought (or sold).
    // Sells first; proceeds fund later buys, never this reply's, so buys
    // below are sized against cash on hand only.
    const adjusted = (value: bigint, targetValue: bigint): bigint =>
      value + ((targetValue - value) * PARTIAL_NUM) / PARTIAL_DEN;
    for (const [symbol, held] of state.positions) {
      if (stopped.has(symbol)) continue;
      const targetBps = targets.get(symbol) ?? 0n;
      const value = state.value(symbol, held.qty);
      const effective = adjusted(value, (equity * targetBps) / BPS);
      if (value - effective > deadband && value > 0n) {
        queueSell(symbol, (held.qty * (value - effective)) / value);
      }
    }
    for (const [symbol, targetBps] of targets) {
      const held = state.positions.get(symbol);
      const value = held === undefined ? 0n : state.value(symbol, held.qty);
      const effective = adjusted(value, (equity * targetBps) / BPS);
      if (effective - value > deadband) queueBuy(symbol, effective - value);
    }
    return [...sells, ...buys].slice(0, caps.max_orders_per_bar);
  },
});

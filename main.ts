// Tide-tilt core: deterministic TypeScript paper-trading bot for make.fun
// solana-bars-1h (bars-forward-72h, ranked by net_pnl, beat buy-and-hold).
//
// Protocol: agent-fun/bars-replay/v1 NDJSON on stdin/stdout via the vendored
// shim. Long only, no leverage, no clock, no randomness, no network, no files.
// Decisions use trailing bars only (no lookahead).
//
// Strategy: a core near the equal-weight buy-and-hold baseline, tilted by
// volatility-normalised 12h/36h momentum; gross exposure follows the
// cross-sectional median trend (near-full rising, cut in steps falling);
// rebalance every 12 scored bars with a 2%-of-equity dead band; sell-funded
// buys follow on the next bar; the two weakest symbols drop only on a clearly
// negative score; risk exits at -7.5% from cost, an 8% peak retrace while in
// profit, and a 12% portfolio drawdown brake; a late pacer guarantees the
// 8-trade guardrail and no fresh buys open in the last scored bars.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 1500;
const REBALANCE_EVERY = 12;
const DEAD_BAND = 0.02;
const STOP_LOSS = 0.075;
const TRAIL = 0.08;
const DD_BRAKE = 0.12;

const history = new Map<string, (number | null)[]>();
let pendingTarget: Map<string, number> | null = null;
const peakClose = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
let filledTrades = 0;
let peakEquity = 0n;
let brakeUntil = -1;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function score(symbol: string): { value: number; r12: number } | null {
  const closes = history.get(symbol) ?? [];
  if (closes.length < 37) return null;
  const window = closes.slice(-37);
  if (window.some((c) => c === null || c <= 0)) return null;
  const w = window as number[];
  const r12 = Math.log(w[36]! / w[24]!);
  const r36 = Math.log(w[36]! / w[0]!);
  const rets: number[] = [];
  for (let i = 1; i < 37; i++) rets.push(Math.log(w[i]! / w[i - 1]!));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const vol = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length) || 0.01;
  return { value: (0.65 * r12 + 0.35 * r36) / (vol * Math.sqrt(12) + 0.003), r12 };
}

function targetWeights(state: BarsState, scored: number): Map<string, number> {
  const symbols = state.hello.symbols.map((s) => s.symbol);
  const scores = new Map<string, { value: number; r12: number }>();
  for (const symbol of symbols) {
    const result = score(symbol);
    if (result) scores.set(symbol, result);
  }
  if (scores.size === 0) {
    const priced = symbols.filter((s) => state.close(s));
    return new Map(priced.map((s) => [s, 0.95 / priced.length]));
  }
  const med12 = median([...scores.values()].map((v) => v.r12));
  const r36: number[] = [];
  for (const symbol of symbols) {
    const closes = history.get(symbol) ?? [];
    if (closes.length >= 37 && closes[closes.length - 1] && closes[closes.length - 37]) {
      r36.push(Math.log(closes[closes.length - 1]! / closes[closes.length - 37]!));
    }
  }
  const trend = 0.6 * med12 + 0.4 * (r36.length ? median(r36) / 3 : 0);
  const exposure = trend > 0.008 ? 0.98 : trend > 0 ? 0.95 : trend > -0.01 ? 0.78
    : trend > -0.025 ? 0.58 : 0.42;
  const ranked = [...scores.keys()].sort((a, b) => scores.get(b)!.value - scores.get(a)!.value);
  const drop = new Set(scored > 0 ? ranked.slice(-2) : []);
  const cap = Math.min(0.24, state.hello.caps.max_weight_bps / 10000 - 0.005);
  const weights = new Map<string, number>();
  for (const symbol of symbols) {
    if (state.close(symbol) === null) continue;
    const value = scores.get(symbol)?.value ?? 0;
    if (drop.has(symbol) && value < -1.2) continue;
    weights.set(symbol, 1 + Math.max(-0.6, Math.min(0.6, 0.3 * value)));
  }
  const total = [...weights.values()].reduce((a, b) => a + b, 0);
  if (total <= 0) return new Map();
  return new Map([...weights].map(([s, w]) => [s, Math.min(cap, (exposure * w) / total)]));
}

await runBars({
  onBatch(state, batch) {
    for (const symbol of state.symbols.keys()) {
      const close = state.close(symbol);
      const list = history.get(symbol) ?? [];
      list.push(close ? Number(close) : null);
      history.set(symbol, list);
    }
    filledTrades += batch.fills.filter((f) => f.status === 'filled').length;
    if (state.warmingUp) return [];
    const scored = state.seq - state.warmupBars;
    const equity = state.equity;
    if (equity <= 0n) return [];
    if (equity > peakEquity) peakEquity = equity;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = state.hello.caps.max_orders_per_bar;

    if (peakEquity > 0n && Number(equity) < Number(peakEquity) * (1 - DD_BRAKE)
        && state.seq > brakeUntil) {
      brakeUntil = state.seq + 12;
      const orders: OrderInput[] = [];
      for (const [symbol, holding] of state.positions) {
        const qty = holding.qty / 2n;
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
      if (orders.length) {
        pendingTarget = targetWeights(state, scored);
        return orders.slice(0, maxOrders);
      }
    }

    const orders: OrderInput[] = [];
    for (const [symbol, holding] of state.positions) {
      const close = state.close(symbol);
      if (!close || holding.qty <= 0n) continue;
      const closeNum = Number(close);
      peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? closeNum, closeNum));
      const value = state.value(symbol, holding.qty);
      const result = score(symbol);
      if (holding.cost > 0n && Number(value) < Number(holding.cost) * (1 - STOP_LOSS)
          && (result === null || result.value < 0)) {
        orders.push({ side: 'sell', symbol, qty: holding.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cooldownUntil.set(symbol, state.seq + 12);
        peakClose.delete(symbol);
      } else if (closeNum < (peakClose.get(symbol) ?? closeNum) * (1 - TRAIL)
          && holding.cost > 0n && Number(value) > Number(holding.cost) * 1.03) {
        const qty = holding.qty / 2n;
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          peakClose.set(symbol, closeNum);
        }
      }
    }
    for (const symbol of [...peakClose.keys()]) {
      if (!state.positions.has(symbol)) peakClose.delete(symbol);
    }
    if (orders.length) {
      if (scored % REBALANCE_EVERY === 0) pendingTarget = targetWeights(state, scored);
      return orders.slice(0, maxOrders);
    }

    let target: Map<string, number> | null = null;
    if (pendingTarget !== null) {
      target = pendingTarget;
      pendingTarget = null;
    } else if (scored % REBALANCE_EVERY === 0) {
      target = targetWeights(state, scored);
    }
    if (target === null) {
      if (scored === 60 && filledTrades < 8 && state.positions.size > 0) {
        const symbol = [...state.positions.keys()].sort(
          (a, b) => Number(state.value(a, state.positions.get(a)!.qty))
            - Number(state.value(b, state.positions.get(b)!.qty)))[0]!;
        const qty = state.positions.get(symbol)!.qty / 2n;
        if (qty > 0n) {
          pendingTarget = targetWeights(state, scored);
          return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
        }
      }
      return [];
    }

    const dead = Math.max(DEAD_BAND * Number(equity), 2 * Number(minNotional));
    const sells: OrderInput[] = [];
    const buys: { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number }[] = [];
    for (const symbol of state.symbols.keys()) {
      if (!state.close(symbol)) continue;
      const holding = state.positions.get(symbol);
      const current = holding ? Number(state.value(symbol, holding.qty)) : 0;
      const want = (target.get(symbol) ?? 0) * Number(equity);
      if (holding && current - want > dead) {
        const qty = BigInt(Math.floor(Number(holding.qty) * (current - want) / current));
        if (qty > 0n) sells.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else if (want - current > dead && scored < 66
          && state.seq >= (cooldownUntil.get(symbol) ?? 0) && state.seq > brakeUntil) {
        const notional = BigInt(Math.floor(Math.min(want - current, Number(state.weightRoom(symbol)) * 0.99)));
        if (notional >= minNotional) {
          buys.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    const buyTotal = buys.reduce((a, o) => a + o.notional_quote_units, 0n);
    if (sells.length && buys.length && Number(buyTotal) > Number(state.cash) * 0.98) {
      pendingTarget = target;
      return sells.slice(0, maxOrders);
    }
    let finalBuys = buys;
    if (buyTotal > 0n && Number(buyTotal) > Number(state.cash) * 0.99) {
      const scale = (Number(state.cash) * 0.99) / Number(buyTotal);
      finalBuys = buys
        .map((o) => ({ ...o, notional_quote_units: BigInt(Math.floor(Number(o.notional_quote_units) * scale)) }))
        .filter((o) => o.notional_quote_units >= minNotional);
    }
    return [...sells, ...finalBuys].slice(0, maxOrders);
  },
});

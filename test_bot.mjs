// Local protocol tests: synthetic bars only, no network, no real funds.
import { spawnSync } from 'node:child_process';
import assert from 'node:assert';

const SYMBOLS = ['FARTCOIN', 'JITOSOL', 'POPCAT', 'RAY', 'SOL', 'WETH', 'WIF'];

function hello(warmup = 64) {
  const msg = {
    type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1',
    symbols: SYMBOLS.map((s) => ({ symbol: s, mint: '1'.repeat(32), price_scale: 10, qty_scale: 6 })),
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '10000000000' },
    bar_interval: '1h', first_close_ms: 0,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 2500, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
  };
  if (warmup) msg.warmup_bars = warmup;
  return msg;
}

function batch(seq, drift = 0.001, positions = [], empty = false) {
  const bars = empty ? [] : SYMBOLS.map((s, i) => {
    const price = String(Math.floor(1e9 * (1 + 0.2 * i) * Math.exp(drift * (1 + 0.1 * i) * seq)));
    return { symbol: s, t: seq * 3600000, o: price, h: price, l: price, c: price, v: null,
             o_depth: ['3000000000000'], c_depth: ['3000000000000'] };
  });
  return { type: 'batch', seq, t: seq * 3600000, bars, fills: [],
           account: { cash_quote_units: '10000000000', positions, equity_quote_units: '10000000000' } };
}

function runBot(lines) {
  const proc = spawnSync('node', ['main.ts'], { input: lines.join('\n') + '\n', encoding: 'utf8', timeout: 30000 });
  assert.equal(proc.status, 0, proc.stderr);
  return proc.stdout.trim().split('\n').map((line) => JSON.parse(line));
}

function scenario(drift = 0.001, n = 136, warmup = 64, empty = false) {
  const lines = [JSON.stringify(hello(warmup))];
  for (let seq = 0; seq < n; seq++) lines.push(JSON.stringify(batch(seq, drift, [], empty)));
  lines.push(JSON.stringify({ type: 'done', seq: n, reason: 'end_of_data',
    account: { cash_quote_units: '10000000000', positions: [], equity_quote_units: '10000000000' } }));
  return lines;
}

// Warmup silence, first scored bar deploys, buys fit in cash.
const replies = runBot(scenario());
assert.equal(replies.length, 136);
assert.ok(replies.slice(0, 64).every((r) => r.orders.length === 0));
assert.ok(replies[64].orders.length > 0);
assert.ok(replies[64].orders.every((o) => o.side === 'buy'));
const total = replies[64].orders.reduce((a, o) => a + BigInt(o.notional_quote_units), 0n);
assert.ok(total <= 10000000000n);

// Determinism: identical input, identical replies.
assert.deepEqual(runBot(scenario(-0.002)), runBot(scenario(-0.002)));

// Empty bars: no crash, no orders.
const empty = runBot(scenario(0.001, 70, 64, true));
assert.equal(empty.length, 70);
assert.ok(empty.every((r) => r.orders.length === 0));

// Existing underwater position in a falling tape gets sold.
const positions = [{ symbol: 'SOL', qty: '1000000', cost_quote_units: '2000000000' }];
const lines = [JSON.stringify(hello(40))];
for (let seq = 0; seq < 45; seq++) {
  lines.push(JSON.stringify(batch(seq, -0.01, seq >= 40 ? positions : [])));
}
lines.push(JSON.stringify({ type: 'done', seq: 45, reason: 'end_of_data',
  account: { cash_quote_units: '8000000000', positions, equity_quote_units: '9000000000' } }));
const stopReplies = runBot(lines);
assert.ok(stopReplies.slice(40).some((r) => r.orders.some((o) => o.side === 'sell')));

console.log('all tests passed');

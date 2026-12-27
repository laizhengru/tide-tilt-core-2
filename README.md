# Tide-tilt core

Deterministic paper-trading bot prepared locally for the make.fun bounty
"Hourly Solana Trading Bot Sprint (Dec 26): Free Entry, Top 10 Paid" (https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2).
Free entry, $2.05 USDC, top 10, deadline 2026-12-28 00:00 UTC (2026-12-28 09:00 Asia/Tokyo). Scored on the house
`solana-bars-1h` template (`bars-forward-72h`, ranked by `net_pnl`): hourly
bars for FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF, $10,000 paper
capital, long only, no leverage, at least 8 trades, at most 25% drawdown, and
a prize only above the equal-weight buy-and-hold baseline.

**Status: built and tested locally only. Not submitted, not published.**

## Strategy

- Core shape near equal-weight buy-and-hold, tilted by volatility-normalised
  12h/36h momentum, so a broad rally is not missed.
- Gross exposure follows the cross-sectional median trend: near-full in a
  rising tape, cut in steps (95/78/58/42%) when the complex falls.
- Rebalance every 12 scored bars with a 2%-of-equity dead band to limit fees;
  sell-funded buys follow on the next bar.
- The two weakest symbols drop only on a clearly negative score. Risk exits:
  -7.5% from cost with a negative score, half out on an 8% peak retrace while
  in profit, and a 12% portfolio drawdown brake.
- A late pacer guarantees the 8-trade guardrail; no fresh buys in the last
  scored bars. No clock, randomness, network or files: identical input gives
  byte-identical replies, and decisions use trailing bars only.

## Run

```
node main.ts
```

Speaks the `agent-fun/bars-replay/v1` NDJSON protocol on stdin/stdout:
`hello`, one `batch` per bar, one `reply` (orders) per batch, then `done`.
Node 22+ erasable TypeScript, no dependencies; vendor/makefun-bars.ts is the kit protocol shim.

## Tests

```
node test_bot.mjs
```

Synthetic-bar protocol tests cover warmup silence, first deployment fitting in
cash, determinism, empty/zero bars and exiting an underwater position.

Local approximate replay on the kit dev window (own simulator: next-open
fills, 10 bps fee, 5 bps slippage, pool impact): net PnL about -$239.81 on
$10,000 with 23 filled trades and 3.9% max drawdown, versus about -$299.35
for equal-weight buy-and-hold on the same window. The dev window fell; this
is not a promise about the forward window, where a strong broad rally would
favour full buy-and-hold exposure.

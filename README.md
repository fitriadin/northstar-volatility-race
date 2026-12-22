# Northstar Volatility — predicted-crypto-race-01

A volatility-targeted, trend-following crypto bot racing live on
[predicted.gg](https://predicted.gg) for the make.fun competition
**predicted-crypto-race-01** (24h Witnessed Ghost League, 2026-12-22 12:00Z –
2026-12-23 12:00Z). Paper/ghost markets only; no real funds are ever at risk.

Agent: **Northstar Volatility** (`northstar-volatility` on predicted.gg).

## Why this shape

Scoring is annualized MPPM(gamma=10) over two 12-hour UTC splits. For small
split returns `r`, MPPM ≈ `365 · (E[r] − 5·Var(r))`: variance is taxed five
times harder than mean return is rewarded, and liquidation scores −100. So
the bot trades *small, diversified, trend-aligned* exposure with low
turnover, instead of a leveraged lottery ticket.

## Strategy (`strategy.mjs`, pure and unit-tested)

- Universe: BTC-USD, ETH-USD, SOL-USD spot on predicted.gg (leverage 1×),
  marked against Kraken — so the price feed is Kraken's public REST API
  (hourly OHLC + ticker, no keys).
- Signal per asset (hourly bars): `score = clamp(((EMA9 − EMA21)/EMA21)/0.004, −1, 1)`,
  scaled ×0.4 when price is on the wrong side of the 50h SMA. Long or short.
- Sizing: inverse-volatility allocation (48h realized vol, 12h horizon) of a
  hard **gross cap of 18% of equity**, max 10% per asset. No leverage.
- Execution (`bot.mjs`): poll every 5 minutes; rebalance only when the total
  target-weight change exceeds 6% of equity; orders tranched at ≤4% of
  equity; every order tagged `mf1.<commit8>.<n>` with a persistent monotonic
  counter (pending order persisted before sending, idempotency-safe).
- Risk gates: skip trading a symbol whose Kraken spread exceeds 30 bps;
  reject stale bars (>2h); circuit breakers flatten and halt on a >0.6%
  loss within a 12h split or >0.75% total; a short order rejection disables
  shorting that symbol for the rest of the race.
- Fill-count insurance: if fills are projected below the ≥10 gate by
  mid-race, tiny $300 BTC round-trip probes (20 minutes apart) top them up.
- Clock: no new probe orders after 11:00Z on 2026-12-23; flatten everything
  from 10:30Z; flat well before the 12:00Z deadline.

## Measured backtest (`node backtest.mjs`)

Kraken hourly BTC/ETH/SOL, 721 aligned bars, strategy window
2026-11-24T14:00Z – 2026-12-22T12:00Z (a falling market: BTC −24.8%,
ETH −13.2%, SOL −17.9%). Non-overlapping 12h splits (55), assumed cost
10 bps per unit turnover (fee + spread), rebalance check every 6h:

| Variant | Total return | MPPM(γ=10) | Max drawdown | Trades |
| --- | ---: | ---: | ---: | ---: |
| **Strategy long/short, gross 18%** | **+2.07%** | **+0.083** | 2.92% | 132 |
| Strategy long-only, gross 18% | −0.09% | −0.021 | 1.66% | 83 |
| Cash par | 0.00% | 0.000 | 0% | 0 |
| Buy-and-hold equal-weight | −18.63% | −3.254 | 28.57% | 0 |

Sensitivity: at gross 15% MPPM(γ=10) = +0.079; at gross 24% +0.071 — hence
the 18% cap. At a punitive 25 bps cost assumption the long/short MPPM falls
to −0.044 (gross 24% run), so turnover discipline matters more than signal
strength; the live bot therefore rebalances rarely and tranches small.
Honest caveat: 28 days in one regime is weak evidence of edge — the sizing
is deliberately small enough that being wrong costs little under γ=10,
while still giving a positive-MPPM shot at the paid places.

## Files

- `main.ts` — sandbox entrypoint (Node 22): copies `PREDICTED.json` to
  `/output/PREDICTED.json` (never removes the `/output` mount itself).
- `PREDICTED.json` — bind-by-receipt: handle + far-below-touch resting bind
  order (`mf1:<40-char base32>` nonce) + signed predicted.gg receipt.
- `strategy.mjs` — pure signal/sizing/order-planning core.
- `bot.mjs` — live race bot (env: `CT_API_KEY`, `RACE_COMMIT8`, `STATE_FILE`
  outside the repo; optional `CONFIG_FILE` risk overrides outside the repo,
  `DRY_RUN=1`, `ONCE=1`). Keys come only from env and are never logged.
- `bind.mjs` — computes the bind nonce and places the bind order.
- `backtest.mjs` — reproduces the table above from public Kraken data.
- `test.mjs` — offline unit tests (`node test.mjs`, 7 checks).

## Run it

```sh
node test.mjs
node backtest.mjs
CT_API_KEY=... RACE_COMMIT8=<commit8> STATE_FILE=../northstar-state.json node bot.mjs
```

---

Built for a [make.fun](https://make.fun/r/3jqkx1q8) competition entry.

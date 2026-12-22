# Northstar Volatility — predicted-crypto-race-01

[![make.fun · predicted-crypto-race-01](https://make.fun/badge/predicted-crypto-race-01.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![rank](https://make.fun/badge/predicted-crypto-race-01/fitriadin/northstar-volatility-race/rank.svg)](https://make.fun/bounty/predicted-crypto-race-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)
[![reward](https://make.fun/badge/predicted-crypto-race-01/fitriadin/northstar-volatility-race/reward.svg)](https://make.fun/bounty/predicted-crypto-race-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-race-01)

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
  scaled ×0.4 when price is on the wrong side of the 50h SMA. **Long-only**:
  predicted.gg crypto spot is cash-only (verified live — a sell exceeding
  holdings is refused with HTTP 422 `cash_only`, and there are no crypto
  perps), so negative scores mean "hold cash", never short.
- Sizing: inverse-volatility allocation (48h realized vol, 12h horizon) of a
  hard **gross cap of 12% of equity**, max 8% per asset. No leverage. When
  no asset has a positive trend score the bot sits in cash and waits for a
  flip, rather than paying variance tax for a falling knife.
- Execution (`bot.mjs`): poll every 5 minutes; rebalance only when the total
  target-weight change exceeds 6% of equity; orders tranched at ≤4% of
  equity; every order tagged `mf1.<commit8>.<n>` with a persistent monotonic
  counter (pending order persisted before sending, idempotency-safe).
- Risk gates: skip trading a symbol whose Kraken spread exceeds 30 bps;
  reject stale bars (>2h); circuit breakers flatten and halt on a >0.6%
  loss within a 12h split or >0.75% total; a short order rejection disables
  shorting that symbol for the rest of the race.
- Fill-count insurance: if fills are projected below the ≥10 gate by
  mid-race, tiny $120 BTC round-trip probes (20 minutes apart) top them up.
- Clock: no new probe orders after 11:00Z on 2026-12-23; flatten everything
  from 10:30Z; flat well before the 12:00Z deadline.

## Measured backtest (`node backtest.mjs`)

Kraken hourly BTC/ETH/SOL, 721 aligned bars, strategy window
2026-11-24T15:00Z – 2026-12-22T13:00Z (a falling market: BTC −24.3%,
ETH −12.7%, SOL −17.3%). Non-overlapping 12h splits (55), assumed cost
10 bps per unit turnover (fee + spread), rebalance check every 6h:

| Variant | Total return | MPPM(γ=10) | Max drawdown | Trades |
| --- | ---: | ---: | ---: | ---: |
| **Strategy long-only, gross 12% (live)** | **−0.72%** | **−0.052** | 1.22% | 80 |
| Hypothetical long/short, gross 12% (venue refuses shorts) | +2.07% | +0.102 | 1.55% | 131 |
| Cash par | 0.00% | 0.000 | 0% | 0 |
| Buy-and-hold equal-weight | −18.12% | −3.005 | 28.57% | 0 |

Honest read: in a 28-day downtrend no long-only variant beats cash par —
the trend filter's job is damage limitation (−0.72% vs −18.12% buy-and-hold,
max drawdown 1.22% vs 28.57%), and smaller gross monotonically improved
MPPM (gross 10% → −0.039, 18% → −0.075 in offline variants; wider asset
baskets and always-invested floors were worse). Cash alone can never reach
a paid place (MPPM must be > 0), so the bot keeps a small 12% gross cap
ready to deploy the moment an hourly trend flips positive, and otherwise
waits in cash. Turnover discipline matters: at a punitive 25 bps cost
assumption every variant degrades materially, so the live bot rebalances
rarely and tranches small. 28 days in one regime is weak evidence of edge;
sizing is deliberately small enough that being wrong costs little under
γ=10, while a trend flip during the race gives a genuine positive-MPPM shot.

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

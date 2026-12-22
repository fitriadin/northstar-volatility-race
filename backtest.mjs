// Backtest the exact strategy core (strategy.mjs) on Kraken hourly bars —
// the same venue predicted.gg marks crypto spot against. Public read-only
// data, no keys. Simulates the race scoring: non-overlapping 12h splits,
// annualized MPPM(gamma=10), 365 periods/year, vs cash par (MPPM 0) and
// equal-weight buy-and-hold.
//
// Usage: node backtest.mjs [--fee-bps 10] [--gross 0.24]
// Rebalance rule mirrors the live bot: check every 6h, trade only when the
// total target-weight change exceeds CONFIG.rebalanceDelta.

import { SYMBOLS, KRAKEN_PAIRS, CONFIG, targetWeights, mppm, maxDrawdown } from './strategy.mjs';

const args = process.argv.slice(2);
const argVal = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
const FEE_BPS = argVal('--fee-bps', 10);
const GROSS = argVal('--gross', CONFIG.grossCap);

async function fetchHourly(symbol) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${KRAKEN_PAIRS[symbol]}&interval=60`;
  const res = await fetch(url, { headers: { 'user-agent': 'northstar-volatility-backtest/1.0' } });
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  if (doc.error?.length) throw new Error(`Kraken error for ${symbol}: ${doc.error.join(',')}`);
  const key = Object.keys(doc.result).find((k) => k !== 'last');
  return doc.result[key].map((b) => ({ t: b[0], close: Number(b[4]) }));
}

function runStrategy(closesBySymbol, timestamps, { longOnly = false } = {}) {
  const cfg = { ...CONFIG, grossCap: GROSS };
  let equity = 100000;
  let weights = Object.fromEntries(SYMBOLS.map((s) => [s, 0]));
  const curve = [equity];
  let trades = 0;
  let turnover = 0;
  for (let i = 50; i < timestamps.length - 1; i++) {
    if ((i - 50) % 6 === 0) {
      const sliced = Object.fromEntries(SYMBOLS.map((s) => [s, closesBySymbol[s].slice(0, i + 1)]));
      const target = targetWeights(sliced, cfg, { longOnly });
      const delta = SYMBOLS.reduce((a, s) => a + Math.abs(target[s] - weights[s]), 0);
      if (delta > cfg.rebalanceDelta) {
        equity -= equity * delta * (FEE_BPS / 10000);
        turnover += delta;
        trades += SYMBOLS.filter((s) => Math.abs(target[s] - weights[s]) > 0.005).length;
        weights = target;
      }
    }
    const r = SYMBOLS.reduce(
      (a, s) => a + weights[s] * (closesBySymbol[s][i + 1] / closesBySymbol[s][i] - 1),
      0,
    );
    equity *= 1 + r;
    curve.push(equity);
  }
  return summarize(curve, trades, turnover);
}

function summarize(curve, trades = 0, turnover = 0) {
  const splits = [];
  for (let i = 0; i + 12 < curve.length; i += 12) splits.push(curve[i + 12] / curve[i] - 1);
  return {
    totalReturnPct: ((curve.at(-1) / curve[0] - 1) * 100).toFixed(2),
    mppmGamma10: mppm(splits, 10).toFixed(3),
    mppmGamma3: mppm(splits, 3).toFixed(3),
    maxDrawdownPct: (maxDrawdown(curve) * 100).toFixed(2),
    splits: splits.length,
    positiveSplits: splits.filter((r) => r > 0).length,
    trades,
    turnoverX: turnover.toFixed(1),
  };
}

const bars = {};
for (const s of SYMBOLS) bars[s] = await fetchHourly(s);
const common = bars[SYMBOLS[0]].map((b) => b.t)
  .filter((t) => SYMBOLS.every((s) => bars[s].some((b) => b.t === t)));
const closesBySymbol = Object.fromEntries(
  SYMBOLS.map((s) => {
    const byT = new Map(bars[s].map((b) => [b.t, b.close]));
    return [s, common.map((t) => byT.get(t))];
  }),
);
const start = new Date(common[50] * 1000).toISOString();
const end = new Date(common.at(-1) * 1000).toISOString();
console.log(`Kraken hourly BTC/ETH/SOL, ${common.length} aligned bars, strategy window ${start} .. ${end}`);
console.log(`Assumed cost: ${FEE_BPS} bps per unit turnover (fee+spread), gross cap ${GROSS}, rebalance check 6h, delta>${CONFIG.rebalanceDelta}`);
console.log('cash par            ', { totalReturnPct: '0.00', mppmGamma10: '0.000' });
console.log('strategy long-only (live config) ', runStrategy(closesBySymbol, common, { longOnly: true }));
console.log('hypothetical long/short (venue refuses shorts) ', runStrategy(closesBySymbol, common));
const bhCurve = [];
for (let i = 50; i < common.length; i++) {
  bhCurve.push(100000 * SYMBOLS.reduce((a, s) => a + closesBySymbol[s][i] / closesBySymbol[s][50], 0) / SYMBOLS.length);
}
console.log('buy-and-hold equal  ', summarize(bhCurve));
for (const s of SYMBOLS) {
  const c = closesBySymbol[s];
  console.log(`${s} window return ${((c.at(-1) / c[50] - 1) * 100).toFixed(2)}%  last ${c.at(-1)}`);
}

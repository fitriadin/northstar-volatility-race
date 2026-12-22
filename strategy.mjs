// Northstar Volatility — pure strategy core (no I/O, unit-testable).
//
// Design, driven by the scoring function: annualized MPPM(gamma=10) over two
// 12-hour splits. For small split returns r, MPPM ~= 365 * (E[r] - 5*Var(r)),
// so variance is taxed five times harder than mean return is rewarded. The
// winning shape is therefore small, diversified, trend-aligned exposure with
// low turnover — not a leveraged lottery ticket (liquidation scores -100).
//
// Signal (hourly bars, long-only spot — predicted.gg crypto spot is
// cash-only, short sells are refused — no leverage):
//   score = clamp(((EMA9 - EMA21) / EMA21) / 0.004, -1, 1)
//   halved-plus (x0.4) when price is on the wrong side of the 50h SMA.
// Sizing: inverse-volatility allocation of a hard gross cap across assets
// with a nonzero score; per-asset cap; weights are fractions of equity and
// may be negative (short). Realized vol from the last 48 hourly log returns,
// scaled to a 12h horizon.
// Execution discipline (enforced in bot.mjs): rebalance only on a material
// target change, tranche orders, spread/staleness gates, circuit breakers,
// hard flatten before the deadline.

export const SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
export const KRAKEN_PAIRS = { 'BTC-USD': 'XBTUSD', 'ETH-USD': 'ETHUSD', 'SOL-USD': 'SOLUSD' };

export const CONFIG = {
  grossCap: 0.12, // max sum of weights (fraction of equity); long-only spot, sized for gamma=10
  perAssetCap: 0.08, // max weight for one asset
  longOnly: true, // predicted.gg crypto spot is cash-only: sells cannot exceed holdings (verified live, HTTP 422 cash_only)
  trendScale: 0.004, // EMA spread that maps to a full-strength score
  smaMisalignFactor: 0.4,
  volWindowHours: 48,
  rebalanceDelta: 0.06, // min total |target-current| weight change to trade
  trancheCap: 0.04, // max notional per order, fraction of equity
  minOrderUsd: 150,
  maxSpreadBps: 30,
  // Circuit breakers (fractions of equity).
  splitLossCap: 0.006, // flatten + halt for the rest of the 12h split
  totalLossCap: 0.0075, // flatten + halt for the rest of the race
  // Fill-count insurance: tiny round-trip probes if fills are projected short.
  probeUsd: 120, // tiny: fee drag on probes must stay negligible vs equity
  probeTargetFills: 12,
  // Race clock (UTC).
  raceStart: '2026-12-22T12:00:00Z',
  splitBoundary: '2026-12-23T00:00:00Z',
  flattenStart: '2026-12-23T10:30:00Z',
  noNewOrdersAfter: '2026-12-23T11:00:00Z',
  raceEnd: '2026-12-23T12:00:00Z',
};

export function emaSeries(closes, period) {
  const k = 2 / (period + 1);
  let e = closes[0];
  const out = [e];
  for (let i = 1; i < closes.length; i++) {
    e = closes[i] * k + e * (1 - k);
    out.push(e);
  }
  return out;
}

export function sma(closes, period, endIdx = closes.length - 1) {
  const start = endIdx - period + 1;
  if (start < 0) return null;
  let sum = 0;
  for (let i = start; i <= endIdx; i++) sum += closes[i];
  return sum / period;
}

export function realizedVol12h(closes, endIdx = closes.length - 1, window = CONFIG.volWindowHours) {
  const rets = [];
  for (let i = endIdx - window + 1; i <= endIdx; i++) {
    if (i <= 0) return null;
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance) * Math.sqrt(12);
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

/** Trend score in [-1, 1] from hourly closes ending at endIdx. */
export function trendScore(closes, endIdx = closes.length - 1, cfg = CONFIG) {
  if (endIdx < 50) return 0;
  const e9 = emaSeries(closes.slice(0, endIdx + 1), 9).at(-1);
  const e21 = emaSeries(closes.slice(0, endIdx + 1), 21).at(-1);
  const s50 = sma(closes, 50, endIdx);
  let score = clamp(((e9 - e21) / e21) / cfg.trendScale, -1, 1);
  const aligned = (score > 0 && closes[endIdx] > s50) || (score < 0 && closes[endIdx] < s50);
  if (!aligned) score *= cfg.smaMisalignFactor;
  return score;
}

/**
 * Target weights {symbol: weight} from hourly closes per symbol.
 * opts.longOnly drops negative scores (fallback if shorting is rejected).
 * opts.disabledShorts: Set of symbols whose short orders were rejected.
 */
export function targetWeights(closesBySymbol, cfg = CONFIG, opts = {}) {
  const parts = {};
  let denom = 0;
  for (const symbol of Object.keys(closesBySymbol)) {
    const closes = closesBySymbol[symbol];
    let score = trendScore(closes, closes.length - 1, cfg);
    if ((opts.longOnly ?? cfg.longOnly) && score < 0) score = 0;
    if (score < 0 && opts.disabledShorts?.has(symbol)) score = 0;
    const vol = realizedVol12h(closes, closes.length - 1, cfg.volWindowHours) ?? 0.02;
    const part = score / Math.max(vol, 0.005);
    parts[symbol] = part;
    denom += Math.abs(part);
  }
  const weights = {};
  for (const symbol of Object.keys(closesBySymbol)) {
    weights[symbol] = denom > 0
      ? clamp((cfg.grossCap * parts[symbol]) / denom, -cfg.perAssetCap, cfg.perAssetCap)
      : 0;
  }
  return weights;
}

/**
 * Plan tranche orders moving current positions toward target weights.
 * positions: {symbol: qty} (negative = short); prices: {symbol: price}.
 * Returns [{symbol, side, notionalUsd}] with each order <= trancheCap*equity
 * and >= minOrderUsd (a final residual below minOrderUsd is skipped unless
 * opts.flatten, where any nonzero position is closed in full tranches).
 */
export function planOrders({ equity, positions, prices, targets, cfg = CONFIG, flatten = false }) {
  const orders = [];
  for (const symbol of Object.keys(prices)) {
    const price = prices[symbol];
    if (!(price > 0)) continue;
    const currentUsd = (positions[symbol] ?? 0) * price;
    const targetUsd = flatten ? 0 : (targets[symbol] ?? 0) * equity;
    let delta = targetUsd - currentUsd;
    // In flatten mode close the exact position even if it is small.
    const minUsd = flatten ? 1 : cfg.minOrderUsd;
    let guard = 0;
    while (Math.abs(delta) >= minUsd && guard++ < 20) {
      const tranche = Math.sign(delta) * Math.min(Math.abs(delta), cfg.trancheCap * equity);
      // Avoid leaving a sub-minimum residual: fold it into this tranche.
      const residual = delta - tranche;
      const notional = Math.abs(residual) > 0 && Math.abs(residual) < minUsd && !flatten
        ? delta
        : tranche;
      orders.push({
        symbol,
        side: notional > 0 ? 'buy' : 'sell',
        notionalUsd: Math.abs(notional),
      });
      delta -= notional;
      if (notional === tranche && Math.abs(delta) < minUsd) break;
    }
  }
  return orders;
}

/** Total absolute weight change between current positions and targets. */
export function weightDelta({ equity, positions, prices, targets }) {
  let total = 0;
  for (const symbol of Object.keys(prices)) {
    const current = ((positions[symbol] ?? 0) * prices[symbol]) / equity;
    total += Math.abs((targets[symbol] ?? 0) - current);
  }
  return total;
}

/** Annualized MPPM(gamma) over split returns, 365 periods/year. */
export function mppm(splitReturns, gamma = 10) {
  if (splitReturns.length === 0) return 0;
  const mean = splitReturns.reduce((a, r) => a + (1 + r) ** (1 - gamma), 0) / splitReturns.length;
  return (365 / (1 - gamma)) * Math.log(mean);
}

export function maxDrawdown(equityCurve) {
  let peak = equityCurve[0];
  let worst = 0;
  for (const e of equityCurve) {
    peak = Math.max(peak, e);
    worst = Math.max(worst, 1 - e / peak);
  }
  return worst;
}

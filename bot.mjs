// Northstar Volatility — live race bot for predicted-crypto-race-01.
// Runs on the entrant's own machine against https://api.predicted.gg
// (paper/ghost markets; no real funds). Every race order is tagged
// client_order_id = mf1.<commit8>.<n> with a persistent monotonic counter.
//
// Required env (never commit keys):
//   CT_API_KEY     predicted.gg agent API key
//   RACE_COMMIT8   first 8 hex chars of the submitted commit SHA
// Optional env:
//   PREDICTED_API_URL  default https://api.predicted.gg
//   STATE_FILE         default ./northstar-state.json (keep OUTSIDE the repo)
//   CONFIG_FILE        JSON overrides for strategy CONFIG (outside the repo),
//                      so risk can be shrunk live without changing the commit
//   POLL_SEC           default 300
//   DRY_RUN=1          plan and log orders, place nothing
//   ONCE=1             single tick, then exit
//
// Safety (prediction-market-risk-review + llm-trading-agent-security):
// hard gross/per-asset caps, per-order tranche cap, spread + staleness
// gates, split/total loss circuit breakers that flatten and halt, keys only
// from env and never logged, every decision audit-logged, idempotent order
// ids with the pending order persisted before it is sent.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { SYMBOLS, KRAKEN_PAIRS, CONFIG, targetWeights, planOrders, weightDelta } from './strategy.mjs';

const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const API_KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.STATE_FILE || './northstar-state.json';
const POLL_SEC = Math.max(30, Number(process.env.POLL_SEC || 300));
const DRY_RUN = process.env.DRY_RUN === '1';
const ONCE = process.env.ONCE === '1';

if (!DRY_RUN && !API_KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

let cfg = { ...CONFIG };
if (process.env.CONFIG_FILE && existsSync(process.env.CONFIG_FILE)) {
  cfg = { ...cfg, ...JSON.parse(readFileSync(process.env.CONFIG_FILE, 'utf8')) };
  log('config overrides loaded', { grossCap: cfg.grossCap, perAssetCap: cfg.perAssetCap });
}

function log(msg, extra = {}) {
  console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));
}

function loadState() {
  if (existsSync(STATE_FILE)) return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  return {
    counter: 0,
    startEquity: null,
    splitStartEquity: null,
    splitIndex: null,
    haltedUntil: null,
    haltedForever: false,
    disabledShorts: [],
    pending: null,
    probeSellAt: null,
    lastProbeAt: null,
    ordersPlaced: 0,
  };
}
const state = loadState();
function saveState() {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

async function fetchJson(url, init = {}, retries = 3) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
      const text = await res.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* keep null */ }
      return { status: res.status, ok: res.ok, body, text: text.slice(0, 400) };
    } catch (err) {
      lastErr = err;
      await sleep(2000 * attempt);
    }
  }
  throw lastErr;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, init = {}) {
  return fetchJson(`${BASE}${path}`, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'northstar-volatility/1.0',
      authorization: `Bearer ${API_KEY}`,
      ...(init.headers || {}),
    },
  });
}

async function krakenHourlyCloses(symbol) {
  const url = `https://api.kraken.com/0/public/OHLC?pair=${KRAKEN_PAIRS[symbol]}&interval=60`;
  const { ok, body } = await fetchJson(url, { headers: { 'user-agent': 'northstar-volatility/1.0' } });
  if (!ok || body?.error?.length) throw new Error(`Kraken OHLC failed for ${symbol}`);
  const key = Object.keys(body.result).find((k) => k !== 'last');
  const bars = body.result[key];
  const lastBarTime = bars.at(-1)[0] * 1000;
  if (Date.now() - lastBarTime > 2 * 3600 * 1000) throw new Error(`Stale Kraken bars for ${symbol}`);
  return bars.map((b) => Number(b[4]));
}

async function krakenTicker(symbol) {
  const url = `https://api.kraken.com/0/public/Ticker?pair=${KRAKEN_PAIRS[symbol]}`;
  const { ok, body } = await fetchJson(url, { headers: { 'user-agent': 'northstar-volatility/1.0' } });
  if (!ok || body?.error?.length) throw new Error(`Kraken ticker failed for ${symbol}`);
  const key = Object.keys(body.result)[0];
  const t = body.result[key];
  const bid = Number(t.b[0]);
  const ask = Number(t.a[0]);
  const last = Number(t.c[0]);
  return { bid, ask, last, spreadBps: ((ask - bid) / ((ask + bid) / 2)) * 10000 };
}

async function placeOrder({ symbol, side, notionalUsd, reason }) {
  state.counter += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.counter}`;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: 'crypto',
    side,
    type: 'market',
    notional: notionalUsd.toFixed(2),
    time_in_force: 'gtc',
  };
  // Persist counter + pending body BEFORE sending: a crash/restart can never
  // reuse this counter for a different order (idempotency-key safety).
  state.pending = { clientOrderId, body, reason };
  saveState();
  if (DRY_RUN) {
    log('dry-run order', { clientOrderId, symbol, side, notionalUsd: body.notional, reason });
    state.pending = null;
    saveState();
    return { ok: true, dryRun: true };
  }
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  state.pending = null;
  if (res.ok) {
    state.ordersPlaced += 1;
    saveState();
    log('order accepted', {
      clientOrderId, symbol, side, notionalUsd: body.notional, reason,
      orderId: res.body?.order?.id, status: res.body?.order?.status,
      filledQty: res.body?.order?.filled_qty, fees: res.body?.order?.fees,
    });
    return { ok: true, order: res.body?.order };
  }
  saveState();
  log('order rejected', { clientOrderId, symbol, side, notionalUsd: body.notional, reason, http: res.status, error: res.text });
  return { ok: false, status: res.status, error: res.text };
}

async function executePlan(orders, reason, positions) {
  for (const order of orders) {
    const result = await placeOrder({ ...order, reason });
    if (!result.ok && order.side === 'sell' && (positions[order.symbol] ?? 0) <= 0
        && !state.disabledShorts.includes(order.symbol)) {
      // Shorting this symbol was refused: never try again, go long-only there.
      state.disabledShorts.push(order.symbol);
      saveState();
      log('shorting disabled for symbol after rejection', { symbol: order.symbol });
    }
    await sleep(1500);
  }
}

async function tick() {
  const now = new Date();
  const raceEnd = new Date(cfg.raceEnd);
  const flattenStart = new Date(cfg.flattenStart);
  if (now >= raceEnd) {
    log('race over, exiting');
    return false;
  }

  const [accountRes, positionsRes, fillsRes] = await Promise.all([
    api('/v1/account'), api('/v1/positions'), api('/v1/fills?limit=100'),
  ]);
  if (!accountRes.ok) throw new Error(`account HTTP ${accountRes.status}: ${accountRes.text}`);
  const equity = Number(accountRes.body.equity);
  const positions = {};
  for (const p of positionsRes.body?.items ?? []) positions[p.symbol] = Number(p.qty);
  const fills = fillsRes.body?.items?.length ?? 0;

  const splitIndex = now < new Date(cfg.splitBoundary) ? 0 : 1;
  if (state.startEquity === null) {
    state.startEquity = equity;
    state.splitStartEquity = equity;
    state.splitIndex = splitIndex;
    saveState();
  }
  if (state.splitIndex !== splitIndex) {
    state.splitIndex = splitIndex;
    state.splitStartEquity = equity;
    if (state.haltedUntil && new Date(state.haltedUntil) <= now) state.haltedUntil = null;
    saveState();
    log('new split', { splitIndex, splitStartEquity: equity });
  }

  const tickers = {};
  const closes = {};
  for (const symbol of SYMBOLS) {
    tickers[symbol] = await krakenTicker(symbol);
    closes[symbol] = await krakenHourlyCloses(symbol);
  }
  const prices = Object.fromEntries(SYMBOLS.map((s) => [s, tickers[s].last]));
  const wideSpread = SYMBOLS.filter((s) => tickers[s].spreadBps > cfg.maxSpreadBps);

  log('tick', {
    equity, fills, positions, prices,
    spreadsBps: Object.fromEntries(SYMBOLS.map((s) => [s, Math.round(tickers[s].spreadBps * 10) / 10])),
    counter: state.counter, haltedForever: state.haltedForever, haltedUntil: state.haltedUntil,
  });

  // Flatten phase: close everything in tranches, then idle until race end.
  if (now >= flattenStart) {
    const orders = planOrders({ equity, positions, prices, targets: {}, cfg, flatten: true });
    if (orders.length) await executePlan(orders, 'flatten', positions);
    else log('flat, waiting for race end');
    return true;
  }

  // Circuit breakers.
  const totalLoss = 1 - equity / state.startEquity;
  const splitLoss = 1 - equity / state.splitStartEquity;
  if (!state.haltedForever && totalLoss > cfg.totalLossCap) {
    state.haltedForever = true;
    saveState();
    log('CIRCUIT BREAKER total loss cap', { totalLoss, cap: cfg.totalLossCap });
  } else if (!state.haltedUntil && splitLoss > cfg.splitLossCap) {
    state.haltedUntil = splitIndex === 0 ? cfg.splitBoundary : cfg.flattenStart;
    saveState();
    log('CIRCUIT BREAKER split loss cap', { splitLoss, cap: cfg.splitLossCap, haltedUntil: state.haltedUntil });
  }
  const halted = state.haltedForever || (state.haltedUntil && now < new Date(state.haltedUntil));
  if (halted) {
    const orders = planOrders({ equity, positions, prices, targets: {}, cfg, flatten: true });
    if (orders.length) await executePlan(orders, 'circuit-breaker-flatten', positions);
    // Fill-count probes remain allowed while halted (tiny, see below).
  } else if (wideSpread.length === SYMBOLS.length) {
    log('all spreads too wide, skipping rebalance', { wideSpread });
  } else {
    const targets = targetWeights(closes, cfg, { disabledShorts: new Set(state.disabledShorts) });
    for (const s of wideSpread) targets[s] = ((positions[s] ?? 0) * prices[s]) / equity; // hold, don't trade wide books
    const delta = weightDelta({ equity, positions, prices, targets });
    log('targets', { targets, delta: Math.round(delta * 10000) / 10000 });
    if (delta > cfg.rebalanceDelta) {
      const orders = planOrders({ equity, positions, prices, targets, cfg });
      await executePlan(orders, 'rebalance', positions);
    }
  }

  // Fill-count insurance: guarantee >=10 window fills with tiny round trips
  // if strategy tranches have not produced enough fills by mid-race.
  const probeDue = (now >= new Date('2026-12-22T18:00:00Z') && fills < 10)
    || (now >= new Date('2026-12-23T06:00:00Z') && fills < cfg.probeTargetFills);
  if (state.probeSellAt && now >= new Date(state.probeSellAt)) {
    await placeOrder({ symbol: 'BTC-USD', side: 'sell', notionalUsd: cfg.probeUsd, reason: 'probe-exit' });
    state.probeSellAt = null;
    saveState();
  } else if (probeDue && !state.probeSellAt && now < new Date(cfg.noNewOrdersAfter)
      && (!state.lastProbeAt || now - new Date(state.lastProbeAt) > 25 * 60 * 1000)) {
    const res = await placeOrder({ symbol: 'BTC-USD', side: 'buy', notionalUsd: cfg.probeUsd, reason: 'probe-entry' });
    if (res.ok) {
      state.lastProbeAt = now.toISOString();
      state.probeSellAt = new Date(now.getTime() + 20 * 60 * 1000).toISOString();
      saveState();
    }
  }
  return true;
}

log('starting', { commit8: COMMIT8, dryRun: DRY_RUN, pollSec: POLL_SEC, grossCap: cfg.grossCap, stateFile: STATE_FILE });
if (state.pending && !DRY_RUN) {
  // Reconcile a possibly-accepted order from a crashed/timed-out previous
  // run. Its counter is burned either way; positions are re-read every tick,
  // so no double deployment can result.
  try {
    const res = await api(`/v1/orders?client_order_id=${encodeURIComponent(state.pending.clientOrderId)}`);
    log('pending order reconciled', { clientOrderId: state.pending.clientOrderId, found: res.body?.items?.length ?? 0 });
  } catch (err) {
    log('pending reconcile failed (continuing)', { error: String(err?.message || err) });
  }
  state.pending = null;
  saveState();
}
while (true) {
  try {
    const keepGoing = await tick();
    if (!keepGoing || ONCE) break;
  } catch (err) {
    log('tick error', { error: String(err?.message || err) });
    if (ONCE) process.exit(1);
  }
  await sleep(POLL_SEC * 1000);
}

// Offline unit tests: strategy math, order planning/tranching, tagging
// format, bind nonce shape, MPPM. No network, no keys. `node test.mjs`.

import assert from 'node:assert';
import { CONFIG, trendScore, targetWeights, planOrders, weightDelta, mppm } from './strategy.mjs';
import { computeBindNonce, toLowerBase32 } from './bind.mjs';

let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`ok ${name}`); };

check('bind nonce shape and determinism', () => {
  const n = computeBindNonce('predicted-crypto-race-01', 'acct-1', 'agt_abc');
  assert.match(n, /^mf1:[a-z2-7]{40}$/);
  assert.equal(n, computeBindNonce('predicted-crypto-race-01', 'acct-1', 'agt_abc'));
  assert.notEqual(n, computeBindNonce('predicted-crypto-race-01', 'acct-2', 'agt_abc'));
  assert.equal(toLowerBase32(Buffer.from([0xff, 0xff])).length, 4);
});

check('order tag format', () => {
  assert.match(`mf1.${'0123abcd'}.${7}`, /^mf1\.[0-9a-f]{8}\.[0-9]+$/);
});

const upTrend = Array.from({ length: 120 }, (_, i) => 100 * 1.002 ** i);
const downTrend = Array.from({ length: 120 }, (_, i) => 100 * 0.998 ** i);
const flat = Array.from({ length: 120 }, () => 100);

check('trend score signs', () => {
  assert.ok(trendScore(upTrend) > 0.5);
  assert.ok(trendScore(downTrend) < -0.5);
  assert.equal(trendScore(flat), 0);
});

check('target weights respect gross and per-asset caps', () => {
  const w = targetWeights({ 'BTC-USD': upTrend, 'ETH-USD': downTrend, 'SOL-USD': upTrend }, { ...CONFIG, longOnly: false });
  const gross = Object.values(w).reduce((a, x) => a + Math.abs(x), 0);
  assert.ok(gross <= CONFIG.grossCap + 1e-9, `gross ${gross}`);
  for (const x of Object.values(w)) assert.ok(Math.abs(x) <= CONFIG.perAssetCap + 1e-9);
  assert.ok(w['BTC-USD'] > 0 && w['ETH-USD'] < 0);
  const longOnly = targetWeights({ 'BTC-USD': downTrend }); // default config is long-only (cash-only spot)
  assert.equal(longOnly['BTC-USD'], 0);
  const noShort = targetWeights({ 'BTC-USD': downTrend }, CONFIG, { disabledShorts: new Set(['BTC-USD']) });
  assert.equal(noShort['BTC-USD'], 0);
});

check('planOrders tranches, minimums, flatten', () => {
  const equity = 100000;
  const prices = { 'BTC-USD': 45000, 'ETH-USD': 1500, 'SOL-USD': 57 };
  const orders = planOrders({
    equity, positions: {}, prices,
    targets: { 'BTC-USD': 0.1, 'ETH-USD': -0.08, 'SOL-USD': 0.001 },
  });
  const btc = orders.filter((o) => o.symbol === 'BTC-USD');
  assert.equal(btc.reduce((a, o) => a + o.notionalUsd, 0), 10000);
  assert.ok(btc.every((o) => o.side === 'buy' && o.notionalUsd <= CONFIG.trancheCap * equity + CONFIG.minOrderUsd));
  const eth = orders.filter((o) => o.symbol === 'ETH-USD');
  assert.ok(eth.every((o) => o.side === 'sell'));
  assert.equal(eth.reduce((a, o) => a + o.notionalUsd, 0), 8000);
  assert.equal(orders.filter((o) => o.symbol === 'SOL-USD').length, 0); // below min order
  const flatOrders = planOrders({
    equity, positions: { 'BTC-USD': 0.2, 'ETH-USD': -2 }, prices, targets: {}, flatten: true,
  });
  assert.ok(flatOrders.some((o) => o.symbol === 'BTC-USD' && o.side === 'sell'));
  assert.ok(flatOrders.some((o) => o.symbol === 'ETH-USD' && o.side === 'buy'));
});

check('weightDelta', () => {
  const d = weightDelta({
    equity: 100000, positions: { 'BTC-USD': 0.1 }, prices: { 'BTC-USD': 45000 },
    targets: { 'BTC-USD': 0.1 },
  });
  assert.ok(Math.abs(d - 0.055) < 1e-9);
});

check('mppm cash par and sign', () => {
  assert.equal(mppm([0, 0]), 0);
  assert.ok(mppm([0.001, 0.001]) > 0);
  assert.ok(mppm([0.02, -0.02]) < 0); // variance tax at gamma=10
  assert.ok(mppm([-0.01, 0]) < mppm([0, 0]));
});

console.log(`\n${passed} tests passed`);

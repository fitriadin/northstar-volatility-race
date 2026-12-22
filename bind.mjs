// Bind-by-receipt for predicted-crypto-race-01.
// Computes the deterministic mf1: nonce, places one far-below-touch resting
// limit buy (BTC-USD qty 0.0001 @ $1, never fills), and writes PREDICTED.json
// {handle, order, receipt} at the repo root.
//
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE
// Optional: PREDICTED_API_URL, COMPETITION_SLUG, PREDICTED_OUT

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const slug = process.env.COMPETITION_SLUG || 'predicted-crypto-race-01';
  const { CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE } = process.env;
  for (const [name, value] of Object.entries({ CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE })) {
    if (!value) throw new Error(`Missing env ${name}`);
  }
  const nonce = computeBindNonce(slug, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`Bad nonce shape: ${nonce}`);
  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'northstar-volatility/1.0',
      authorization: `Bearer ${CT_API_KEY}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
    signal: AbortSignal.timeout(30000),
  });
  const body = await res.json();
  if (!res.ok || !body.order || !body.receipt) {
    throw new Error(`Bind order failed HTTP ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
  }
  const out = process.env.PREDICTED_OUT || new URL('./PREDICTED.json', import.meta.url).pathname;
  writeFileSync(out, `${JSON.stringify({ handle: PREDICTED_AGENT_HANDLE, order: body.order, receipt: body.receipt }, null, 2)}\n`);
  console.log(`Wrote ${out} handle=${PREDICTED_AGENT_HANDLE} nonce=${nonce} order=${body.receipt.order_id}`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

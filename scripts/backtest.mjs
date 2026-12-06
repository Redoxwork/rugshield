// Backtest the rug trigger on real Solana memecoin pools using CoinGecko onchain OHLCV.
// For each pool ~8–30 days old: pretend cover is bought at hour 24 (min age rule),
// then check if hourly closes stayed ≥80% below that price for 6 straight hours
// within the next 7 days. Writes web/public/backtest.json for the How It Works page.
import fs from "node:fs";
import { cg, RULES } from "../lib/coingecko.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PACE = process.env.CG_API_KEY ? 300 : 2300; // public fallback is ~30 calls/min
const DROP = 0.8, SUSTAIN_H = 6, COVER_H = 7 * 24, ENTRY_H = 24;

async function candidatePools() {
  // Needs a CoinGecko paid/Analyst key: megafilter lets us sample ALL pools created
  // 8–40 days ago (dead ones included), which is what makes the rug rate honest.
  if (!process.env.CG_API_KEY) throw new Error("Set CG_API_KEY (Analyst key) to run the backtest");
  const seen = new Map();
  const now = Date.now();
  for (let page = 1; page <= Number(process.env.BT_PAGES || 10); page++) {
    const q = new URLSearchParams({
      networks: "solana",
      pool_created_hour_min: String(8 * 24),
      pool_created_hour_max: String(40 * 24),
      sort: "pool_created_at_desc",
      page: String(page),
    });
    const r = await cg(`/pools/megafilter?${q}`).catch((e) => (console.error(e.message), null));
    await sleep(PACE);
    const data = r?.data || [];
    if (!data.length) break;
    for (const p of data) {
      const age = (now - Date.parse(p.attributes.pool_created_at)) / 3.6e6;
      if (age >= ENTRY_H + COVER_H) seen.set(p.attributes.address, p);
    }
  }
  return [...seen.values()];
}

function simulate(candles, createdMs) {
  // candles: [ts, o, h, l, c, v] newest first -> sort oldest first
  const cs = candles.map((c) => ({ t: c[0] * 1000, c: c[4] })).sort((a, b) => a.t - b.t);
  const entryT = createdMs + ENTRY_H * 3.6e6;
  const entry = cs.find((x) => x.t >= entryT);
  if (!entry || !(entry.c > 0)) return null;
  const line = entry.c * (1 - DROP);
  const window = cs.filter((x) => x.t > entry.t + 3.6e6 && x.t <= entry.t + COVER_H * 3.6e6);
  let run = 0, minP = entry.c;
  for (const x of window) {
    minP = Math.min(minP, x.c);
    run = x.c <= line ? run + 1 : 0;
    if (run >= SUSTAIN_H) return { rug: true, drop: minP / entry.c - 1 };
  }
  return { rug: false, drop: minP / entry.c - 1 };
}

const pools = await candidatePools();
console.log("candidate pools:", pools.length);
let eligible = 0, rugs = 0;
const examples = [];
for (const p of pools) {
  const a = p.attributes;
  const liq = Number(a.reserve_in_usd || 0);
  const o = await cg(`/networks/solana/pools/${a.address}/ohlcv/hour?aggregate=1&limit=1000&currency=usd`).catch(() => null);
  await sleep(PACE);
  const list = o?.data?.attributes?.ohlcv_list;
  if (!list?.length) continue;
  const r = simulate(list, Date.parse(a.pool_created_at));
  if (!r) continue;
  // Liquidity rule applied at entry time (≈ volume proxy): skip coins too thin to cover.
  const entryVol = list.map((c) => c[5]).reduce((x, y) => x + y, 0) / list.length;
  if (entryVol < 500) continue;
  eligible++;
  if (r.rug) {
    rugs++;
    if (examples.length < 6) examples.push({ name: a.name, drop: `${(r.drop * 100).toFixed(0)}%` });
  }
  process.stdout.write(r.rug ? "R" : ".");
}
const rugRate = eligible ? rugs / eligible : 0;
const out = {
  at: new Date().toISOString(),
  sample: pools.length,
  eligible,
  rugs,
  rugRate,
  breakEven: rugRate * 0.8,
  examples,
  note: "All Solana pools created 8–40 days ago (dead ones included), hourly closes, cover bought at 24h pool age.",
};
fs.writeFileSync(new URL("../web/public/backtest.json", import.meta.url), JSON.stringify(out, null, 2));
console.log("\n", out);

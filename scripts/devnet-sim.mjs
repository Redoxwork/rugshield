// Devnet simulation: fills the demo pool with realistic activity so the site shows the
// full cycle (backers, ~100 covers across risk classes, a handful of paid rugs).
// Everything here is test money on devnet. The "rugs" are simulated with the keeper's
// DEMO_CRASH mode (the keeper sees the coin at 10% of its price); no real coin rugged.
//
//   KEEPER_KEYPAIR=... node scripts/devnet-sim.mjs     (admin key in ~/.config/solana/id.json)
import fs from "node:fs";
import os from "node:os";
import { Keypair, Transaction, SystemProgram, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import BN from "bn.js";
import {
  anchor, getProgram, poolPda, usdcMintPda, mirrorPda, vaultPda, positionPda, coverPda, coinPda, holderPda,
  decodePool, fromUsdc,
} from "../lib/program.mjs";
import { ctx, runKeeper } from "../lib/server.mjs";
import { LIVE_CONFIG } from "../lib/config.mjs";

const SITE = "https://rugshield.netlify.app";
const load = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const admin = load(`${os.homedir()}/.config/solana/id.json`);
const { connection, keeper, program: kp } = ctx();
const adminProg = getProgram(connection, new anchor.Wallet(admin));
const pool = poolPda();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (a, b) => Math.round(a + Math.random() * (b - a));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function retry(fn, n = 6) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      const m = String(e.message || e);
      if (i >= n || /Error Message|custom program error/.test(m)) throw e;
      await sleep(1500 * (i + 1));
    }
  }
}
async function send(tx, signers) {
  return retry(async () => {
    tx.feePayer = signers[0].publicKey;
    tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
    tx.signatures = [];
    tx.sign(...signers);
    const sig = await connection.sendRawTransaction(tx.serialize());
    const r = await connection.confirmTransaction(sig, "confirmed");
    if (r.value.err) {
      const logs = (await connection.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }))?.meta?.logMessages || [];
      throw new Error("Error Message: " + ((logs.find((l) => l.includes("Error Message")) || "").split("Error Message: ")[1] || JSON.stringify(r.value.err)));
    }
    return sig;
  });
}
const coinCache = new Map();
async function coin(mint) {
  if (!coinCache.has(mint)) {
    const d = await retry(async () => { const r = await fetch(`${SITE}/api/coin?mint=${mint}`); if (!r.ok) throw new Error(`coin ${r.status}`); return r.json(); });
    coinCache.set(mint, d);
  }
  return coinCache.get(mint);
}

// One tx: fund a new wallet with SOL, give it test USDC (n faucet calls), optionally mirror tokens.
async function newWallet({ sol = 0.03, usdcCalls = 1, mint, tokens } = {}) {
  const t = Keypair.generate();
  const p = getProgram(connection, new anchor.Wallet(t));
  const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: t.publicKey, lamports: Math.round(sol * 1e9) }));
  const userUsdc = getAssociatedTokenAddressSync(usdcMintPda(), t.publicKey);
  for (let i = 0; i < usdcCalls; i++) tx.add(await p.methods.faucetUsdc().accounts({ user: t.publicKey, pool, usdcMint: usdcMintPda(), userUsdc }).instruction());
  if (mint) {
    if (!(await connection.getAccountInfo(mirrorPda(mint)))) {
      tx.add(await p.methods.createMirror(new PublicKey(mint)).accounts({ payer: t.publicKey, pool, mirrorMint: mirrorPda(mint) }).instruction());
    }
    tx.add(await p.methods.faucetMirror(new PublicKey(mint), new BN(tokens.toString())).accounts({ user: t.publicKey, pool, mirrorMint: mirrorPda(mint), userMirror: getAssociatedTokenAddressSync(mirrorPda(mint), t.publicKey) }).instruction());
  }
  await send(tx, [admin, t]);
  return { t, p };
}

async function buy(mint, usd) {
  const c = await coin(mint);
  const price = c.startPrice || c.price;
  const tokens = BigInt(Math.ceil((usd / price) * 1.15 * 1e6)); // holds a bit more than it covers
  const w = await newWallet({ mint, tokens });
  const pl = await kp.account.pool.fetch(pool);
  const ix = await kp.methods.buyCover({
    mainnetMint: new PublicKey(mint), tokenAmount: new BN(Math.ceil((usd / price) * 1e6).toString()), insuredValue: fromUsdc(usd),
    startPrice: price, tier: c.tier, quoteTs: new BN(Math.floor(Date.now() / 1000) - 5), maxPremium: fromUsdc(usd * 0.35),
  }).accounts({
    owner: w.t.publicKey, keeper: keeper.publicKey, pool, cover: coverPda(pl.coverCount.toString()), coin: coinPda(mint),
    holder: holderPda(w.t.publicKey, mint), mirrorMint: mirrorPda(mint), ownerMirror: getAssociatedTokenAddressSync(mirrorPda(mint), w.t.publicKey),
    ownerUsdc: getAssociatedTokenAddressSync(usdcMintPda(), w.t.publicKey), vault: vaultPda(),
  }).instruction();
  await send(new Transaction().add(ix), [w.t, keeper]);
  return { sym: c.symbol, tier: c.tier };
}

const setCfg = (o) => retry(() => adminProg.methods.updateConfig({ ...LIVE_CONFIG, ...o }, keeper.publicKey).accounts({ admin: admin.publicKey, pool }).rpc());
const status = async (label) => {
  const p = decodePool(await kp.account.pool.fetch(pool));
  log(label, `assets $${p.backerAssets.toFixed(0)} | locked $${p.locked.toFixed(0)} | covers ${p.coverCount} | paid $${(p.totalPaid ?? 0).toFixed?.(0) ?? p.totalPaid} | premiums $${(p.totalPremiums ?? 0).toFixed?.(0) ?? p.totalPremiums}`);
  return p;
};

// ---------- plan ----------
const SKIP = JSON.parse(process.env.SIM_SKIP || "{}");
const NORMAL = { // mint -> number of covers (no simulated rug on these)
  "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm": 6,  // WIF
  "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump": 8,  // FARTCOIN
  "NV2RYH954cTJ3ckFUpvfqaQXU4ARqqDH3562nFSpump": 7,   // PUNCH
  "2j5SaS7xy776qCBpyPQbZjyQSAtKiFgrwjfErthnW2ZM": 6,  // CLAUDIA
  "6d9fD5SxvN4DAG4SHQD8pebm8TM6XeSbYezPDjdapump": 6,  // PINO
  "Dz9mQ9NzkBcCsuGPFJ3r1bS4wgqKMHBPiVuniW8Mbonk": 8,  // USELESS
  "Ai66LHZG9MCzg1WKdawwqduVAXpNDUuV8M3uyq5ppump": 8,  // CATE
  "GVzhPxhxLNBvV7jQJBBa5RvzGexxm6PxcE2NGohLpump": 7,  // FUNNY
  "6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx": 7,  // STONK
  "4CxjZyMNoF1p6eXHXHv1TWpS2X47CuUmLwtGe18spump": 7,  // mihao
  "J8PSdNP3QewKq2Z1JJJFDMaqF7KcaiJhR7gbr5KZpump": 7,  // TripleT
  "7jHGjfwer6d7eMjvPuHJdxpRxsQk7TDZ7BxVyHEFpump": 7,  // TWO (Young)
  "6SjiDj8z9BrMdUCiYAYbJ4pqGM2ofpgWpKd8fuTG1qu8": 7,  // Poppy (Young)
};
// Simulated rugs go on big, obviously-alive coins, so nobody reads them as a real project rugging.
const RUG = { "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263": 3, "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv": 2, "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr": 2 };
const BACKERS = [6000, 4500, 4000, 3500, 3000, 2500]; // ≈ $23.5k more → ≈ $50k pool

const start = await status("start");

// 1. Backers
if (start.backerAssets < 45000) {
  for (const amt of BACKERS) {
    const w = await newWallet({ usdcCalls: Math.ceil(amt / 1000), sol: 0.02 });
    const tx = new Transaction().add(await w.p.methods.deposit(fromUsdc(amt)).accounts({
      user: w.t.publicKey, pool, position: positionPda(w.t.publicKey), userUsdc: getAssociatedTokenAddressSync(usdcMintPda(), w.t.publicKey), vault: vaultPda(),
    }).instruction());
    await send(tx, [w.t]);
    log(`backer deposited $${amt}`);
  }
}
await status("after backers");

// 2. Normal covers under the live rules (1h wait, 24h confirmation)
const sizes = () => [rnd(40, 120), rnd(120, 300), rnd(250, 600), rnd(500, 900)][Math.floor(Math.random() * 4)];
let n = 0;
for (const [mint, k] of Object.entries(NORMAL)) {
  for (let i = SKIP[mint] || 0; i < k; i++) {
    const usd = Math.max(10, sizes());
    try { const r = await retry(() => buy(mint, usd)); n++; log(`#${n} cover $${usd} on ${r.sym} (class ${r.tier})`); await sleep(1200); }
    catch (e) { log(`skip ${mint.slice(0, 6)} $${usd}: ${String(e.message).slice(0, 90)}`); break; }
  }
}
await status("after normal covers");

// 3. Simulated rugs: test timings, crash only the RUG coins, run the keeper, restore live rules.
await setCfg({ waitSecs: new BN(0), sustainSecs: new BN(5) });
try {
  for (const [mint, k] of Object.entries(RUG)) {
    for (let i = 0; i < k; i++) {
      const usd = rnd(200, 600);
      try { const r = await retry(() => buy(mint, usd)); log(`rug-sim cover $${usd} on ${r.sym}`); await sleep(1200); } catch (e) { log(`skip rug ${mint.slice(0, 6)}: ${String(e.message).slice(0, 90)}`); }
    }
  }
  process.env.DEMO_CRASH = Object.keys(RUG).join(",");
  await retry(() => runKeeper(() => {}));
  await sleep(8000);
  await retry(() => runKeeper((m) => /paid|RUG|rug/i.test(m) && log(m)));
  process.env.DEMO_CRASH = "";
} finally {
  await setCfg({});
}
await status("done");

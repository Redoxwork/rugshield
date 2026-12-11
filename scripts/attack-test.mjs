// Devnet attack tests: each loophole should now be blocked onchain.
// Bypasses the API's checks on purpose (keeper co-signs directly) to prove the PROGRAM enforces them.
import fs from "node:fs";
import os from "node:os";
import { Keypair, Transaction, SystemProgram, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync, createTransferInstruction, createAssociatedTokenAccountIdempotentInstruction, createRevokeInstruction } from "@solana/spl-token";
import BN from "bn.js";
import {
  anchor, getProgram, poolPda, usdcMintPda, mirrorPda, vaultPda, positionPda, coverPda, coinPda, holderPda,
  decodePool, fromUsdc,
} from "../lib/program.mjs";
import { ctx, runKeeper, coinInfo } from "../lib/server.mjs";
import { LIVE_CONFIG, PROVISIONAL_RUG_RATES } from "../lib/config.mjs";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const POPCAT = "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr";
const load = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const admin = load(`${os.homedir()}/.config/solana/id.json`);
const { connection, keeper, program: kp } = ctx();
const adminProg = getProgram(connection, new anchor.Wallet(admin));
const pool = poolPda();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usdc = async (o) => Number((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(usdcMintPda(), o))).value.uiAmount);
const results = [];
const check = (name, ok, detail = "") => { results.push({ name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"}  ${name} ${detail}`); };
const expectFail = async (name, fn, msg) => {
  try { await fn(); check(name, false, "(went through!)"); }
  catch (e) { const m = String(e.message || e); check(name, msg ? m.includes(msg) : true, `→ blocked: ${(m.match(/Error Message: ([^.]+)/) || [, m.slice(0, 80)])[1]}`); }
};
const setCfg = (o) => adminProg.methods.updateConfig({ ...LIVE_CONFIG, ...o }, keeper.publicKey).accounts({ admin: admin.publicKey, pool }).rpc();

async function newTrader(sol = 0.12) {
  const t = Keypair.generate();
  await adminProg.provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: t.publicKey, lamports: sol * 1e9 })));
  const p = getProgram(connection, new anchor.Wallet(t));
  await p.methods.faucetUsdc().accounts({ user: t.publicKey, pool, usdcMint: usdcMintPda(), userUsdc: getAssociatedTokenAddressSync(usdcMintPda(), t.publicKey) }).rpc();
  return { t, p };
}
async function giveCoin({ t, p }, mint, usd) {
  if (!(await connection.getAccountInfo(mirrorPda(mint)))) {
    await p.methods.createMirror(new PublicKey(mint)).accounts({ payer: t.publicKey, pool, mirrorMint: mirrorPda(mint) }).rpc();
  }
  const info = await coinInfo(mint);
  const raw = new BN(Math.ceil((usd / info.startPrice) * 1e6).toString());
  await p.methods.faucetMirror(new PublicKey(mint), raw).accounts({ user: t.publicKey, pool, mirrorMint: mirrorPda(mint), userMirror: getAssociatedTokenAddressSync(mirrorPda(mint), t.publicKey) }).rpc();
  return info;
}
// Raw buy, keeper co-signed, no API-side checks.
async function buyDirect({ t }, mint, usd, price) {
  const p = await kp.account.pool.fetch(pool);
  const ix = await kp.methods.buyCover({
    mainnetMint: new PublicKey(mint), tokenAmount: new BN(Math.ceil((usd / price) * 1e6).toString()), insuredValue: fromUsdc(usd),
    startPrice: price, tier: 1, quoteTs: new BN(Math.floor(Date.now() / 1000) - 5), maxPremium: fromUsdc(usd * 0.1),
  }).accounts({
    owner: t.publicKey, keeper: keeper.publicKey, pool, cover: coverPda(p.coverCount.toString()), coin: coinPda(mint),
    holder: holderPda(t.publicKey, mint), mirrorMint: mirrorPda(mint), ownerMirror: getAssociatedTokenAddressSync(mirrorPda(mint), t.publicKey),
    ownerUsdc: getAssociatedTokenAddressSync(usdcMintPda(), t.publicKey), vault: vaultPda(),
  }).instruction();
  const tx = new Transaction().add(ix);
  tx.feePayer = t.publicKey;
  tx.recentBlockhash = (await connection.getLatestBlockhash()).blockhash;
  tx.sign(t, keeper);
  const sig = await connection.sendRawTransaction(tx.serialize());
  const r = await connection.confirmTransaction(sig, "confirmed");
  if (r.value.err) {
    const logs = (await connection.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }))?.meta?.logMessages || [];
    throw new Error("Error Message: " + (logs.find((l) => l.includes("Error Message")) || "").split("Error Message: ")[1]);
  }
  return Number(p.coverCount.toString());
}

await setCfg({ waitSecs: new BN(0), sustainSecs: new BN(5) });

// 1. Double-insuring the same tokens
{
  const a = await newTrader();
  const info = await giveCoin(a, POPCAT, 600);
  await buyDirect(a, POPCAT, 500, info.startPrice);
  check("first $500 POPCAT cover on $600 held", true);
  await expectFail("insure the same POPCAT again ($500 more on $600 held)", () => buyDirect(a, POPCAT, 500, info.startPrice), "enough");
  await giveCoin(a, POPCAT, 2000);
  await buyDirect(a, POPCAT, 500, info.startPrice);
  await expectFail("go past $1,000 per wallet per coin", () => buyDirect(a, POPCAT, 100, info.startPrice), "maximum");
}

// 2. Buy cover, sell 75% of the coin, then it rugs
{
  const b = await newTrader();
  const info = await giveCoin(b, BONK, 500);
  const id = await buyDirect(b, BONK, 500, info.startPrice);
  const mirror = mirrorPda(BONK);
  const from = getAssociatedTokenAddressSync(mirror, b.t.publicKey);
  const bal = BigInt((await connection.getTokenAccountBalance(from)).value.amount);
  const to = getAssociatedTokenAddressSync(mirror, admin.publicKey);
  await b.p.provider.sendAndConfirm(new Transaction()
    .add(createAssociatedTokenAccountIdempotentInstruction(b.t.publicKey, to, admin.publicKey, mirror))
    .add(createTransferInstruction(from, to, b.t.publicKey, (bal * 3n) / 4n)));
  const before = await usdc(b.t.publicKey);
  process.env.DEMO_CRASH = BONK;
  await runKeeper(() => {});
  const pMid = decodePool(await kp.account.pool.fetch(pool));
  check("pending payout tracked while rug confirms", pMid.pendingPayout > 0, `($${pMid.pendingPayout} pending, backer exit value $${pMid.exitAssets.toFixed(2)} vs $${pMid.backerAssets.toFixed(2)})`);
  await sleep(7000);
  await runKeeper(() => {});
  process.env.DEMO_CRASH = "";
  const got = (await usdc(b.t.publicKey)) - before;
  const c = await kp.account.cover.fetch(coverPda(id));
  check("sold 75% before rug → paid only 25%", Math.abs(got - 100) < 0.5, `(full payout would be $400, got $${got.toFixed(2)})`);
  const left = BigInt((await connection.getTokenAccountBalance(from)).value.amount);
  const salvaged = BigInt((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(mirror, pool, true))).value.amount);
  check("salvage: the paid-for coins moved to the pool", left === 0n && salvaged >= bal - (bal * 3n) / 4n, `(trader left with ${left}, pool salvage holds ${salvaged})`);
}

// 2b. Paid, then try to keep the coins: revoke the pool's approval before the rug
{
  const r = await newTrader();
  const info = await giveCoin(r, BONK, 300);
  await buyDirect(r, BONK, 200, info.startPrice);
  const acct = getAssociatedTokenAddressSync(mirrorPda(BONK), r.t.publicKey);
  await r.p.provider.sendAndConfirm(new Transaction().add(createRevokeInstruction(acct, r.t.publicKey)));
  const before = await usdc(r.t.publicKey);
  process.env.DEMO_CRASH = BONK;
  await runKeeper(() => {});
  await sleep(7000);
  await runKeeper(() => {});
  process.env.DEMO_CRASH = "";
  const got = (await usdc(r.t.publicKey)) - before;
  check("revoke salvage approval → no payout (can't keep coins and cash)", got < 0.01, `(got $${got.toFixed(2)})`);
}

// 2c. Minimum cover
{
  const m = await newTrader();
  const info = await giveCoin(m, WIF, 50);
  await expectFail("buy a $5 cover (minimum is $10)", () => buyDirect(m, WIF, 5, info.startPrice), "Minimum");
}

// 3. Backer deposits and runs before covers end
{
  const d = await newTrader();
  await d.p.methods.deposit(fromUsdc(500)).accounts({ user: d.t.publicKey, pool, position: positionPda(d.t.publicKey), userUsdc: getAssociatedTokenAddressSync(usdcMintPda(), d.t.publicKey), vault: vaultPda() }).rpc();
  const pos = await d.p.account.position.fetch(positionPda(d.t.publicKey));
  await expectFail("backer withdraws right after depositing", () => d.p.methods.withdraw(pos.shares).accounts({ user: d.t.publicKey, pool, position: positionPda(d.t.publicKey), userUsdc: getAssociatedTokenAddressSync(usdcMintPda(), d.t.publicKey), vault: vaultPda() }).rpc(), "locked");
}

// 4. Expiry releases the wallet's cover allowance
{
  await setCfg({ waitSecs: new BN(0), sustainSecs: new BN(1), coverSecs: new BN(2) });
  const e = await newTrader();
  const info = await giveCoin(e, POPCAT, 600);
  await buyDirect(e, POPCAT, 500, info.startPrice);
  await sleep(6000);
  await runKeeper(() => {});
  const h = await kp.account.holder.fetch(holderPda(e.t.publicKey, POPCAT));
  check("expired cover frees the wallet to insure again", h.tokensCovered.isZero() && h.insuredValue.isZero());
}

// 5. Rates sync: keeper publishes rates → premiums follow the formula; strangers can't
{
  const x = await newTrader(0.01);
  await expectFail("random wallet sets cheap rug rates", () => x.p.methods.setRugRates([0, 0, 0, 0], [999, 999, 999, 999]).accounts({ authority: x.t.publicKey, pool }).rpc(), "keeper");
  await kp.methods.setRugRates([250, 500, 1000, 4000], [120, 200, 300, 80]).accounts({ authority: keeper.publicKey, pool }).rpc();
  const q = decodePool(await kp.account.pool.fetch(pool));
  // 2.5%×0.8×1.3=2.6% · 5%→5.2% · 10%→10.4% · 40%→41.6% capped at 30%
  check("premiums follow rug rates (with floor and cap)", JSON.stringify(q.tierPremiumBps) === JSON.stringify([260, 520, 1040, 3000]), `(${q.tierPremiumBps.map((b) => b / 100 + "%").join(", ")})`);
  await kp.methods.setRugRates(PROVISIONAL_RUG_RATES, [0, 0, 0, 0]).accounts({ authority: keeper.publicKey, pool }).rpc();
}

await setCfg({});
const p = decodePool(await kp.account.pool.fetch(pool));
check("pool books balance", Math.abs(p.locked) < 0.01 || p.activeCovers > 0, `(locked $${p.locked}, active ${p.activeCovers}, pending $${p.pendingPayout}, paid $${p.totalPaid}, live config restored: wait ${p.cfg.waitSecs}s)`);
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);

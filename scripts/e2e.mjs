// End-to-end devnet test: trader buys cover, keeper sees a (simulated) crash and pays,
// a second cover expires, a backer withdraws. Restores the live config at the end.
import fs from "node:fs";
import os from "node:os";
import { Keypair, Transaction, SystemProgram, PublicKey } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  anchor, getProgram, poolPda, usdcMintPda, mirrorPda, vaultPda, positionPda, BN, decodePool,
} from "../lib/program.mjs";
import { ctx, quote, runKeeper, coinInfo } from "../lib/server.mjs";
import { LIVE_CONFIG } from "../lib/config.mjs";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const WIF = "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm";
const load = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(p, "utf8"))));
const admin = load(`${os.homedir()}/.config/solana/id.json`);
const { connection, keeper } = ctx();
const adminProg = getProgram(connection, new anchor.Wallet(admin));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pool = poolPda();
const usdcBal = async (o) => Number((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(usdcMintPda(), o))).value.uiAmount);

async function setCfg(over) {
  await adminProg.methods.updateConfig({ ...LIVE_CONFIG, ...over }, keeper.publicKey).accounts({ admin: admin.publicKey, pool }).rpc();
}

// 1. Fresh trader with some SOL
const trader = Keypair.generate();
await adminProg.provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: trader.publicKey, lamports: 0.15e9 })));
const tp = getProgram(connection, new anchor.Wallet(trader));
console.log("trader", trader.publicKey.toBase58());

// 2. Test USDC + mirror coins
await tp.methods.faucetUsdc().accounts({ user: trader.publicKey, pool, usdcMint: usdcMintPda(), userUsdc: getAssociatedTokenAddressSync(usdcMintPda(), trader.publicKey) }).rpc();
for (const m of [BONK, WIF]) {
  const mint = new PublicKey(m);
  if (!(await connection.getAccountInfo(mirrorPda(m)))) {
    await tp.methods.createMirror(mint).accounts({ payer: trader.publicKey, pool, mirrorMint: mirrorPda(m) }).rpc();
  }
  const info = await coinInfo(m);
  const tokens = Math.ceil(1500 / info.price);
  await tp.methods.faucetMirror(mint, new BN(tokens).mul(new BN(1e6))).accounts({
    user: trader.publicKey, pool, mirrorMint: mirrorPda(m), userMirror: getAssociatedTokenAddressSync(mirrorPda(m), trader.publicKey),
  }).rpc();
  console.log(`got ${tokens} ${info.symbol} (~$1500)`);
}
console.log("USDC before:", await usdcBal(trader.publicKey));

// 3. Demo timings so it settles in seconds
await setCfg({ waitSecs: new BN(0), sustainSecs: new BN(5), coverSecs: new BN(7 * 24 * 3600) });

async function buy(mint, value) {
  const q = await quote({ mint, owner: trader.publicKey.toBase58(), insuredValue: value });
  const tx = Transaction.from(Buffer.from(q.tx, "base64"));
  tx.partialSign(trader);
  const sig = await connection.sendRawTransaction(tx.serialize());
  await connection.confirmTransaction(sig, "confirmed");
  console.log(`bought cover #${q.coverId} on $${value}: premium $${q.premium.toFixed(2)} (${q.premiumBps}bps), payout $${q.payout}`);
  return q;
}
await buy(BONK, 500);
console.log("USDC after premium:", await usdcBal(trader.publicKey));

// 4. Keeper with simulated crash on BONK: pass 1 marks, pass 2 pays after sustain
process.env.DEMO_CRASH = BONK;
await sleep(2000);
await runKeeper();
await sleep(7000);
await runKeeper();
console.log("USDC after rug payout:", await usdcBal(trader.publicKey));
process.env.DEMO_CRASH = "";

// 5. Short cover on WIF that should expire unclaimed
await setCfg({ waitSecs: new BN(0), sustainSecs: new BN(1), coverSecs: new BN(2) });
await buy(WIF, 200);
await sleep(6000);
await runKeeper();

// 6. Backer withdraws a slice
const pos = await adminProg.account.position.fetch(positionPda(admin.publicKey));
await adminProg.methods.withdraw(pos.shares.div(new BN(10))).accounts({
  user: admin.publicKey, pool, position: positionPda(admin.publicKey),
  userUsdc: getAssociatedTokenAddressSync(usdcMintPda(), admin.publicKey), vault: vaultPda(),
}).rpc();

await setCfg({});
const p = decodePool(await adminProg.account.pool.fetch(pool));
console.log("pool after:", { backer: p.backerAssets, reserve: p.reserve, treasury: p.treasury, locked: p.locked, active: p.activeCovers, paid: p.totalPaid, rugs: p.rugsPaid, waitSecs: p.cfg.waitSecs });

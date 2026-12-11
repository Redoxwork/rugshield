// Server-side logic shared by the Netlify functions and the local keeper.
// Holds the keeper key + CoinGecko key; neither ever reaches the browser.
import { Connection, Keypair, PublicKey, Transaction, ComputeBudgetProgram, SystemProgram } from "@solana/web3.js";
import { marketFactor, marketAdjusted } from "./market.mjs";
import { getAssociatedTokenAddressSync, ASSOCIATED_TOKEN_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";
import fs from "node:fs";
import {
  anchor, getProgram, readProgram, poolPda, vaultPda, coverPda, coinPda, mirrorPda, usdcMintPda,
  decodePool, decodeCover, previewPremium, fetchAllCovers, holderPda, BN, fromUsdc, MIRROR_DECIMALS, toUsdc,
} from "./program.mjs";
import { checkCoin, getPrice, tapeQuote } from "./coingecko.mjs";

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";

function loadKeeper() {
  const raw = process.env.KEEPER_SECRET;
  if (raw) {
    // Accept the keypair file's [n,n,...] array even if it was pasted with quotes,
    // a "KEEPER_SECRET=" prefix, line breaks or extra text around it; else base58.
    const arr = raw.match(/\[\s*\d+(?:\s*,\s*\d+){31,}\s*\]/);
    if (arr) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(arr[0])));
    const b58 = raw.replace(/^[\s"'`]*(KEEPER_SECRET\s*=\s*)?["'`]?|["'`\s]*$/g, "");
    try {
      return Keypair.fromSecretKey(bs58.decode(b58));
    } catch {
      throw new Error(`KEEPER_SECRET is set but isn't a valid key (${raw.length} characters, starts with "${raw.trim().slice(0, 1)}"). Paste the whole keeper-keypair.json, from [ to ].`);
    }
  }
  const file = process.env.KEEPER_KEYPAIR || "keeper-keypair.json";
  if (!fs.existsSync(file)) return null; // read-only mode: pages work, buying cover doesn't
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(file, "utf8"))));
}

function needKeeper(keeper) {
  if (!keeper) throw new Error("Server is missing KEEPER_SECRET, so cover can't be sold right now.");
  return keeper;
}

let _ctx;
export function ctx() {
  if (_ctx) return _ctx;
  const connection = new Connection(RPC, "confirmed");
  const keeper = loadKeeper();
  const program = keeper ? getProgram(connection, new anchor.Wallet(keeper)) : readProgram(connection);
  _ctx = { connection, keeper, program };
  return _ctx;
}

export async function fetchPool() {
  const { program } = ctx();
  return decodePool(await program.account.pool.fetch(poolPda()));
}

async function holderInfo(owner, mint) {
  if (!owner) return { tokensCovered: 0, insuredValue: 0 };
  const { program } = ctx();
  const h = await program.account.holder.fetchNullable(holderPda(owner, mint));
  return h
    ? { tokensCovered: Number(h.tokensCovered.toString()) / 10 ** MIRROR_DECIMALS, insuredValue: toUsdc(h.insuredValue) }
    : { tokensCovered: 0, insuredValue: 0 };
}

async function coinLocked(mint) {
  const { program } = ctx();
  const c = await program.account.coinExposure.fetchNullable(coinPda(mint));
  return c ? toUsdc(c.locked) : 0;
}

/** GET /api/coin?mint=&owner= — checks + live price + what the wallet holds. */
export async function coinInfo(mint, owner) {
  new PublicKey(mint); // throws on bad input
  const { connection } = ctx();
  const [coin, pool, locked, mirrorAcc, holder] = await Promise.all([
    checkCoin(mint),
    fetchPool(),
    coinLocked(mint),
    connection.getAccountInfo(mirrorPda(mint)),
    holderInfo(owner, mint),
  ]);
  if (!coin.found) return { found: false };
  let held = 0;
  if (owner && mirrorAcc) {
    const ata = getAssociatedTokenAddressSync(mirrorPda(mint), new PublicKey(owner));
    const bal = await connection.getTokenAccountBalance(ata).catch(() => null);
    held = bal ? Number(bal.value.uiAmount || 0) : 0;
  }
  const coinCap = (pool.capacity * pool.cfg.coinCapBps) / 10_000;
  const isDev = !!owner && !!coin.developer && coin.developer === owner;
  return {
    ...coin,
    isDev,
    holder,
    freeTokens: Math.max(0, held - holder.tokensCovered),
    mirrorMint: mirrorPda(mint).toBase58(),
    mirrorExists: !!mirrorAcc,
    held,
    heldValue: held * (coin.price || 0),
    coinLocked: locked,
    coinRoom: Math.max(0, coinCap - locked) / (pool.cfg.payoutBps / 10_000),
    pool,
  };
}

/**
 * POST /api/quote {mint, owner, insuredValue}
 * Re-checks the coin on CoinGecko, prices the cover, and returns a buy_cover
 * transaction already co-signed by the keeper. The trader signs and sends it.
 */
export async function quote({ mint, owner, insuredValue }) {
  const { connection, program } = ctx();
  const keeper = needKeeper(ctx().keeper);
  const ownerPk = new PublicKey(owner);
  insuredValue = Math.floor(Number(insuredValue) * 100) / 100;
  if (!(insuredValue > 0)) throw new Error("Pick an amount to insure");
  if (insuredValue < 10) throw new Error("Minimum cover is $10");

  const coin = await checkCoin(mint);
  if (!coin.found) throw new Error("CoinGecko doesn't have pools for this coin");
  if (!coin.eligible) throw new Error("This coin doesn't pass the safety checks");
  if (coin.developer && coin.developer === owner) throw new Error("The coin's own developer wallet can't buy cover on it");

  const [pool, locked, holder] = await Promise.all([fetchPool(), coinLocked(mint), holderInfo(owner, mint)]);
  const preview = previewPremium(pool, locked, insuredValue, coin.tier, holder.insuredValue);
  if (!preview || preview.error) throw new Error(preview?.error || "Can't price this cover");

  // Tokens needed are priced at the (pump-resistant) start price.
  const startPrice = coin.startPrice;
  const tokenAmount = Math.ceil((insuredValue / startPrice) * 10 ** MIRROR_DECIMALS);
  const mirrorMint = mirrorPda(mint);
  const ownerMirror = getAssociatedTokenAddressSync(mirrorMint, ownerPk);
  const bal = await connection.getTokenAccountBalance(ownerMirror).catch(() => null);
  const already = BigInt(Math.round(holder.tokensCovered * 10 ** MIRROR_DECIMALS));
  if (!bal || BigInt(bal.value.amount) < BigInt(tokenAmount) + already) {
    throw new Error(`You need ${(tokenAmount / 1e6).toLocaleString("en-US")} more uncovered ${coin.symbol} in your wallet for this cover`);
  }

  const p = await program.account.pool.fetch(poolPda());
  const nowSec = Math.floor(Date.now() / 1000) - 5;
  const args = {
    mainnetMint: new PublicKey(mint),
    tokenAmount: new BN(tokenAmount.toString()),
    insuredValue: fromUsdc(insuredValue),
    startPrice,
    tier: coin.tier,
    quoteTs: new BN(nowSec),
    maxPremium: fromUsdc(preview.premium * 1.03 + 0.01), // small room if the pool fills meanwhile
  };
  const ix = await program.methods
    .buyCover(args)
    .accounts({
      owner: ownerPk,
      keeper: keeper.publicKey,
      pool: poolPda(),
      cover: coverPda(p.coverCount.toString()),
      coin: coinPda(mint),
      holder: holderPda(ownerPk, mint),
      mirrorMint,
      ownerMirror,
      ownerUsdc: getAssociatedTokenAddressSync(usdcMintPda(), ownerPk),
      vault: vaultPda(),
    })
    .instruction();

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
  const tx = new Transaction({ feePayer: ownerPk, blockhash, lastValidBlockHeight })
    .add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5000 }))
    .add(ix);
  tx.partialSign(keeper);

  return {
    tx: tx.serialize({ requireAllSignatures: false }).toString("base64"),
    coverId: p.coverCount.toString(),
    price: coin.price,
    startPrice,
    tokenAmount: tokenAmount / 1e6,
    insuredValue,
    ...preview,
    tier: coin.tier,
  };
}

/** GET /api/prices?mints=a,b — live CoinGecko prices for the My Covers screen. */
export async function prices(mints) {
  const list = [...new Set(mints)].slice(0, 20);
  const out = {};
  await Promise.all(list.map(async (m) => { out[m] = await getPrice(m).catch(() => null); }));
  return applyDemoCrash(out);
}

// ---------- demo crash (devnet video only) ----------
// DEMO_CRASH="mint1,mint2" makes the keeper see those coins at 10% of price,
// so a payout can be shown on camera. Off unless set. Never for mainnet.
function applyDemoCrash(priceMap) {
  const crash = (process.env.DEMO_CRASH || "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const m of crash) if (priceMap[m] != null) priceMap[m] = priceMap[m] * 0.1;
  return priceMap;
}

/** One keeper pass: mark drops, pay confirmed rugs, expire finished covers. */
export async function runKeeper(log = console.log) {
  // One market reading per cover-start hour per run (covers bought in the same hour share it).
  const mcache = new Map();
  const marketFor = (ts) => {
    const k = Math.floor(ts / 3600);
    if (!mcache.has(k)) mcache.set(k, marketFactor(ts).catch(() => ({ factor: 1, move: null, coins: [] })));
    return mcache.get(k);
  };
  const { connection, program } = ctx();
  const keeper = needKeeper(ctx().keeper);
  const pool = await fetchPool();
  const covers = (await fetchAllCovers(program, pool.coverCount)).filter((c) => c.status === "active");
  const now = Math.floor(Date.now() / 1000);
  const priceMap = await prices(covers.map((c) => c.mainnetMint));
  const actions = [];

  const send = async (label, ixPromise) => {
    try {
      const ix = await ixPromise;
      const tx = new Transaction()
        .add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 5000 }))
        .add(ix);
      const sig = await program.provider.sendAndConfirm(tx, [keeper]);
      actions.push({ label, sig });
      log(`✔ ${label} ${sig}`);
    } catch (e) {
      actions.push({ label, error: e.message });
      log(`✖ ${label}: ${e.message}`);
    }
  };

  for (const c of covers) {
    const coverPk = new PublicKey(c.address);
    const coinAcc = coinPda(c.mainnetMint);
    const holder = holderPda(c.owner, c.mainnetMint);
    const drop = c.triggerDropBps / 10_000; // each cover keeps the rules it was sold with
    const sustain = c.sustainSecs;

    // Expire: ended (plus confirmation grace) with no drop in progress.
    if (now > c.endTs + sustain && c.belowSince === 0) {
      await send(`expire #${c.id}`, program.methods.expireCover().accounts({ pool: poolPda(), cover: coverPk, coin: coinAcc, holder }).instruction());
      continue;
    }

    const raw = priceMap[c.mainnetMint];
    if (raw == null) { log(`… #${c.id}: no price`); continue; }
    // Market crash rule: take the memecoin market's own fall out of the coin's price,
    // so only a coin-specific collapse counts as a rug.
    const mkt = await marketFor(c.boughtTs);
    const price = marketAdjusted(raw, mkt.factor);
    const line = c.startPrice * (1 - drop);
    const below = price <= line;
    const live = now >= c.startTs && now <= c.endTs;

    if (below && c.belowSince === 0 && live) {
      await send(`#${c.id} below line`, program.methods.markPrice(price, true).accounts({ keeper: keeper.publicKey, pool: poolPda(), cover: coverPk }).instruction());
    } else if (!below && c.belowSince !== 0) {
      await send(`#${c.id} recovered`, program.methods.markPrice(price, false).accounts({ keeper: keeper.publicKey, pool: poolPda(), cover: coverPk }).instruction());
    } else if (below && c.belowSince !== 0 && now - c.belowSince >= sustain) {
      await send(`#${c.id} RUG → pay $${c.payout}`, program.methods.triggerRug().accounts({
        keeper: keeper.publicKey, pool: poolPda(), cover: coverPk, coin: coinAcc, holder,
        ownerMirror: getAssociatedTokenAddressSync(new PublicKey(c.mirrorMint), new PublicKey(c.owner)),
        ownerUsdc: getAssociatedTokenAddressSync(usdcMintPda(), new PublicKey(c.owner)),
        vault: vaultPda(),
        // Salvage: covered coins move to a pool-owned account when the rug is paid.
        mirrorMint: new PublicKey(c.mirrorMint),
        salvageVault: getAssociatedTokenAddressSync(new PublicKey(c.mirrorMint), poolPda(), true),
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      }).instruction());
    } else {
      const pct = ((raw / c.startPrice - 1) * 100).toFixed(1);
      const m = mkt.move == null ? "" : `, market ${(mkt.move * 100).toFixed(1)}%`;
      log(`· #${c.id} ${pct}% vs start${m}${c.belowSince ? `, below for ${Math.round((now - c.belowSince) / 60)}m` : ""}`);
    }
  }
  return { checked: covers.length, actions, at: new Date().toISOString() };
}

/** GET /api/tape?mints=a,b — live price tape (CoinGecko). */
export async function tape(mints) {
  const list = [...new Set(mints)].slice(0, 12);
  const out = await Promise.all(list.map((m) => tapeQuote(m).catch(() => null)));
  return out.filter(Boolean);
}

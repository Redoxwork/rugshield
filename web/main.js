import { Buffer } from "buffer";
globalThis.Buffer = globalThis.Buffer || Buffer;

import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import BN from "bn.js";
import {
  PROGRAM_ID, getProgram, readProgram, poolPda, usdcMintPda, vaultPda, mirrorPda, positionPda,
  decodePool, fetchAllCovers, previewPremium, fromUsdc,
} from "../lib/program.mjs";

const RPC = import.meta.env.VITE_RPC_URL || "https://api.devnet.solana.com";
const connection = new Connection(RPC, "confirmed");
const explorer = (sig, type = "tx") => `https://explorer.solana.com/${type}/${sig}?cluster=devnet`;

const QUICK = [
  { s: "BONK", m: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" },
  { s: "WIF", m: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm" },
  { s: "POPCAT", m: "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr" },
  { s: "MEW", m: "MEW1gQWJ3nEXg2qgERiKu7FAFj79PHvQVREQUzScPP5" },
  { s: "FARTCOIN", m: "9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump" },
];

// ---------- state ----------
const state = {
  wallet: null, // { publicKey, signTransaction, signAllTransactions }
  pool: null,
  coin: null,
  insureValue: 100,
  poolMode: "deposit",
};
const $ = (s, el = document) => el.querySelector(s);
const app = $("#app");

// ---------- formatting ----------
const usd = (n, d = 2) => "$" + Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });
const usd0 = (n) => usd(n, 0);
const pct = (bps) => (bps % 100 ? (bps / 100).toFixed(2).replace(/0+$/, "") : String(bps / 100)) + "%";
function price(p) {
  if (p == null) return "—";
  if (p >= 1) return "$" + p.toLocaleString("en-US", { maximumFractionDigits: 4 });
  if (p >= 0.0001) return "$" + p.toPrecision(4);
  const s = p.toFixed(20).split(".")[1];
  const zeros = s.match(/^0*/)[0].length;
  const sub = String(zeros).split("").map((d) => "₀₁₂₃₄₅₆₇₈₉"[d]).join("");
  return `$0.0${sub}${s.slice(zeros, zeros + 4)}`;
}
const tokens = (n) => (n >= 1e9 ? (n / 1e9).toFixed(2) + "B" : n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : n.toFixed(2));
function dur(sec) {
  sec = Math.max(0, Math.round(sec));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return h ? `${d}d ${h}h` : `${d} day${d > 1 ? "s" : ""}`;
  if (h) return m ? `${h}h ${m}m` : `${h} hour${h > 1 ? "s" : ""}`;
  if (m) return `${m} min`;
  return `${sec}s`;
}
const TIER_NAMES = ["Established", "Solid", "Young", "Fresh"];
const TIER_RULES = ["30+ days old, $250k+ daily volume", "7+ days old, $50k+ daily volume", "under 7 days old or under $50k daily volume", "under 7 days old and under $50k daily volume"];
const tierName = (t) => TIER_NAMES[t] ?? "?";
const oneIn = (bps) => { const per100 = bps / 100; return `${per100 % 1 ? per100.toFixed(1) : per100} in 100`; };
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// ---------- toast ----------
let toastTimer;
function toast(html, kind = "", ms = 5000) {
  const t = $("#toast");
  t.className = `toast ${kind}`;
  t.innerHTML = html;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => t.classList.add("hidden"), ms);
}
function errMsg(e) {
  const m = e?.error?.errorMessage || e?.errorMessage || e?.message || String(e);
  if (/User rejected|rejected the request/i.test(m)) return "You cancelled in your wallet.";
  if (/insufficient lamports|0x1\b|Attempt to debit/i.test(m)) return "Not enough devnet SOL for fees. Grab some at faucet.solana.com.";
  return m.replace(/^AnchorError.*?Error Message: /, "");
}

// ---------- API ----------
async function api(path, body) {
  const res = await fetch(`/api/${path}`, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {});
  const data = await res.json().catch(() => ({ error: `API error ${res.status}` }));
  if (!res.ok || data.error) throw new Error(data.error || `API error ${res.status}`);
  return data;
}
async function loadPool() {
  try {
    state.pool = await api("pool");
  } catch {
    state.pool = decodePool(await readProgram(connection).account.pool.fetch(poolPda()));
  }
  return state.pool;
}

// ---------- wallet ----------
function provider() {
  return window.phantom?.solana || window.solflare || window.backpack || window.solana || null;
}
async function connect() {
  const p = provider();
  if (!p) {
    toast(`No Solana wallet found. Install <a href="https://phantom.app" target="_blank">Phantom</a>, switch it to <b>Devnet</b>, then reload.`, "err", 9000);
    return;
  }
  try {
    const r = await p.connect();
    const pk = new PublicKey((r?.publicKey || p.publicKey).toString());
    state.wallet = {
      publicKey: pk,
      signTransaction: (tx) => p.signTransaction(tx),
      signAllTransactions: (txs) => p.signAllTransactions(txs),
    };
    p.on?.("accountChanged", () => location.reload());
    localStorage.setItem("rs-wallet", "1");
  } catch (e) {
    toast(errMsg(e), "err");
    return;
  }
  renderWallet();
  route();
}
async function disconnect() {
  await provider()?.disconnect?.();
  state.wallet = null;
  localStorage.removeItem("rs-wallet");
  renderWallet();
  route();
}
async function renderWallet() {
  const btn = $("#connect"), pill = $("#usdc-pill");
  if (!state.wallet) {
    btn.textContent = "Connect wallet";
    pill.classList.add("hidden");
    return;
  }
  const a = state.wallet.publicKey.toBase58();
  btn.textContent = a.slice(0, 4) + "…" + a.slice(-4);
  pill.textContent = `${usd(await usdcBalance())} test USDC`;
  pill.classList.remove("hidden");
}
const program = () => getProgram(connection, state.wallet);
const userUsdc = () => getAssociatedTokenAddressSync(usdcMintPda(), state.wallet.publicKey);
async function usdcBalance() {
  if (!state.wallet) return 0;
  const b = await connection.getTokenAccountBalance(userUsdc()).catch(() => null);
  return b ? Number(b.value.uiAmount || 0) : 0;
}
function needWallet() {
  if (state.wallet) return false;
  connect();
  return true;
}
async function solCheck() {
  const bal = await connection.getBalance(state.wallet.publicKey);
  if (bal < 0.003e9) throw new Error("Your wallet needs a little devnet SOL for fees. Get some free at faucet.solana.com.");
}
async function run(btn, label, fn) {
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<span class="spinner"></span> ${label}`;
  try {
    return await fn();
  } catch (e) {
    console.error(e);
    toast(errMsg(e), "err", 8000);
  } finally {
    btn.disabled = false;
    btn.innerHTML = old;
  }
}

async function faucetUsdc(btn) {
  if (needWallet()) return;
  await run(btn, "Minting…", async () => {
    await solCheck();
    const sig = await program().methods.faucetUsdc()
      .accounts({ user: state.wallet.publicKey, pool: poolPda(), usdcMint: usdcMintPda(), userUsdc: userUsdc() })
      .rpc();
    toast(`+1,000 test USDC · <a href="${explorer(sig)}" target="_blank">view tx</a>`, "ok");
    renderWallet();
    route();
  });
}

// ---------- router ----------
const pages = { insure: renderInsure, pool: renderPool, covers: renderCovers, how: renderHow };
let ticker;
function route() {
  const tab = (location.hash.slice(1) || "insure").split("/")[0];
  const page = pages[tab] ? tab : "insure";
  document.querySelectorAll("#tabs a").forEach((a) => a.classList.toggle("active", a.dataset.tab === page));
  clearInterval(ticker);
  pages[page]();
  window.scrollTo({ top: 0 });
}

// ======================================================================
// INSURE
// ======================================================================
function renderInsure() {
  app.innerHTML = `
    <div class="page-head">
      <p class="eyebrow">Rug cover · 7 days</p>
      <h1>Hold the memecoin.<br/>Insure the rug.</h1>
      <p class="lede">Pay a premium set by how often coins like yours really rug (from about 3%). If the coin crashes 80% and stays there for 6 hours, the pool pays you 80% of what you insured, automatically. No claim form.</p>
    </div>
    <div class="grid-2">
      <div>
        <div class="card">
          <form class="search" id="search">
            <input id="mint" placeholder="Paste a Solana token address" autocomplete="off" spellcheck="false" />
            <button class="btn btn-lime" type="submit">Check coin</button>
          </form>
          <div class="quick"><span>Try:</span>${QUICK.map((q) => `<button class="chip" data-m="${q.m}">${q.s}</button>`).join("")}</div>
        </div>
        <div id="coin-area"></div>
      </div>
      <div id="buy-area">${sideExplain()}</div>
    </div>`;
  $("#search").onsubmit = (e) => { e.preventDefault(); lookup($("#mint").value.trim()); };
  app.querySelectorAll(".chip").forEach((c) => (c.onclick = () => { $("#mint").value = c.dataset.m; lookup(c.dataset.m); }));
  if (state.coin) { $("#mint").value = state.coin.mint; drawCoin(); }
}

function sideExplain() {
  return `<div class="card side-explain">
    <h3>How cover works</h3>
    <ol>
      <li><b>Check the coin.</b> We pull its pools, holders and authorities from CoinGecko. Obvious rugs can't be covered.</li>
      <li><b>Pick an amount.</b> Up to what you hold, max $1,000. The pool locks your full payout right away.</li>
      <li><b>Wait 1 hour.</b> Then you're covered for 7 days.</li>
      <li><b>If it rugs</b> (down 80%+ for 6 straight hours), 80% of your insured value lands in your wallet.</li>
    </ol>
  </div>`;
}

async function lookup(mint) {
  if (!mint) return;
  try { new PublicKey(mint); } catch { toast("That isn't a valid Solana address.", "err"); return; }
  $("#coin-area").innerHTML = `<div class="card"><div class="skeleton"></div></div>`;
  try {
    const owner = state.wallet?.publicKey.toBase58() || "";
    const [coin] = await Promise.all([api(`coin?mint=${mint}&owner=${owner}`), loadPool()]);
    if (!coin.found) {
      $("#coin-area").innerHTML = `<div class="card empty"><h3>CoinGecko has no Solana pools for this token</h3><p>Check the address, or try one of the quick picks.</p></div>`;
      state.coin = null;
      $("#buy-area").innerHTML = sideExplain();
      return;
    }
    state.coin = coin;
    state.pool = coin.pool || state.pool;
    drawCoin();
  } catch (e) {
    if (state.coin?.mint === mint) { drawCoin(); toast("Couldn't refresh the coin just now. Showing the last check.", "err"); return; }
    $("#coin-area").innerHTML = `<div class="card empty"><h3>Couldn't check that coin</h3><p>${esc(errMsg(e))}</p></div>`;
  }
}

function drawCoin() {
  const c = state.coin;
  const ch = c.change24h;
  const img = c.image ? `<img class="coin-img" src="${esc(c.image)}" alt="" />` : `<div class="coin-img">${esc((c.symbol || "?")[0])}</div>`;
  const p = state.pool;
  const rate = p?.rugRateBps?.[c.tier];
  const tierLine = rate != null
    ? `${tierName(c.tier)} tier · ${oneIn(rate)} coins like this rug within a week → ${pct(p.tierPremiumBps[c.tier])} premium`
    : "";
  const verdict = !c.eligible
    ? `<div class="verdict no">✕ Can't be covered: it fails ${c.checks.filter((x) => !x.pass).length} safety check(s)</div>`
    : `<div class="verdict ${c.tier >= 2 ? "warn" : "ok"}">${c.tier >= 2 ? "●" : "✓"} ${esc(tierLine)}</div>`;
  $("#coin-area").innerHTML = `
    <div class="card">
      <div class="coin-head">
        ${img}
        <div><div class="name">${esc(c.name)}</div><div class="sub">${esc(c.symbol)} · ${c.poolCount} pools</div></div>
        <div class="coin-price"><div class="p">${price(c.price)}</div>
          <div class="c ${ch >= 0 ? "lime" : "red"}">${ch == null ? "" : (ch >= 0 ? "+" : "") + ch.toFixed(1) + "% 24h"}</div></div>
      </div>
      <ul class="checks">
        ${c.checks.map((x) => `<li><span class="tick ${x.pass ? "ok" : "no"}">${x.pass ? "✓" : "✕"}</span>${esc(x.label)}<span class="v">${esc(x.value)}</span></li>`).join("")}
      </ul>
      ${verdict}
    </div>`;
  drawBuy();
}

function insureMax() {
  const c = state.coin, p = state.pool;
  const uncovered = (c.freeTokens || 0) * (c.startPrice || c.price || 0);
  const walletRoom = p.cfg.maxCoverUsdc - (c.holder?.insuredValue || 0);
  return Math.floor(Math.min(uncovered, walletRoom, c.coinRoom ?? Infinity));
}

function drawBuy() {
  const c = state.coin, p = state.pool;
  const area = $("#buy-area");
  if (!c.eligible) { area.innerHTML = sideExplain(); return; }
  if (c.isDev) {
    area.innerHTML = `<div class="card empty"><h3>This is the coin's developer wallet</h3><p>The dev of a coin can't insure it. Otherwise they could buy cover and rug it themselves.</p></div>`;
    return;
  }

  if (!state.wallet) {
    area.innerHTML = `<div class="card empty"><h3>Connect a wallet to insure ${esc(c.symbol)}</h3><p>Phantom or Solflare on Devnet.</p><button class="btn btn-lime" id="cw">Connect wallet</button></div>`;
    $("#cw").onclick = connect;
    return;
  }

  const holdRow = `
    <div class="holding">
      <div><div class="muted" style="font-size:12px">You hold</div>
        <b class="mono">${tokens(c.held)} ${esc(c.symbol)}</b> <span class="muted">≈ ${usd(c.heldValue)}</span>
        ${c.holder?.insuredValue ? `<div class="muted" style="font-size:12px">${usd(c.holder.insuredValue)} already covered · ${tokens(c.freeTokens)} uncovered</div>` : ""}</div>
      <button class="btn btn-ghost btn-sm" id="get-mirror">Get test ${esc(c.symbol)}</button>
    </div>`;

  const max = insureMax();
  if (max < 10) {
    area.innerHTML = `<div class="card">${holdRow}
      <p class="muted" style="margin:0;font-size:14px">${c.heldValue < 10
        ? `You need some ${esc(c.symbol)} in your wallet to insure it. On devnet we mint a test copy of the real coin, priced live from CoinGecko.`
        : (c.holder?.insuredValue || 0) >= p.cfg.maxCoverUsdc - 10
          ? `You've hit the ${usd0(p.cfg.maxCoverUsdc)} cover limit for ${esc(c.symbol)} on this wallet.`
          : (c.freeTokens * (c.startPrice || c.price)) < 10
            ? `All the ${esc(c.symbol)} you hold is already covered. Buy more to insure more.`
            : "This coin has hit its cover cap in the pool right now."}</p></div>`;
    bindMirror();
    return;
  }
  state.insureValue = Math.min(Math.max(10, state.insureValue), max);

  area.innerHTML = `
    <div class="card">
      ${holdRow}
      <div class="amount-row"><span class="muted">Insure</span><span class="amount-big" id="amt">${usd0(state.insureValue)}</span></div>
      <input type="range" id="slider" min="10" max="${max}" step="1" value="${state.insureValue}" />
      <div class="range-ends"><span>$10</span><span>${usd0(max)} max</span></div>
      <div class="summary" id="summary"></div>
      <button class="btn btn-lime btn-big" id="buy">Buy cover</button>
      <p class="muted" style="font-size:12px;margin:10px 0 0;text-align:center">Keep the coin in this wallet: if you sell before a rug, you're paid only for what you still hold. Premium is never refunded.</p>
    </div>`;
  const slider = $("#slider");
  const update = () => {
    state.insureValue = Number(slider.value);
    slider.style.setProperty("--fill", ((slider.value - 10) / Math.max(1, max - 10)) * 100 + "%");
    $("#amt").textContent = usd0(state.insureValue);
    drawSummary();
  };
  slider.oninput = update;
  update();
  bindMirror();
  $("#buy").onclick = (e) => buyCover(e.currentTarget);
}

function drawSummary() {
  const c = state.coin, p = state.pool;
  const q = previewPremium(p, c.coinLocked || 0, state.insureValue, c.tier, c.holder?.insuredValue || 0);
  const el = $("#summary");
  if (!q || q.error) { el.innerHTML = `<div class="verdict no">${esc(q?.error || "Can't price this")}</div>`; $("#buy").disabled = true; return; }
  $("#buy").disabled = false;
  const sp = c.startPrice || c.price;
  const line = sp * (1 - p.cfg.triggerDropBps / 10_000);
  el.innerHTML = `
    <div class="payout-box">
      <div><div class="k">You pay</div><div class="n">${usd(q.premium)}</div><div class="k">${pct(q.premiumBps)} · ${tierName(c.tier)} tier</div></div>
      <div class="pay"><div class="k">If it rugs, you get</div><div class="n">${usd(q.payout)}</div><div class="k">${pct(p.cfg.payoutBps)} of insured</div></div>
    </div>
    <div class="row"><span class="muted">Start price${sp < c.price * 0.999 ? " (6h average, lower than now)" : ""}</span><b>${price(sp)}</b></div>
    <div class="row"><span class="muted">Rug line (−${pct(p.cfg.triggerDropBps)})</span><b>${price(line)}</b></div>
    <div class="row"><span class="muted">Must stay below for</span><b>${dur(p.cfg.sustainSecs)}</b></div>
    <div class="row"><span class="muted">Cover starts / lasts</span><b>in ${dur(p.cfg.waitSecs)} / ${dur(p.cfg.coverSecs)}</b></div>`;
}

function bindMirror() {
  const b = $("#get-mirror");
  if (!b) return;
  b.onclick = () => run(b, "Minting…", async () => {
    await solCheck();
    const c = state.coin;
    const mint = new PublicKey(c.mint);
    const prog = program();
    const tx = new Transaction();
    if (!c.mirrorExists) {
      tx.add(await prog.methods.createMirror(mint).accounts({ payer: state.wallet.publicKey, pool: poolPda(), mirrorMint: mirrorPda(c.mint) }).instruction());
    }
    const n = Math.ceil(1500 / c.price);
    tx.add(await prog.methods.faucetMirror(mint, new BN(n).mul(new BN(1e6))).accounts({
      user: state.wallet.publicKey, pool: poolPda(), mirrorMint: mirrorPda(c.mint),
      userMirror: getAssociatedTokenAddressSync(mirrorPda(c.mint), state.wallet.publicKey),
    }).instruction());
    const sig = await prog.provider.sendAndConfirm(tx);
    toast(`+${tokens(n)} test ${esc(c.symbol)} (≈ $1,500) · <a href="${explorer(sig)}" target="_blank">view tx</a>`, "ok");
    await lookup(c.mint);
  });
}

async function buyCover(btn) {
  const c = state.coin;
  await run(btn, "Getting CoinGecko quote…", async () => {
    await solCheck();
    if ((await usdcBalance()) < 1) throw new Error("You need test USDC for the premium. Hit “Get 1,000 test USDC” at the top.");
    const q = await api("quote", { mint: c.mint, owner: state.wallet.publicKey.toBase58(), insuredValue: state.insureValue });
    btn.innerHTML = `<span class="spinner"></span> Confirm in wallet…`;
    const tx = Transaction.from(Buffer.from(q.tx, "base64"));
    const signed = await state.wallet.signTransaction(tx);
    btn.innerHTML = `<span class="spinner"></span> Sending…`;
    const sig = await connection.sendRawTransaction(signed.serialize());
    await connection.confirmTransaction(sig, "confirmed");
    toast(`Covered! ${usd(q.insuredValue)} of ${esc(c.symbol)} for ${usd(q.premium)}. <a href="#covers">See My Covers</a> · <a href="${explorer(sig)}" target="_blank">tx</a>`, "ok", 10000);
    renderWallet();
    await lookup(c.mint);
  });
}

// ======================================================================
// POOL
// ======================================================================
async function renderPool() {
  app.innerHTML = `
    <div class="page-head">
      <p class="eyebrow">Protection pool</p>
      <h1>Back the pool.<br/>Earn the premiums.</h1>
      <p class="lede">Your USDC backs rug cover. Every cover that ends without a rug pays you. When a covered coin rugs, the reserve takes the hit first, then backers share the rest.</p>
    </div>
    <div id="pool-stats"><div class="skeleton"></div></div>
    <div class="grid-2" style="margin-top:20px">
      <div class="card" id="pool-form"></div>
      <div class="card" id="pool-me"></div>
    </div>`;
  await drawPool();
}

async function drawPool() {
  const p = await loadPool();
  const ramp = Math.floor((p.cfg.utilPremiumBps * Math.min(p.utilization * 10_000, p.cfg.maxUtilBps)) / p.cfg.maxUtilBps);
  const premLo = Math.min(...p.tierPremiumBps) + ramp, premHi = Math.max(...p.tierPremiumBps) + ramp;
  const full = p.utilization * 10_000 >= p.cfg.maxUtilBps;
  $("#pool-stats").innerHTML = `
    <div class="grid-4">
      <div class="stat"><div class="k">In the pool</div><div class="n">${usd0(p.capacity)}</div><div class="s">backers + reserve</div></div>
      <div class="stat"><div class="k">Locked for covers</div><div class="n">${usd0(p.locked)}</div><div class="s">${p.activeCovers} live covers</div></div>
      <div class="stat"><div class="k">Premiums earned</div><div class="n">${usd0(p.totalPremiums)}</div><div class="s">${pct(10_000 - p.cfg.feeBps)} goes to backers</div></div>
      <div class="stat"><div class="k">Rugs paid out</div><div class="n">${usd0(p.totalPaid)}</div><div class="s">${p.rugsPaid} payouts · reserve ${usd(p.reserve)}</div></div>
    </div>
    <div class="card" style="margin-top:14px">
      <div class="card-title"><h3>Pool usage</h3><span class="mono ${full ? "red" : "lime"}">${full ? "FULL" : (p.utilization * 100).toFixed(1) + "% used"}</span></div>
      <div class="util-bar"><div class="util-fill" style="width:${Math.min(100, p.utilization * 100)}%"></div><div class="util-mark" style="left:${p.cfg.maxUtilBps / 100}%"></div></div>
      <div class="util-legend"><span>0%</span><span>premiums now ${pct(premLo)}–${pct(premHi)} by tier</span><span class="red">full at ${pct(p.cfg.maxUtilBps)}</span></div>
    </div>`;

  const form = $("#pool-form");
  if (!state.wallet) {
    form.innerHTML = `<div class="empty"><h3>Connect to back the pool</h3><p>Deposit test USDC and watch premiums come in.</p><button class="btn btn-lime" id="cw">Connect wallet</button></div>`;
    $("#cw").onclick = connect;
    $("#pool-me").innerHTML = poolExplain();
    return;
  }
  const prog = program();
  const [pos, bal] = await Promise.all([prog.account.position.fetchNullable(positionPda(state.wallet.publicKey)), usdcBalance()]);
  const shares = pos ? Number(pos.shares.toString()) : 0;
  const value = p.totalShares ? (shares / p.totalShares) * p.backerAssets : 0;
  const exitValue = p.totalShares ? (shares / p.totalShares) * p.exitAssets : 0;
  const unlockAt = pos ? Number(pos.lastDepositTs.toString()) + p.cfg.backerLockSecs : 0;
  const lockedFor = Math.max(0, unlockAt - Date.now() / 1000);
  const withdrawable = lockedFor > 0 ? 0 : Math.min(exitValue, p.free);
  const dep = pos ? Number(pos.deposited.toString()) / 1e6 : 0;
  const wd = pos ? Number(pos.withdrawn.toString()) / 1e6 : 0;
  const pnl = Math.abs(value + wd - dep) < 0.005 ? 0 : value + wd - dep;

  const mode = state.poolMode;
  form.innerHTML = `
    <div class="tabset"><button data-m="deposit" class="${mode === "deposit" ? "on" : ""}">Deposit</button><button data-m="withdraw" class="${mode === "withdraw" ? "on" : ""}">Withdraw</button></div>
    <div class="field"><input id="pool-amt" type="number" min="0" step="0.01" placeholder="0.00" /><span class="unit">USDC</span><button class="btn btn-ghost btn-sm" id="max">Max</button></div>
    <div class="muted" style="font-size:13px;margin-bottom:14px">${mode === "deposit" ? `Wallet: ${usd(bal)} test USDC` : lockedFor > 0 ? `Locked for ${dur(lockedFor)} after your last deposit` : `Withdrawable now: ${usd(withdrawable)}${withdrawable < value - 0.01 ? (exitValue < value - 0.01 ? " (a rug is being confirmed)" : " (rest is locked behind live covers)") : ""}`}</div>
    <button class="btn btn-lime btn-big" id="pool-go">${mode === "deposit" ? "Deposit to pool" : "Withdraw"}</button>`;
  form.querySelectorAll(".tabset button").forEach((b) => (b.onclick = () => { state.poolMode = b.dataset.m; drawPool(); }));
  $("#max").onclick = () => ($("#pool-amt").value = (mode === "deposit" ? bal : withdrawable).toFixed(2));
  $("#pool-go").onclick = (e) => {
    const amt = Number($("#pool-amt").value);
    if (!(amt > 0)) return toast("Enter an amount.", "err");
    run(e.currentTarget, mode === "deposit" ? "Depositing…" : "Withdrawing…", async () => {
      await solCheck();
      let sig;
      if (mode === "deposit") {
        if (amt > bal + 1e-6) throw new Error("That's more test USDC than your wallet has.");
        sig = await prog.methods.deposit(fromUsdc(amt)).accounts({
          user: state.wallet.publicKey, pool: poolPda(), position: positionPda(state.wallet.publicKey), userUsdc: userUsdc(), vault: vaultPda(),
        }).rpc();
      } else {
        if (amt > withdrawable + 1e-6) throw new Error(`You can withdraw up to ${usd(withdrawable)} right now.`);
        const sh = amt >= withdrawable - 0.005 && withdrawable >= exitValue - 0.005
          ? new BN(shares.toString())
          : new BN(Math.floor((amt / p.exitAssets) * p.totalShares).toString());
        sig = await prog.methods.withdraw(sh).accounts({
          user: state.wallet.publicKey, pool: poolPda(), position: positionPda(state.wallet.publicKey), userUsdc: userUsdc(), vault: vaultPda(),
        }).rpc();
      }
      toast(`${mode === "deposit" ? "Deposited" : "Withdrew"} ${usd(amt)} · <a href="${explorer(sig)}" target="_blank">view tx</a>`, "ok");
      renderWallet();
      drawPool();
    });
  };

  $("#pool-me").innerHTML = `
    <h3 style="margin-bottom:12px">Your position</h3>
    <div class="amount-big">${usd(value)}</div>
    <div class="muted" style="font-size:13px;margin-bottom:12px">${(p.totalShares ? (shares / p.totalShares) * 100 : 0).toFixed(2)}% of the backer pool</div>
    <div class="kv"><span class="muted">Deposited</span><b>${usd(dep)}</b></div>
    <div class="kv"><span class="muted">Withdrawn</span><b>${usd(wd)}</b></div>
    <div class="kv"><span class="muted">Profit / loss</span><b class="${pnl >= 0 ? "lime" : "red"}">${pnl >= 0 ? "+" : ""}${usd(pnl)}</b></div>
    <div class="kv"><span class="muted">Withdrawable now</span><b>${usd(withdrawable)}</b></div>
    ${lockedFor > 0 ? `<div class="kv"><span class="muted">Unlocks in</span><b>${dur(lockedFor)}</b></div>` : ""}`;
}

function poolExplain() {
  return `<h3>Where the money goes</h3>
  <div class="flow">
    <div><b>90%</b>of each premium to backers</div>
    <div><b>5%</b>to the reserve fund (takes losses first)</div>
    <div><b>5%</b>Rug Shield fee</div>
  </div>
  <p class="muted" style="font-size:14px;margin:14px 0 0">Every cover is fully backed: its whole payout is locked the moment it's sold, so traders always get paid. Deposits stay in for at least 7 days, the same as one cover, so nobody can grab premiums and leave before the risk ends.</p>`;
}

// ======================================================================
// MY COVERS
// ======================================================================
async function renderCovers() {
  app.innerHTML = `
    <div class="page-head"><p class="eyebrow">My covers</p><h1>Your protection</h1>
    <p class="lede">Live prices from CoinGecko. The keeper checks every 15 minutes and pays automatically when a rug is confirmed.</p></div>
    <div id="cover-list"><div class="skeleton"></div></div>`;
  if (!state.wallet) {
    $("#cover-list").innerHTML = `<div class="card empty"><h3>Connect your wallet to see your covers</h3><button class="btn btn-lime" id="cw">Connect wallet</button></div>`;
    $("#cw").onclick = connect;
    return;
  }
  await drawCovers();
  ticker = setInterval(drawCovers, 30_000);
}

const metaCache = {};
async function coinMeta(mint) {
  if (!metaCache[mint]) metaCache[mint] = api(`coin?mint=${mint}`).catch(() => ({ symbol: mint.slice(0, 4) }));
  return metaCache[mint];
}

async function drawCovers() {
  const p = await loadPool();
  const all = await fetchAllCovers(readProgram(connection), p.coverCount);
  const mine = all.filter((c) => c.owner === state.wallet.publicKey.toBase58()).sort((a, b) => b.id - a.id);
  const list = $("#cover-list");
  if (!list) return;
  if (!mine.length) {
    list.innerHTML = `<div class="card empty"><h3>No covers yet</h3><p>Insure a memecoin you hold and it shows up here.</p><a class="btn btn-lime" href="#insure" style="text-decoration:none;display:inline-block">Insure a coin</a></div>`;
    return;
  }
  const mints = [...new Set(mine.filter((c) => c.status === "active").map((c) => c.mainnetMint))];
  const [prices, metas] = await Promise.all([
    mints.length ? api(`prices?mints=${mints.join(",")}`).catch(() => ({})) : {},
    Promise.all(mine.map((c) => coinMeta(c.mainnetMint))),
  ]);
  const now = Date.now() / 1000;
  const paidTotal = mine.filter((c) => c.status === "paid").reduce((s, c) => s + c.paid, 0);

  list.innerHTML = (paidTotal ? `<div class="verdict ok" style="margin-bottom:14px">✓ Rug Shield has paid you ${usd(paidTotal)} so far</div>` : "") + mine.map((c, i) => {
    const m = metas[i];
    const live = prices[c.mainnetMint] ?? c.lastPrice;
    let status = c.status, note = "";
    if (c.status === "active") {
      if (now < c.startTs) { status = "waiting"; note = `starts in ${dur(c.startTs - now)}`; }
      else if (c.belowSince) { status = "confirming"; note = `rug confirming ${dur(now - c.belowSince)} / ${dur(c.sustainSecs)}`; }
      else if (now > c.endTs) { note = "ended, closing out"; }
      else note = `${dur(c.endTs - now)} left`;
    } else if (c.status === "paid") note = c.paid < c.payout - 0.01 ? `paid ${usd(c.paid)} (sold some before the rug)` : `paid ${usd(c.paid)}`;
    else note = "ended with no rug";
    const drop = c.triggerDropBps / 10_000;
    const change = c.startPrice ? live / c.startPrice - 1 : 0;
    const toward = Math.min(1, Math.max(0, -change / drop));
    const label = status === "confirming" ? "Rug confirming" : status;
    return `
      <div class="cover ${c.status}">
        <div>
          <div style="display:flex;gap:10px;align-items:center">
            ${m.image ? `<img class="coin-img" style="width:34px;height:34px" src="${esc(m.image)}" alt="" />` : ""}
            <div><div style="font-family:var(--display);font-weight:700;font-size:18px">${esc(m.symbol || "?")}</div>
            <div class="muted mono" style="font-size:12px">cover #${c.id}</div></div>
          </div>
          <div style="margin-top:8px"><span class="status ${status}">${esc(label)}</span></div>
        </div>
        <div><div class="k">Insured</div><div class="n">${usd(c.insuredValue)}</div><div class="k" style="margin-top:6px">Premium paid</div><div class="n">${usd(c.premium)}</div></div>
        <div><div class="k">Payout if rug</div><div class="n lime">${usd(c.payout)}</div><div class="k" style="margin-top:6px">Status</div><div class="n" style="font-size:13px">${esc(note)}</div></div>
        <div>
          <div class="k">Price vs start (${price(c.startPrice)})</div>
          <div class="n ${change < 0 ? "red" : "lime"}">${price(live)} <span style="font-size:13px">${(change >= 0 ? "+" : "") + (change * 100).toFixed(1)}%</span></div>
          ${c.status === "active" ? `<div class="dropbar"><div class="fill" style="width:${toward * 100}%;background:${toward >= 1 ? "var(--red)" : "var(--amber)"}"></div><div class="line"></div></div>
          <div class="dropmeta"><span>start</span><span>rug line −${pct(c.triggerDropBps)}</span></div>` : ""}
        </div>
      </div>`;
  }).join("");
}

// ======================================================================
// HOW IT WORKS
// ======================================================================
async function renderHow() {
  const p = state.pool || (await loadPool().catch(() => null));
  const rates = p?.rugRateBps || [300, 600, 1200, 2000];
  const prems = p?.tierPremiumBps || [312, 624, 1248, 2080];
  const provisional = !p?.ratesTs || !(p.rateSamples || []).some((n) => n > 0);
  const cfg = p?.cfg || { minPremiumBps: 200, maxPremiumBps: 3000, marginBps: 13000, utilPremiumBps: 300, maxUtilBps: 9000, payoutBps: 8000, feeBps: 1000, reserveShareBps: 5000, coinCapBps: 1000, triggerDropBps: 8000, maxCoverUsdc: 1000, coverSecs: 604800, waitSecs: 3600, sustainSecs: 21600, backerLockSecs: 604800 };
  app.innerHTML = `
    <div class="page-head"><p class="eyebrow">How it works</p><h1>Insurance that settles itself.</h1>
    <p class="lede">No claims, no adjusters, no votes. A coin either crashed or it didn't, and CoinGecko's onchain prices say which.</p></div>

    <div class="cycle">
      <div class="step"><h3>Backers fund the pool</h3><p>They deposit USDC to earn premiums.</p></div>
      <div class="step"><h3>Traders buy cover</h3><p>A premium set by how often coins like theirs actually rug, for ${dur(cfg.coverSecs)}.</p></div>
      <div class="step"><h3>The keeper watches</h3><p>Every 15 min it checks the coin's price across its top pools on CoinGecko.</p></div>
      <div class="step"><h3>The cover settles</h3><p>Automatically, onchain, one of two ways.</p></div>
    </div>
    <div class="outcomes">
      <div class="outcome rug"><h3 class="red">It rugs</h3><p>Price stays ${pct(cfg.triggerDropBps)}+ below the start for ${dur(cfg.sustainSecs)} straight. The pool sends the trader ${pct(cfg.payoutBps)} of the insured value. Reserve pays first, then backers.</p></div>
      <div class="outcome safe"><h3 class="lime">It doesn't</h3><p>Cover expires after ${dur(cfg.coverSecs)}. The premium stays with backers (Rug Shield keeps ${pct(cfg.feeBps)}). The trader can renew.</p></div>
    </div>

    <div class="section grid-2">
      <div class="card">
        <h2 style="margin-bottom:12px">The numbers</h2>
        <table class="nums">
          <tr><td>Premium</td><td>by tier (below), +up to ${pct(cfg.utilPremiumBps)} as pool fills</td></tr>
          <tr><td>Cover length</td><td>${dur(cfg.coverSecs)}</td></tr>
          <tr><td>Waiting period</td><td>${dur(cfg.waitSecs)}</td></tr>
          <tr><td>Rug trigger</td><td>−${pct(cfg.triggerDropBps)} for ${dur(cfg.sustainSecs)}</td></tr>
          <tr><td>Payout</td><td>${pct(cfg.payoutBps)} of insured value</td></tr>
          <tr><td>Max per cover</td><td>${usd0(cfg.maxCoverUsdc)} and only what you hold</td></tr>
          <tr><td>Max per coin</td><td>${pct(cfg.coinCapBps)} of the pool</td></tr>
          <tr><td>Pool full at</td><td>${pct(cfg.maxUtilBps)} locked</td></tr>
          <tr><td>Fee (half to reserve)</td><td>${pct(cfg.feeBps)} of premium</td></tr>
          <tr><td>Backer lockup after deposit</td><td>${dur(cfg.backerLockSecs ?? 604800)}</td></tr>
        </table>
      </div>
      <div class="card">
        <h2 style="margin-bottom:12px">Why it's hard to game</h2>
        <table class="nums">
          <tr><td><b>Sustained, not a wick.</b> A quick dip that bounces back resets the clock.</td><td></td></tr>
          <tr><td><b>Weighted across pools.</b> The price comes from the coin's top 5 pools by liquidity, so draining one small pool won't trigger a payout.</td><td></td></tr>
          <tr><td><b>Waiting period.</b> You can't buy cover on a coin that's already crashing.</td><td></td></tr>
          <tr><td><b>Coin checks.</b> At least 24h old, $25k+ liquidity, top 10 wallets ≤ 50%, no mint or freeze authority, not a honeypot.</td><td></td></tr>
          <tr><td><b>Only what you hold, once.</b> Cover is capped to uncovered tokens in your wallet, and $1,000 per wallet per coin, checked onchain.</td><td></td></tr>
          <tr><td><b>Still holding at payout.</b> Sold before the rug? You're paid only for what's still in your wallet.</td><td></td></tr>
          <tr><td><b>Pump-proof start price.</b> Cover starts from the lower of the live price and the 6h average. Coins up 100%+ in 6h can't be covered.</td><td></td></tr>
          <tr><td><b>No dev self-cover.</b> The coin's developer wallet (from CoinGecko) can't insure it.</td><td></td></tr>
          <tr><td><b>Liquidity pulls count.</b> If the pools are drained, the price counts as $0.</td><td></td></tr>
          <tr><td><b>Backers can't run.</b> 7-day lockup on deposits, and withdrawals already count any rug being confirmed.</td><td></td></tr>
          <tr><td><b>Fully backed.</b> Each payout is locked the moment cover is sold.</td><td></td></tr>
        </table>
      </div>
    </div>

    <div class="section">
      <h2>Premiums synced to real rug rates</h2>
      <p class="muted" style="margin:-8px 0 16px;max-width:720px">Every coin is put in a tier using CoinGecko data. Each week we measure how often coins in each tier really rugged, publish the rates onchain, and the program sets the premium with one public formula:</p>
      <div class="card" style="margin-bottom:14px;text-align:center"><span class="mono" style="font-size:clamp(14px,2.4vw,20px)">premium = rug rate × ${pct(cfg.payoutBps)} payout × ${(cfg.marginBps / 10_000).toFixed(1)} safety margin</span>
        <div class="muted" style="font-size:13px;margin-top:6px">${pct(cfg.minPremiumBps)} floor · ${pct(cfg.maxPremiumBps)} cap · backers come out ahead on average whatever the rug rate is</div></div>
      <div class="card">
        <table class="nums tiers">
          <tr><td class="muted">Tier</td><td class="muted" style="text-align:left;font-family:var(--body);font-weight:400">Rug rate (7 days)</td><td class="muted">Premium</td></tr>
          ${TIER_NAMES.map((n, i) => `<tr><td><b>${n}</b><div class="muted" style="font-size:12px">${TIER_RULES[i]}</div></td><td style="text-align:left">${oneIn(rates[i])}${p?.rateSamples?.[i] ? ` <span class="muted" style="font-weight:400">· ${p.rateSamples[i]} coins measured</span>` : ""}</td><td class="lime">${pct(prems[i])}</td></tr>`).join("")}
        </table>
        <p class="muted" style="font-size:12px;margin:12px 0 0">${provisional ? "Provisional rates: set conservatively high until the first CoinGecko backtest runs." : `Last measured ${new Date(p.ratesTs * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })} from CoinGecko onchain OHLCV.`}</p>
      </div>
    </div>

    <div class="section" id="backtest"></div>

    <div class="section card">
      <h2 style="margin-bottom:10px">Under the hood</h2>
      <p class="muted" style="margin:0 0 6px">An Anchor program on Solana holds the pool, sells cover and pays out. A keeper reads <b style="color:var(--text)">CoinGecko onchain prices</b> and writes two things onchain: when a coin drops below its rug line, and when the drop has lasted long enough to pay. Anyone can verify both. Program: <a class="mono" href="${explorer(PROGRAM_ID.toBase58(), "address")}" target="_blank">${PROGRAM_ID.toBase58().slice(0, 8)}…</a></p>
      <p class="muted" style="margin:0;font-size:13px">This demo runs on Solana devnet with test USDC and devnet copies of real coins, priced live from CoinGecko.</p>
    </div>`;
  drawBacktest();
}

async function drawBacktest() {
  const el = $("#backtest");
  const bt = await fetch("/backtest.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!el || !bt?.tiers) return;
  el.innerHTML = `
    <h2>The latest measurement</h2>
    <p class="muted" style="margin:-8px 0 16px">${esc(bt.note || "")}</p>
    <div class="bt-grid">
      <div class="stat"><div class="k">Pools sampled</div><div class="n">${bt.pools}</div><div class="s">dead ones included</div></div>
      <div class="stat"><div class="k">Covers replayed</div><div class="n">${bt.entries}</div><div class="s">at pool ages 1–60 days</div></div>
      <div class="stat"><div class="k">Would have paid out</div><div class="n red">${bt.rugs}</div><div class="s">${bt.entries ? ((bt.rugs / bt.entries) * 100).toFixed(1) : 0}% of covers</div></div>
    </div>
    ${bt.examples?.length ? `<div class="card bt-list"><h3 style="font-family:var(--display);color:var(--text);margin-bottom:8px">Rugs a cover would have paid</h3>${bt.examples.map((x) => `<div><span>${esc(x.name)}</span><span class="red">${x.drop}</span></div>`).join("")}</div>` : ""}
    <p class="muted" style="font-size:12px;margin-top:10px">Snapshot ${esc(bt.at?.slice(0, 10) || "")}. ${esc(bt.note || "")}</p>`;
}

// ---------- boot ----------
$("#connect").onclick = () => (state.wallet ? disconnect() : connect());
$("#faucet-usdc").onclick = (e) => faucetUsdc(e.currentTarget);
const pl = $("#program-link");
pl.href = explorer(PROGRAM_ID.toBase58(), "address");
pl.textContent = PROGRAM_ID.toBase58().slice(0, 6) + "…";
window.addEventListener("hashchange", route);
route();
if (localStorage.getItem("rs-wallet") && provider()) {
  provider().connect({ onlyIfTrusted: true }).then(() => connect()).catch(() => {});
}

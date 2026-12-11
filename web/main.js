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
    toast(`No Solana wallet found. Install <a href="https://phantom.app" target="_blank">Phantom</a>, switch it to Devnet, then reload this page.`, "err", 9000);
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
    toast(`Added 1,000 test USDC. <a href="${explorer(sig)}" target="_blank">View transaction</a>`, "ok");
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
// SHARED PAPERWORK
// ======================================================================
// Hand-drawn marks for the underwriter's checklist (slightly uneven on purpose).
const TICK = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 10.8c1.6 1.2 3 2.7 4.2 4.6 2.2-4.9 5-8.7 9-11.6" fill="none" style="stroke:var(--violet)" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CROSS = `<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 4.8c3.6 3.2 7.2 6.9 11 10.6M15.6 4.4C12 8.1 8.5 11.6 4.3 15.5" fill="none" style="stroke:var(--carmine)" stroke-width="2.4" stroke-linecap="round"/></svg>`;
const fmtDate = (ts) => new Date(ts * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
const coverNo = (id) => "RS-" + String(id).padStart(6, "0");

function seenStamp(key) {
  try {
    const k = "rs-stamped";
    const seen = JSON.parse(localStorage.getItem(k) || "[]");
    if (seen.includes(key)) return true;
    localStorage.setItem(k, JSON.stringify([...seen, key].slice(-200)));
  } catch {}
  return false;
}

/** A certificate of cover. `o` = { no, img, sym, name, fields:[[k,v]], drop, status, stamp } */
function certificate(o) {
  const img = o.img ? `<img class="coin-img" src="${esc(o.img)}" alt="" />` : `<div class="coin-img">${esc((o.sym || "?")[0])}</div>`;
  return `
    <article class="cert">
      <div class="cert-band"><div class="cert-body">
        <div class="cert-head"><span class="cert-title">Certificate of rug cover</span><span class="cert-no">${esc(o.no)}</span></div>
        <div class="cert-coin">${img}<div><div class="sym">${esc(o.sym)}</div>${o.name ? `<div class="nm">${esc(o.name)}</div>` : ""}</div></div>
        <div class="fields">${o.fields.map(([k, v]) => `<div class="field-row"><div class="k">${k}</div><div class="v">${v}</div></div>`).join("")}</div>
        ${o.drop || ""}
        ${o.status || ""}
        <div class="cert-foot">
          <div><div class="sign">Rug Shield pool</div><div class="sign-cap">Underwritten onchain, settled by CoinGecko prices</div></div>
          <div class="barcode" aria-hidden="true"></div>
        </div>
        ${o.stamp || ""}
      </div></div>
    </article>`;
}

// ======================================================================
// INSURE
// ======================================================================
function renderInsure() {
  app.innerHTML = `
    <section class="hero">
      <div>
        <h1>Hold the memecoin. Insure the rug.</h1>
        <p class="lede">Pay a small premium on a Solana memecoin you hold. If it crashes 80% and stays down for 24 hours, you get 80% of what you insured back, automatically. No claim form, no one to convince.</p>
        <div class="hero-note">
          <div><b id="hero-prem">from 3.12%</b>premium for 7 days</div>
          <div><b>80%</b>of what you insured, paid on a rug</div>
          <div><b>24 hours</b>below the line before it counts</div>
        </div>
      </div>
      <div><div id="specimen">${specimen()}</div><p class="specimen-note">A specimen certificate. The WIF price on it is live.</p></div>
    </section>
    <div class="ledger-strip" id="ledger-strip">
      <div><b>–</b><span>in the pool</span></div><div><b>–</b><span>covers sold</span></div>
      <div><b>–</b><span>live right now</span></div><div><b>–</b><span>paid out on rugs</span></div>
    </div>
    <p class="sim-note">Devnet demo with test USDC. Most of this activity comes from a scripted simulation, and the rugs were simulated with the keeper's demo crash mode, not real coins rugging. <a href="https://github.com/Redoxwork/rugshield/blob/main/scripts/devnet-sim.mjs" target="_blank" rel="noopener">See the script</a>.</p>

    <div class="grid-2">
      <div>
        <div class="sheet">
          <div class="sheet-title"><h2>Apply for cover</h2></div>
          <form class="form-line" id="search">
            <label><span class="lbl">Token address (Solana)</span><input id="mint" placeholder="Paste the coin's mint address" autocomplete="off" spellcheck="false" /></label>
            <button class="btn btn-ink" type="submit">Check coin</button>
          </form>
          <div class="picks">Try ${QUICK.map((q) => `<button data-m="${q.m}">${q.s}</button>`).join("")}</div>
        </div>
        <div id="coin-area"></div>
      </div>
      <div id="buy-area">${sideExplain()}</div>
    </div>`;
  $("#search").onsubmit = (e) => { e.preventDefault(); lookup($("#mint").value.trim()); };
  app.querySelectorAll(".picks button").forEach((c) => (c.onclick = () => { $("#mint").value = c.dataset.m; lookup(c.dataset.m); }));
  const fillPool = (p) => {
    const hp = $("#hero-prem"); if (hp) hp.textContent = `from ${pct(Math.min(...p.tierPremiumBps))}`;
    const ls = $("#ledger-strip"); if (!ls) return;
    ls.innerHTML = `<div><b>${usd0(p.capacity)}</b><span>in the pool</span></div><div><b>${p.coverCount}</b><span>covers sold</span></div>
      <div><b>${p.activeCovers}</b><span>live right now</span></div><div><b class="carmine">${usd0(p.totalPaid)}</b><span>paid out on ${p.rugsPaid} rug${p.rugsPaid === 1 ? "" : "s"}</span></div>`;
    const sp = $("#specimen"); if (sp) sp.innerHTML = specimen(true);
  };
  if (state.pool) fillPool(state.pool);
  loadPool().then(fillPool).catch(() => {});
  if (state.coin) { $("#mint").value = state.coin.mint; drawCoin(); }
}

/** Hero specimen: a real-looking WIF certificate, priced from the live tape. */
function specimen(still = false) {
  const wif = state.tape?.find((r) => r.mint === QUICK[1].m);
  const start = wif?.price ?? 0.1247;
  const prem = (state.pool?.tierPremiumBps?.[0] ?? 312) / 10_000;
  const now = Date.now() / 1000;
  return certificate({
    no: "Specimen", sym: "WIF", name: "dogwifhat",
    fields: [["Insured", "$500.00"], ["Premium paid", usd(500 * prem)], ["Start price", price(start)], ["Rug line", price(start * 0.2)], ["Covered", `${fmtDate(now)} – ${fmtDate(now + 7 * 86400)}`], ["Pays if it rugs", "$400.00"]],
    stamp: `<div class="stamp carmine ${still ? "" : "land"}">RUGGED<small>PAID $400.00</small></div>`,
  });
}

function sideExplain() {
  return `<div class="sheet">
    <h3>What happens after you apply</h3>
    <ol class="how-list">
      <li><b>We check the coin</b> against CoinGecko: age, liquidity, holders, mint and freeze rights. Obvious rugs are refused.</li>
      <li><b>You choose an amount</b> up to what you hold, max $1,000. The pool locks your full payout straight away.</li>
      <li><b>Cover starts an hour later</b> and runs for 7 days.</li>
      <li><b>If the coin rugs</b>, 80% of what you insured lands in your wallet. You don't have to do anything. A rug means the coin falls 80% more than the memecoin market, so a market-wide crash isn't a rug. Only then do the covered coins leave your wallet: they go to the pool as salvage.</li>
    </ol>
  </div>`;
}

async function lookup(mint) {
  if (!mint) return;
  try { new PublicKey(mint); } catch { toast("That isn't a Solana token address. Check it and try again.", "err"); return; }
  $("#coin-area").innerHTML = `<div class="sheet"><div class="skeleton"></div></div>`;
  try {
    const owner = state.wallet?.publicKey.toBase58() || "";
    const [coin] = await Promise.all([api(`coin?mint=${mint}&owner=${owner}`), loadPool()]);
    if (!coin.found) {
      $("#coin-area").innerHTML = `<div class="sheet empty"><h3>CoinGecko has no Solana pools for this token</h3><p>Check the address, or try one of the coins above.</p></div>`;
      state.coin = null;
      $("#buy-area").innerHTML = sideExplain();
      return;
    }
    state.coin = coin;
    state.pool = coin.pool || state.pool;
    drawCoin();
  } catch (e) {
    if (state.coin?.mint === mint) { drawCoin(); toast("Couldn't refresh the coin just now. Showing the last check.", "err"); return; }
    $("#coin-area").innerHTML = `<div class="sheet empty"><h3>Couldn't check that coin</h3><p>${esc(errMsg(e))}</p></div>`;
  }
}

function drawCoin() {
  const c = state.coin, p = state.pool;
  const ch = c.change24h;
  const img = c.image ? `<img class="coin-img" src="${esc(c.image)}" alt="" />` : `<div class="coin-img">${esc((c.symbol || "?")[0])}</div>`;
  const rate = p?.rugRateBps?.[c.tier];
  const failed = c.checks.filter((x) => !x.pass).length;
  const verdict = !c.eligible
    ? `<p class="refused">Cover refused: ${esc(c.symbol)} fails ${failed} of the checks above.</p>`
    : `<div class="class-line"><span class="class-stamp ${c.tier >= 2 ? "risky" : ""}">${tierName(c.tier)} class</span>
       <p>${oneIn(rate)} coins in this class rugged within a week, so the premium is ${pct(p.tierPremiumBps[c.tier])}.</p></div>`;
  $("#coin-area").innerHTML = `
    <div class="sheet">
      <div class="sheet-title"><h3>Underwriter's checks</h3><span class="side">live from CoinGecko</span></div>
      <div class="coin-head">
        ${img}
        <div><div class="name">${esc(c.name)}</div><div class="sub">${esc(c.symbol)}, ${c.poolCount} pools</div></div>
        <div class="coin-price"><div class="p">${price(c.price)}</div>
          <div class="c ${ch >= 0 ? "" : "carmine"}">${ch == null ? "" : (ch >= 0 ? "+" : "") + ch.toFixed(1) + "% today"}</div></div>
      </div>
      <ul class="checks">
        ${c.checks.map((x) => `<li><span class="box">${x.pass ? TICK : CROSS}</span>${esc(x.label)}<span class="v">${esc(x.value)}</span></li>`).join("")}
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
    area.innerHTML = `<div class="sheet empty"><h3>This wallet created ${esc(c.symbol)}</h3><p>A coin's developer can't insure it, or they could buy cover and rug it themselves.</p></div>`;
    return;
  }
  if (!state.wallet) {
    area.innerHTML = `<div class="sheet empty"><h3>Connect a wallet to insure ${esc(c.symbol)}</h3><p>Phantom or Solflare, switched to Devnet.</p><button class="btn btn-ink" id="cw">Connect wallet</button></div>`;
    $("#cw").onclick = connect;
    return;
  }
  const holdRow = `
    <div class="holding">
      <div>You hold <b>${tokens(c.held)} ${esc(c.symbol)}</b>, worth ${usd(c.heldValue)}
        ${c.holder?.insuredValue ? `<small>${usd(c.holder.insuredValue)} of it is already covered</small>` : ""}</div>
      <button class="btn btn-line btn-sm" id="get-mirror">Get test ${esc(c.symbol)}</button>
    </div>`;
  const max = insureMax();
  if (max < 10) {
    const why = c.heldValue < 10
      ? `You need ${esc(c.symbol)} in this wallet to insure it. On devnet, "Get test ${esc(c.symbol)}" gives you a test copy of the real coin, priced live from CoinGecko.`
      : (c.holder?.insuredValue || 0) >= p.cfg.maxCoverUsdc - 10
        ? `This wallet already has the ${usd0(p.cfg.maxCoverUsdc)} maximum on ${esc(c.symbol)}.`
        : (c.freeTokens * (c.startPrice || c.price)) < 10
          ? `Everything you hold is already covered. Hold more ${esc(c.symbol)} to insure more.`
          : `The pool has reached its limit for ${esc(c.symbol)}. Try again when some covers end.`;
    area.innerHTML = `<div class="sheet">${holdRow}<p class="muted" style="margin:0">${why}</p></div>`;
    bindMirror();
    return;
  }
  state.insureValue = Math.min(Math.max(10, state.insureValue), max);
  area.innerHTML = `
    <div class="receipt">
      <div class="receipt-head"><h3>Your quote</h3><p>${esc(c.symbol)}, 7-day rug cover</p></div>
      ${holdRow}
      <div class="amount"><span>Insure</span><span class="big" id="amt">${usd0(state.insureValue)}</span></div>
      <input type="range" id="slider" min="10" max="${max}" step="1" value="${state.insureValue}" aria-label="Amount to insure" />
      <div class="range-ends"><span>$10</span><span>${usd0(max)}</span></div>
      <div id="summary"></div>
      <button class="btn btn-ink btn-big" id="buy">Buy cover</button>
      <p class="fine">Keep the coin in this wallet. If you sell before a rug, you're paid only for what you still hold. The premium isn't refunded. <b>Your coins never leave your wallet unless it rugs and you get paid.</b> Then they go to the pool as salvage, like an insurer keeping a written-off car. That's why your wallet asks you to approve it once.</p>
    </div>`;
  const slider = $("#slider");
  const update = () => {
    state.insureValue = Number(slider.value);
    $("#amt").textContent = usd0(state.insureValue);
    slider.style.setProperty("--fill", `${((slider.value - slider.min) / Math.max(1, slider.max - slider.min)) * 100}%`);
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
  if (!q || q.error) { el.innerHTML = `<div class="warn-line">${esc(q?.error || "This cover can't be priced right now.")}</div>`; $("#buy").disabled = true; return; }
  $("#buy").disabled = false;
  const sp = c.startPrice || c.price;
  const line = sp * (1 - p.cfg.triggerDropBps / 10_000);
  const L = (k, v, cls = "") => `<div class="lead ${cls}"><span>${k}</span><span class="dots"></span><b>${v}</b></div>`;
  el.innerHTML =
    L(`Start price${sp < c.price * 0.999 ? " (6h average)" : ""}`, price(sp)) +
    L(`Rug line, ${pct(p.cfg.triggerDropBps)} down`, price(line)) +
    L("Must stay below it for", dur(p.cfg.sustainSecs)) +
    L("Cover runs", `${dur(p.cfg.coverSecs)}, from ${dur(p.cfg.waitSecs)} after purchase`) +
    L(`Pays if it rugs`, usd(q.payout), "pays") +
    L(`You pay today (${pct(q.premiumBps)})`, usd(q.premium), "total");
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
    toast(`Added ${tokens(n)} test ${esc(c.symbol)} (about $1,500). <a href="${explorer(sig)}" target="_blank">View transaction</a>`, "ok");
    await lookup(c.mint);
  });
}

async function buyCover(btn) {
  const c = state.coin;
  await run(btn, "Getting a CoinGecko quote…", async () => {
    await solCheck();
    if ((await usdcBalance()) < 1) throw new Error("You need test USDC for the premium. Use “Get 1,000 test USDC” at the top of the page.");
    const q = await api("quote", { mint: c.mint, owner: state.wallet.publicKey.toBase58(), insuredValue: state.insureValue });
    btn.innerHTML = `<span class="spinner"></span> Confirm in your wallet…`;
    const tx = Transaction.from(Buffer.from(q.tx, "base64"));
    const signed = await state.wallet.signTransaction(tx);
    btn.innerHTML = `<span class="spinner"></span> Sending…`;
    const sig = await connection.sendRawTransaction(signed.serialize());
    await connection.confirmTransaction(sig, "confirmed");
    toast(`Cover bought: ${usd(q.insuredValue)} of ${esc(c.symbol)} for ${usd(q.premium)}. <a href="#covers">See your certificate</a>`, "ok", 10000);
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
      <h1>Back the pool. Earn the premiums, carry the risk.</h1>
      <p class="lede">Your USDC backs every cover sold. You earn only from premiums on covers that end without a rug, never from new deposits. When a covered coin rugs, the reserve pays first, then backers take the loss. You can lose money.</p>
    </div>
    <div class="grid-2">
      <div id="pool-ledger"><div class="sheet"><div class="skeleton"></div></div></div>
      <div><div class="sheet" id="pool-form"></div><div class="sheet" id="pool-me"></div></div>
    </div>`;
  await drawPool();
}

async function drawPool() {
  const p = await loadPool();
  const ramp = Math.floor((p.cfg.utilPremiumBps * Math.min(p.utilization * 10_000, p.cfg.maxUtilBps)) / p.cfg.maxUtilBps);
  const premLo = Math.min(...p.tierPremiumBps) + ramp, premHi = Math.max(...p.tierPremiumBps) + ramp;
  const full = p.utilization * 10_000 >= p.cfg.maxUtilBps;
  $("#pool-ledger").innerHTML = `
    <div class="sheet">
      <div class="sheet-title"><h2>Pool ledger</h2><span class="side">read from Solana</span></div>
      <table class="ledger">
        <tr><td>Backers' money<small>deposits plus premiums earned</small></td><td>${usd(p.backerAssets)}</td></tr>
        <tr><td>Reserve<small>half of every fee, pays rugs first</small></td><td>${usd(p.reserve)}</td></tr>
        <tr class="sum"><td>In the pool</td><td>${usd(p.capacity)}</td></tr>
        <tr><td>Locked behind live covers<small>${p.activeCovers} cover${p.activeCovers === 1 ? "" : "s"} running</small></td><td>${usd(p.locked)}</td></tr>
        <tr><td>Every live payout already in the vault?<small>checked from Solana, not promised</small></td><td class="${p.locked <= p.capacity ? "" : "carmine"}">${p.locked <= p.capacity ? "Yes" : "No"}</td></tr>
        <tr><td>Premiums collected</td><td>${usd(p.totalPremiums)}</td></tr>
        <tr><td>Paid out on rugs<small>${p.rugsPaid} claim${p.rugsPaid === 1 ? "" : "s"}</small></td><td class="carmine">${usd(p.totalPaid)}</td></tr>
      </table>
      <div style="margin-top:22px">
        <div class="sheet-title" style="margin-bottom:4px"><h3>How full the pool is</h3><span class="side typed ${full ? "carmine" : ""}">${full ? "Full" : (p.utilization * 100).toFixed(1) + "%"}</span></div>
        <div class="gauge"><div class="fill" style="width:${Math.min(100, p.utilization * 100)}%"></div><div class="cap" style="left:${p.cfg.maxUtilBps / 100}%"></div></div>
        <div class="gauge-legend"><span>Premiums now ${pct(premLo)} to ${pct(premHi)}</span><span class="carmine">stops selling at ${pct(p.cfg.maxUtilBps)}</span></div>
      </div>
    </div>`;

  const form = $("#pool-form");
  if (!state.wallet) {
    form.innerHTML = `<div class="empty"><h3>Connect to back the pool</h3><p>Deposit test USDC to back covers. You earn premiums when coins don't rug and lose money when they do.</p><button class="btn btn-ink" id="cw">Connect wallet</button></div>`;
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
    <div class="switch"><button data-m="deposit" class="${mode === "deposit" ? "on" : ""}">Deposit slip</button><button data-m="withdraw" class="${mode === "withdraw" ? "on" : ""}">Withdrawal slip</button></div>
    <div class="amount-field"><input id="pool-amt" type="number" min="0" step="0.01" placeholder="0.00" aria-label="Amount in USDC" /><span class="unit">USDC</span><button class="btn btn-line btn-sm" id="max" style="margin-bottom:8px">Max</button></div>
    <p class="muted" style="font-size:14px;margin:0 0 16px">${mode === "deposit"
      ? `Your wallet has ${usd(bal)} test USDC. Deposits stay in for 7 days.`
      : lockedFor > 0 ? `Your last deposit unlocks in ${dur(lockedFor)}.`
      : `You can take out ${usd(withdrawable)} now${withdrawable < value - 0.01 ? (exitValue < value - 0.01 ? ", less while a rug is being confirmed" : ". The rest is backing live covers") : ""}.`}</p>
    <button class="btn btn-ink btn-big" id="pool-go">${mode === "deposit" ? "Deposit" : "Withdraw"}</button>`;
  form.querySelectorAll(".switch button").forEach((b) => (b.onclick = () => { state.poolMode = b.dataset.m; drawPool(); }));
  $("#max").onclick = () => ($("#pool-amt").value = (mode === "deposit" ? bal : withdrawable).toFixed(2));
  $("#pool-go").onclick = (e) => {
    const amt = Number($("#pool-amt").value);
    if (!(amt > 0)) return toast("Enter an amount first.", "err");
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
      toast(`${mode === "deposit" ? "Deposited" : "Withdrew"} ${usd(amt)}. <a href="${explorer(sig)}" target="_blank">View transaction</a>`, "ok");
      renderWallet();
      drawPool();
    });
  };

  $("#pool-me").innerHTML = `
    <div class="sheet-title"><h3>Your statement</h3><span class="side">${(p.totalShares ? (shares / p.totalShares) * 100 : 0).toFixed(2)}% of the pool</span></div>
    <table class="ledger">
      <tr><td>Deposited</td><td>${usd(dep)}</td></tr>
      <tr><td>Withdrawn</td><td>${usd(wd)}</td></tr>
      <tr><td>Profit or loss</td><td class="${pnl < 0 ? "carmine" : ""}">${pnl > 0 ? "+" : ""}${usd(pnl)}</td></tr>
      <tr class="sum"><td>Your share is worth</td><td>${usd(value)}</td></tr>
    </table>`;
}

function poolExplain() {
  return `<h3>Where each premium goes</h3>
  <div class="split" aria-hidden="true"><span></span><span></span><span></span></div>
  <div class="split-legend"><div><b>90%</b>to backers</div><div><b>5%</b>to the reserve</div><div><b>5%</b>Rug Shield fee</div></div>
  <p class="muted" style="font-size:14.5px;margin:16px 0 0">Every cover's full payout is locked the moment it's sold, so a trader is always paid. Deposits stay in for at least 7 days, as long as one cover, so nobody can take premiums and leave before the risk is over.</p>
  <h3 style="margin-top:22px">Not a yield scheme</h3>
  <p class="muted" style="font-size:14.5px;margin:8px 0 0">There's no promised return. Backer earnings come only from premiums traders paid for cover that ended without a rug. Payouts come only from money already locked in the vault, never from the next depositor. If covered coins rug, backers lose money. Every number here is read from the program onchain.</p>`;
}

// ======================================================================
// MY COVERS
// ======================================================================
async function renderCovers() {
  app.innerHTML = `
    <div class="page-head"><h1>Your certificates</h1>
    <p class="lede">Prices are live from CoinGecko. The keeper checks every 15 minutes and pays out by itself when a rug is confirmed.</p></div>
    <div id="cover-list"><div class="skeleton"></div></div>`;
  if (!state.wallet) {
    $("#cover-list").innerHTML = `<div class="sheet empty"><h3>Connect your wallet to see your certificates</h3><button class="btn btn-ink" id="cw">Connect wallet</button></div>`;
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
    list.innerHTML = `<div class="sheet empty"><h3>No certificates yet</h3><p>Insure a memecoin you hold and its certificate appears here.</p><a class="btn btn-ink" href="#insure">Insure a coin</a></div>`;
    return;
  }
  const mints = [...new Set(mine.filter((c) => c.status === "active").map((c) => c.mainnetMint))];
  const [prices, metas] = await Promise.all([
    mints.length ? api(`prices?mints=${mints.join(",")}`).catch(() => ({})) : {},
    Promise.all(mine.map((c) => coinMeta(c.mainnetMint))),
  ]);
  const now = Date.now() / 1000;
  const paidTotal = mine.filter((c) => c.status === "paid").reduce((s, c) => s + c.paid, 0);

  list.innerHTML = (paidTotal ? `<p class="tally">Rug Shield has paid you <b>${usd(paidTotal)}</b> so far.</p>` : "") + `<div class="cert-grid">` + mine.map((c, i) => {
    const m = metas[i];
    const live = prices[c.mainnetMint] ?? c.lastPrice;
    const drop = c.triggerDropBps / 10_000;
    const change = c.startPrice ? live / c.startPrice - 1 : 0;
    const toward = Math.min(1, Math.max(0, -change / drop));
    let status = "", stamp = "", dropbar = "";
    if (c.status === "active") {
      const [cls, text] = now < c.startTs ? ["waiting", `Issued. Cover starts in ${dur(c.startTs - now)}.`]
        : c.belowSince ? ["confirming", `Below the rug line for ${dur(now - c.belowSince)} of ${dur(c.sustainSecs)}. Paying when it reaches ${dur(c.sustainSecs)}.`]
        : now > c.endTs ? ["active", "Cover period over. Closing it out."]
        : ["active", `Covered. ${dur(c.endTs - now)} left.`];
      status = `<div class="status-line ${cls}"><span class="dot"></span>${esc(text)}</div>`;
      dropbar = `<div class="dropbar ${toward > 0.75 ? "near" : ""}"><div class="fill" style="width:${toward * 100}%"></div></div>
        <div class="dropmeta"><span>now ${price(live)} (${(change >= 0 ? "+" : "") + (change * 100).toFixed(1)}%)</span><span>rug line ${price(c.startPrice * (1 - drop))}</span></div>`;
    } else if (c.status === "paid") {
      const anim = seenStamp("paid-" + c.id) ? "" : "land";
      stamp = `<div class="stamp carmine ${anim}">RUGGED<small>PAID ${usd(c.paid)}</small></div>`;
      if (c.paid < c.payout - 0.01) status = `<div class="status-line"><span class="dot"></span>Part paid: some of the coin was sold before the rug.</div>`;
    } else {
      stamp = `<div class="stamp faded">EXPIRED<small>NO CLAIM</small></div>`;
    }
    return certificate({
      no: coverNo(c.id), img: m.image, sym: m.symbol || "?", name: m.name,
      fields: [
        ["Insured", usd(c.insuredValue)], ["Premium paid", usd(c.premium)],
        ["Start price", price(c.startPrice)], ["Pays if it rugs", usd(c.payout)],
        ["Covered", `${fmtDate(c.startTs)} – ${fmtDate(c.endTs)}`], ["Class", tierName(c.tier)],
      ],
      drop: dropbar, status, stamp,
    });
  }).join("") + `</div>`;
}

// ======================================================================
// POLICY TERMS
// ======================================================================
async function renderHow() {
  const p = state.pool || (await loadPool().catch(() => null));
  const rates = p?.rugRateBps || [300, 600, 1200, 2000];
  const prems = p?.tierPremiumBps || [312, 624, 1248, 2080];
  const provisional = !p?.ratesTs || !(p.rateSamples || []).some((n) => n > 0);
  const cfg = p?.cfg || { minPremiumBps: 200, maxPremiumBps: 3000, marginBps: 13000, utilPremiumBps: 300, maxUtilBps: 9000, payoutBps: 8000, feeBps: 1000, reserveShareBps: 5000, coinCapBps: 1000, triggerDropBps: 8000, maxCoverUsdc: 1000, coverSecs: 604800, waitSecs: 3600, sustainSecs: 86400, backerLockSecs: 604800 };
  app.innerHTML = `
    <div class="page-head"><h1>Policy terms</h1>
    <p class="lede">Insurance that settles itself. A coin either crashed or it didn't, and CoinGecko's onchain prices decide which. Here is everything the program enforces.</p></div>

    <div class="outcomes">
      <div class="sheet outcome"><h2>If the coin rugs</h2><p>Its price stays ${pct(cfg.triggerDropBps)} or more below your start price for ${dur(cfg.sustainSecs)}, beyond whatever the whole memecoin market did. The pool sends you ${pct(cfg.payoutBps)} of what you insured. The reserve pays first, then backers.</p><div class="stamp carmine">RUGGED<small>PAID</small></div></div>
      <div class="sheet outcome"><h2>If it doesn't</h2><p>Cover ends after ${dur(cfg.coverSecs)}. Backers keep the premium and Rug Shield keeps ${pct(cfg.feeBps)} of it. You can buy cover again.</p><div class="stamp faded">EXPIRED<small>NO CLAIM</small></div></div>
    </div>

    <div class="section terms">
      <div class="sheet">
        <h2 style="margin-bottom:12px">The rules</h2>
        <ol class="clauses">
          <li><span><b>A rug has to last.</b> The coin must stay below the line for ${dur(cfg.sustainSecs)}. A quick dip that bounces back resets the clock.</span></li>
          <li><span><b>Price comes from many pools.</b> The keeper weights the coin's top 5 pools by liquidity, so draining one small pool can't trigger a payout. A coin whose pools are emptied counts as $0.</span></li>
          <li><span><b>Cover starts after ${dur(cfg.waitSecs)}.</b> You can't insure a coin that's already falling.</span></li>
          <li><span><b>The coin must pass the checks.</b> At least 24 hours old, $25k liquidity, top 10 wallets holding 50% or less, no mint or freeze rights, not a honeypot, not up 100% in 6 hours.</span></li>
          <li><span><b>The start price can't be pumped.</b> It's the lower of the live price and the 6-hour average.</span></li>
          <li><span><b>You insure what you hold, once.</b> From $10 up to ${usd0(cfg.maxCoverUsdc)} per wallet per coin, checked onchain. Sell before a rug and you're paid only for what's left.</span></li>
          <li><span><b>Salvage.</b> When a rug is paid, the covered coins move from your wallet to the pool, like an insurer keeping a written-off car. If a dead coin ever comes back, that value goes to backers, not to someone already paid. Until then the coins stay yours and you can sell them any time.</span></li>
          <li><span><b>No dev self-cover.</b> The wallet that created a coin can't insure it.</span></li>
          <li><span><b>Every payout is backed.</b> The full amount is locked when cover is sold. One coin can use at most ${pct(cfg.coinCapBps)} of the pool, and selling stops at ${pct(cfg.maxUtilBps)}.</span></li>
          <li><span><b>Backers can't run early.</b> Deposits stay in ${dur(cfg.backerLockSecs)}, and withdrawals already count any rug being confirmed.</span></li>
          <li><span><b>Rugs, not market crashes.</b> If the whole memecoin market falls, your rug line falls with it. The market is the median move of BONK, WIF, POPCAT, FARTCOIN, PENGU and TRUMP on CoinGecko since you bought cover. Market down 30%? Your coin has to fall 86%, not 80%. A market that's flat or up changes nothing.</span></li>
          <li><span><b>No promised returns.</b> Backers earn only from premiums on covers that ended without a rug, and pay for rugs. Nobody is paid from someone else's deposit.</span></li>
        </ol>
      </div>
      <div class="sheet">
        <h2 style="margin-bottom:12px">Rate card</h2>
        <p class="muted" style="margin:0 0 16px;font-size:15px">Each coin is put in a class from its age and trading volume on CoinGecko. Every week we measure how often coins in each class really rugged and publish the rates onchain. The program sets the premium from them.</p>
        <table class="rate">
          <tr><th>Class</th><th>Rugged in a week</th><th>Premium</th></tr>
          ${TIER_NAMES.map((n, i) => `<tr><td><b>${n}</b><small>${TIER_RULES[i]}</small></td><td class="n" style="text-align:left">${oneIn(rates[i])}${p?.rateSamples?.[i] ? `<small style="font-family:var(--sans);font-weight:400">${p.rateSamples[i]} coins measured</small>` : ""}</td><td class="n violet">${pct(prems[i])}</td></tr>`).join("")}
        </table>
        <div class="formula">premium = rug rate × ${pct(cfg.payoutBps)} payout × ${(cfg.marginBps / 10_000).toFixed(1)}
          <small>${pct(cfg.minPremiumBps)} minimum, ${pct(cfg.maxPremiumBps)} maximum, up to ${pct(cfg.utilPremiumBps)} more as the pool fills. The 1.3 keeps backers ahead on average.</small></div>
        <p class="muted" style="font-size:13.5px;margin:14px 0 0">${provisional ? "These are starting rates, set high on purpose until the first CoinGecko measurement runs." : `Last measured ${new Date(p.ratesTs * 1000).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })} from CoinGecko onchain price history.`}</p>
      </div>
    </div>

    <div class="section" id="backtest"></div>

    <div class="section sheet">
      <h2 style="margin-bottom:10px">Who does what</h2>
      <p class="muted" style="margin:0;max-width:46em">An Anchor program on Solana holds the pool, sells cover and pays claims. A keeper reads CoinGecko onchain prices and writes two facts to the chain: when a coin crossed its rug line, and when the drop has lasted long enough to pay. Anyone can check both on the program <a class="typed" href="${explorer(PROGRAM_ID.toBase58(), "address")}" target="_blank">${PROGRAM_ID.toBase58().slice(0, 8)}…</a>. This demo runs on Solana devnet with test USDC and devnet copies of real coins.</p>
    </div>`;
  drawBacktest();
}

async function drawBacktest() {
  const el = $("#backtest");
  const bt = await fetch("/backtest.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!el || !bt?.tiers) return;
  el.innerHTML = `
    <div class="sheet">
      <h2 style="margin-bottom:8px">The latest measurement</h2>
      <p class="muted" style="margin:0 0 16px">${esc(bt.note || "")}</p>
      <table class="ledger">
        <tr><td>Pools sampled, dead ones included</td><td>${bt.pools}</td></tr>
        <tr><td>Covers replayed at pool ages of 1 to 60 days</td><td>${bt.entries}</td></tr>
        <tr><td>Would have paid out</td><td class="carmine">${bt.rugs}</td></tr>
      </table>
      ${bt.examples?.length ? `<h3 style="margin:22px 0 6px">Rugs a cover would have paid</h3><table class="ledger">${bt.examples.map((x) => `<tr><td>${esc(x.name)}<small>${esc(x.tier)} class, ${x.ageDays} days old</small></td><td class="carmine">${esc(x.drop)}</td></tr>`).join("")}</table>` : ""}
    </div>`;
}

// ---------- price tape ----------
async function loadTape() {
  const track = $("#tape-track");
  try {
    const rows = await api(`tape?mints=${QUICK.map((q) => q.m).join(",")}`);
    if (!rows.length) return;
    const first = !state.tape;
    state.tape = rows;
    const sp = $("#specimen"); if (sp && first) sp.innerHTML = specimen(true);
    const item = (r) => `<span class="tape-item"><b>${esc(r.symbol)}</b>${price(r.price)} <span class="${r.change24h >= 0 ? "tape-up" : "tape-down"}">${r.change24h == null ? "" : (r.change24h >= 0 ? "▲" : "▼") + Math.abs(r.change24h).toFixed(1) + "%"}</span></span>`;
    const once = rows.map(item).join("") + `<span class="tape-item">Data by CoinGecko API</span>`;
    track.innerHTML = `<span class="tape-half">${once}</span><span class="tape-half" aria-hidden="true">${once}</span>`;
  } catch {
    track.innerHTML = `<span class="tape-item">Live prices are unavailable right now</span>`;
  }
}

// ---------- boot ----------
$("#connect").onclick = () => (state.wallet ? disconnect() : connect());
$("#faucet-usdc").onclick = (e) => faucetUsdc(e.currentTarget);
const pl = $("#program-link");
pl.href = explorer(PROGRAM_ID.toBase58(), "address");
pl.textContent = PROGRAM_ID.toBase58().slice(0, 6) + "…";
window.addEventListener("hashchange", route);
route();
loadTape();
setInterval(loadTape, 120_000);
if (localStorage.getItem("rs-wallet") && provider()) {
  provider().connect({ onlyIfTrusted: true }).then(() => connect()).catch(() => {});
}

# Rug Shield

Parametric rug insurance for long-tail Solana memecoins, settled with CoinGecko onchain prices.

Backers deposit USDC into a protection pool and earn premiums. Traders pay about 3% for 7 days of cover on a memecoin they hold. A keeper checks the coin's price on CoinGecko every 15 minutes. If the coin stays 80%+ below its cover-start price for 24 straight hours, the program pays the trader 80% of the insured value. No claims, no votes.

**Data by [CoinGecko API](https://www.coingecko.com/en/api)**

## Live on devnet

**Site:** https://rugshield-sand.vercel.app (moved from rugshield.netlify.app after Netlify paused the free team on 19 Dec 2026)

| | |
|---|---|
| Program | `Bqg2geqVPCwcETbHxPx5Yc6k2TPj14i8Z37ZrM5wBqBD` |
| Pool PDA | seeds `["v3", "pool"]` |
| Test USDC mint | `5FENaeB6UE2iCgDwVu4HFR2Ls3EGMAAga74t3XSgC4Dr` |
| Keeper | `4kgYQauxTHCsA2oD1a76DscvrNT66FD9SrVdPQjRcVxH` |

## Screenshots

| | |
|---|---|
| ![Insure](docs/screens/1-insure.jpg) | ![Coin checks](docs/screens/2-coin-checks.jpg) |
| ![Pool](docs/screens/3-pool.jpg) | ![Policy and rates](docs/screens/4-policy-and-rates.jpg) |

## How CoinGecko API is used

CoinGecko onchain data drives every decision Rug Shield makes. All calls go through `lib/coingecko.mjs`, server-side only (Netlify functions), so no key ever reaches the browser.

| What | Endpoint | Used for |
|---|---|---|
| Coin's pools | `/onchain/networks/solana/tokens/{mint}/pools` | Liquidity-weighted price across the top 5 pools (one drained pool can't fake a rug), used for quotes, the keeper's 15-minute checks and the live ticker; liquidity check; pool age + 24h volume → risk class |
| Token info | `/onchain/networks/solana/tokens/{mint}/info` | Top-10 holder share, mint and freeze authority, honeypot flag (underwriter's checks) |
| Pool OHLCV | `/onchain/networks/solana/pools/{pool}/ohlcv/hour` | Pump-proof start price (lower of live and 6h average), the market crash rule (BONK, WIF, POPCAT, FARTCOIN, PENGU, TRUMP basket), weekly rug-rate backtest |
| Megafilter | `/onchain/pools/megafilter` | Sampling Solana pools for the rug-rate backtest |

CoinGecko is credited wherever its data appears ("Data by CoinGecko API" in the ticker, footer, coin checks and certificates). Works with the hackathon Analyst key or a free Demo key (detected automatically).

## How Solana is used

- **Anchor program** on devnet (`Bqg2geqVPCwcETbHxPx5Yc6k2TPj14i8Z37ZrM5wBqBD`) holds the USDC pool, sells covers, locks every payout, prices premiums from onchain rug rates, and pays rugs. Nothing is decided off-chain except the price facts the keeper writes.
- **Traders connect a wallet** (Phantom or Solflare) and sign one `buy_cover` transaction. The program checks onchain that the wallet holds the coin, takes the premium in USDC, and gets the salvage approval.
- **Backers sign** `deposit` / `withdraw` and get pool shares (PDA position accounts).
- **Keeper** (Netlify scheduled function) signs `mark_price` and `trigger_rug`; payouts and salvage transfers happen inside the program.
- **Devnet mirrors** of real coins (PDA mints) let anyone test with live CoinGecko prices and no real money.

## How it works

- **Anchor program** (`programs/rug_shield`): one USDC pool. `deposit`, `withdraw`, `buy_cover`, `mark_price`, `trigger_rug`, `expire_cover`. Every cover's full payout is locked when it's sold, so the pool is always fully collateralised.
- **Pricing synced to real rug rates**: every coin is put in one of 4 tiers (Established, Solid, Young, Fresh) by pool age and 24h volume from CoinGecko. A weekly backtest (`scripts/backtest.mjs`, run by `.github/workflows/rug-rates.yml`) measures each tier's 7-day rug rate and publishes it onchain with `set_rug_rates`. The program derives the premium with one public formula: `premium = rug rate × 80% payout × 1.3 margin` (2% floor, 30% cap), plus up to 3% as the pool fills. Starts on conservative provisional rates (3 / 6 / 12 / 20 in 100) until the first backtest. Per-coin cap of 10% of the pool, $1,000 max per wallet per coin.
- **Fees**: 10% of each premium. Half goes to a reserve that takes losses first, half to Rug Shield.
- **CoinGecko** (`lib/coingecko.mjs`): token pools give a liquidity-weighted price across the top 5 pools. Token info gives the holder spread and the mint, freeze and honeypot flags. Pool OHLCV powers the backtest.
- **Keeper co-signs `buy_cover`** with the CoinGecko price and risk check. The program verifies the trader's holdings onchain.
- **Rug trigger is checkable onchain**: the keeper writes `below_since` when the price crosses the line, and `trigger_rug` only pays if it's been ≥ 24h.
- **Devnet copies**: each real mainnet coin gets a "mirror" mint (PDA `["mirror", mainnet_mint]`), so testers can hold the coin while it's priced live from CoinGecko.

## Loopholes closed

| Attack | Fix | Where |
|---|---|---|
| Insure the same tokens twice | Per-wallet, per-coin `Holder` account: total cover ≤ uncovered tokens held, ≤ $1,000 | program |
| Buy cover, sell, still claim | Payout scaled by tokens still held at payout | program |
| Pump, buy cover at the top, claim the fall | Start price = min(live, 6h average). Coins up 100%+ in 6h can't be covered | API |
| Dev buys cover then rugs | Coin's developer wallet (CoinGecko token info) is blocked | API |
| Backer sees a rug confirming, exits first | Withdrawals price in pending payouts | program |
| Backer grabs premiums, leaves before risk ends | 7-day lockup after each deposit | program |
| Deposit into a wiped pool / share inflation | Virtual shares offset | program |
| Rug by pulling all liquidity (no price) | Liquidity < $1k across pools = price $0 | keeper |
| Keeper goes offline, funds stuck | Anyone can expire a cover 2 days after it ends | program |
| Config change alters live covers | Each cover stores its own trigger % and sustain time | program |

`node scripts/attack-test.mjs` runs each attack against devnet (bypassing the API) and checks the program blocks it.

## Market crash rule

Rug Shield covers rugs, not market-wide crashes. The keeper measures the memecoin market as the median price move of BONK, WIF, POPCAT, FARTCOIN, PENGU and TRUMP (CoinGecko onchain prices) since the cover was bought. If the market is down, the coin's price is divided by the market's move before it's checked against the 80% line, so the coin has to fall 80% *more than the market* (market down 30% → coin must fall 86%). A flat or rising market changes nothing. If fewer than 3 basket prices are available, no adjustment is made. Code: `lib/market.mjs`.

## Salvage and minimum cover

- **Salvage.** Buying cover approves the pool (a program PDA) to move the covered coins. It can only use that approval inside `trigger_rug`: when a rug is paid, the covered coins move to a pool-owned account, like an insurer keeping a written-off car. The payout is only for coins the pool actually receives, so nobody can keep both the payout and coins that might recover.
- **Minimum cover is $10** (`MIN_COVER_USDC`), enforced by the program. Below that, the premium doesn't pay for running the cover.

## Devnet demo data

The numbers on the live devnet site are test money. Most of the activity (backers, ~100 covers across risk classes, a handful of paid rugs) comes from `scripts/devnet-sim.mjs`. The rugs are simulated with the keeper's `DEMO_CRASH` mode on big coins (BONK, PENGU, POPCAT) that did not actually rug.

## Why this isn't a Ponzi

- **No promised return.** Backers earn only from premiums on covers that ended without a rug.
- **Payouts never come from new deposits.** Each cover's full payout is locked in the vault the moment it's sold. The pool stops selling at 90% full, and one coin can use at most 10% of it.
- **Backers can lose money.** When a covered coin rugs, the reserve pays first, then backers take the loss. That's the risk the premiums pay for.
- **No early exit.** Deposits stay in for 7 days, and withdrawals already count any rug being confirmed.
- **Everything is onchain.** Pool balance, locked payouts, premiums and claims are read straight from the program.

## Run locally

```bash
npm install
cp .env.example .env          # add CG_API_KEY (Demo or Analyst key, detected automatically)
node scripts/dev-api.mjs      # API on :8787
npx vite web                  # app on :5173
node scripts/keeper.mjs --loop 60
```

## Weekly rate sync (GitHub Actions)

Add repo secrets `CG_API_KEY`, `KEEPER_SECRET` (and optionally `RPC_URL`), then run **Sync rug rates** once from the Actions tab. After that it runs every Monday.

## Deploy

**Vercel (current):** import the repo in Vercel. `vercel.json` sets the build, the output folder and the `/api/*` function, so there's nothing to configure except the environment variables below.

**Netlify:** `netlify.toml` still works the same way (pushes that only change `backtest.json` don't trigger a deploy).

Environment variables on either host: `CG_API_KEY` (Demo or Analyst key), `KEEPER_SECRET` (the JSON array from `keeper-keypair.json`), optionally `RPC_URL` (a Helius devnet URL avoids public-RPC rate limits). Never commit `keeper-keypair.json` or `.env`.

**Keeper:** the 15-minute keeper runs as the **Keeper** workflow in GitHub Actions (`.github/workflows/keeper.yml`), using the same repo secrets as the rate sync. It no longer runs on the site host.

## Scripts

- `scripts/setup-pool.mjs`: one-time pool init and seed (already done on devnet)
- `scripts/demo-mode.mjs on|off`: shortens wait and sustain to 1m/3m for recording, `off` restores live numbers
- `DEMO_CRASH=<mint> node scripts/keeper.mjs --loop 20`: the keeper sees that coin at 10% of its price, so a payout can be filmed. Devnet only.
- `scripts/backtest.mjs`: replays every Solana pool created 8–40 days ago through the trigger rules (needs an Analyst key) and writes `web/public/backtest.json`
- `scripts/attack-test.mjs`: devnet attack tests (double cover, sell-then-claim, backer lockup, pending-rug pricing, expiry)

# Next

What is left to do on the VPS, and what to build next. Written 20 Nov 2026, after
the day's bug hunt was pushed to `main`; brought up to date on 9 Dec.

## 4.2.0 (13 Dec): price alerts set as a gain

No new setting, no database change and no nginx change: a gain goal is saved as the
price that reaches it. It also carries the mail fix (port 587 with STARTTLS), so this
is the release the Email step below waits on. **A pull after ceca4e4 brings a new
dependency** (`qrcode`, for Settings > Telegram's QR codes), so `npm install` runs
before the restart, or the app stops at startup on the missing package.

```bash
cd /var/www/aave && ./backupDatabase.sh --dest /home/paolo/backup/aaveloop
cd /var/www/aave && git pull --ff-only origin main && npm install --omit=dev --no-audit --no-fund && sudo systemctl restart aaveloop && sudo systemctl status aaveloop --no-pager
curl -s https://ethroundtrip.com/api/version
```

The same pull brings the Online Docs (`/docs`). nginx proxies them to the app and serves
some images from disk itself, so check one screenshot answers 200:

```bash
curl -sI https://ethroundtrip.com/docs/img/signin-dark.webp | head -1
```

The checkout is `paolo`'s, `.git` included (mode 700), so git runs as `paolo`:
`sudo -u www-data git` cannot read it, as the older sections below still have it.
The last line should print `{"version":"4.2.0"}`. Then open a held trade's bell, pick
Gain %, type 10, and check the price it triggers at against the preview's Gain (%).

## 4.0.1 (10 Dec): Wallets in the account menu, Settings shortcuts, two bug hunts

No new setting and no nginx change. **4.0.0 cannot start on a ledger 4.0.1 has opened**
(it stops on `idx_trades_borrow_date`, now a view that also stops 2.2.0 and older), so
take a backup first: rolling back means 4.0.0's code *with that backup*.

```bash
cd /var/www/aave && ./backupDatabase.sh --dest /home/paolo/backup/aaveloop
cd /var/www/aave && sudo -u www-data git pull origin main && sudo systemctl restart aaveloop
curl -s https://ethroundtrip.com/api/version
```

The last line should print `{"version":"4.0.1"}`. Then sign in and open Settings and
Wallets from the account menu.

Until `GMAIL_USER` and `GMAIL_APP_PASSWORD` are in `config.env`, Forgot password answers
"This ledger cannot send email yet" rather than promise a mail (sign-up would too, but
`REGISTRATION_ENABLED` is off); open or reopen an account with
`node scripts/account.mjs setup-link --email <address>`. Unconfirmed sign-ups older
than a week, with no trades or wallets, are now deleted by the hourly tidy-up.

## 4.0.0: accounts (deployed 10 Dec)

4.0.0 adds sign-in, and every trade, wallet and alert now belongs to one account. It was
merged into `main` and cut over on the VPS on 10 Dec: the claim, the setup link and nginx
without basic auth. The steps below are kept as they were run.

**Never run a release older than 4.0.0 on a ledger 4.0.0 has opened, and never restore a
backup taken since onto an older install.** Its first start adds owners and rebuilds
`wallets`. An older release now stops at once on such a ledger, with "there is already
a table named idx_trades_borrow_date" (a view 4.0.0 keeps for that purpose, as it keeps
`idx_wallets_name`); before that guard
it started, showed every account's trades without a sign-in and sent every account's
alerts to `TELEGRAM_CHAT_ID`. Rolling back means the older code *with the backup from
step 1*. On the Mac too: `git switch main` with `data/myaave.db` opened by 4.0.0 will
not start.

### The cutover, in order

1. **Back up.** As paolo: `./backupDatabase.sh --dest /home/paolo/backup/aaveloop`. Note
   the file it names: it is the way back.
2. **Deploy 4.0.0 with basic auth still on.** Merge `nextVersionV4` into `main` and push,
   then the usual deploy command with an install for the two new packages (nodemailer,
   @simplewebauthn/server; both pure JS, so better-sqlite3 is left as it is):
   `cd /var/www/aave && sudo -u www-data git pull origin main && sudo -u www-data npm install --omit=dev --no-audit --no-fund && sudo systemctl restart aaveloop`.
   The schema is upgraded at startup. Until step 4 the old rows have no owner, so they
   show to nobody, and their armed alerts wait without counting a try.
3. **config.env** (`sudo -u myaave nano /var/www/aave/config.env`), add:
   - `APP_BASE_URL=https://ethroundtrip.com`
   - `REGISTRATION_ENABLED=false`
   - `GMAIL_USER=...` and `GMAIL_APP_PASSWORD=...` (an App Password; needs 2-Step
     Verification on that Google account). Optional for the cutover: step 5 needs no mail.

   Keep `TELEGRAM_CHAT_ID` and `TELEGRAM_OWNER_ID` until step 4 has run. Restart.
4. **Give the ledger to your account**, as the service user, dry run first:
   `cd /var/www/aave && sudo -u myaave node scripts/claim-legacy.mjs --email <your address> --name "<your name>"`,
   then the same with `--apply`. It links the group (alerts) and your private chat
   (commands) and carries `/watch` across. `sudo -u myaave node scripts/account.mjs list`
   should then show every trade under your account and no row without an owner.
5. **Open your account:** `sudo -u myaave node scripts/account.mjs setup-link --email <your address>`
   prints a one-time link (a day). Open it (through basic auth still), choose a
   password, sign in. Check: Trades and Stats as before; Wallets; a test alert from the
   Alerts tab; `/holding` and `/watch` in Telegram. Add a passkey in Settings > Passkeys.
6. **nginx**, ETH Roundtrip's block only, in `/etc/nginx/sites-available/all-sites.conf`
   (back it up first, as on 6 Dec):
   - In the app's `location`s: `proxy_set_header X-Forwarded-For $remote_addr;` and
     `proxy_set_header X-Forwarded-Proto $scheme;`. The app reads the client's address
     from it for its sign-in limits; without it every reader is one address.
   - `www.ethroundtrip.com` redirects to `https://ethroundtrip.com$request_uri`, so the
     cookie and passkeys see one host.
   - Remove `auth_basic` and `auth_basic_user_file` from the app's locations. The
     sign-in page and its files are then served by the app like everything else.
   - `sudo nginx -t && sudo systemctl reload nginx`.

   This is the only moment basic auth goes; the app has required sign-in since step 2.
   The CSP is untouched: the sign-in page has no inline script.
7. **UptimeRobot:** `/api/version` needs no sign-in now. Switch the "ETH Roundtrip app"
   monitor to no authentication, then remove `uptimerobot` from `.htpasswd-aave`. The
   fail2ban `nginx-http-auth` jail no longer covers the app; the app's own limits do (8
   wrong passwords per address and IP in 15 minutes), and it logs
   `auth: failed sign-in from <ip>` for a jail if one is wanted.
8. **Later:** `TELEGRAM_CHAT_ID`, `TELEGRAM_CHAT_NAME` and `TELEGRAM_OWNER_ID` can leave
   config.env (the startup log says they are ignored). Set `REGISTRATION_ENABLED=true`
   and restart only when others should be able to sign up.

## Where it stands (13 Dec)

**The VPS runs 4.2.0 at `ceca4e4`** (deployed 13 Dec: price alerts set as a gain, and the
mail fix on port 587; `/api/version` and the landing footer read 4.2.0). Before it, 4.1.0
at `90b85d4` (deployed 11 Dec: privacy mode, the sign-in pages'
compact buttons and the passkey button's dark-theme edge, then the sign-in fixes - no
second session on a double press, a new screen starts ready, the logo centred on a phone -
then the sign-in layout: buttons centred, the links under the card at its edges, About
ETH Roundtrip centred three lines below; `/api/version` reads 4.1.0, and the live
`login.js`, `login.html` and `styles.css` were checked byte for byte against the commit):
accounts are live,
nginx's basic auth is gone (`nginx -T` names no password file, and
`/etc/nginx/.htpasswd-aave` is deleted) and `/app` sends a stranger to `/login`. Never
run a release older than 4.0.1 on that database, and never restore a backup taken
since onto an older install. The old `all-sites.conf` copies in `sites-available`
still carry the app's basic-auth block: restored, the app answers 500 until it is
taken out again, as the file it names is gone. UptimeRobot's "ETH Roundtrip app"
monitor asks `/api/version` with no authentication (HEAD, 2xx/3xx) since 10 Dec.

Left on the VPS and outside it:

- **Email:** `GMAIL_USER` and `GMAIL_APP_PASSWORD` in `config.env`, then a restart and
  one real Forgot password; the release that sends on port 587 (465 times out from the
  VPS) is deployed since 4.2.0. Until then accounts are opened with `account.mjs setup-link`.
- **A smoke test on production:** sign in with a passkey on a phone, link Telegram and
  send a test alert, open Stats and download the Statement.

The social card is `og10.png`; Telegram's cached preview can be refreshed with @WebpageBot.

## Done on 20 and 24 Nov

Done on the VPS on 24 Nov:

- **Deployed 2.2.0** (`main` as of 24 Nov): WBTC as an asset to buy, the "no price"
  and "old price" notes, per-asset price ranges, and the repayment and `/price` fixes.
- **BotFather** command list pasted again, with `/holding` naming WBTC.
- **Checked from outside, without a password:** the footer reads v2.2.0;
  `landing/wbtc.png` and `landing/og6.png` answer 200 and `og5.png` 404; the page
  names `og6.png` only, and lists WBTC under "Buy and sell".
- **Step 2, the nginx hashes:** ETH Roundtrip's `script-src` now lists `'self'` and
  the two current hashes only, and they match the live landing page's inline
  scripts, so the theme button and the system theme work again. Changed with a
  `sed` anchored on the old `idlxi` hash: the same file has UrlReporter's
  `script-src 'self' https://www.googletagmanager.com`, which the broader command
  in step 2 below would also have replaced. The previous file is
  `all-sites.conf.bak` beside it. The comment above the line still speaks of four
  hashes and `public/index.html`; it is two, on the two landing pages.
- **The app behind its password, checked:** the header shows ETH and BTC only, and a
  trade's Bought card offers WBTC after cbBTC, with its logo.
- **The social card refreshed:** LinkedIn's
  [Post Inspector](https://www.linkedin.com/post-inspector/) and Telegram's
  @WebpageBot fetched `https://ethroundtrip.com/` again and show `og6.png`; X
  refreshes on its own within about a week.

Nothing is left on the VPS for 2.2.0.

Done on the VPS on 20 Nov:

- **Deployed** `main` at `1d2c88b`: the service runs 2.1.8, Telegram is connected,
  and the app, Stats, the Statement and the bot were checked.
- **Settings renamed** in `/etc/systemd/system/aaveloop.service`: `ETHROUNDTRIP_DB`
  and `ETHROUNDTRIP_ALLOWED_HOSTS`, `Description=ETH Round Trip`. The startup log no
  longer lists old names.
- **BotFather** command list pasted.
- **Backups:** the 03:00 cron line (`cd /var/www/aave && ./backupDatabase.sh --dest
  /home/paolo/backup/aaveloop --keep 14`, in paolo's crontab) uses no `MYAAVE_*`
  setting, so it needs no change.

Left from 20 Nov: nothing. The backup check was confirmed on 24 Nov:
`/home/paolo/backup/aaveloop` holds one `myaave-...db` from 03:00 every night, 11 to
24 Nov, fourteen in all as `--keep 14` asks.

## 3.1.3 (9 Dec): Statement PDF on two pages with By Platform, EURC last, PSOL in the ticker

Deployed through `f7d4de6` on 9 Dec, then through `9aab676` the same evening (below), with the bot's `/` menu re-pasted (step 4's
text, which names PSOL under `price` and `watch`). No migration, no new setting, no
inline script (the landing page's CSP hashes are unchanged).

What changed: By currency lists EURC after the dollar coins, on Stats and in the
Statement PDF; the PDF runs to two pages, By Month closed in one column on the first
and By Platform (closed trades only) then By Currency and Asset on the second, each
page numbered; Stats' cards are titled By Wallet, By Asset, By Currency and By Month
closed; the dollars note now names the one figure not in dollars; Stats' Fetch rates
keeps focus; a breakdown's Total stays beside its "no rate" chip on a phone; Fees paid
and Total fees paid no longer say "not recorded", on Stats or in the PDF; By Platform
shows each app's share of Closed, Borrowed, Interest paid and Fees paid in brackets
beneath each figure, on Stats and in the PDF; the
CSV writes REBOUGHT, as the pill does, for a short bought back and not repaid; the
header's ticker shows PSOL on a fourth row under SOL (the header is 16px taller), and
`/price` and `/watch` list it after SOL; the ticker asks for a fresh price at every
poll, an estimate says "old price" once the page has lost the server, and the brand
no longer wraps between 761 and 960px; an `/unwatch` that a later `/watch` replaced no
longer stops the reports, `/holding` lists its missing prices as a sentence, and
`/summary` is headed "Summary, all time"; the Statement's best and worst tiles give
their second figure a line of its own.

To check after the pull, behind the password:

- The footer reads v3.1.3.
- Stats > By Currency: EURC is the last coin, after DAI; it, By Month closed, By
  Wallet and By Asset carry their new titles.
- Stats > Statement on the current year: two pages, every closed month listed down
  page 1 newest first; on page 2 By Platform with no Open column, its Total matching
  the overview's closed figures, then By Currency and Asset and the ECB note; "Page 1
  of 2" and "Page 2 of 2" at the bottom right.
- On a phone, a breakdown's Total line with a "no rate" chip reads "Total" and the chip
  together at the right edge, not "Total" mid-row (only while a closed trade is still
  waiting on a rate).
- Stats > Performance and By Platform: Total fees paid and Fees paid show a figure only,
  with no "not recorded" line or chip; the Statement's page 1 tile and page 2 card the
  same. A trade's own card still says "not recorded" beside a blank fee.
- Stats > By Platform: Closed, Borrowed, Interest paid and Fees paid each show a small
  `(xx.xx%)` line beneath the figure, the Total `(100.00%)` under each, a dash with no
  share under it, and two platforms with the same figure the same share (a column may
  add to 99.99% or 100.01%); the Statement's page 2 the same.
- The header shows BTC, ETH, SOL and PSOL, a row each with 1h, 24h and 7d, inside the
  taller header; the active tab's underline sits on the header's bottom line, not
  above or below it. On a phone the four rows sit under the nav.
- `/price` in Telegram answers with BTC, ETH, SOL then PSOL, and the `/` menu (after
  the re-paste) names PSOL under `price` and `watch`.
- Leave `/app` open for over ten minutes: the ticker's figures change at every
  five-minute poll, not every other one (the hover title says "fetched less than a
  minute ago" right after one).
- Between 761 and 960px wide the header shows each price with its 24h only, and
  "ETH Roundtrip" stays on one line.
- `/summary` in Telegram is headed "Summary, all time"; its figures match Stats' All
  tab, not the current year.
- Stats > Statement: each of the four best and worst tiles reads the coin and date on
  one line, then on the next the rate as "+x% (annualized)" under a dollar figure, or
  the dollars under a rate.

### Deployed on 9 Dec, evening: `263850e`, `5b5a9d0` and `9aab676`

Still v3.1.3 (one bump a day), page-only: no migration, no new setting, no inline
script, so the landing page's CSP hashes stand and nginx is untouched. Deployed by a
pull and restart (step 1); `sudo -u www-data git log -1 --oneline` lists `4f4e27c`,
the NEXT.md commit after `9aab676`. A browser holding the old `styles.css` may
need one hard reload.

What to look at behind the password, if not yet done:

- Trades: a Sell date column after Sell price, a dash on a trade not sold yet; its
  header sorts newest or oldest first, unsold trades last either way. On a phone each
  card has a SELL DATE line, and the Sort by list offers Sell date. Wallets > Onchain
  Data's tables have the column too.
- Trades and Stats: the years (2026, 2025, All) sit in a rounded track, the chosen one a
  lighter segment, still left above the panel, which has a rounded top border of its
  own 12px below; picking a year fades its segment in and still filters. Stats keeps
  Statement and Export CSV at the right (above the years on a phone). In the light
  theme the chosen year is white on a grey track.
- The page is wider (the header and the panel line up at 1320px): no trade's
  dates run under the Amount column; on a narrower window the table scrolls inside
  its panel instead.
- History's chips per year: pick Closed and a platform on 2026, then 2025 opens on
  its own chips (All the first time); back on 2026 the pick is still there, and
  after a reload too. The chips picked before the update open on the current year.

## 3.1.2 (7 Dec): Solana search, native ETH swaps, the hash audit, the chain check

No migration, no new setting, no inline script: pull and restart.

**3.1.2 went out in two parts on one day.** The VPS was deployed at 13:21 with the
first (the Solana search, native ETH swaps and the audit, below); the second bug-hunt
round and Onchain Data's chain check were folded into the same number afterwards, as
one release a day asks, and so was the evening's round after that. The footer reads
v3.1.2 throughout; each part was deployed by a pull and restart, the last at `868835a`.

Done on 7 Dec, with the first part:

- **BotFather:** the command list in step 4 pasted again; `/holding` and `/summary`
  name open shorts.
- **Audit of the stored hashes:** 52 hashes, 45 OK, 7 CHECK, 0 WRONG, so no `--apply`.
  The CHECKs: #10 and #16 Sold (native ETH or CoW Swap), #29, #30, #45 and #47
  Borrowed (collateral moved in the loan's transaction), #46 Bought (Solana: no asset
  came into the wallet; worth a look on Solscan).

Left with the second part, in Wallets > Onchain Data:

- **Get onchain data** once: it now checks every stored hash against its transaction.
  Each is read once per run of the service (two Etherscan calls for an EVM hash, one
  Helius call for a Solana one), so the first run after a restart takes about a
  minute for 52 hashes; after that a check asks nothing. The report says "N checked
  against the chain" and lists any that differ.
- Open a trade: each stage with a hash reads "Matches the chain", or names the figure
  the chain has otherwise, with a Use button.
- Expect notes, not mismatches, on the seven CHECKs above.

Done on 7 Dec, with the second part:

- **Deployed `3274eb9`** (the chain check, differences under $1 left uncounted, the
  report scrolling as one), checked with `sudo -u www-data git log -1 --oneline`.
- **Node 20 -> 24.23.0** (NodeSource), then `sudo -u www-data npm rebuild
  better-sqlite3` and a restart. apt's own restart ran the app under Node 24 before the
  rebuild, so it was down for a moment (14:44:59, binding not found); rebuild straight
  after the install next time.
- **Backup** taken by hand: `myaave-20261207-153254.db` in `/home/paolo/backup/aaveloop`.
- **UptimeRobot** set up (step 7): the seven sites, and Monitor 2 on the app
  (`/api/version`, user `uptimerobot` in `/etc/nginx/.htpasswd-aave`).
- **Get onchain data:** 60 hashes checked, 10 don't match, 36 stages not found. Left as
  they are: Onchain Data is a nice to have, and nothing else reads its hashes.

## 3.1.0 (30 Nov): Real shorts, chip tips, stage cards four across

Deployed with 3.1.2 on 7 Dec (3.0.1 and 3.1.0 never went out on their own). A short's `borrow_amount` and `repay_amount` now hold quantities of its
asset. No migration
and no new setting: pull and restart. **Never run an
older version on a database holding a real short, and never restore a newer backup
onto an older install:** an older copy reads a short as a long, so its 10 ETH loan
is 10 USDC, its alert is judged as a long's, and a save from its page writes the
long's figures back. What a deploy of it shows:

- New trade, Short: the form asks for the asset and its quantity, "Settled in" for
  the coin, and the interest hint is in the asset.
- The cards run Borrowed, Sold, Rebought, Repaid; the bell is on Sold.
- A Telegram alert on a short fires on a fall, and `/holding` lists it as owed.

## 3.0.0 (28 Nov): Long or short on a trade, year tabs on Trades

Deployed on 28 Nov at 11:24 for Long/Short: every existing trade marked Long
(`set-side.mjs --apply`, after a backup), checked from outside (footer v3.0.0,
`og8.png` 200, `og7.png` 404). The social card refresh: Telegram done on 7 Dec,
LinkedIn skipped.

**The year tabs, the folder layout and the day's fixes went into 3.0.0 later the
same day** (one release a day, no second bump), and are deployed (the VPS runs 3.1.2).
Nothing to run. The new `market_close` table is created by itself on the first
start (no migration). The first time a past year's tab is opened, the server asks
CoinGecko for that year's 31 Dec close once per market (five requests) and keeps
them; a coin CoinGecko has no history for then (PSOL may not) reads "No PSOL price
for 31 Dec" under the estimate. No new setting, no inline script, so nginx is
untouched. What a deploy of it shows:

- Trades opens on 2026 with 2025 and All beside it, as folder tabs; one border
  runs from the tabs round the tiles, a divider, and History down to the table.
- 2025 shows its closed trades and the loans still open on 31 Dec ("Est. gain at
  31 Dec"); All matches what the header showed before.
- The tiles show on Trades only; Stats opens on its own folder tabs, and its
  overview's Open positions carries the Est. gain line.
- Wallets > Get onchain data runs without the logos blinking.

## 2.3.0 (27 Nov): History filters by status

Deployed with the later releases (the VPS runs 3.1.2). It needed only a pull and restart: no
migration, no new setting, no inline script, so nginx's CSP is untouched. The
filter is kept in each browser's storage (`ethroundtrip-trade-filter`), not on
the server.

## 2.2.2 (26 Nov): Onchain Data fixes, Stats totals, Addresses icons

Deployed on 26 Nov, with `69bf4d2`. The service now runs on Rome's calendar, so the
bot counts days as the page does: `/etc/systemd/system/aaveloop.service.d/override.conf`
holds

```
[Service]
Environment=TZ=Europe/Rome
```

and the startup log reads "Dates: today is ... on Europe/Rome time." Before it, the
VPS ran on UTC, and from midnight to 1am in Rome `/holding` and `/summary` were a
day's interest behind the page. In `systemctl edit`, the lines go between the two
`###` comments at the top; everything under the second is discarded. It takes a
`daemon-reload` before the restart.

## 2.2.1 (25 Nov): Wallets, and a trade's wallet

Done on the VPS by 26 Nov, keys and BotFather menu included. The hash audit ran on
26 Nov: 30 hashes, 26 OK, 4 CHECK, 0 WRONG, so no `--apply` was needed. The four
CHECKs are worth a look on the explorer: #10 and #16 Sold move no asset token out
of the wallet (native ETH, or a CoW Swap order); #29 and #30 Borrowed (#30 on
Solana) also move the asset (collateral supplied in the loan's transaction?).

What it needed: Deploy as in step 1 below (`git pull`, restart). No nginx, BotFather
or settings change: no inline script changed and no command was added. The first
start adds `trades.wallet_id` and the `wallets` table by itself; every existing trade
starts with no wallet. Then check, behind the password:

- The fourth tab reads **Wallets**; an old `#settings` link opens it.
- Add your wallets there, then name each old trade's wallet from its Borrowed card's
  Edit (the picker is after Platform). A new trade picks it after the platform.
- Deleting a wallet a trade names is refused, naming the trade.
- In both themes, an idle field has a visible edge.
- Wallets > Onchain Data lists every trade under its wallet, then No wallet.
- **Chains:** existing wallets are Ethereum (the column's default). A wallet used on
  Base, Arbitrum or Optimism is added again with its chain. Arbitrum is searched on
  Etherscan's free plan and Optimism on its public node; Base needs `BASE_RPC_URL` in
  config.env (a node with a token, e.g. from publicnode/allnodes) or its hashes pasted.
- **Audit the stored hashes** after the pull: those found before today's matching fixes
  were never rechecked. `cd /var/www/aave && sudo -u myaave node scripts/audit-hashes.mjs`
  reports each one (OK, CHECK, WRONG); look up any CHECK on the explorer, and run it
  again with `--apply` to forget the WRONG searched ones, then Get onchain data.
- **Etherscan:** add `ETHERSCAN_API_KEY=...` (your key from etherscan.io > API Keys)
  to `/var/www/aave/config.env`, then restart. Without it the magnifier on a
  trade's stages says the key is missing. Then open a trade in Onchain Data, holding
  or closed, and press each magnifier: each hash should open its transaction.

Running 2.2.0 beside 2.2.1 on one database is safe (2.2.0 never names the column),
but a 2.2.0 page cannot show or set a wallet.

**Solana, later the same day (still 2.2.1):** SOL and PSOL to buy, Jupiter and Kamino
to run on, Solana wallets, and SOL in the header.

- **Never run an older copy on this database once it has a SOL or PSOL trade**, and
  never restore a newer backup onto an older install: an older copy reads `sol` and
  `psol` as ETH, values them at ETH's price and closes their alerts as off market.
- Add `HELIUS_API_KEY=...` (a free key from helius.dev > Dashboard > API Keys) to
  `/var/www/aave/config.env` with `sudoedit`, then restart. Without it a Solana wallet's
  magnifiers say the key is missing; pasting a signature still works.
- Re-paste the bot's `/` menu (step 4): `/price` and `/watch` now name BTC, ETH and SOL.
- The social card is now `og7.png`; `og6.png` is gone. Ask @WebpageBot (Telegram) and
  LinkedIn's Post Inspector to fetch `https://ethroundtrip.com/` again.
- Check: the header shows BTC, ETH and SOL, each on its own row; the landing page lists
  Jupiter and Kamino under "Run the loop on" and SOL and PSOL under "Buy and sell";
  `curl -sI https://ethroundtrip.com/landing/og7.png | head -1` answers 200.
- Add the Solana wallet under Wallets (chain: Solana), name it on the Solana trades,
  and press a magnifier in Onchain Data: the hash opens on Solscan.

## 2.2.0 (24 Nov): WBTC as an asset to buy

Deployed on 24 Nov (see above); kept as the record of what it needed. Deploy as
in step 1 below (`git pull`, restart). No nginx or settings change: no inline
script changed, and `wbtc.png` sits in `landing/` beside the other logos.
In BotFather, paste the command list from step 4 below again: `/holding` now says
"ETH, cbBTC or WBTC". Then check:

- The Bought card's asset picker offers WBTC after cbBTC, with its logo; a WBTC
  quantity keeps all 8 places. The header still shows ETH and BTC only.
- The landing page's "Buy and sell" row shows WBTC, with no password asked
  (`curl -sI https://ethroundtrip.com/landing/wbtc.png` answers 200).
- The social card is redrawn as `og6.png`, with WBTC under Buys; `og5.png` is gone.
  Check it is served with no password asked, and the only one the page names:

  ```bash
  curl -sI https://ethroundtrip.com/landing/og6.png | head -5      # 200, image/png
  curl -s https://ethroundtrip.com/ | grep -o 'landing/og[0-9]*\.png' | sort -u   # og6.png only
  ```

  Then have the sites that cached `og5.png` fetch the new one, as on 20 Nov (step 5
  below): LinkedIn's [Post Inspector](https://www.linkedin.com/post-inspector/), and
  for Telegram send the link to @WebpageBot. X refreshes on its own within about a
  week.

Work over SSH from the Mac's Terminal, not the Hetzner web console: the console drops
the Shift key, so `&`, `|`, `*`, `"`, `+` and capital letters come out wrong (`&&`
arrived as `77`).

## On the VPS

Steps 1, 3 and 4 were first done on 20 Nov, step 2 on 24 Nov, step 6's fix on 4 Dec and
step 7 on 7 Dec.

### 1. Deploy `main`

```bash
cd /var/www/aave && sudo -u www-data git pull origin main && sudo systemctl restart aaveloop && sudo systemctl status aaveloop --no-pager
```

git runs as `www-data`, the checkout's owner; as anyone else it stops with "dubious
ownership". Check what is deployed with `sudo -u www-data git log -1 --oneline`: the
footer only changes with a release, and one release a day can carry several deploys.

After a Node upgrade, rebuild the database driver before the restart, or the app exits
at once: `cd /var/www/aave && sudo -u www-data npm rebuild better-sqlite3`.

When 2.1.8 was first deployed (20 Nov), on its first start the database updated itself:

- every existing trade is marked as ETH;
- existing alerts are read as ETH goals;
- the cached ETH price is carried over.

The version shown was 2.1.8.

Make sure no 2.1.7 copy is still running against the same database (the restart
replaces the service's own): an older copy knows only ETH, and would judge a cbBTC
trade's BTC goal against the ETH price and send it at once.

Then reload any browser tab that had the app open from before the deploy. Such a
tab still saves trades and alerts correctly, but its ETH price stops updating:
it asks `/api/eth`, which became `/api/prices`. Tested on 20 Nov against a
database written by 2.1.7: every trade, total, CSV figure, Statement line and
bot reply came out the same after the upgrade, alerts kept their state, and
`/watch` stayed on.

Within the first hour the rate refresher asks once more about every euro stage
that took the day before's rate (a stand-in) and whose day the cache never
confirmed. Most settle as they are; a weekday that was saved before the ECB
published, and never refreshed in time, gets its real rate, so a EURC trade's
dollar figures can move by a little. The log says `Exchange rates: filled in N.`
when that happens.

### 2. Update nginx's Content-Security-Policy

Both inline scripts on the landing page changed on 20 Nov (the theme follows the
system live, and is saved under the new `ethroundtrip-theme` key), so both their
hashes changed. Until nginx lists the new ones, browsers block the theme on `/` and
on the 404 page; the rest of those pages still works.

The line is the `add_header Content-Security-Policy` in
`/etc/nginx/sites-available/all-sites.conf`. In its `script-src`, the hashes must be
exactly these two:

```
'sha256-ydfKTROXhrKp+JMGg4E0f5iPi3jzeU8+11xdzEbfRvs='
'sha256-W9be3A+UEXvbL09tjpkkWtuJt36Q7WGeXBruE3mVoH0='
```

Remove any other `sha256-` hash in that list. They are all older versions of
these two scripts and no longer match anything (they do no harm if left, but
nothing needs them): `idlxi...`, `dzz2...`, `kcXx...`, `ncgL...`, `4gct...`, `0khB...`.

The quickest way, keeping `'self'` and the rest of the line, with a backup first:

```bash
sudo grep -o "script-src[^;]*" /etc/nginx/sites-available/all-sites.conf
```

(it shows two lines: UrlReporter's, `'self' https://www.googletagmanager.com`, which
stays as it is, and ETH Roundtrip's, with only `'self'` and `'sha256-...'` values; if
that one holds anything else, edit it by hand instead)

```bash
sudo cp /etc/nginx/sites-available/all-sites.conf /etc/nginx/sites-available/all-sites.conf.bak
```

Careful: the same file also holds UrlReporter's `script-src 'self'
https://www.googletagmanager.com`, so a pattern on `script-src 'self'` alone
rewrites that one too. Anchor it on ETH Roundtrip's own first hash, whatever it is
now (the `grep` above shows it: `idlxi` until 24 Nov, `ydfK` since):

```bash
sudo sed -i -E "s#script-src 'self' 'sha256-ydfK[^;]*;#script-src 'self' 'sha256-ydfKTROXhrKp+JMGg4E0f5iPi3jzeU8+11xdzEbfRvs=' 'sha256-W9be3A+UEXvbL09tjpkkWtuJt36Q7WGeXBruE3mVoH0=';#" /etc/nginx/sites-available/all-sites.conf
```

Run the `grep` again to see the two hashes, then:

```bash
sudo nginx -t
```

```bash
sudo systemctl reload nginx
```

Reload only if the test says ok; otherwise copy the `.bak` back and look at the
error. The comment above that line in the file still speaks of four hashes and
`public/index.html`; it is out of date (two scripts, both on the landing pages).

Check it: open the landing page and click the sun/moon button. It should switch
theme, and the browser console should show no "Refused to execute inline script".
In a private window (no theme saved), switch the Mac between Light and Dark in
System Settings: the open landing page and the app should follow.

The hashes nginx must list are pinned in `scripts/check-calc.mjs` (`CSP_PINNED`).
`npm run check` fails if a page's inline script stops matching them.

### 3. Rename the settings in the service file (when convenient)

Settings are now `ETHROUNDTRIP_*`. The old `MYAAVE_*` names keep working, so nothing
breaks if you skip this; the startup log lists any still in use:

```bash
sudo journalctl -u <the service> -n 20 | grep "Old setting names"
```

To rename them, edit the unit (`sudo systemctl edit --full <the service>`, or the
`Environment=` lines wherever they live), change each `MYAAVE_` to `ETHROUNDTRIP_`
(for example `MYAAVE_DB` to `ETHROUNDTRIP_DB`), then:

```bash
sudo systemctl daemon-reload && sudo systemctl restart <the service>
```

Do the same in any cron line that runs `backupDatabase.sh` with `MYAAVE_DB` or
`MYAAVE_BACKUP_DIR`. The ledger file keeps its name, `data/myaave.db`; nothing is
moved.

### 4. Update the bot's `/` menu in Telegram

Send `/setcommands` to @BotFather, pick the bot, and paste:

```
price - BTC, ETH, SOL and PSOL prices now, with 24h, 7d and 30d change
holding - trades still holding ETH, cbBTC, WBTC, SOL or PSOL, and open shorts, one line each
summary - realized gain, annualized, closed, open, held and to buy back
watch - send the BTC, ETH, SOL and PSOL prices every 20 minutes
unwatch - stop the price updates
help - what this bot can do
```

### 5. Quick check after the deploy

- `/app` loads. The header shows BTC, ETH, SOL and PSOL, a row each.
- A new trade offers Aave, Ether.fi, Morpho, Jupiter and Kamino.
- Ether.fi shows its new logo, a violet outline on a white disc (`etherfi.png`; the
  black `etherfi.jpg` is gone): in the new trade's platform picker, on an Ether.fi
  trade's Borrowed card, on Stats, and in the landing page's "Run the loop on" row.
  A broken image or the old black one means the pull did not land, or the browser
  kept the old file; `curl -sI https://ethroundtrip.com/landing/etherfi.png` should
  answer 200 without a password.
- The Bought card offers ETH, cbBTC, WBTC, SOL and PSOL.
- `/price` in Telegram answers with BTC, ETH, SOL and PSOL.
- The new social card is served, with no password asked: it lives under `/landing/`,
  which nginx serves without basic auth.

  ```bash
  curl -sI https://ethroundtrip.com/landing/og8.png | head -5      # 200, image/png
  curl -s https://ethroundtrip.com/ | grep -o 'landing/og[0-9]*\.png' | sort -u   # og8.png only
  ```

  A 401 means nginx's open location does not cover it; a 404 means the pull did not
  land. Then paste `https://ethroundtrip.com/` into
  [opengraph.xyz](https://www.opengraph.xyz) or a private Telegram chat: the preview
  should show the card with the platforms and assets. Sites that already cached an
  older card (`og7.png`, gone now) refetch it on request: LinkedIn's
  [Post Inspector](https://www.linkedin.com/post-inspector/), and for Telegram send
  the link to @WebpageBot. X refreshes on its own within about a week.
- The logo shows in the app's header and on the landing page. The files were renamed
  from `AaveLoop_logo*` to `ETHRoundtrip_logo*`; if it is missing, look for the old
  name in nginx's config: `sudo grep -rn AaveLoop /etc/nginx/`.

### 6. If the site shows Cloudflare's "Web server is down" (521)

A 521 is Cloudflare saying the VPS refused its connection: nginx is not listening.
The app cannot cause it (it sits on 127.0.0.1:3000 behind nginx), and the other
sites in `all-sites.conf` are down with it. It happened on 4 Dec: nginx listens on
the VPS's own IP (`listen 135.181.96.122:80`), was restarted at 06:23 UTC before
that address was up, failed with `bind() ... (99: Cannot assign requested
address)`, and stayed down for 11.5 hours because systemd did not retry.

Check from the Mac. A 521 with port 22 open and 80/443 closed means nginx is down:

```bash
curl -sI https://ethroundtrip.com/ | head -1
```

```bash
for p in 22 80 443; do nc -z -G 5 135.181.96.122 $p && echo "$p open" || echo "$p closed"; done
```

Then on the VPS:

```bash
sudo systemctl status nginx --no-pager -n 30
```

```bash
sudo nginx -t && sudo systemctl start nginx && systemctl is-active nginx aaveloop
```

If `nginx -t` fails it names the file and line (often an edit to the CSP line, step
2): fix it, test again, then start. If nginx runs and the ports are still closed,
look at `sudo ufw status` and Hetzner's Cloud Firewall, which must allow 80 and 443.

Fixed on 4 Dec so it does not recur; check these are still in place after an
Ubuntu upgrade or a move to a new VPS:

- `/etc/sysctl.d/60-nginx-nonlocal-bind.conf` holds `net.ipv4.ip_nonlocal_bind = 1`,
  so nginx can bind its IP before the network has it (`sysctl net.ipv4.ip_nonlocal_bind`
  prints 1). nginx has no fixed IPv6 `listen`, so the IPv6 twin is not needed; add it
  if one is ever written.
- `/etc/systemd/system/nginx.service.d/restart.conf` sets `Restart=on-failure` and
  `RestartSec=5s` (`systemctl show nginx -p Restart` prints `Restart=on-failure`).

The `listen` lines were left as they are on purpose: changing `listen
135.181.96.122:80` to `listen 80` in the shared file would change which site
answers a request whose name matches none of them.

### 7. Watch every site from outside (UptimeRobot, done 7 Dec)

The 4 Dec outage went unnoticed for 11.5 hours, and it took down all seven sites on
the VPS, not only this one. A check from outside the VPS catches nginx down, the
whole VPS down, a firewall change and a Cloudflare or DNS problem; nothing running on
the VPS can report the VPS itself being down. Nothing changes on the server: it is
all done in the UptimeRobot dashboard, and seven monitors fit the free plan.

1. Sign up at uptimerobot.com and confirm the email.
2. Alerts: the account's email is a contact already. Install the UptimeRobot app on
   the phone and sign in for push alerts. Telegram is under Integrations, but may
   need a paid plan; check before relying on it.
3. One monitor per site, with **+ New monitor**: type HTTP(s), the URL below, a
   friendly name, interval 5 minutes (the free plan's shortest), the email and
   phone ticked as alert contacts.

   ```
   https://ethroundtrip.com/
   https://firstcall.cloud/
   https://homevault.pro/
   https://indexerscore.com/
   https://nemax.tech/
   https://nomadlife.pro/
   https://urlreporter.com/
   ```

   Leave out the `www.` names: they redirect to these (all but
   `www.indexerscore.com`, which serves the site itself). firstcall.cloud answers
   302, which counts as up; a 5xx (Cloudflare's 521, nginx's 502) or no answer is down.
4. Test an alert: add a throwaway monitor on `https://ethroundtrip.com.invalid/`;
   the email and the push should arrive within 5-10 minutes. Then delete it.

ETH Roundtrip's `/` is the landing page, served by nginx from disk, so green means
nginx is up, not that the ledger behind `/app` is running (nginx asks for the
password before it reaches the app, so a 401 proves nothing either). Monitor 2 below
watches the app itself.

#### Monitor 2: the app itself (done 7 Dec)

The app can be down while nginx and the landing page are up: on 7 Dec apt restarted
it under Node 24 before better-sqlite3 was rebuilt, and it exited at once. This
monitor logs in past nginx's password and asks the app for its version, so it goes
red when the app does. It logs in as a user of its own, so your password is never
handed to a third party and its login can be removed alone.

1. Find nginx's password file:

   ```bash
   sudo grep -n auth_basic_user_file /etc/nginx/sites-available/all-sites.conf
   ```

2. Add a user `uptimerobot` to that file (the path from step 1: ETH Roundtrip's block
   names `/etc/nginx/.htpasswd-aave`; the other sites use other files). **No `-c`**: it would empty the file and remove your own login.
   `htpasswd` comes with `sudo apt install apache2-utils` if it is missing.

   ```bash
   sudo htpasswd /etc/nginx/.htpasswd-aave uptimerobot
   ```

   No reload is needed: nginx reads the file on each request.

3. In UptimeRobot, **+ New monitor**: type HTTP(s), URL
   `https://ethroundtrip.com/api/version`, interval 5 minutes, and under the advanced
   settings HTTP authentication **Basic** with `uptimerobot` and that password. Up is
   a 200 with the app's version; a 502 is nginx with no app behind it.

Watch for:

- **fail2ban:** a wrong password in the monitor is a run of failed logins, and the
  `nginx-http-auth` jail bans UptimeRobot's servers for it. A monitor red from its
  first check is the password, first.
- **Cloudflare:** Bot Fight Mode can challenge UptimeRobot. A 403 or 503 on the
  monitor while the site opens in a browser is that.
- **The free plan:** if it offers no HTTP authentication, the alternative is an nginx
  location that serves `/api/version` alone without the password (it shows nothing
  but the version number), added to ETH Roundtrip's block in `all-sites.conf` with a
  backup, `nginx -t` and a reload as in step 2.

To remove the monitor's login later: `sudo htpasswd -D /etc/nginx/.htpasswd-aave uptimerobot`.

A new site on the VPS needs its own monitor. To list what nginx serves and what each
answers, on the VPS:

```bash
for h in $(sudo grep -Rho 'server_name[^;]*' /etc/nginx/sites-enabled/ | sed 's/server_name//' | tr ' ' '\n' | grep -vE '^$|^_$|[~*]' | sort -u); do printf '%-35s ' "$h"; curl -s -o /dev/null -m 10 -w '%{http_code}\n' "https://$h/"; done
```

The bare IP answers `000` by design: no site serves HTTPS for it.

## To build next

Nothing is on the list. Everything planned is built: on 9 Dec the 404 for a PATCH to a
missing trade, dropping `eth_price` and gas on chain as a hint (`2378728`), and the API
requiring the asset (`cca35b2`); before that, Onchain Data checking each stage against
its transaction (7 Dec, 3.1.2) and the wallet everywhere (26 Nov). The gaps weighed on
26 Nov were all answered as not needed (no tranches, no repay-and-keep, no rewards, no
Multiply loops, longs rather than shorts). New ideas go here.

## Known limits and loose ends

Accepted for now, worth knowing:

- **A command may be answered twice after a restart.** When the app stops in the
  middle of a reply, the bot rewinds to that command so nothing is lost. That command
  can get its answer twice.
- **The gas hint says nothing in three cases:** a transaction sent by a smart-contract
  wallet (a Safe) or a relayer, since its sender is not the wallet; one whose check
  could not be made (Etherscan busy) until the card's Check again; and its dollars
  wait for ETH's close, out at 00:00 UTC the next day, so a stage from today shows
  the ETH alone.
- **Saving a goal on an old price:** with no recent price, the alert's direction
  (rise or fall) comes from the purchase price. The alert window now says so.
- **Not demonstrated, so not fixed:**
  - On the very first visit to Alerts, a stage save landing during the list's first
    request might leave it on "Loading alerts" until the next visit.
  - Two copies of the app refreshing rates at once: one could write an older
    stand-in over a real rate the other had just written. The next refresh corrects
    it, so at worst it lasts an hour.
- **Bug hunt coverage:** on 20 Nov every area was hunted: Stats, CSV and PDF;
  alerts; trades; Telegram; the database; the interface and pagination; the price
  banner; the landing page; the upgrade from 2.1.7; exchange rates; the API; the
  config and shell scripts; cbBTC end to end; keyboard, screen reader and phones.
- **Version:** 3.1.3 went out on 9 Dec, and the rule is one release a day. Work from
  the next day goes under `## [Unreleased]` and gets the next number.

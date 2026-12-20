# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versioning follows [SemVer](https://semver.org/).
Under each heading the entries are grouped by where they show: All tabs, Trades tab, Stats tab, Alerts tab, Wallets tab, Telegram bot, Landing page, Server, scripts and docs.

## [4.2.1] - 2026-12-20

Net gain shows its percentage on the trades being held.

### Added

#### Trades tab

- **Net gain carries its percentage in brackets on a HOLDING trade**, a gain or a loss: the gain over what the asset cost (a short's, over what its sale brought in), as an alert's Gain (%) has it. On Onchain Data's rows too.

### Changed

#### Trades tab

- **The `est` chip is gone from Net gain:** the status pill already says the trade is open. The amber one, for a trade whose own exchange rate is not fetched yet, reads `no rate`.

### Fixed

#### Trades tab

- **A short bought back and not repaid yet was estimated up to about 15 cents off what it closes at:** its interest was priced to more decimals than are owed and repaid. The header's Open positions and the CSV's estimate had the same.
- **On a phone, some Net gain figures sat 4px short of the values above and below them.**
- **A slipped digit in a long's Amount received or Amount spent is flagged as you leave the field:** 65,000 received for 2 ETH was priced at $32,500 in the hint and refused only at Save.
- **An error about two figures clears when either is put right:** "Check the amount and the ETH" stayed on the quantity, naming the old price, after the amount was corrected.
- **Days counts on in a tab left open past midnight:** the estimates moved to the new day's interest while Days and Running for stayed on the day before.
- **The table no longer runs past its panel's right edge on a wide screen** while a Net gain carries a chip (`no rate`, `old price`).

## [4.2.0] - 2026-12-13

Price alerts can be set as a gain on the trade, in percent or dollars, as well as a price.

### Added

#### All tabs

- **Online Docs at /docs**, opened from the new **?** button in the header: short how-to steps with screenshots in light and dark, contents on the left and a search (/ or Cmd/Ctrl+K). Open without signing in.
- **Settings > Telegram: link a chat by QR code**, one for a private chat and one for a group, in place of the code to type and its two buttons: a phone's camera opens Telegram on the chat, or on the group to pick, with the code already in it; on the phone itself the code is tapped. The typed code is left only for when no QR code can be made.

#### Trades tab

- **Price alert: set the goal as a gain on the trade**, a percentage (+10%) or dollars (+$500) after interest and fees, beside the market's price as before; a loss works as a stop. The window shows the price that reaches it and how far that is from now, above the message as it will read; the goal is saved as that price, worked out on today's interest.

#### Landing page

- **A Docs link in the header**, to the Online Docs, and the app's **?** button beside the theme button, which opens them in a new window (on the 404 page too).

#### Server, scripts and docs

- **better-sqlite3's build is approved in `package.json`** (`allowScripts`, by name so every version is covered): newer npm skips the build of a package not approved, and a fresh install or a Node upgrade would have left the server unable to open its database.
- **`scripts/shoot-docs.mjs`** retakes the docs' screenshots from a throwaway demo ledger, with headless Chrome.

### Changed

#### All tabs

- **Settings: the shortcut of the card being read is marked**, in the accent, as the page scrolls or when one is pressed, and a shortcut lights up under the pointer; the hover was the colour of the bar behind it and showed nothing.
- **Sign-in: Sign in with a passkey carries a red fingerprint**, as the Mac's Touch ID prompt does, in place of the key, so the second way in is seen at a glance.
- **Confirm it is you: Use a passkey carries the same fingerprint.**
- **Every tooltip shows at once**, drawn by CSS: the header's Online Docs, theme and Account buttons, the ticker's price age, the alert bell and a trade's full quantity, and the landing page's and docs' theme button; a native title took about a second and never showed on a touch screen.
- **The light and dark button sits beside the account button**, no longer a wide gap away.
- **Settings > Telegram: the two QR codes stand further apart**, so a camera held to one does not read the other.
- **Settings > Telegram: Unlink looks like a button and Alerts go here like a chip**, so what can be pressed shows.
- **Settings > Telegram: Unlink asks first**, naming the chat and, when it takes the alerts, where they go next; one click stopped them.

#### Trades tab

- **Price alert: the message preview's closing lines stand out**, Worth and Gain in the text's own colour below the trade's details, each gain green or red by its sign; and Gain $ is offered before Gain %.

### Fixed

#### All tabs

- **Settings > Telegram: a group upgraded to a supergroup stays linked.** Its new id was not followed, so its commands were ignored and its alerts refused forever; the link now moves with it.
- **Settings > Telegram: the QR codes stay while they work.** A chat linked just before Link another chat dropped the new code as "Linked"; a code made in another tab left a dead one showing; a clock running fast hid them early.
- **Settings > Telegram: a chat unlinked elsewhere is read again** instead of answering "No such chat." on every try.

#### Trades tab

- **Price alert: a gain goal on a euro trade was worked out on the purchase's rate** whenever today's was not in yet, a whole currency move off: +$500 on 30,000 EURC fired reading -$3,140.70. Today's rate is asked for first, as the send asks it, and without it the goal is refused.
- **Price alert: a short's -100% stop was refused** as "a price of nothing"; a short can lose its whole sale and more, so only a long is held to it.
- **Price alert: break-even read "+$0.00"** in the toast; a figure that prints as zero carries no sign.
- **A pasted typographic minus (−5) was dropped**, saving a stop as a target; it is read as a minus.
- **Price alert: a gain goal typed as today's gain waited for a fall** on a small holding (0.1 cbBTC, 0.05 ETH), where a cent of gain spans several of price, and fired below the goal: +$496.63 asked, +$396.63 sent. It is today's price now, waiting for a rise (a fall on a short).
- **Price alert: a short's price goal was never checked as it was typed**, so "3.500" for $3,500 went unremarked until Save; it is held to its market's range and price now, as a long's.
- **Price alert: a slow read of the alerts could put back a goal** just saved or deleted, or one read earlier over a newer one; it is dropped when a newer read or a write overtook it, as the Alerts list's already was.

#### Landing page

- **Back to the landing page showed the old theme** after switching it in the docs or the app; it is read again (`landing/theme-sync.js`, a file so nginx's script hashes are untouched).
- **Phone header:** the menu's three links fit on one line again, the 404 page's header keeps one row (Sign in, as on the landing page), and on a 320px phone the ? gives way to the menu's Docs link.
- **Screen readers heard the header buttons' names twice** while their tooltip showed (the app's tooltips too); the hero's heading and first button are inside the main landmark; without JavaScript the theme button is left out rather than drawn empty.

#### Server, scripts and docs

- **Online Docs: corrected steps and behaviour.** Confirming the email, sign-up closed, a part sale (Sold, not Holding) and the theme button now read as the app does; contents light the section clicked; search results close on leaving them and read to a screen reader; the page follows the system theme.
- **`scripts/shoot-docs.mjs`** opens the demo trades' year (it broke from 2027), stops its server when killed by PID, removes its temp folder, refuses an unknown shot name and prints the demo password.

## [4.1.0] - 2026-12-11

Privacy mode: the summary's figures hidden behind an eye, remembered in the browser; the sign-in pages' buttons made compact, with icons.

### Added

#### Trades tab

- **Privacy mode: an eye after Open positions hides the summary's figures**, and the same eye hides Stats' overview tiles; the dots carry no gain or loss colour, and the Est. gain lines go too. Remembered in this browser across Log out and sign-in, and followed by other open tabs; trade rows and Stats' tables stay visible.

### Changed

#### All tabs

- **Sign-in pages: each button is sized to its label with an icon before it**, rather than the card's full width, and Sign in with a passkey is an outlined button with a key beside Sign in (under it on a phone), edged in the dark theme like the fields above it; it read as a line of text. While a request runs every button on the screen is dimmed, the passkey's and Send a new link's included.
- **Sign-in pages: the buttons are centred in the card**, and the screen's links sit under it, Forgot password? at its left edge and Create an account at its right, with About ETH Roundtrip centred further down.

### Fixed

#### All tabs

- **Sign-in pages: a second press as a sign-in succeeded opened a second session**, left open until it expired: the buttons came back on while the ledger loaded. They stay dimmed until it has.
- **Sign-in pages: Forgot password? pressed during a slow sign-in** drew a Send the link that ignored its click without a word. A new screen now starts ready.
- **Sign-in pages: on a phone the logo sat at the left edge** instead of centred over the card.

#### Server, scripts and docs

- **No email left the VPS:** Gmail's port 465 timed out there. Mail now goes over port 587 with STARTTLS required and the certificate verified, never in plain text.

## [4.0.1] - 2026-12-10

Wallets moved into the account menu, Settings gained shortcuts, and the fixes of two bug hunts over the accounts work, every finding fixed, low ones included.

### Added

#### All tabs

- **Settings has a shortcut to each card beside its title**, which stays under the header as the page scrolls (not on a phone), and the view is 30% narrower: its forms left most of each card empty.
- **The account menu has an icon on each item**, and Log out is red, behind a divider.

### Changed

#### All tabs

- **The logo is green** (#008000) instead of purple: the header, the browser tab's icon, the home-screen icon and the Statement PDF.

#### Stats tab

- **The Stats title sits beside its year tabs**, on one line, rather than on a line of its own above them.

#### Wallets tab

- **Wallets moved from the nav to the account menu**, beside Settings; the nav keeps Trades, Stats and Alerts. `#wallets` and `#settings` still open it, and the account button is highlighted while it shows.

#### Landing page

- **The landing and 404 pages are green**, the logo's #008000: the buttons (How it works a lighter green), the badges, the step numbers, the washes behind the sections and, in the dark theme, the background. The social preview is redrawn to match under a new name (`og10.png`), since X, LinkedIn and Telegram keep a preview by its address.

### Fixed

#### All tabs

- **A view chosen from the nav or the account menu opens at its top;** it kept the last view's scroll, so Wallets opened from halfway down Settings started halfway down.
- **Settings' passkey rename box and the Confirm it is you password had no label** for a screen reader, shared as their ids were with Profile's and the Password card's fields; the window's error was read as "At least 10 characters.". Each field's id names its form now.
- **A chat linked after another was unlinked never showed in Settings:** the page waited for the list to grow and kept offering the spent code. It now looks for a chat it did not know when the code was made.
- **Choosing Wallets or Settings in the account menu dropped focus to the page;** it goes back to the account button.
- **A remembered session could be signed out after confirming it is you** or changing the password: a slower request answered afterwards set the old cookie back. It now sends its cookie only while it is still the session's.
- **Adding a passkey asks the device once**, straight after the click; if the ten minutes of proof have run out, Confirm it is you comes after it and the same passkey is saved. It asked the device again after the proof, a prompt Safari may refuse that long after a click.
- **A Telegram link code the server voided leaves Settings:** after a password change, a device signed out, or a code sent from a chat already linked, the card went on offering it for ten minutes.
- **Back with Confirm it is you open closes it;** it stayed over the view behind and still ran the action.
- **A long chat title wraps** in Settings, rather than making the page scroll sideways on a phone.
- **A passkey's name drops invisible characters** (zero-width, bidi) and is cut on whole characters, never mid-emoji.
- **Sign-in pages:** Check your inbox no longer says "check spam" twice, takes focus on its heading, and a reload after signing up no longer opens the form again; a link that has expired offers Ask for a new link and Back to sign in.
- **The account menu tells a screen reader who is signed in.**
- **Log out in a tab drawn for another account signs nobody out:** clicked in the second before another tab's sign-in reloaded it, it signed that other account out. The tab reloads as whoever is signed in.
- **A page that could not read its account as it loaded still names it** from the first answer that lands, and starts over on another tab's sign-in; until a retry worked it named none, so a sign-in elsewhere took its writes.
- **A ledger page put back by the browser's back-forward cache loads again**, so Back after Log out cannot show it as it was.
- **Signing a device out in Settings leaves focus on the card's heading;** it fell on the first button left, often this device's own Sign out, one Enter away from ending the session. A passkey renamed keeps focus on its own Rename.
- **A request that gets no answer says the server could not be reached**, on the sign-in pages and in Settings, rather than the browser's "Failed to fetch"; a proxy's error page reads "try again in a moment", not "Request failed.".
- **A passkey the device made but the ledger did not keep is dropped from the device** (where the browser can): Confirm it is you closed, or the save refused, left one offered at every passkey sign-in and refused there. The card now says it was not added.
- **Settings > Signed-in devices lists this device first, "In use now"**; written at most every five minutes, its last use read minutes old and sorted it under the others.
- **Profile shows the name as saved**, trimmed and without invisible characters, not as typed.
- **Sign-in pages:** Forgot password and Create an account are history entries, so Back returns to Sign in and a reload stays put; the password's "At least 10 characters." no longer vanishes on the first submit; a link cut short says so at once instead of opening Sign in; `/app#settings` and `#summary` come back to Wallets and Stats after signing in.
- **A confirm link opened a second time says to sign in if it worked**, not only to sign up again, which mailed "you already have an account". The reset page and mail say the passkeys and Telegram chats go too.

- **Settings' password change no longer uses up Confirm it is you:** new passwords refused as too short or not matching, under the right current one, locked both for a quarter hour.
- **Removing the last two passkeys from two copies of the app at once leaves one** on an account with no password; each counted the other's still there.

#### Trades tab

- **Typing a letter in the wallet picker jumps to the wallet of that name**, as in the other pickers; it matched the wallets' ids and did nothing.
- **Pressing the year already shown keeps the page and an open stage form**; it went to page 1 and closed a form open on page 2, losing what was typed.

#### Alerts tab

- **A test message refused for want of a linked chat no longer makes the first test after linking one wait.**
- **A goal saved while the other copy of the app deletes or sells its trade is refused as such:** the delete answered "That wallet was deleted", and the sale showed an armed goal that was closed a moment later.

#### Telegram bot

- **A bare `/start` from a chat not linked yet is told how to link it** even after other commands; only a chat's first message of the run was.
- **An alert sent late, at the price its goal was reached at, takes a euro loan's rate from that day too**, and names the day: it took today's, so a goal reached at 1.10 and sent at 1.25 read -$2,340.00, not -$840.00.
- **A chat unlinked while the bot was answering it gets nothing more of the account:** each chat's link was read once per batch, so a `/holding` after the unlink still sent the positions. A `/watch` report no longer goes to an account switched off during the same round.

#### Server, scripts and docs

- **The wallets rebuild handed out the ids of wallets deleted before 4.0.0 again**, so a page still holding one named another wallet; it keeps the highest id ever used now.
- **A trade naming a wallet that does not exist is refused as a missing wallet**, not as "a wallet of another owner".
- **`/api/version/`, with a trailing slash, answers without a session** as `/api/version` does; an uptime monitor's URL ending in a slash was refused.
- **A passkey sign-in refused to a switched-off account no longer marks the passkey used**, and failed passkey sign-ins and proofs are logged in `auth_events` as password ones are.
- **A signed-in reader's passkey calls are limited per account**, not with strangers' passkey sign-ins from the same address; only known transports are stored. Link codes are limited to ten tries an hour (`link:user` was never applied).
- **The rate service's last problem, shown to every account, no longer names the day one account asked about.**
- **`claim-legacy.mjs` stops on a config file it cannot read**, which read as one naming no chat; stores the group as "Telegram group" without `TELEGRAM_CHAT_NAME` (it was "your chat"); names the wallet a refused claim clashed on and no longer prints "Rows given to it" above the refusal; and takes `-h`.
- **The scripts refuse a flag given twice** (`--email a --email b` acted on b). `audit-hashes.mjs --user` reads an address as the server does and `--user=` as the other scripts do.
- **`account.mjs list` tells an account waiting for its setup link from a sign-up waiting for its mail**, and `setup-link` says when `APP_BASE_URL` is unset and the link's address is a guess.
- **`account.mjs disable` and `revoke-sessions` void the account's Telegram link code**, as Settings' sign-out does; one made before `disable` linked a chat again after an `enable` within its ten minutes.
- **An account name drops invisible characters** (zero-width, bidi overrides, control characters), as a passkey name does: a name of zero-width spaces was accepted as a blank-looking one, and an override reversed the bot's "Linked to" reply and `account.mjs list`.
- **`claim-legacy.mjs` makes no new account on a ledger already claimed:** run there with another address, it made that account and linked config.env's chats to it.
- **Sign-ins that work no longer count towards their address's limit:** thirty from one office address in a quarter hour, or fifteen by passkey, locked every account there out. Wrong passwords still count.
- **`set-side.mjs` and `set-platform.mjs` dry runs leave a ledger from before 4.0.0 as it was**, as `claim-legacy.mjs` does: they upgraded it to accounts, and the release still serving it then failed every save with "needs an owner".
- **Without email set up, sign-up, Forgot password and Send a new link say no email can be sent** (503, the same for every address); they promised one that never came, and a sign-up made an account nothing could confirm.
- **The caches kept in memory for the life of the server are capped** (Etherscan's blocks, a node's days and block times, the bot's per-chat notes): they grew with every search and chat until a restart, and the node search walked its block times each time.
- **A switched-off account's alerts are no longer judged or priced on every sweep**; they wait, as before, until it is switched on.
- **`account.mjs create` racing a sign-up for the same address says so in a sentence**, not SQLite's stack trace.

### Removed

#### Landing page

- **The closing "Open the ledger" panel** and its Ask for Access button; the hero's button opens the ledger.

### Security

#### All tabs

- **Changing or resetting the password voids every link made before**, a setup link from `account.mjs` included: one printed earlier still set a password of its holder's choosing after the owner changed theirs, and signed the owner out. A setup link that replaces a password now mails the owner.
- **Signing in with a new sign-up's password answers "confirm your email first" whether the address was free or not.** It read "do not match" for an address with an account, so a sign-up then a sign-in said who had one.
- **A sign-in under way when the password was reset or changed opens no session** with the old password.
- **Signing one device out in Settings voids a Telegram link code not used yet**, as signing all the others out does.
- **A device signed out while it was changing the password changes nothing;** the change landed anyway, signed the owner out everywhere, and only that device knew the new password. Adding a passkey is held to the same rule.
- **A ledger left open is signed out once idle:** the page's own price poll counted as use, so a tab on screen never reached its 12 idle hours (30 days with Remember me).
- **A switched-off account gets no session however it signs in:** a passkey sign-in checks the account before the signature, and `account.mjs disable` landing in between left a session that `enable` brought back.
- **The ledger's page asks for a sign-in however its path is spelt:** `/%69ndex.html` and `/./index.html` served its shell to anyone (no figures, which come from the gated API).
- **Log out that gets no answer, or a server failure, says you are still signed in** and stays; it went to the sign-in page as if done, and the session lived on for the next reader of the browser.

#### Wallets tab

- **A search or check of a wallet another account also saved reads the chain for itself.** It was answered at once from that account's read, which told the second account that someone else holds the address and which of its transactions they had checked; an edit could also keep a searched hash on the other account's check.

#### Server, scripts and docs

- **The sign-in, sign-up, mail and passkey limits count an IPv6 address by its /64.** Counted per address, a server sending from a new address of its /64 each time guessed passwords with no limit at all; Cloudflare passes IPv6 clients on as they are.
- **Releases from before wallets (2.2.0 and older) cannot start on a 4.0.0 ledger either:** the 4.0.0 guard, on `idx_wallets_name`, missed them, and 2.2.0 started and served every account's trades with no sign-in. It stops now on `idx_trades_borrow_date`, a view; the index is `idx_trades_by_borrow_date`. **4.0.0 itself cannot start on a ledger 4.0.1 has opened**: roll back with the backup taken before the update.
- **`set-platform.mjs` and `set-side.mjs` take `--user <email|id>`, and need it on a ledger of several accounts.** Run over all of them they set and listed every account's trades, and a mistyped `--etherfi` id wrote another account's.
- **`/api/fx/status` no longer sends when the shared rate service was last asked** (`lastTriedAt`, `cooldownUntil`): it moved when another account saved a euro trade, so one account could time another's saves.
- **A sign-up never confirmed is deleted once it is a week old and its last link has run out:** every address, name and password hash typed into the form was kept for good. An account a script made, or one holding trades or wallets, is kept.

## [4.0.0] - 2026-12-10

Accounts: every reader signs in, and sees only their own trades, wallets and alerts. A major version: the API needs a session and the database gains owners. **Never run an older release on a ledger 4.0.0 has opened.** NEXT.md has the cutover, in order.

### Added

#### All tabs

- **Sign in** at `/login`, with email and password (Remember me for 30 days) or a passkey. Sign-up, behind `REGISTRATION_ENABLED` and off by default, confirms the address by email; **Forgot password** mails a reset link. Every link works once and carries its token in the fragment, never in a server log.
- **An account menu** after the theme switch: name, email, Settings, Log out.
- **Settings** (`#account`): the name; the password; passkeys (add, rename, remove); Telegram chats; and the devices signed in, each of which can be signed out. Adding or removing a passkey, making a Telegram link code or choosing the alerts chat asks for proof from the last ten minutes. A password reset signs every device out and removes the passkeys and linked chats; the owner is mailed when a passkey or a chat is added.
- **Each account's data is its own.** Trades, wallets, alerts, hashes, Stats, the CSV and the Statement read one account's rows; another account's ids answer 404. Two accounts may save the same wallet and paste the same hash.
- **A tab open under one account reloads** when another signs in or out in the same browser, and its requests are refused meanwhile, so it never writes into the other's ledger.

#### Alerts tab

- **Alerts go to your account's chat.** Link chats in Settings > Telegram with a code sent to the bot; one of them takes the alerts. Until one is linked, a goal waits, armed.

#### Telegram bot

- **One bot for every account:** `/start <code>` (or `/link <code>` in a group) links a chat to the account that asked for the code, and the chat then answers `/holding`, `/summary` and `/watch` for that account alone. Chats nobody linked are ignored. `/watch` is per chat.

#### Landing page

- **A Sign in button**, and the copy says each ledger is private to its account.

#### Server, scripts and docs

- **`auth.js`, `passkeys.js`, `mail.js`, `tglinks.js`:** sessions in an HttpOnly cookie, scrypt passwords, limits per address and IP, passkeys (@simplewebauthn/server), Gmail SMTP (nodemailer); `ETHROUNDTRIP_MAIL_DIR` writes mails to a folder instead.
- **`scripts/claim-legacy.mjs`** gives a ledger from before 4.0.0 to its owner's account and links `TELEGRAM_CHAT_ID` and `TELEGRAM_OWNER_ID`; **`scripts/account.mjs`** lists accounts and makes one-time setup links, switches accounts off and on, and signs them out.
- **`scripts/check-auth.mjs`**, the fifth suite: sign-up, sign-in, sessions, passwords, passkeys through a software authenticator, two accounts kept apart, and the scripts.
- **`audit-hashes.mjs --user`** checks one account's hashes.

### Changed

#### Server, scripts and docs

- **Every `/api` route needs a session** but `/api/version` (public now, for an uptime monitor) and sign-in's. The owner of a new row comes from the session, never the request.
- **`TELEGRAM_CHAT_ID` and `TELEGRAM_OWNER_ID` no longer route anything;** only the claim script reads them.
- **Wallets are unique per account:** the table was rebuilt with an owner, so a name or an address taken by another account is no refusal.
- **Node 20 or later.**
- **A release from before 4.0.0 will not start on a ledger 4.0.0 has opened** (it stops on `idx_wallets_name`); it used to start, unguarded, and send every account's alerts to one chat.

## [3.1.3] - 2026-12-09

### Added

#### All tabs

- **The header's ticker shows PSOL** on a row of its own under SOL, with its 1h, 24h and 7d moves; the header is 16px taller to hold the fourth row.

#### Trades tab

- **A stage with a stored hash says what its transaction cost in gas,** under its Costs & Fees or Gas fee field while you edit it: "Gas on chain: $6.00 (0.002 ETH)", at ETH's close that day, a rollup's L1 fee included. A hint only, never filled in: a swap's cost also holds the DEX's fee, which no receipt states. Nothing is said when a relayer paid the gas.
- **A Sell date column after Sell price,** sortable, so a trade's exit day reads without opening it; a dash until the sale is recorded. Wallets > Onchain Data's tables carry it too.

#### Stats tab

- **By Platform shows each app's share of every column that adds up:** Closed, Borrowed, Interest paid and Fees paid each carry it in brackets beneath the figure, on the Stats tab and in the Statement PDF. Each is the figure over the column's Total, rounded on its own, so equal figures read the same share.

#### Telegram bot

- **`/price` and `/watch` include PSOL** after SOL, and `/help` names it; paste the new `/` menu into BotFather.

### Changed

#### All tabs

- **The page is wider,** 1320px from 1180px, so the Trades table's nine columns fit; where a table still does not, it scrolls inside its panel up to 1380px wide.

#### Trades tab

- **Each year keeps its own History chips,** status and platform, All included: Closed and Morpho picked on 2026 stay there while 2025 opens on its own, or on All. Saved in the browser as before.
- **The year picker on Trades and Stats is a segmented control,** a rounded track with the chosen year a lighter segment, in place of the folder tabs; it stays left above the panel, which now has a top border of its own.
- **OPEN is now BORROWED,** on the status pill, the History chip (All, Closed, Borrowed, Holding) and in the CSV's `status`: it is a loan with no position, before the first swap or after the second and not yet repaid, and "Open" read beside Holding as an open position. The chip's tooltip says so. Same colour and filter; the API and saved filters keep `OPEN`.

#### Stats tab

- **By currency lists EURC last,** after the dollar coins, on the Stats tab and in the Statement PDF; ranked by net gain it sat between USDC and DAI.
- **The Statement PDF runs to two pages:** By month closed in one column, newest first as on Stats, on the first; By currency and asset on the second, under the same header, both pages numbered. Two columns of months read as a year that stopped in September.
- **The Statement PDF's second page opens with By Platform,** as on Stats but over the year's closed trades only, so without Open: closed trades, borrowed, interest, fees, average hold, net gain and annualized return per app, and a Total its rows add up to.
- **Stats' cards are titled By Wallet, By Asset, By Currency and By Month closed,** matching By Platform; in the Statement PDF By Currency and By Month closed too, its currency card reading By Currency and Asset.
- **Fees paid no longer says "not recorded":** By Platform's chip and the line under Total fees paid are gone, on Stats and in the Statement PDF; a fee left blank simply adds nothing. A trade's own card still marks its blank fee.
- **The note on dollars names the one figure that is not:** "Every figure is in US dollars, except the grey EURC total beneath its Borrowed figure.", on the Stats tab and in the Statement PDF.
- **The Statement PDF's best and worst tiles give their second figure a line of its own:** the coin and date, then the annualized rate (now "(annualized)") under a dollar figure, or the dollars under a rate. Run together with a dot they wrapped mid-phrase.

#### Landing page

- **The Borrow step's status reads BORROWED,** and the lifecycle runs "from borrowed, to holding, to sold, to closed", as the app now prints it.

### Fixed

#### All tabs

- **The price ticker refreshed on every other poll only:** a price fetched on one poll was still inside the cache window at the next, so the header and every estimate moved every ten minutes, not five. Each poll gets a fresh price now.
- **An estimate never said "old price" once the page lost the server:** it kept the server's last verdict for good. The page now judges a price's age as it draws, so the chip and the hero's line appear once the price is past the freshness window.
- **"ETH Roundtrip" wrapped to two lines in the header between 761 and about 950px:** the ticker keeps only 24h up to 960px now, and the header's gaps narrow there.
- **The narrowest phones' tighter ticker gap did nothing:** it was set on rows that have no box; on the ticker it leaves a six-figure BTC 12px to spare, not 4.
- **A figure just under a half at its last place lost its minus:** one standing for -0.05 printed "0.1%", grey, with no minus, on the page, the Statement PDF and in Telegram. Sign and colour now come from the digits as printed, by one shared test.

#### Trades tab

- **A trade's dates no longer run under the Amount column:** short of room, the table squeezed the Trade date to one date's width; the range now stays whole and the table scrolls.
- **A year picked or tabbed to stays in view,** on Trades and Stats when the years overflow (a phone, a long ledger): it is centred, where it sat half-hidden under the edge's fade; and in Windows' high-contrast mode the chosen year is outlined.

#### Stats tab

- **Fetch rates lost focus when every rate came in** after the Trades tab had been drawn: it went to the hidden Trades year tab and fell to the page. It lands on Stats' own year tab now.
- **A failed Fetch rates left focus on the page:** the busy button was disabled, which drops focus, and only a successful run put it back. It stays focusable while busy and ignores a second press.
- **A breakdown's Total floated mid-row on a phone when it had a "no rate" chip:** the word and the chip were two items of the cell's row; they now sit together at its edge, as each name above them does.
- **The CSV wrote SOLD for a short bought back and not yet repaid,** where its pill reads REBOUGHT; a short's sale is its first swap, so SOLD read as the position just opened. It writes REBOUGHT now.

#### Telegram bot

- **`/price` and `/holding` listed three markets as "BTC or SOL or PSOL",** and `/holding`'s "not counted" note ran its reasons together with commas; they read as sentences now ("BTC, SOL or PSOL", "... and 1 without a SOL price").
- **An old `/unwatch` stopped the reports even after a later `/watch`** in the same batch, typed while the app was down or past the ten-command limit; the later one now wins.
- **`ETHROUNDTRIP_BOT_POLL_S=0` held the bot's poll at 50 seconds,** not the 1 it is documented to clamp to, as did anything under half a second; every number is clamped to 1-50 now, and only a blank or a non-number means the default.
- **`/summary` is headed "Summary, all time":** its figures cover every trade, as the page's All tab, while the page opens on the current year; under a bare "Summary" they differed with nothing to say why.

#### Server, scripts and docs

- **`/api/prices` served prices it marked stale** rather than ask again, when `ETHROUNDTRIP_ALERT_POLL_MS` was under 150 s; its cache window now stays inside the freshness window.
- **The API saved a trade's asset as ETH when a request named none:** a new short, or a long's first purchase, sent without `asset` took the column's default, so a SOL purchase could pass as ETH. It is refused now ("Pick an asset."), as the page already required; later edits need not repeat it.
- **A PATCH to a trade that does not exist answers 404,** even with a body that would be refused; it answered 400 with a field to fix.

### Removed

#### Server, scripts and docs

- **The old `eth_price` table is dropped at startup,** unread since prices moved to `market_price`; a ledger from before that has its last ETH price carried across first. Do not run a release before 3.1.3 on a database 3.1.3 has opened.

## [3.1.2] - 2026-12-07

### Added

#### Wallets tab

- **Onchain Data checks each stage against its transaction:** a stage card with a hash says "Matches the chain", or shows each figure the chain has otherwise ("Amount spent: chain 30,012.40 EURC, you typed 30,021.40") with a **Use** button that saves the chain's, keeping the hash. A day that differs is shown, not offered; a hash that cannot be the stage (a swap within the coin, a failed transaction) is said. Get onchain data checks every stored hash too and lists those that differ, and each wallet and trade counts them. Nothing is changed unasked; each transaction is read once.

### Fixed

#### All tabs

- **Some figures on a half cent printed a cent low:** 43,539.25 EURC at 1.14 is 49,634.745, held by the computer as 49,634.744999…, so the card, the totals and the CSV said $49,634.74. Such a figure now rounds as written, to .75.
- **One failed rate lookup with the clock stepped back kept every rate asleep for hours;** the pause runs on a clock that only goes forward, as the prices' does.

#### Trades tab

- **A row left open on another year's tab held the table still:** with a 2025 trade open and the 2026 tab picked, a new price or rate no longer re-sorted Net gain until something else redrew it. Only rows on the tab drawn count now.
- **Setting an alert with an open short's row expanded redrew its Sold card with the buy-back's rows,** the sale's figures gone until the next redraw; the card the bell sits on is redrawn now.
- **A save refused as changed elsewhere quoted the raw value** ("it is now 33,500", "etherfi", "2026-09-02"); it reads as the card does: 33,500.00 USDC, Ether.fi, 2 Sep 2026.
- **The server named a refused field its own way:** a short's Rebought quantity as "ETH purchased", Amount spent as "Purchase amount". It uses the form's labels now.
- **Focus left the field being typed in when another trade's save landed:** the caret fell to the page, or after a new trade jumped to its Add. It stays, and a redraw no longer moves it from a stage's gas fee to its first figure.
- **Picking Short or Long on a trade already swapped was refused only at Save,** after the loan's fields were redrawn and typed in for it; it is said the moment it is picked.
- **Switching a loan between Long and Short kept its figure in the other unit:** 25,000 USDC left in the field saved as 25,000 ETH, and a 5 ETH short switched to Long as a 5 DAI loan. The field now holds what was typed for that side, or nothing.
- **A short picked on a saved long's Borrowed editor lost its picks:** after any redraw PSOL picked read "SOL borrowed"; Short, Long, Short again dropped the asset; a coin picked before Short came back as the saved one. Each pick is kept now.
- **Creating a short said "Add the purchase next"** and left focus on the page; it points to the sale and focuses the Sold card's Add.
- **Before an asset was picked, a quantity's error named ETH** ("ETH borrowed must be at least 0.0001." under Quantity borrowed); it names none, and the quantity is judged once the asset is picked.
- **A 31 Dec close was asked for before it existed,** on Rome's calendar an hour before the 00:00 UTC snapshot, and the refusal kept a day. It is asked for from then on, an early no again ten minutes later, and a coin with no history that day (PSOL before it existed) once a day, not every ten minutes; the page asks again for a close still missing a price.
- **A short repaid within a day or so read Interest cost 0.00 and its Gross gain low by the interest:** 10.0005 ETH bought back for 10 sold put all 30,001.50 under Cost of ETH sold, beside "Interest 0.0005 ETH", and Stats and the CSV counted no interest. The interest is costed apart however small; Net gain was right and is unchanged.
- **Short picked on a saved long's Borrowed editor started on ETH,** the long's unused default: a SOL short on Jupiter saved that way passed as ETH at $150, was estimated at -$165,141 for a -$6 position, and could not be switched to SOL once sold. It starts on SOL on Jupiter and Kamino and empty elsewhere, as a new short does.
- **Changing a sold trade's asset was refused for the sale's fee** on a trade from before fees were asked for, naming a field the Bought card does not have; it is asked only if the sale changes, and the error says to record it on the Sold card.

#### Stats tab

- **The Performance card had holes on a mid-width window:** three columns left gaps beside Average hold and Smallest gain in %. It takes four, two or one now.
- **No wallet and Not sold yet sat out of line in Stats,** 6px right of the wallets and 36px left of the coins above them; each has an empty mark the size of its neighbours'.
- **Stats' By asset tips spoke of longs only,** though a short is filed there from its loan; they, and the Borrowed tips by currency, platform and wallet, say a short counts at what it sold for.

#### Alerts tab

- **An alert sent late, at the price its goal was reached at, carried today's interest:** a short's "Owed then" was owed now. It is worked out on the day the goal was reached.

#### Wallets tab

- **The chain check counted rounding as a mismatch:** 5.09 typed for 5.0879 SOL, or 32,293 for 32,293.23, made most of the first real report's 22. A difference worth under $1 is now shown muted with its Use ("$0.34 apart") and not counted.
- **Get onchain data's report looked cut off:** each list scrolled in a 220px box of its own, easy to miss. The report now scrolls as one between its title and Close, in a wider window.
- **A SOL purchase made while the wallet held wrapped SOL was misread onchain:** Jupiter unwraps the wSOL it closes, so 100 SOL bought beside 5 wSOL read as 105 SOL in, and the search could pick another loop's purchase or the audit flag it. Wrapped and native SOL now count as one.
- **A Kamino loan that opened the position was misread onchain:** the ~0.03 SOL of rent for Kamino's records read as SOL moved, so a small SOL short's loan arrived 3% short and was not found, and a long's loan was ranked and audited as a swap. Rent for accounts a transaction opens is now set aside, as the network fee is.
- **On Solana, a cbBTC, WBTC or ETH purchase could be stored as the trade's repayment,** since none of them had a known Solana mint and the search could not tell the swap from a plain transfer; Portal's ETH and WBTC and Coinbase's cbBTC are now known there.
- **A purchase or sale made in native ETH could be stored as the trade's repayment or loan:** with no WETH moving, the search read it as a plain transfer of the coin, and the purchase was then never found. Such a swap is now known by its coin to the cent on its own days.
- **The hash audit let a repayment that is a recorded purchase stand,** calling it CHECK, and judged a hash shared by two stages of one trade only across trades; `--apply` now forgets such searched hashes. A purchase pasted onto a searched loan or repayment's transaction forgets that one too.
- **The audit called a Solana, Base or Optimism hash WRONG when the node knew no such transaction,** and `--apply` forgot it, though a node with no history that far back answers so for a real one; it is CHECK now.
- **A stage not found said "no transfer fits" when one did but was passed over;** it names that transfer and why (another trade's, another stage's, a recorded swap).

#### Telegram bot

- **A price service answering with a web page reached `/price` as the parser's error,** quoting the page; it says the service did not answer with prices.
- **`/help` and `/watch` spoke only of trades holding an asset;** they say open shorts count too.
- **`/summary`'s "ETH owed" line gave what is left to buy back,** less than owed when part of a short's loan was never sold, beside an alert's "Owed now" for the full amount; it reads "ETH to buy back" now, as `/holding` says.

## [3.1.1] - 2026-12-06

### Added

#### Trades tab

- **The `est` beside an open trade's Net gain explains itself on hover or focus:** what the trade would net if closed today, at today's price.
- **History filters by platform too:** a row of chips under the status chips - All, Aave, Ether.fi, Jupiter, Kamino, Morpho (and Not recorded while a trade has none) - with their logos and counts. Platforms combine with each other and with the status chips (Closed with Aave and Kamino shows closed trades on either); each count is what the table would show, and the choice is remembered.

#### Stats tab

- **Stats' By Platform shows each app's Interest paid, Fees paid and Avg hold,** the figures the per-app Performance cards held, which are gone: one table to compare the apps in, its Total matching the Performance tiles. A fee not recorded is flagged on its row; between 761px and 1,080px wide the table is drawn as cards, as on a phone.

### Fixed

#### All tabs

- **A percentage in the thousands was not grouped:** Stats' Biggest gain in % read `+4321.87%` beside `+$186.40`; every percentage is grouped like money now (`+4,321.87%`), on the page, in Telegram and on the Statement PDF.
- **Rates and holds on a half-way figure rounded two ways:** a 5.475% rate read 5.48% on the page but 5,47 in the CSV, and an Average hold of 1.15 days 1.2 on Stats but 1.1 on the Statement; all round as the page does now.

#### Trades tab

- **A recorded purchase can be switched between SOL and PSOL:** a PSOL purchase left on the SOL that Jupiter and Kamino start on could only be deleted and entered again. ETH still cannot be switched to or from either.
- **A long message beside a stage card's Save ran on one line behind the cards to its right,** pushing Save out of its card; it wraps inside the card, with the buttons below it.
- **The Amount column's logos wandered from row to row,** each as far left as its figure was wide (0.4459 against 25.0171); the logos now line up down the column, as the figures do.
- **A closed trade's Net gain sat a chip's width right of the estimates above it,** and an estimate marked "old price" or "no price" sat left of the rest; every figure and dash in the column now ends on one line, whatever its chips.
- **On a hovered or open row, `est` lost its pill,** drawn in the row's own hover colour; it keeps it now.
- **A stage card's long line ran past the card's edge:** "Cost of WBTC sold 18,981.02 USDT" reached its border, and "Total fees paid" with its "2 stages not recorded" went 10px over. The label wraps; the figure stays whole.
- **On a phone, each trade card's Trade date label stood 6px right of the labels under it and its Status 6px short of the values above,** on Trades and in Onchain Data; they line up now. The last card's Trade date rule no longer curves up at its left end.
- **On a phone, History's Holding chip took a line of its own,** even with one-digit counts; the four status chips now fit on one line with three-digit counts on a 360px screen, and sit two by two below that.
- **A stage form typed into while another save was on its way lost its figures** when that save moved the table to another page (widening History's filter, say); they are kept, and back when its page is turned to.
- **Pressing a History chip, sorting the table or picking a year closed an open stage form and lost what was typed into it,** even when its row stayed on the first page; the form now stays unless its row leaves that page, and a chip that adds or removes no row (Open at 0 beside Closed) leaves the page and the form as they were.
- **History's platform chips:** a saved filter with every app pressed loads as All once no trade lacks a platform; a Not recorded chip left on screen after its last trade got a platform works again, and letting it go no longer sends focus to the top of the page; the empty table no longer calls "no platform recorded" a platform; Tab reaches New trade before the platform row.

#### Stats tab

- **Stats' Borrowed column: a figure carrying "not sold" sat 60px left of the figures under it;** they line up now, Total included. On a phone, By currency's "$32,400.00" floated mid-row beside its "30,000.00 EURC", which ran past the card's edge; the coin line is back under its figure.

#### Wallets tab

- **Get onchain data searched no Solana stage once a wallet held a version-1 transaction** (sent since Solana's 15 Sep 2026 upgrade): the node refused it ("Transaction version (1) is not supported"), and that one refusal failed the whole search. Version 1 is read now; a transaction of a version newer still is skipped, the rest still match, and a stage not found says it may be that one.
- **A wallet rename that could not be saved showed its error above the name box,** a side effect of the fix above; it sits below it again.

## [3.1.0] - 2026-11-30

### Changed

#### Trades tab

- **A short is worked out as one:** it borrows the asset (ETH, cbBTC, WBTC, SOL or PSOL), sells it for a stablecoin, buys it back and repays the asset, gaining when the price falls. Until now Short was only a label on a long. Its cards run Borrowed (the asset, its quantity and APR), Sold (the quantity, the coin it is settled in, and the amount received), Rebought, Repaid; its interest is in the asset; its alert fires on a fall; `/holding` lists what it owes. The CSV gains a `side` column, and a short's loan and repayment are written as quantities.
- **Long or short can change only while nothing past the borrow is recorded,** with the amount entered again: it decides whether the loan is the coin or the asset.
- **A new purchase's asset picker starts on SOL on Jupiter and Kamino, and empty elsewhere, to be picked;** so does a new short's: started on ETH, a SOL purchase on Jupiter left on it was saved as ETH at $150, inside ETH's range, and estimated at +$189,960 for a -$40 position. A trade already bought keeps its asset.
- **ETH, SOL and PSOL can no longer be switched on a trade once its purchase (a short's sale) is recorded:** their price ranges overlap, so a wrong switch passed every check. cbBTC and WBTC can still be switched; a first purchase picks freely.

#### Wallets tab

- **Get onchain data finds a short's loan and repayment,** by its asset coming in and going out (WETH, cbBTC, WBTC, SOL, PSOL), and the hash audit checks them. A loan or repayment made as native ETH is not seen, and says so.

#### Server, scripts and docs

- **The page reads the ledger without the server's derived figures,** which it threw away and works out itself (`GET /api/trades?derived=0`): 60% less to send on every load, and no deriving every trade on the server. Without the parameter the route answers as before.

### Fixed

#### All tabs

- **Short-side wording:** a refused alert, the Alerts legend and "not watched" tip, and the Closed chip's tip spoke only of a long ("while the ETH is held", "sold, or the purchase undone", "Sold and repaid"); Total borrowed with nothing sized shows "no rate" and "not sold" when both apply; the Alerts list draws a short by its asset, not the placeholder DAI.

#### Trades tab

- **An open short with part of its loan unsold was valued as if it had to buy that part back too:** 9.5 of 10 ETH sold at $3,450 read -$1,725 at $3,450, where buying back comes out flat. The estimate, its alert and `/holding` now buy back only what was sold (plus interest), and the Rebought form starts on that.
- **Sorting by Amount put an open short last:** it sorted on the quantity bought back, not the quantity borrowed its cell shows.
- **A trade's stage cards line up:** a card with no Edit or + Add button had a shorter heading, so its title and body sat higher than its neighbours'; and + Add no longer runs into a short's Rebought card edge.
- **A short's rebought quantity was taken however far off:** 100.164 ETH for 30,049.20 (meant 10.0164) is ETH at $300, inside ETH's range, and closed the trade $31,491 up instead of $4,445. A buy-back must now be within 10% of what was sold and what was owed that day, on the form and the server.
- **A short's Rebought quantity followed today, not its date:** dated three weeks back, it started 0.0115 ETH of interest over what was owed. It follows the date until a figure is typed, as the repayment does.
- **A short's amount received or spent, typed after its quantity, is checked against it when the field is left,** not only at Save: 345,000 for 10 ETH is ETH at $34,500.
- **A short's asset changed on its Borrowed card is judged against its sale and buy-back when picked:** a cbBTC short switched to ETH was refused only at Save, on the Rebought quantity, a field not on the card. The server names the asset too.
- **The Sold form's Amount received went back to the saved coin across a redraw,** beside the coin picked in Settled in.
- **New trade forgot the coin picked when Long was switched to Short and back.**

#### Stats tab

- **Stats' By currency counted a short not sold yet as a DAI trade,** the stand-in coin; it has a Not sold yet row, and the CSV leaves its currency empty. Stats' tips for Interest paid, Currency effect and Total borrowed now say how a short is counted.
- **Stats' By platform, By wallet and By asset left a short not sold yet out of Borrowed without saying so** ("Open 2, Borrowed $30,000.00"); the row and the Total carry the "not sold" chip the Total borrowed tile has.

#### Alerts tab

- **A short's alert window showed an empty purchase** ("Bought on", a blank Spent, a "no rate" chip); it shows the sale its goal is judged against.
- **The Alerts list called every armed alert on an open short "not watched",** asking the long's test (bought, not sold); it asks the trade's own side now, and names the short's asset.
- **A failed alert send whose result the ledger refused was left as FIRED and never retried** (the other copy holding the lock); the result is kept and written at the next check, or before shutdown.

#### Wallets tab

- **A pasted hash is checked again inside its write:** the other copy unlinking the trade's wallet meanwhile left the hash on a trade with no wallet.

#### Telegram bot

- **`/summary` lists what open shorts owe** ("ETH owed: 9.5167 ETH ($28,550.10 to buy back)") and counts the unsold ones; **`/holding` gives a euro short's currency move,** since its sale, where it hid a euro long's move too.

#### Server, scripts and docs

- **A span of rates that arrived after the ledger closed (a shutdown mid-refresh) failed the whole lookup;** the rates are answered and only caching them is skipped.
- **`set-platform` answers a ledger it cannot write in a sentence,** as `set-side` does, not with SQLite's stack trace.

## [3.0.1] - 2026-11-29

### Changed

#### Trades tab

- **History's status chips explain themselves on hover:** Open in particular says it is only the borrowed amount, with no leveraged position open (before the first swap, or after the second and not yet repaid).

### Fixed

#### Trades tab

- **A trade's four stage cards are back in one row** at full width; the year folder's padding left them 2px short, so Repaid wrapped under Borrowed.

## [3.0.0] - 2026-11-28

### Added

#### Trades tab

- **Trades has year tabs** (every year a trade was active in, then All; the current year on load), drawn as file-folder tabs: one folder holds the year's tiles and its History, chips, pager and table. Stats' years use the same folder tabs.
- **A year's tiles read it as it stood on 31 Dec:** a gain counts in the year it was repaid, and a loan still open then is an open position valued at that day's prices and rate (`GET /api/year-end`, fetched once from CoinGecko and kept).
- **Each trade is marked Long or Short:** a required "open as" picker on a new trade, an arrow before its coin in the tables, and a By Long/Short card on Stats. A label only for now: figures are still worked out as a long. `scripts/set-side.mjs` marks existing trades Long.

#### Stats tab

- **The Statement PDF links the ECB's reference rates,** as Stats does.

#### Landing page

- **The landing page and its social card (`og8.png`) mention long and short.**

### Changed

#### All tabs

- **The header's prices line up in columns:** SOL's shorter price pushed its badges out of line.

#### Trades tab

- **The header's tiles show on Trades only,** above its year; Stats' overview carries their Est. gain instead, and the "Leverage trades" heading is gone.
- **The trades table's Amount shows four decimals for cbBTC and WBTC too,** so it no longer runs into the dates; the exact quantity is on hover and on the cards.

#### Stats tab

- **Stats' All tab opens on an overview,** as each year's tab does.

### Fixed

#### Trades tab

- **The new trade's heading keeps each word with its picker** when it wraps.

#### Stats tab

- **The ruled line above Stats' Total rows is drawn, and thicker:** a rule for a table's last row hid it.

#### Wallets tab

- **Logos no longer blink during Get onchain data:** each search redrew the whole list; now only its own card.

#### Landing page

- **The landing page's step 2 said "Buy ETH or cbBTC";** it lists ETH, BTC and SOL.

## [2.3.0] - 2026-11-27

### Added

#### Trades tab

- **History filters by status:** chips beside the heading - All, Closed, Open (sold but not repaid included) and Holding, each with its count and in its status's colour - show only those trades; the status chips combine (Open and Holding together, say) and All clears them. The pager counts only what is shown. The choice is remembered across views and restarts; a new trade or a save that would leave the filter switches it back to All so the row stays on screen.

### Fixed

#### Trades tab

- **A stage save refused as changed elsewhere keeps its form on screen:** when the change moved the trade out of the filter or to another page, the table stayed on the old page, the message said "your figures are still here", and the next page turn closed the form and lost them; it now follows the trade to its page.
- **A row the filter hides no longer holds the table still:** left expanded, it stopped the Net gain order and newly arrived rates from being redrawn as if someone were working in it.
- **The empty filter message reads for several chips:** "Nothing in the ledger has any of those statuses right now."

#### Alerts tab

- **The alert window keeps its trade on screen:** when its reload found the trade had left the filter (sold elsewhere), the table widens to All, and closing the window puts focus on the trade's row instead of the top of the page.
- **The alert window steps aside for a trade sold elsewhere:** its bell opened the window, and a sale while it was open left it up, taking a goal no Save could set; now the bell, or Save once refused, says the trade no longer holds its asset, closes the window and puts focus on the row.

## [2.2.2] - 2026-11-26

### Added

#### Stats tab

- **Stats' breakdowns close on a Total line,** and a By wallet table appears once a trade on the tab names a wallet.
- **The CSV and Telegram's `/holding` name each trade's wallet;** `/holding` adds a line per wallet when holdings span two.

### Changed

#### Stats tab

- **Performance opens on Total borrowed, Interest paid, Total fees paid and Average hold,** in the Statement too.
- **A platform's Performance card shows only when it has trades** in the year shown.

#### Wallets tab

- **Addresses' Copy and explorer links are icons,** Add address sits beside Chain, and Onchain Data's wallet headings line up in columns.

### Fixed

#### All tabs

- **Smaller fixes:** the CSV's fees on Jupiter and Kamino trades read 0, the Statement's no-rate line and the Closed tips say what they count, the alert window dates by the local day, and the server warns at startup while it counts days in UTC.

#### Stats tab

- **Stats follows rates that land while it is open,** keeping focus on the card.

#### Alerts tab

- **An alert goal is held to its market's range and near today's price:** "3.500" on an ETH trade saved a $3.50 goal. The alert message says what was spent, and a reached goal clears its bell.

#### Wallets tab

- **Onchain Data matching:** it no longer takes a purchase or sale, the trade's own included, as a loan or repayment; it finds a swap paid in several transfers; and Optimism and Base see a day's later transactions.
- **Get onchain data carries on past a busy chain,** and a paste field, open or folded, no longer keeps its stage out of the scan.
- **Forget (×) forgets only the hash it showed,** and saving or forgetting a hash no longer pulls focus back.

#### Telegram bot

- **`/holding` stays within Telegram's 4,096 characters** however many wallets.

## [2.2.1] - 2026-11-25

### Added

#### All tabs

- **SOL and PSOL, on Jupiter and Kamino,** each at its own price; SOL joins the header, `/price` and `/watch`. Solana trades ask for no gas.

#### Wallets tab

- **A Wallets tab:** your addresses on Ethereum, Base, Arbitrum, Optimism or Solana, each named, checked (an EVM checksum) and linked to its explorer. A trade can name its wallet; a wallet in use cannot be deleted.
- **Onchain Data** (first called Simulation) lists every trade under its wallet and finds each stage's transaction by the coin's contract, direction and amount, on the wallet's own chain: Etherscan (`ETHERSCAN_API_KEY`), an Optimism or Base node (`BASE_RPC_URL`), a Solana node (`HELIUS_API_KEY`). Found once and kept, or pasted by hand; **Get onchain data** searches them all within Etherscan's free tier.
- **`scripts/audit-hashes.mjs`** checks every stored hash against its trade; `--apply` forgets the wrong searched ones.

#### Landing page

- **The landing page and social card (`og7.png`)** list them.

### Changed

#### Wallets tab

- **Addresses folds,** and fields have a stronger edge in both themes.

### Fixed

#### All tabs

- **Smaller fixes:** the Addresses table and long names on phones, tips and messages naming Solana, Ethereum's logo on the dark theme.

#### Trades tab

- **A quantity typed for one asset is refused on another** (ETH's range ends at $10,000), and a held quantity is worth what it prints as.

#### Stats tab

- **The Statement and CSV export exactly what the cards show,** and a card of Jupiter or Kamino trades reads $0.00 fees.

#### Alerts tab

- **Alerts:** Delete all removed goals set meanwhile; two Telegram rights errors spent a goal for good; a goal replaced mid-send stayed FIRED. Each now holds.

#### Wallets tab

- **Onchain Data could link the wrong transaction:** another trade's purchase as a repayment, a USDC to USDC.e swap as a loan, a loan found from a purchase later corrected or pasted. A transaction is now one stage of one trade, and a found loan or repayment follows its purchase or sale.
- **A Base node's read lost the end of each day** and took 118 calls to find one; ranges run block to block, in about 20.
- **The hash audit and the search agree** on dates, shared hashes and coins a chain lacks.
- **Get onchain data skips a chain with no key or no answer** instead of ending, and keeps focus and pasted text steady while it runs.

## [2.2.0] - 2026-11-24

### Added

#### Trades tab

- **A loop can buy WBTC,** beside ETH and cbBTC, in the Bought card's asset picker, to 8 places. It is valued at WBTC's own price, fetched with ETH's and BTC's in the same CoinGecko request, so a drift from bitcoin shows; a WBTC alert goal is a WBTC price. The header, `/price` and `/watch` still show ETH and BTC only.
- **A missing or old price is explained on the page.** A position with no price for its market shows "no price" in Net gain, one valued at a stale price "old price" with its age, and the header's estimate says which market and how many positions; WBTC has no ticker row to show it otherwise.
- **Each asset has its own plausible price range** for a purchase or sale: ETH $1 to $100,000, cbBTC and WBTC $10,000 to $1,000,000. A quantity typed for ETH and left after switching to WBTC (2.9 for $10,000, "$3,448 a WBTC") is refused, and flagged as soon as the asset is picked.

#### Stats tab

- **Stats and the Statement have a WBTC row** under By asset.

### Changed

#### Landing page

- **The social card is redrawn as `landing/og6.png`** with WBTC among the assets bought; a new filename because scrapers cache by URL, and `og5.png` is removed. Paste the new `/holding` line from the README into BotFather.

### Fixed

#### Trades tab

- **The repayment errors quote the loan as the card prints it:** a loan typed as 10,000.005 was "the 10,000.005 borrowed"; it is 10,000.01.
- **A stage saved over a change made elsewhere is refused, not written over.** A Sold card left open on the Mac while the same sale was corrected on the phone saved over the correction; now the save is refused, the field says what it is now, the figures typed stay in the form, and saving again replaces it knowingly.

#### Telegram bot

- **`/price` explains a missing price with that market's own problem.** With BTC and WBTC both missing it read "The BTC price did not come back. The WBTC price did not come back.", naming a price it never shows.

## [2.1.8] - 2026-11-20

### Added

#### All tabs

- **A loop can buy cbBTC as well as ETH,** valued at BTC's price: an asset picker on the Bought card, BTC in the header, alerts in BTC, and BTC in `/price`, `/watch`, `/holding` and `/summary`.
- **Morpho is a platform,** with its own Performance card and By Platform row.
- **Back and Forward move between views,** keeping a half-typed form.
- **Both pages follow the system theme live** while none is picked.

#### Stats tab

- **Stats and the Statement break results down by asset;** `/holding` adds a line per platform when holdings span two.

### Changed

#### Trades tab

- **The table's ETH column is Amount,** with each asset's logo and decimals. The CSV gains `asset` and renames `buy_eth`/`sell_eth` to `buy_qty`/`sell_qty` and the swap costs to `*_swap_cost_usd`.

#### Landing page

- **The landing page and social card (`og5.png`) name the three platforms and both assets;** Ether.fi has a new logo. The landing scripts changed, so nginx's CSP needs their new hashes.

#### Server, scripts and docs

- **`/api/eth` is now `/api/prices`,** with every market.
- **The app is ETH Roundtrip throughout:** `runETHRoundTrip.sh`, `ETHROUNDTRIP_*` settings, `ethroundtrip-*` storage, the `eth-roundtrip` package. The old `MYAAVE_*` names still work, and the ledger stays at `data/myaave.db`.

### Fixed

#### All tabs

- **The price banner** no longer freezes on a price stamped ahead of the clock, asks for a missing coin once per window, and keeps one row per coin at 320px.
- **Figures:** a figure past a trillion, an amount printing 0.00 and a quantity printing 0.0000 are refused; a sale keeping less than its asset prints is a full exit; the CSV writes plain digits.
- **Exchange rates:** a stand-in is replaced once the real rate exists, a rate over six days older than its day is refused, and lookups use Frankfurter's current address.
- **Accessibility and layout:** AA contrast on the pager, ticker and landing page; focus kept through redraws, Back and Forward, and the sticky header on phones; chips explain themselves to screen readers; no sideways scroll at 320px.

#### Trades tab

- **Forms:** a field's error survives a redraw and an asset switch, and no hint is worked out from a rejected figure.

#### Alerts tab

- **Alerts:** an old price is no longer called "now", nor one of unknown age taken as fresh; an alert caught by an asset change or a shutdown mid-send is closed or retried, not lost; a window opened before an asset change cannot save a goal in the old market.

#### Telegram bot

- **Telegram:** commands survive a slow restart, `/unwatch` works past ten in a batch, and `/summary` and `/holding` say when a price is old or missing.

#### Landing page

- **Landing page:** phone gutters, anchors below the sticky header, a solid focus ring, a dark system theme with storage blocked, and a 404 page without an empty band.

#### Server, scripts and docs

- **Scripts:** a relaunch waits for the old copy and replaces it on any port; `resetDatabase.sh` never deletes the ledger under a running server; new ledgers and backups are private (600 in 700).

## [2.1.7] - 2026-11-13

### Fixed

#### Telegram bot

- **/holding's ETH total is the sum of its rows as printed:** 1.2346 and 2.2346 ETH were headed 3.4691.
- **A very long /holding always fits Telegram's limit.** The table was trimmed without counting the lines above it, so a long ledger at an old price could come to 4,102 characters and get no reply.

## [2.1.6] - 2026-11-13

### Fixed

#### Telegram bot

- **An /unwatch sent while the app was down still stops the reports.** Older than ten minutes, it was skipped as stale and the price kept coming every twenty minutes.
- **Restarting the app while the bot is answering no longer loses those commands:** shutdown waits for the batch, whose offset Telegram has already been told.
- **A /watch report is not sent twice** when one copy of the app outlasts its lease and the other takes over; the report slot is now claimed before it is sent.
- **A trade sold in part counts as holding the ETH it kept,** as its card says: /holding listed nothing and /watch skipped its reports.
- **/holding's "of it from the move since purchase" adds the moves as printed,** a cent off before.

## [2.1.5] - 2026-11-13

### Fixed

#### Alerts tab

- **After deleting an alert, focus goes to the next row's Delete,** or to the Alerts heading once the list is empty, instead of the top of the page.
- **Why an alert was "not sent" can be read by keyboard and screen reader,** not only by hovering.
- **On a phone, what the alert statuses mean is said under the table,** where the hidden header's tip could not be reached.
- **Alerts that cannot load say "Could not reach the server."** instead of the browser's "Failed to fetch".

## [2.1.4] - 2026-11-13

### Fixed

#### Alerts tab

- **Delete all alerts deletes only the alerts it counted.** The list was as old as the last visit to Alerts, so a goal set since - from another device - was deleted unseen ("Delete all 15?" deleted 16). It now deletes up to the newest alert shown, then reloads the list.
- **A tab left on Alerts refreshes when you come back to it,** rather than showing ARMED, and a lit bell, for an alert that had fired.
- **The Alerts tooltips match what the statuses mean now:** FAILED includes a goal replaced before it was sent, CLOSED includes a purchase undone, and a new goal replaces only one not yet reached.

## [2.1.3] - 2026-11-13

### Fixed

#### Trades tab

- **A hint is never worked out from a value the form has rejected:** a repayment of 1 left the date's hint reading "interest -17,999.00 USDT".
- **A "?" tooltip no longer takes the click meant for the field under it.**
- **The Platform tooltip on the Borrowed card stays on a phone screen,** without a sideways scroll.
- **Every figure on a stage card ends at the card's edge,** "Total fees paid" over "2 stages not recorded" included.
- **Deleting the only trade on the last page puts focus on the last row of the page before,** not its first.
- **Rows say whether they are expanded** to a screen reader, **the phone's sort button says which way it sorts,** and **a field's error is tied to the field** and announced.
- **The empty ledger no longer says Aave only.**

#### Stats tab

- **The "no rate" tooltip is readable in a tile:** it hung from the chip and grew left off the screen ("…ates on Stats."); in the hero, year and Performance tiles and a trade's date cell it now hangs from the tile.
- **While the ledger loads, the page says so,** rather than "Nothing to summarize yet" and Closed trades 0 over a full ledger.
- **The active year tab shows keyboard focus,** which its own highlight used to hide.
- **A trade repaid with no full sale is not counted open** (an older row the API now refuses): it read as an open position in a past year, and the hero valued it at today's price.
- **The footnote no longer says every figure is in dollars** above By currency's own coin totals, on the page and the Statement.

## [2.1.2] - 2026-11-13

### Changed

#### Telegram bot

- **/watch reports go out only while a trade holds ETH.** With nothing held the report is skipped, the watch stays on, and it resumes once a purchase is recorded; /watch says so when nothing is held.

### Fixed

#### Alerts tab

- **An alert's lines add up to its Gain.** Worth now less what was spent, the interest and the fees missed the gain by a cent on about a quarter of messages; every estimate (alerts, the table's `est`, Open positions, /holding) now works from those figures as printed.
- **Alerts no longer fire on an old cached ETH price.** When the price service failed, a goal could fire on a price days old called "now"; a new goal now needs a fresh price to fire, and one saved meanwhile takes its direction from what was paid.
- **Saving a new goal keeps a reached alert that was never sent,** marked failed with its reason, instead of deleting it from the Alerts log.
- **A goal is watched as it is shown, to the cent:** 3,449.996 was shown as $3,450.00 but not reached at $3,450.00.
- **A send that never reached Telegram (no connection) is not counted** as one of an alert's three tries, so a short outage no longer uses the alert up.
- **Stopping the app mid-send no longer marks an unsent alert as sent:** shutdown waits for the send to finish and records its result.

## [2.1.1] - 2026-11-13

### Changed

#### Telegram bot

- **/watch reports go to the chat that asked,** stored as `bot_state.watch_chat`. From the private chat they all went to the group; they now arrive there, and fall back to the group if that chat is no longer in the config.

## [2.1.0] - 2026-11-13

### Added

#### Telegram bot

- **Telegram's /holding names each trade's platform** after its id, Aave or Ether.fi, or a dash on a trade from before it was recorded.

### Changed

#### All tabs

- **Muted text and the "no rate" chip are darker in the light theme,** to pass AA contrast on the grey tiles (4.2:1 and 3.8:1 before).

#### Stats tab

- **Stats' By Platform, By currency and By month closed tables fold like the per-platform cards,** starting closed and remembered in this browser.

### Fixed

#### Trades tab

- **A comma that cannot group thousands is the decimal point.** ",125", "30000,125" and a pasted "35 401,022" were read as a thousand times the figure: a gas fee of ,125 was stored as $125.
- **"Cost of ETH sold" in dollars is the coin cost at the rate printed under it,** a cent off on about a quarter of partial euro sales.
- **Fetch rates keeps keyboard focus,** and **a page turn no longer hides the table's top under the sticky header.**
- **Tooltips no longer say Aave where the trade may be on Ether.fi** (the borrow, lend and unstake fields, and Total fees paid).

#### Stats tab

- **By month closed no longer says "No trades have been closed yet" when the closed trades only lack a rate,** on the page and the Statement; it says how many are waiting, and a month table missing some says so.

#### Telegram bot

- **A trade repaid without a full sale is not held:** /holding listed it and its alert could still fire. The alert and report queries now ask what `derive` asks.
- **/holding says when the ETH price is an old cached one,** as /price does.
- **/watch from the private chat says the reports go to the alerts chat,** rather than promising them there.

## [2.0.1] - 2026-11-13

### Changed

#### Stats tab

- **Stats says Platform, not App:** By Platform, and "(All Platforms)" on Performance, By currency and By month closed.

### Fixed

#### Trades tab

- **A failed reload after Create trade no longer invites a duplicate.** The trade was saved but the form stayed filled in with its error; pressing again wrote it twice. The card now closes and the row is drawn from the save.
- **Create trade keeps another trade's open editor** and what was typed in it, as a stage save already did.
- **Keyboard focus lands where the work is:** on the date when a stage editor opens (the Borrowed editor left it on the page), on the new trade's Bought ETH button after Create trade, and back on New trade after Cancel, which now says whether its card is open.
- **"Platform is required." stays until a platform is picked,** rather than vanishing at the next keystroke while the picker stayed red.
- **A repayment is checked against the loan to the cent as printed:** 10,000.00 against a loan of 10,000.005 was accepted and showed interest of -$0.01 and a flat trade as a win.

#### Stats tab

- **By currency's coin total adds the loans as printed,** so two of 10,000.005 EURC read 20,000.02 beside $22,000.02, not 20,000.01.

#### Server, scripts and docs

- **Two copies starting together on an old database no longer crash** adding its new columns.
- **`set-platform.mjs` refuses an empty `--etherfi`,** which set every trade to Aave, and an id like `007`.

## [2.0.0] - 2026-11-13

### Added

#### Trades tab

- **Each trade records where it was run, Aave or Ether.fi.** New trade picks it beside the heading ("New trade: **borrow** on …") and will not save without it; the expanded trade's Borrowed card shows it with the platform's logo and a tooltip, and edits it. The API requires `platform` on a new trade and the CSV gains a `platform` column. Trades from before stay unrecorded until `node scripts/set-platform.mjs --etherfi <id> --apply` sets the named ones to Ether.fi and the rest to Aave (a dry run without `--apply`).

#### Stats tab

- **Stats splits by app.** A By App table before By currency gives each platform's closed and open trades, borrowed, net gain and blended rate, with a Not recorded row so the rows add up to the totals. Performance (Aave) and Performance (Ether.fi) cards, shaped like the main one, fold open and remember it in this browser.

### Changed

#### All tabs

- **The site moved to ethroundtrip.com and is renamed ETH Roundtrip.** The registrar suspended aaveloop.com over the Aave name. The pages, the Statement's header and link, the Telegram help and the download names (`eth-roundtrip-trades-2026.csv`) carry the new name, and the social card is redrawn as `landing/og4.png`, a new filename because scrapers cache by URL.

#### Stats tab

- **Stats cards for the whole tab are named for it:** Performance, By currency and By month closed now read "(All Apps)".

## [1.5.1] - 2026-10-07

### Added

#### Stats tab

- **A Statement button on Stats** downloads the year's closing statement as a one-page PDF; not offered on All or a year with nothing closed.

#### Server, scripts and docs

- **`npm run check` runs a fourth suite,** for the statement, and the others gain thirty checks.

### Fixed

#### All tabs

- **Totals and cards missed their lines by a cent** (By month closed $8,156.72 under $8,156.71); every figure, the CSV's too, is now built from amounts as printed.
- **Contrast and screen readers:** white on the landing page's violet buttons, the ledger's faintest grey text, and the nav's current tab (`aria-current`) now pass.
- **Smaller fixes:** tooltips stuck after a tap, Fired at for a goal waiting to be sent, `/help`'s wording, and the landing page, README and config example corrected where they misdescribed the app.

#### Stats tab

- **The Statement held open trades and named no period;** it is closed trades only, for a stated period.

#### Landing page

- **The landing and 404 pages follow a dark system from the first paint.**

#### Server, scripts and docs

- **An id that was not plain digits** (`/api/trades/0x1`) reached trade 1; it now finds nothing.
- **The launcher reinstalled everything after each release;** it compares the packages with the lockfile.

## [1.5.0] - 2026-10-07

### Changed

#### Trades tab

- **Currency is a picker with each coin's icon and name,** a new trade starting on DAI.
- **Gas on the borrow and the repayment is optional;** the swap fee becomes Costs & Fees (swap), gas plus the DEX fee.

#### Alerts tab

- **The Telegram alert reads more clearly,** with Gain ($) and Gain (%).

#### Server, scripts and docs

- **`npm run check` runs three suites:** calc, the form's input rules (now `lib/input.js`), and the server with Telegram and prices mocked.

### Fixed

#### Trades tab

- **Input:** a decimal comma was dropped ("3,20" saved a $320 fee) and a pasted figure misread; an implied price outside $1 to $1M is refused; a sale may run 10% over its purchase.
- **Editors:** a slow save or Escape elsewhere threw away the open stage editor, one form's save blocked another, and focus fell to the top of the page.
- **Math:** a near-full sale showed a partial cost, the repayment preview counted to today, and `/holding`'s euro move covered only some trades.

#### Alerts tab

- **Alerts and Telegram:** a failed send could be lost, a setup error used up a reached alert, `/watch` timings drifted, and the plain-text fallback showed `&lt;`.

#### Server, scripts and docs

- **Server:** `DELETE /api/alerts/` deleted every alert, and two copies on one file could overwrite each other's edits.

## [1.4.2] - 2026-10-03

### Fixed

#### All tabs

- **The ledger opened light on a dark machine even with 1.3.5 deployed.** Production's Content-Security-Policy admits inline scripts by hash, and rewriting the theme script changed its hash, so the browser blocked it. The script is now `public/theme.js`, which the policy admits as a file from the site. `npm run check` fails if a landing page's inline script stops matching nginx's hashes, or if one appears on the ledger page.

#### Landing page

- **The landing page asked for a password in Edge, Firefox and Safari**, and showed no logo. Its logo loaded from the site root, which nginx routes to the ledger behind auth, so a browser with no saved credentials put up a login prompt over the public page. The landing and 404 pages now load every image from `/landing/`, the path nginx serves publicly.

## [1.4.1] - 2026-10-03

### Added

#### All tabs

- **Exchange rates fill themselves in:** the server re-asks hourly for a missing or stand-in rate (`MYAAVE_FX_REFRESH_MS`), and Fetch rates shows only while a trade has none.

### Fixed

#### All tabs

- **A failed load stayed failed,** hiding trades created afterwards.
- **Background rate updates no longer redraw under the reader's hands** (an open row, a form, focus).
- **Prices:** a price whose cache write failed was lost, a Retry-After date was ignored, and a price stamped ahead of the clock, or a fixed price of -3450, was used as is.

#### Alerts tab

- **Alerts:** a goal could be armed on a sold trade, a drag from the backdrop closed the window, and a goal under a dollar was saved.
- **A euro alert's Gain line adds up,** naming the euro's move since the purchase.

#### Server, scripts and docs

- **Rates and input:** a stand-in became final unasked, any date was accepted for a lookup, fields sent as objects were coerced, and an out-of-range interval fired a timer every millisecond.

## [1.4.0] - 2026-10-03

### Changed

#### Alerts tab

- **An alert closes when its trade sells.** It used to stay ARMED with a "not watched" note, so that undoing the sale brought it back, and closed trades kept armed goals in the Alerts list. It is now marked CLOSED, in grey, and kept as history. It closes on the save that records the sale, at each alert check, and at startup, which closes the ones already left behind. Undoing the sale does not revive it; the bell sets a new goal. A cleared purchase closes it too.

### Fixed

#### Alerts tab

- **The Alerts table sat on the edge of its card.** The coin logo, TRADE and the Delete column had no gutter, on a wide screen or a phone. They get the table's usual padding now.

## [1.3.5] - 2026-10-03

The four smaller findings left over from the 1.3.3 audit.

### Fixed

#### All tabs

- **The ledger ignored a dark system setting** that the landing page follows. With no saved choice it follows the system now.

#### Trades tab

- **Turning a page or choosing a sort on a phone sent keyboard focus to the top of the page.** Both put it back on the control, without scrolling the page back down to the pager.

#### Stats tab

- **Interest paid and the four Biggest and Smallest tiles** did not say they leave out trades waiting on a rate. Their tooltips say so now.

#### Alerts tab

- **The alert window called the purchase "Trade date" and "Trade amount"**, the table's name for the borrow. It now says *Bought on* and *Spent*, as the Bought ETH card does.

A check of these four changes found one bug before release: putting focus back on the pager scrolled the page down to it, undoing the jump to the top of the table. Focus is now restored without scrolling.

## [1.3.4] - 2026-10-03

### Fixed

#### Trades tab

- **The Borrowed card said "Loan length 1 days".** It says "1 day" now, and "Running for 1 day" while the loan is open.

## [1.3.3] - 2026-10-03

### Fixed

An audit of the whole app's math, interface and server, in three independent parts, found these ten. Each was reproduced or traced through the code before the fix and re-checked after, and `npm run check` grew to 30 checks. The derive and total arithmetic held across 300 random ledgers.

#### All tabs

- **A ledger that failed to load was drawn as empty.** One click on a tab showed "No trades yet" and a hero of zeros. Trades and Stats now say the ledger could not be loaded until the page is reloaded.

#### Trades tab

- **A European amount with three decimals was read a thousand times too small.** "26.810,928" stored 26.81, and malformed groupings like "1,25.50" went through. With both separators the last one is now the decimal point, and grouping not in threes is refused.
- **A new euro position waited up to five minutes for today's rate.** Recording the purchase now asks for it at once.

#### Stats tab

- **The CSV rounded half-cent losses toward zero.** A net gain the page prints as -$1.38 was written -1,37 beside fees of 1,38. It now rounds the way the page does.
- **A trade printing -$0.01 was scored neither won nor lost** in Stats, for the same reason. It is a loss now.

#### Alerts tab

- **Letting go of a drag past the alert window closed it**, with the typed goal lost. Only a click that starts on the backdrop closes it now.
- **Closing the alert window sent keyboard focus to the top of the page.** It now goes back to the bell.

#### Telegram bot

- **Telegram put a plus on zero.** "+$0.00" and "24h +0.0%" now read "$0.00" and "0.0%", as on the page.
- **`/holding` called a dollar trade unpriced when it was dated the server's tomorrow**, which the server accepts from a reader ahead of UTC. The row read "-1d". Server messages now derive a trade on its own day when that is later.

#### Server, scripts and docs

- **Malformed requests answered 500.** A broken path encoding or body compression is now a 400.

## [1.3.2] - 2026-10-03

### Fixed

#### Trades tab

- **Sorted by Net gain, held trades stayed last after the ETH price arrived.** The page loads before the price, so they sorted as having no figure, often onto another page. The table now re-sorts when a price or today's rate changes the order. It doesn't while a stage form, a row of the page, a dialog or focus in the table is open.
- **A euro trade estimated at today's rate lost its "no rate" cue.** When today's rate stands in for one the trade is missing, its `est` chip turns amber and says to use Fetch rates.

A bug hunt over the grid, the re-sort and the chip found two bugs in the re-sort, each traced through the code and fixed before release. No browser was available, so the layout itself is unseen.

- **An expanded row could jump to another page by itself.** A save leaves focus on the page, so a euro trade's first quote at today's rate re-sorted it from +$2,888 to -$723 and away. An expanded row on the page now holds the order.
- **A re-sort under the delete confirmation lost keyboard focus.** Cancel returned focus to a button the redraw had replaced, so it fell to the top of the page. An open dialog now holds the order too.

## [1.3.1] - 2026-10-03

### Changed

#### Trades tab

- **Open positions lists each estimate in a two-column grid**, ids and figures aligned, two positions to a row. The flowing line wrapped from four positions on and left a `·` dangling at the end of the first row.

## [1.3.0] - 2026-10-03

One estimate for an open position, printed the same everywhere it appears.

### Added

#### Trades tab

- **The History table estimates held trades too.** Net gain shows the header's figure with the `est` chip, updated in place on every ETH quote so a stage form being typed into keeps focus. The column sorts on it.
- **A partial sale counts the ETH still held.** The estimate adds it at today's price less what it cost: 6 of 10 ETH sold read $1,800 short of closing today. A closed trade's net gain is unchanged.

#### Server, scripts and docs

- **`npm run check`**, 25 checks of the estimate math in `scripts/check-calc.mjs`, against hand-worked figures on a fixed date.

### Changed

#### Trades tab

- **Every open euro position is marked at today's rate, sold or held.** The stored rates stand in only when today's is unavailable.

#### Telegram bot

- **Telegram `/holding` and price alerts use the page's estimate.** A euro trade is marked at today's ECB rate, and the line says so: `EURC at 1.1225 today`. Both used the purchase day's rate, so a 30,000 EURC trade read +$2,881.53 in an alert and +$698.91 on the page.

#### Server, scripts and docs

- **`CLAUDE.md` sets the release rules.** `minor` is for a feature and `patch` for fixes only. Every change gets its changelog line in its own commit.

### Fixed

A bug hunt over each addition found seven bugs, each reproduced before the fix and re-run after.

#### Trades tab

- **Selling a sliver of a euro position moved its estimate by thousands.** A sold trade fell back to its stored rates, so selling 0.01 ETH of 30,000 EURC bought at 1.05 jumped the estimate by $3,612 with the euro at 1.17.
- **A held euro trade with no rate showed a dash in the row** while the header said "no rate". The row says "no rate" now, and a dash only when the ETH price is what is missing.

#### Stats tab

- **The CSV comment called `net_gain_estimate_usd` the table's figure.** It no longer is. The comment now says it is the projection at stored rates.

#### Telegram bot

- **`/holding` waited on a rate lookup with no ETH price**, when every figure would be a dash anyway.

#### Server, scripts and docs

- **The checks computed the expected interest with the function under test.** It is worked out by hand now.
- **The "imports nothing" check missed re-exports and dynamic imports.** It catches all three now.
- **`CLAUDE.md` said the bump renames the changelog heading.** It does not, and now says so.

## [1.2.4] - 2026-10-03

### Added

#### Trades tab

- **Estimated gain under Open positions.** The hero tile adds the total at today's ETH price, then each position, for example `Est. gain +$34,359.92` over `#914 +$15,056.36 · #915 +$19,303.56`. A held trade is its ETH at today's price less cost, interest so far and gas. A sold, unrepaid trade shows the table's estimate. A loan with nothing bought is left out. `openGainsUsd` in `lib/calc.js` takes the price and rates as arguments.

### Changed

#### Trades tab

- **The Repaid card rules off its result.** A line above Net gain, and Net gain and Annualized in bold.

### Fixed

A bug hunt over the estimate found six bugs, each reproduced against `lib/calc.js` before the fix and re-run after.

#### Trades tab

- **A euro position was marked at the purchase day's rate.** It now uses today's ECB rate from `/api/fx/rate`, asked at most every half hour, not a live quote. A EURC trade bought at 1.05 read +$13,302.98 at today's 1.17 instead of +$9,094.86.
- **A held euro position saved before its rates were fetched had no estimate.** It converts at today's rate now. The trade's stored rates stand in when today's is unavailable.
- **So did a sold, unrepaid euro trade with no rates.** It falls back to its coin result at today's rate.
- **With no ETH price the total counted only the sold trades.** It printed one position's gain as the whole, with no mark. It is a dash until a price arrives.
- **Many open positions widened the tile across the hero.** The per-position line has a measure and breaks between positions only.

#### Stats tab

- **The Stats tile for this year showed a dash for good.** It was drawn once, often before the first price. The estimate is shown in the hero only, which follows every quote.

## [1.2.3] - 2026-10-03

### Added

#### Stats tab

- **Export CSV on Stats.** A button on the line of the year tabs downloads the trades on that tab, filed by the same `statsYear` rule the cards use, as `aave-loop-trades-2026.csv` or `-all.csv`. One row per trade has the stage inputs, rates, fees and every figure `derive` works out. A stage not reached and a figure not known are empty cells, not 0. It is built in the browser by `lib/csv.js`, which Node imports unchanged.

### Changed

#### Trades tab

- **Gross gain and Net gain are right aligned**, both lines, on the Sold ETH and Repaid cards. Repaid also has space above Gas fee and Net gain.

### Fixed

Two bug hunts, every finding reproduced before the fix and re-run after.

#### Trades tab

- **A comma after a leading 0 read as a thousands separator.** "0,125" typed or pasted as a gas fee stored $125. It is a decimal now, and "1,500" still reads as thousands.
- **The Borrowed form showed the old coin after a re-render.** A currency changed in the form, then another row opened, left the amount labelled USDT beside an EURC hint.
- **Moving from one stage editor to another left focus on the page.** The new form takes focus now.
- **Enter on a trade row or a sort header sent focus to the top of the page.** Focus stays put, as on the year tabs.

#### Stats tab

- **A Stats tab drawn on 31 December and exported on 1 January dropped its open trades.** The export took a fresh date and filed them under the new year. It now uses the date the tab was drawn.
- **A trade flat to the cent after gas counted as a loss.** Rounding left -1.09e-12, so Stats said 0% won. Wins and losses are counted in whole cents.

## [1.2.2] - 2026-10-03

### Fixed

#### Trades tab

- **Long form hints ran off the stage card.** The forms sit in the trades table, whose cells do not wrap. Hints wrap now, the sale's *Gross* and the repayment's *annualized* rate each get their own line.
- **The stage cards ran the amount straight into the next row.** APR, Bought, Sold and Loan cost (Interest on a dollar loan) now have space above them, closing off each card's date and amount.

## [1.2.1] - 2026-10-03

Aave gas. A loop also pays gas to supply the ETH on Aave and to withdraw it, and neither reached the net gain.

### Added

#### Trades tab

- **Gas fee to lend on Bought ETH and Gas fee to unstake on Sold ETH.** Both are optional, and blank means none was paid, not *not recorded*. They are two nullable columns, `buy_lend_gas_usd` and `sell_unstake_gas_usd`, added to the DDL and the migration list. `derive` adds them to `feesUsd`, so Net gain, the estimate, the unrealised gain and Stats' Total fees paid all include them. For example, $3, $5, $4 and $0 of gas plus $2 to lend and $1.50 to unstake now take $15.50 off instead of $12.00.
- **A red dot on every required field and a `?` tooltip on every field**, in all four stage forms and the alert form.

### Changed

#### Trades tab

- **Gas fee is now *Gas fee to swap* on Bought ETH and Sold ETH**, in the form, on the card and in the server's error message.

A bug hunt over the new fields and over the fee and net gain figures in History and Stats found nothing to fix. Per-trade fees and net gains on a copy of the ledger summed exactly to Stats' Total fees paid and Realized net gain.

## [1.2.0] - 2026-10-03

Gas fees: every stage is an on-chain transaction, and the ledger treated them as free, so every net gain was overstated.

### Added

#### All tabs

- **A gas fee on every stage, in dollars,** and **net gain after fees everywhere:** the table, the annualized rate, the header, Stats and Telegram. A USDT trade at +$1,000.00 reads +$988.00 with $12 of gas.

#### Stats tab

- **Total fees paid** on the Repaid card and on Stats.

### Changed

#### Trades tab

- **A euro trade's gains lead with dollars,** the EURC figure underneath.
- **A trade from before fees keeps its figures,** its fees "not recorded", not $0.00.
- **Several trades can be open side by side,** and every tooltip is shorter.

### Fixed

#### Trades tab

- **"8,0773" was stored as 80,773 ETH;** a comma before four or more digits is a decimal point.

#### Stats tab

- **Stats:** Total fees paid left out open trades, the best of a ledger of losses was called the biggest gain, and "no rate" chips sat on the wrong figures.

#### Alerts tab

- **Alerts and Telegram:** a delivered alert showed "not sent", a goal reached before Telegram was set up was used up, an alert could fire on a trade sold mid-sweep, and the bot answered commands meant for another bot.

#### Server, scripts and docs

- **Another website could press two of the app's buttons** behind basic auth; every write to `/api` must now be JSON, so a form gets 415.
- **The server refused today's date from a reader ahead of its timezone.**

## [1.1.1] - 2026-09-27

An audit of the year tabs added in 1.1.0 found four bugs, each reproduced on a scratch ledger. The arithmetic came back clean on a random ledger of 300 trades across four years.

### Fixed

#### All tabs

- **`#toString` was treated as an old name for a view.** The `#summary` alias lookup used `in`, which walks the prototype, so `#toString` and `#constructor` were rewritten to `#trades`. The lookup is own keys only now.

#### Stats tab

- **A year tab never said what that year made.** `summaryReport` computed the year's realized net gain and blended annualized rate, but nothing drew them. Each year tab now opens with an overview card of the hero's tiles, for example +$2,380.00 at 60.33% for 2025. Open positions shows on the current year only, and All has no overview. One `statTiles` draws both.
- **The rate banner blamed the wrong year.** On a year tab it said a rateless trade was left out of "the totals below" even when that trade belonged to another year. It now says how many are in that year, for example "It is not in 2026."
- **Choosing a year by keyboard threw focus to the top of the page.** The render replaces the pressed button. Focus now moves to the new copy, and only when the old one had it.

## [1.1.0] - 2026-09-27

Summary is now Stats, and Stats is kept year by year.

### Added

#### Stats tab

- **A tab per year on Stats, plus All.** Performance, By currency and By month closed are worked out for the year picked, newest year first, and All is the view as it was. A trade counts in the year it was repaid, so a loan opened on 15 December 2025 and repaid on 2 February 2026 is 2026's; an unrepaid trade counts in the current year. On a scratch ledger, 2025 reads +$2,380.00, 2026 reads +$2,440.00 and All reads +$4,820.00. `statsYear` in `lib/calc.js` asks `derive` whether a trade is repaid, because a date with no amount is not a repayment.

### Changed

#### Stats tab

- **Summary is called Stats**, in the nav, the view heading, the README and the "Fetch rates" hint. `#summary` still opens it and is rewritten to `#stats`, and the hero tiles move to `id="hero-stats"` so the address bar does not anchor to them. `/api/summary` and the Telegram `/summary` command are unchanged.
- **The exchange-rate banner stays ledger-wide** above the tabs. Its button fetches every missing rate at once, so a count scoped to one year would describe less than the button does.
- **Total borrowed says "the trades on this tab"** instead of "everything ever borrowed", which stopped being true on a year tab.

## [1.0.1] - 2026-09-20

Two lines on the landing page that were breaking in the wrong places.

### Fixed

#### Landing page

- **The call to action wrapped with one word alone on a second line.** The sentence came to 54ch against `.cta__sub`'s 52ch measure, which stranded `ask.` underneath. It is now sized to its content with `fit-content`, which still wraps on a phone.

### Changed

#### Landing page

- **The hero subtitle breaks between its two sentences.** "Borrow a stablecoin, buy ETH, sell it, repay the loan." now ends a line, as the ledger's own hero already does.

## [1.0.0] - 2026-09-20

The first stable release.

The version number catches up with what the app already is: the schema migrates forward from any earlier version, and the headline figures come from the same `lib/calc.js` the server uses. From here a change to the API, the database or a stored figure is a major one.

### Changed

#### All tabs

- **Ten rows a page, on both tables.** History and Alerts read the same `PAGE_SIZE`, so the pagers agree.

#### Stats tab

- **The Summary note is one sentence again.** The dropped paragraph explained double currency conversion, which the figures already carry and most ledgers never use. `.summary__foot + .summary__foot` went with it.

## [0.0.41] - 2026-09-20

A recursive audit of every source file, 21 files and about 10,900 lines. Three bugs were found, each reproduced before the fix, and two other suspicions were dropped.

### Fixed

#### Alerts tab

- **An alert could report `Gain: -$0.00`.** `alertMessage` built its own sign from the held value instead of using `signedUsd`. Half an ETH at 3.1% with goal 24,207.91 reproduced it, and the live preview showed it too.

#### Telegram bot

- **The Telegram summary could report a blended rate of `-0.00%`.** `pct2` was the one formatter in `format.js` not using `signOf`. It does now.

#### Landing page

- **The landing page's calls to action answered with the 404 page.** The three "Use Aave Loop" buttons and the 404 page's "Open the ledger" point at `/app`, which nothing served without nginx. `/app` now serves the same file as `/`.

### Removed

#### Server, scripts and docs

- `PROMPTS.md`. The audit prompts have done their work, and their findings are in the entries above.

## [0.0.40] - 2026-09-20

Eight bugs across the three views, each reproduced against a seeded ledger before the fix.

### Fixed

#### All tabs

- **The rate banner said more than it meant.** It claimed a trade is left out of the totals, but only its result is left out. The banner and `TIPS.totalBorrowed` now say so.

#### Stats tab

- **"Biggest loss" was a label the ledger had not earned.** It tested `< 0` alone, so a trade printing `$0.00` or a brand new ledger announced a loss. Both now agree with the digits shown.
- **By currency: Avg annualized took its colour from net gain.** A rate that rounds to 0.00% is no longer painted green by the dollar figure behind it, the same defect fixed in the Trades table in 0.0.39.
- **By month: the share bar disagreed with the figure beside it.** A month netting under half a cent showed `$0.00` next to a red sliver. The bar now uses the printed value, and `.bar__fill--flat` draws it neutral.
- **`extremeCard` was dead.** It was unused since `perfExtreme` replaced it in 0.0.35 and still coloured a rate from a dollar figure, so it is removed.

#### Alerts tab

- **A sold trade went on advertising a price alert nothing was watching.** `selectArmed` requires the trade to still hold ETH, but `armedAlerts` did not, so the Bought ETH card kept naming the goal. The card now applies `derive`'s own test.
- **The Alerts table called the same alert ARMED.** With the trade sold the sweep selects nothing, yet the table read ARMED. It now carries a "not watched" note saying restoring the trade puts it back under watch.
- **The bell and the Alerts table contradicted each other once an alert fired.** `loadAlertLog` left `state.alerts` stale, so a lit bell sat beside a FIRED row. The armed map is now rebuilt from the same answer with no second request.

## [0.0.39] - 2026-09-20

Four bugs in the Trades view, each reproduced against a seeded ledger before the fix. A fifth candidate was dropped as unreachable.

### Fixed

#### Trades tab

- **A figure too small to show carried a minus and a colour.** A trade level to within half a cent printed `-$0.00` in red, for example 30,000 USDC at 4% with a partial sale netting -0.0043. `usd`, `signedUsd`, `money`, `signedMoney`, `pct` and `gainClass` now share the one helper that decides from the printed figure.
- **Annualized took its colour from the dollar gain, not from the rate beside it.** A green `+$0.01` sat next to 0.00%. The column and the card row now use `pctClass(d.pct)`.
- **A saved stage did not follow its row to another page.** With 23 trades sorted oldest first, moving one trade date to today sent it to page 2 while the toast said saved and the row vanished. The view now follows the row, as `submitBorrow` already did.
- **The table pushed the whole page sideways on a tablet.** The eight columns need about 980px, but the card layout starts at 760, so a 768px iPad dragged the page 252px sideways. The table now scrolls inside its own card between 761 and 1080px only, so tooltips above that are not clipped.

## [0.0.38] - 2026-09-20

A quality pass over 0.0.37, with four findings: two facts written twice, one needless await and three misleading comments.

### Changed

#### All tabs

- **The footer's version is no longer awaited before the ledger loads.** `boot()` held every other request behind `/api/version`, which only corrects an older build. The four requests now start together.

#### Server, scripts and docs

- **The version lifecycle stages what it changed, not a list of what it expected to change.** `package.json` and `scripts/stamp-version.mjs` each named the same two pages, so a third page could be stamped and left out of the commit. `git add -u` is safe because `npm version` refuses a dirty tree.
- **`stamp-version.mjs` finds the pages the way the rest of the repo finds a file.** It resolved paths against the working directory instead of `import.meta.url`, so a failure would be a raw `ENOENT`.

## [0.0.37] - 2026-09-20

The Summary note says which figures were converted, and the app gets a link style of its own. Fourteen findings from a review of 0.0.36, each reproduced before the fix.

### Fixed

#### Stats tab

- **The Summary note said every figure was converted at an ECB rate.** Splitting it in 0.0.36 dropped "Amounts in a currency other than the dollar are". Four of five currencies are pegged and `rateOf` returns 1, so a USDC ledger was told it was converted twice. Both sentences are scoped again.
- **The note said "for the day of each transaction".** The ECB publishes on business days, so a Sunday trade carries Friday's rate. It now says "or for the last business day before it".
- **The link's dotted underline is solid.** Dotted is `.th-tip`, which means a header that explains itself. The underline now uses `--text-muted`, since `--text-faint` was 2.5:1 and failed the 3:1 of WCAG 1.4.11.
- **The note announces that it opens a new tab.**

### Changed

#### All tabs

- **A base `a` rule.** The stylesheet had only container-scoped link rules, and the note's anchor copied `.th-tip`'s declarations. One generic rule now exists, and the scoped rules override it unchanged.

#### Stats tab

- **The note is two paragraphs, not one with a `<br />`.** The break depended on `max-width: 108ch` matching the prose. The measure is back to 68ch, chosen for reading.

#### Server, scripts and docs

- **`npm version` stamps the version everywhere it is written.** It was hand-edited in three files, and `package-lock.json` had drifted 31 releases to 0.0.5. The lock is back in step.

## [0.0.36] - 2026-09-20

### Changed

#### Stats tab

- **The Summary note links to the ECB's rates and reads as two lines.** The phrase now links to the ECB's euro foreign exchange reference rates page, which has the daily rates and CSV, XML and SDMX history. The consequence starts on its own line.
- **The link sits on the existing phrase.** "European Central Bank reference rate" is unchanged and now points to where the rates are published, as `db.js`, `fx.js` and the README already claim.

## [0.0.35] - 2026-09-20

What ETH costs, in the header on every tab, and a Performance card that ranks a gain two ways.

### Added

#### All tabs

- **The ETH price in the header**, with the 1h, 24h and 7d change. It refreshes every five minutes, pauses while the tab is hidden, and keeps the last figure if the price service is unreachable.
- **The 1h window.** It rides in the same `/coins/markets` call, so there is no second request. `eth_price` gains a nullable `change_1h`.

#### Stats tab

- **Biggest and smallest gain in %**, ranked on the annualized rate beside the two ranked on dollars. A four day trade that made $75 can be the best return and the smallest cheque at once.

#### Server, scripts and docs

- **`GET /api/eth`**, its own route. Polling `/api/alerts` for one number was the wrong shape, the same argument that split out the alert log in 0.0.33.

### Changed

#### Stats tab

- **The Performance card is three tiles then four.** The second row reads gain, loss, gain, loss, so the dollar and rate pairs line up.
- **Win rate is gone** from the card. `winRate`, `wins` and `losses` stay on `GET /api/summary`.
- **"Biggest gain" and "Smallest gain" say in USD**, and both pairs still flip to "Biggest loss" once a losing trade exists.
- **The ranking tooltips are rewritten.** The rate ones warn that a same-day trade is scaled to a full year and can post an enormous figure on a small gain.

#### Server, scripts and docs

- **`MYAAVE_ETH_POLL_MS` overrides the ticker interval.** The page refuses anything under thirty seconds.

### Fixed

#### All tabs

- **The header and the alert window could show two ETH prices.** The window read $3,333.00 under a header reading $3,000.00. `/api/alerts` now carries the change windows, so one answer feeds both and the newer wins.
- **The same figure was drawn in two colours.** -0.04% and +0.02% both print `0.0%`, one red and one green. Colour now follows the printed figure, so a tiny movement is drawn flat.
- **The row could not be read out or copied.** Flex hid the gaps, giving `ETH: $3,000.001h+1.4%24h-1.5%`. The spaces are now in the markup.
- **Every switch back to the tab fired a request.** It now asks on return only when its figure is due.

## [0.0.34] - 2026-09-20

An audit of the three views. Nine findings, each reproduced before the fix and again after.

### Fixed

#### Stats tab

- **"Total borrowed" said it did not know.** It only showed once a trade was repaid, though it counts open trades too. The gate is fixed.
- **A zero was written two ways in one table.** *By currency* printed "0" under Closed and a dash under Open.

#### Alerts tab

- **A deleted alert came back.** A delete during the log request was undone by the reply. `loadAlertLog` now discards a reply that a newer load overtook or a write superseded, like `loadTrades` since 0.0.20.
- **A message that never went could be filed as sent.** A retryable failure re-armed the old alert beside a newer goal, which the unique index refuses, leaving the row `fired` with no error. Re-arming is now refused when a newer goal is watching, so the "not sent" note shows.
- **One bad alert cost the whole sweep.** A throw skipped every later alert for fifteen minutes. Each alert is now tried on its own.
- **The sweep and the page disagreed about "still holding".** `stages()` needs date, amount and ETH for a sale, but the query checked `sell_date` alone. Both halves are now spelled out, here and in `/holding`.
- **On an upright tablet, Delete was off the edge of the screen.** The "not sent" note widened Status. It now sits under the pill and the table padding tightens between 760px and wider widths.
- **Escape in the price alert window threw away the form behind it.** The alert window now stops the key, as the confirmation window has since 0.0.33.

### Changed

#### Trades tab

- **The expanded row names the trade's own id.** It showed the sort position instead of `#N`. It now reads `Trade #7 · row 4 of 10 · added 1 Aug 2026`.

## [0.0.33] - 2026-09-20

An Alerts view, and a fired alert that is kept rather than overwritten.

### Added

#### Alerts tab

- **An Alerts view**, third after Summary. It lists every alert, newest first, fifteen to a page, with the fired date, time and price. Each row deletes, and **Delete all alerts** clears the list. Both ask first, and the delete-all text names how many are still armed.
- **A fired alert is kept.** A new goal can be set on the same trade while the fired one stays in the view. Before, a second goal overwrote the only record of the first.
- **New endpoints and dialog.** `GET /api/alerts/log`, `DELETE /api/alerts` and a `confirmDialog()` in a second `<dialog>`, now used by Delete trade too. No browser `confirm()` remains.

### Changed

#### Stats tab

- **The Performance card is six tiles.** Realized net gain, Blended annualized and "Of which currency" are dropped, since they already lead every view.

#### Alerts tab

- **Alerts have an id of their own.** The table is rebuilt once on open, detected by shape and re-checked in an immediate transaction. At most one *armed* alert per trade is now a partial unique index, which stops the sweep and `/holding` double-counting.
- **The alert routes are scoped to an alert, and two moved** to `PUT /api/trades/:id/alert` and `GET /api/trades/:id/alert/preview`. An old tab now gets 404 instead of deleting another trade's alert with a 204.

#### Landing page

- **The landing page hero carries the real logo**, the 96px derivative, instead of a hand-traced glyph.

### Fixed

#### Alerts tab

- **A failed send would have rewritten a trade's alert history.** The follow-up statements in `fire()` used `WHERE trade_id` with no status filter and would re-arm every fired alert. Both now key on the alert's own id.
- **Two clicks on Delete in one tick left no confirmation.** `close()` queues its event, so the handler wiped and closed the reopened window. Nothing was deleted.
- **Neither dialog ever cleared its markup.** An engine need not dispatch `close` for a script `close()`, so a typed goal stayed in the document. Both now clear on the way out.

## [0.0.32] - 2026-09-20

An audit of every file. Twenty-two findings across twelve of them.

### Fixed

#### All tabs

- **A figure too small to show still carried a minus sign**, as `-$0.00` in red. The sign now comes from the printed figure.
- **`.card--warn` coloured nothing.** Cards draw a ring, not a border. It is a ring now.

#### Alerts tab

- **A Telegram 429 was filed as permanent.** A flood-controlled alert stayed `fired` and was never sent. 429 is now retryable like 5xx.

#### Telegram bot

- **`n2` and `n4` returned the string "NaN"** for non-numbers. They now return "-" like the other formatters.
- **The bot sat on its lease after stopping itself.** A rejected token blocked other instances until it expired. The lease is now released.
- **Commands past the per-batch cap vanished silently.** They are still dropped, but the log says how many.
- **`holdingMessage` and `summaryMessage` read the database outside any try.** A chat command now says the ledger could not be read.

#### Server, scripts and docs

- **`eth.js` threw from a function documented not to.** `cachedEthPrice` did not guard its statement, so a refused read rejected the promise. It is now a cache miss.
- **A failed cache write threw away a good price.** The write is now best effort and the price is returned either way.
- **Four callers, four requests.** One `ethPrice` request is now shared by everyone waiting: one HTTP request for four concurrent callers.
- **`fx.js` could walk from 1970.** `resolveRange` coerced an unreadable date to 0. The bounds are checked first, and the loop uses `DAY_MS`.
- **The rate cache could throw on the save path**, fixed like `eth.js`.
- **`/api` exactly answered with the browser's HTML error page.** The 404 handler matched only `/api/`.

### Removed

#### Landing page

- **Dead landing CSS:** an overridden `padding-top` and a second `.step__body` block.

#### Server, scripts and docs

- **The `/favicon.ico` route**, which `express.static` already answered.
- **`dataDir` in `db.js`**, which created `data/` even when `MYAAVE_DB` pointed elsewhere.
- **Unused declarations:** `AMOUNT_FIELDS` and the `annualizedPct` import in `public/app.js`, the `n2` import in `report.js`, and `--mono` in the stylesheet.

## [0.0.31] - 2026-09-20

### Changed

#### Telegram bot

- **`/summary` is a table rather than a paragraph.** Labels carry a colon and the figures line up inside a `pre` block, because Telegram draws text proportionally. The open-positions footnote is gone.

## [0.0.30] - 2026-09-20

### Fixed

#### Server, scripts and docs

- **An unreadable `config.env` was reported as missing.** `readFile` returned null for a missing file and a refused one alike, so a wrongly owned file got "No config.env yet". It now says the file is unreadable and to check who owns it.

## [0.0.29] - 2026-09-20

### Fixed

#### Alerts tab

- **"send this to your Telegram chat on Telegram."** The fallback chat name repeated the word Telegram. It is "your chat" now.

## [0.0.28] - 2026-09-20

### Changed

#### Landing page

- **The social card is referenced as `landing/og3.png`.** It is a new filename because a scraper caches the image by URL. `og.png` and `og2.png` stay in place.

## [0.0.27] - 2026-09-20

### Removed

#### Server, scripts and docs

- **`TELEGRAM_GROUP_NAME` is no longer read.** `TELEGRAM_CHAT_NAME` is the only name, and a file with the old key falls back to "your Telegram chat".

## [0.0.26] - 2026-09-20

Three bugs from an audit of the bot, the alert sweep and the theme, and the wording stops assuming there is a group.

### Fixed

#### Alerts tab

- **A refused database read in the alert sweep took the server down.** `selectArmed()` sat outside the try, so a refused read became an unhandled rejection and `process.exit(1)`. It is inside the try now, and a failed sweep waits for the next tick.

#### Telegram bot

- **The bot answered a private command in the group.** `reply()` could not name a destination, so a `/holding` typed privately went to `TELEGRAM_CHAT_ID`. `sendTelegramMessage` takes an optional `chatId`, and the answer goes to the chat that asked.

#### Landing page

- **Opening the ledger stopped the landing page following the system theme.** `boot()` called `applyTheme`, which also wrote `myaave-theme`. Boot now draws the glyph without recording a choice.

### Changed

#### Alerts tab

- **The wording no longer assumes a group.** Alerts go wherever `TELEGRAM_CHAT_ID` points, so the alert window now says "We will send this to X on Telegram".

#### Server, scripts and docs

- **`TELEGRAM_CHAT_NAME` names the display-only setting.** `TELEGRAM_GROUP_NAME` still works. The unset fallback is "your Telegram chat".
- **`config.env.example` explains chat ids.** It warns that a group's id is rewritten when it becomes a supergroup.
- **The README treats the private chat as an option.** It notes that a pinned list of commands makes each `/command` tappable.

## [0.0.25] - 2026-09-20

### Added

#### Alerts tab

- **Alerts are unaffected.** They still go to `TELEGRAM_CHAT_ID` alone.

#### Telegram bot

- **`TELEGRAM_OWNER_ID`, optional.** The bot answers commands in your private chat as well as the group, since Telegram draws its Menu button only in private chats. Unset, nothing changes.

## [0.0.24] - 2026-09-20

The bot answers back: five commands, in the group and nowhere else.

### Added

#### Telegram bot

- **`/price`, `/holding`, `/summary`, `/watch` and `/unwatch`**, plus `/help` and `/start`. `/summary` uses the page's `summarize()`. `/watch` sends the price report every twenty minutes until `/unwatch` and survives a restart.
- **`bot.js` reads commands by long polling**, so nothing has to be reachable from the internet.
- **`report.js` builds every message as a pure function**, and **`format.js`** holds formatting shared by the bot and alerts.

#### Server, scripts and docs

- **`lib/calc.js` gains `unrealisedUsd`**, moved out of `alerts.js`. It takes the price as an argument.

### Changed

#### Telegram bot

- **Commands are `/watch` and `/unwatch`, not `/price-on` and `/price-off`.** A hyphen ends a command name.

#### Server, scripts and docs

- **One price source.** `eth.js` moves from `/simple/price` to `/coins/markets`, which also returns 24h, 7d and 30d change. `eth_price` gains three nullable columns.
- **`sendTelegramMessage` takes an optional `parseMode`.** Only the bot's tables ask for HTML, since columns line up only inside a `pre`.

### Security

#### Telegram bot

- **Only `TELEGRAM_CHAT_ID` is answered.** Commands from other chats are dropped silently, with one log line per unknown chat per run.
- **Nothing calls `setMyCommands` or `deleteWebhook`.** Both change the bot for every chat.

## [0.0.23] - 2026-09-20

The app wears its own mark, and the name comes off the social card.

### Changed

#### All tabs

- **The brand mark is Aave Loop's own logo.** The app had worn Aave's. Pages load a 96px derivative of `AaveLoop_logo.png` instead of the 941KB master.
- **`favicon.ico` and the apple-touch icon are regenerated from that logo.** The touch icon is square and opaque because iOS applies its own mask.

#### Landing page

- **The social card is redrawn as `landing/og2.png`.** The wordmark loses "Ledger" and uses the new logo. It is a new filename because a scraper caches by URL.

#### Server, scripts and docs

- **The README is half the length.** It drops the "Landing page" and "Running behind a proxy" sections.
- **This file is a third shorter.** Same releases, same facts, less retelling.

### Removed

#### All tabs

- **`public/aaveLogo.png`**, which nothing references any more.

#### Landing page

- **`landing/favicon.svg`**, a hand-traced copy that had drifted from the artwork. The pages name the ico directly.

## [0.0.22] - 2026-09-20

A trade whose ETH is still held can now say what price it is waiting for, and be told when it gets there.

### Added

#### Alerts tab

- **Price alerts.** While a trade is HOLDING, the **Bought ETH** card carries a bell that takes a goal price. A Telegram group gets a message once ETH reaches it. There is one alert per trade, and **Remove alert** deletes it.
- **The message is shown before it is sent**, built by the same function that sends it, so nothing goes into a group unread.
- **`alerts.js` holds the alerts and a fifteen-minute timer.** A ledger with no armed alerts never touches the network.

#### Telegram bot

- **`telegram.js` sends plain text** with no `parse_mode`, since an underscore in a group name would fail silently. The token is redacted from errors.

#### Server, scripts and docs

- **`config.env`, read by `config.js`:** `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` and a display-only `TELEGRAM_GROUP_NAME`. `process.env` wins. The file is gitignored, with `config.env.example` committed.
- **`eth.js` fetches the ETH spot price from CoinGecko** with no key. It has a timeout, a failure cooldown, a cache, and a ten-minute cooldown on a 429 that honours `Retry-After`.
- **New endpoints:** `GET /api/alerts`, `PUT` and `DELETE /api/alerts/:id`, `GET /api/alerts/:id/preview` and `POST /api/alerts/test`.
- **A setting-up section in the README.** Six steps, including two that fail like a broken app: `getUpdates` is empty unless the message starts with a slash, and the file is read once at startup. It documents `MYAAVE_CONFIG`.

## [0.0.21] - 2026-09-20

### Changed

#### All tabs

- **The app is called Aave Loop.** "Ledger" is dropped from the wordmark, pages, cards, README, startup log, `package.json` and `PROMPTS.md`. The 0.0.2 entry keeps the old name.

## [0.0.20] - 2026-09-20

The four items 0.0.19 knowingly left open. One of them turned out to lose a save from the screen.

### Fixed

#### Trades tab

- **A save could be silently undone on screen.** A stage saved during a **Fetch rates** reload was put back when it landed, so a CLOSED trade reverted to SOLD. `loadTrades` now discards a reply that a newer load overtook.
- **A cross-stage error named the wrong field.** The server's message names the stage collided with. The form now checks both sides and flags the field being edited.
- **A dropped amount was read as if typed.** `sanitizeNumeric` treated only `insertFromPaste` as complete, so a dropped `32.000,00` became 32. Typing is unchanged.

### Changed

#### Trades tab

- **"Open positions" says when its total is incomplete**, with the same `no rate` chip as elsewhere.

#### Stats tab

- **"Total borrowed" states that a trade waiting on a rate is left out.**

## [0.0.19] - 2026-09-20

Five bugs from an audit of the money path, the date path and the forms.

### Fixed

#### Trades tab

- **"Gross gain" quoted a rate that did not produce it.** The line named only the sale rate, so 1,800.00 EURC read `+$2,228.40 at 1.1380`. It quotes no rate now.
- **A live hint painted over a field's error.** An invalid field keeps its error until that field is edited.
- **The stage preview used the old date's rate.** Moving a repayment from 17 May to 15 July kept the 15 May rate. The preview now drops the stored rate and says "(converted on save)".
- **"Added" named the wrong day.** `created_at` is UTC, so a trade added at 00:09 in Berlin showed the day before. It follows `todayISO` now.

#### Stats tab

- **The two lines of *Borrowed* counted different trades.** The dollar total used only known rates while the coin total counted all. Both now cover known-rate trades.

## [0.0.18] - 2026-09-19

### Changed

#### All tabs

- **Tooltips are drawn by CSS.** They appear at once and work on a tap, unlike native `title`.
- **The explanation marker is a real button.** Keyboards and screen readers can now reach it.

### Added

#### All tabs

- **The "no rate" chip carries its explanation** the same way.

#### Stats tab

- **Every Summary figure says what it means.** Performance rows and *By currency* and *By month closed* headers name the trades they count.

### Fixed

#### Stats tab

- **"Of which currency" painted a saving red.** A negative figure means the currency moved in your favour, so only the colour changed.

## [0.0.17] - 2026-09-19

Eight bugs in the exchange rate lookup. Trades whose rate was already correct do not change.

### Fixed

#### All tabs

- **The Fetch rates button hid when needed.** It now also appears for a recent stand-in rate.

#### Server, scripts and docs

- **ECB holidays counted as missing forever.** Days like Christmas were re-fetched on every refresh. They are now re-asked only for a few days.
- **A stand-in rate was cached forever.** Such rates are now re-asked while the day is recent.
- **Nothing ever asked for a refresh.** **Fetch rates** posted `refresh: false`, so `tradesWithSubstitutedFx` was unreachable.
- **`refresh` disabled the cache for every date.** It now touches only replaced dates.
- **A refresh misreported its work.** `filled` and `stillMissing` counted wrongly.
- **Span requests timed out too soon.** Spans now get fifteen seconds, not 2.5.
- **A backfill grouped days by coin, not peg.** A second euro coin would have fetched the same span twice.

## [0.0.16] - 2026-09-19

### Added

#### Trades tab

- **Every history column sorts.** Click a header, click again to reverse.
- **Rows with no value sort last in both directions.** Ties break on id, so rows never reshuffle.
- **Pagination, 15 to a page.** Hidden below 16 trades, and windowed once there are more than seven pages.
- **The chosen sort is remembered between visits.** The page is not.
- **Narrow screens get a sort select.** Below 760px it replaces the header row.

## [0.0.15] - 2026-09-19

### Fixed

#### Stats tab

- **"Total borrowed" disagreed with the by-currency table.** It counted only closed trades. It now counts every trade.
- **"Average hold" used a different set of trades** than the money figures. They now match.

### Changed

#### All tabs

- **The header wordmark links to the public page.**

#### Stats tab

- **"Average annualized" is now "Blended annualized".** It weights capital by amount and time.
- **"Best trade" and "Worst trade" are now "Biggest gain" and "Biggest loss".** They are ranked by dollars.

### Added

#### All tabs

- **A real `favicon.ico` and an apple-touch icon.** The app also carries `noindex`.

#### Landing page

- **Social preview cards.** Open Graph and Twitter tags with a 1200x630 image at `landing/og.png`.

#### Server, scripts and docs

- **`PROMPTS.md`.** It holds the bug-hunting prompt.

## [0.0.14] - 2026-09-19

### Fixed

#### Trades tab

- **Exchange-rate lines on EURC stage cards were clipped.** The cell now resets `white-space: nowrap`.
- **The loan cost breakdown ran on in a third line.** It is now two rows.

## [0.0.13] - 2026-09-19

### Security

#### Server, scripts and docs

- **The app could be framed.** `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer` are now sent.
- **`X-Powered-By: Express` is no longer advertised.**

## [0.0.12] - 2026-09-19

### Changed

#### Landing page

- **The Ask for Access button carries an envelope.** It shows that it opens a mail client.

### Fixed

#### Landing page

- **The landing page footer still read v0.0.10.** It now shows the current version.

## [0.0.11] - 2026-09-19

The four low severity items left open by the 0.0.7 audit, all in the rate lookup.

### Fixed

#### Server, scripts and docs

- **A backfill pulled every day between distant trades.** Two trades six years apart fetched 2,435 days. Days now group into runs.
- **A backfill had no time limit.** It now stops after twenty seconds and reports the rest as still missing.
- **Weekend trades were listed as replaceable stand-ins forever.** Only business days are listed now.
- **`derive` reported the rate source once per stage.** It is now reported once as `fxSource`.

## [0.0.10] - 2026-09-19

### Fixed

#### Server, scripts and docs

- **Every proxied request got `This ledger only answers on localhost.`** `MYAAVE_ALLOWED_HOSTS` now names the hosts a proxy may present.
- **Unknown paths under `/api` returned an HTML error page.** They now return JSON.

### Added

#### Landing page

- **A 404 page at `landing/404.html`.** The nginx handler needs `auth_basic off`.

### Changed

#### Landing page

- **The landing page drops the self-hosting card** and gains an **Ask for Access** button.

## [0.0.9] - 2026-09-19

### Changed

#### Trades tab

- **The Trade column shows the loop's span,** such as `10 Jan 2026 to 13 Jan 2026`, once the trade is repaid.
- **A non-dollar trade shows its native amount on its own line** above the dates.
- **In card mode the Trade label aligns to the top of its cell.**

## [0.0.8] - 2026-09-19

### Added

#### Landing page

- **A public landing page at `/`, in `landing/`.** It has a **Use Aave Loop** button and nginx serves it statically.
- **The page shares the app's `myaave-theme` setting.** First time visitors get the system preference.

## [0.0.7] - 2026-09-19

Twenty-two defects found by an audit. No new features.

### Security

#### Server, scripts and docs

- **The API answered any `Host` header.** Requests must now be addressed to loopback.
- **The backfill stored whatever the rate service sent.** `resolveRange` skipped the check `resolveRate` applies, so `-999999` was accepted. Both now validate, and `fmtDate` escapes its result.

### Fixed, crashes and races

#### Trades tab

- **Editing a borrow threw `ReferenceError: Cannot access 'c' before initialization`.** The interest-per-day hint never appeared.

#### Server, scripts and docs

- **`GET /api/fx/rate` had no error handling.** A throw hung the request and exited the process.
- **Two `PATCH` requests for one trade interleaved.** Writes are now serialized per trade.
- **A rate backfill could pin a rate to a stage that had moved.** It now re-reads each row inside its transaction.

### Fixed, in the dates

#### All tabs

- **`todayISO()` returned the UTC date.** Today now comes from the local calendar.

#### Server, scripts and docs

- **The server let a future date through.** Its slack let tomorrow through.

### Fixed, in the maths

#### Stats tab

- **Average annualized was weighted by loan size alone.** The weight is now capital times time, so 109.5% becomes 38.1%.
- **The by-currency table left open trades out of Borrowed.** It now counts them.
- **A flat trade was counted as a loss.** Flat trades are now left out of the win rate.
- **A closed trade without a rate made Realized net gain read `+$0.00`.** The total is now marked unknown.

### Fixed, in the numbers people paste

#### Trades tab

- **A European amount was gutted.** `32.000,00` became 32. Pasted amounts are now read correctly.
- **A half typed `1500.` was rejected.** The form now accepts it.
- **The form and server disagreed on `1e5`.** Both now use one parser in `lib/calc.js` that refuses non-numbers.
- **A single space APR was stored as 0%.** Whitespace now counts as blank.

### Fixed, in the interface

#### All tabs

- **Derived figures were a snapshot from page load.** They now stay current across midnight.
- **A failed Fetch rates left the button stuck on "Fetching...".** It now resets.

#### Trades tab

- **An error refocused the same field.** It no longer does.
- **Double clicking Create trade posted the borrow twice.** Buttons now disable during a request.

### Fixed, on the server

#### Server, scripts and docs

- **Clearing a stage's amounts left a CLOSED row with null net gain.** It dropped out of realized totals.
- **An oversized request body returned a 500.** It is now a 413.
- **Losing the lock race to a second instance returned a 500.** It is now a 503 saying to try again.
- **Caching a span of rates committed once per day.** It is now one transaction.

## [0.0.6] - 2026-09-19

### Added

#### All tabs

- **Cached exchange rates.** A trade without a rate is marked, left out of totals, and filled in by **Fetch rates**.

#### Trades tab

- **EURC as a fifth borrowable currency.** Uses the ECB rate for each stage's date.
- **Cost split on the Repaid card.** Splits interest from currency effect.

#### Server, scripts and docs

- **New endpoints.** `GET /api/fx/rate`, `GET /api/fx/status` and `POST /api/fx/backfill` answer 200 offline.

### Fixed

#### Trades tab

- **ETH buy and sell price had the wrong unit.** It showed euros under a dollar sign.

#### Stats tab

- **Cross-currency totals treated a token as a dollar.** A 50,000 EURC borrow showed as $50,000.
- **Best and worst trade compared native amounts.** Now compared in dollars.

### Changed

#### Trades tab

- **Label rename.** "Stablecoin" is now "Currency".

#### Server, scripts and docs

- **Schema additions.** Nine nullable columns and a rate cache table, added on first open.
- **Rates are server-side only.** Submitted exchange rates are rejected.

## [0.0.5] - 2026-09-19

### Added

#### Server, scripts and docs

- **`resetDatabase.sh`.** Empties the ledger, asks twice, keeps a backup.

### Changed

#### Trades tab

- **Stage cards state money in the borrowed coin.** For example "32,000.00 USDT".
- **Amount fields show the ticker.**

### Fixed, in the maths

#### Trades tab

- **Repaid card showed theoretical interest.** It now shows interest actually paid.
- **Repayment preview used its own formula.** On a partial sale it read -4,028.77, not +971.23.
- **Repayment below principal counted as profit.** Repaying 20,000 on a 32,000 loan showed a 14,824 gain.
- **A trade could be repaid without being sold.** Stages must be filled in order.
- **A typed `0` counted as empty, and future dates broke interest.** Future dates are now refused.

#### Stats tab

- **`summarize` and `summaryReport` disagreed on closed trades.** The sort also gave NaN from two nulls.

### Fixed, in the interface

#### Trades tab

- **Pasted amounts like `$12000` left the field empty.** Amounts are now collected as text.
- **Invalid values only failed at the server.** Now caught in the form.
- **A blank form submitted blanks.** Fields are now checked first.
- **Errors stayed after correction.**
- **Edits in progress were lost when the view changed.**
- **Stage forms ignored each other.** Selling more ETH than bought is now caught.

## [0.0.4] - 2026-09-19

### Added

#### All tabs

- **Nav switches views.** It supports deep links such as `#summary`.

#### Stats tab

- **A real Summary view.** Shows performance by stablecoin, net gain by month, win rate and more.

### Fixed

#### All tabs

- **Nav hidden below 760px.** It is now a segmented control.
- **Grid tracks overflowed on narrow screens.** `minmax(260px, 1fr)` clipped values.

#### Server, scripts and docs

- **Stale ledger from browser caching.** API responses are now `no-store`, static assets `no-cache`.
- **`/favicon.ico` returned 404.** It redirects to the app icon.

## [0.0.3] - 2026-09-19

### Changed

#### All tabs

- **Page subtitle** is broken across two lines.

#### Trades tab

- **APR column dropped from the trades table.**

## [0.0.2] - 2026-09-19

### Changed

#### All tabs

- **Renamed** the app to Aave Loop Ledger.
- **Number formats.** USD shows two decimals, ETH four.
- **Footer** is right aligned and credits the author.

#### Server, scripts and docs

- **Loopback only.** The server no longer exposes the app to the network.

### Fixed

#### All tabs

- **Dark mode** now sets `color-scheme`.
- **Silent failures.** A failed delete and an unreachable server now show.

#### Trades tab

- **Gross gain on a partial sale** compared proceeds to the whole purchase. It now uses the cost basis of the ETH sold.
- **Annualized return with backwards dates.** It now returns nothing for a negative span.
- **0% APR was rejected.** Rates may be zero.

#### Server, scripts and docs

- **Clearing a required borrow field via the API** gave a server error. It now gives a validation message.
- **Bad dates and bad JSON.** A repayment could precede its sale; malformed JSON gave a server error.
- **Stray write ahead log.** The database is checkpointed on shutdown, and a second instance waits on a busy timeout.
- **Prepared statements** are cached.

## [0.0.1] - 2026-09-19

### Added

#### All tabs

- **Light and dark themes** modelled on app.aave.com.

#### Trades tab

- **Four-stage trade lifecycle.** Borrow, buy ETH, sell ETH, repay; a trade can be Open, Holding, Sold or Closed.
- **Derived figures.** Gross gain, accrued interest, net gain, annualized return.

#### Server, scripts and docs

- **SQLite storage** with history, plus view, edit and delete.
- **`run_myAave.sh` launcher** with dependency, port and Node checks.

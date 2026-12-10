import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { PEGGED_CURRENCIES } from './lib/calc.js';
import { setting } from './env.js';

const root = path.dirname(fileURLToPath(import.meta.url));
// The file keeps its old name, myaave.db, on purpose: it is the ledger, and
// renaming it would mean moving it on every install.
const dbFile = setting('DB') || path.join(root, 'data', 'myaave.db');

// The directory of whichever file was chosen, not `data/`. ETHROUNDTRIP_DB can point
// anywhere, and creating `data/` while writing somewhere else left an empty
// directory behind on every install that used it.
//
// Private when this makes them: the ledger is every trade, and a fresh
// install made data/ 755 and the file 644, readable by any account on the
// host, while backupDatabase.sh describes data/ as 700. A folder or file that
// already exists keeps the mode it has.
fs.mkdirSync(path.dirname(dbFile), { recursive: true, mode: 0o700 });
const created = !fs.existsSync(dbFile);

export const db = new Database(dbFile);
// Before WAL mode: SQLite gives the -wal and -shm files the mode of the
// database file, so they come out 600 as well.
if (created) {
  try {
    fs.chmodSync(dbFile, 0o600);
  } catch {
    /* a filesystem without modes; nothing to tighten */
  }
}
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
// The launcher will happily start a second instance on the next free port,
// and both point at this same file. Without a busy timeout the loser of a
// write race fails instantly with SQLITE_BUSY instead of waiting its turn.
db.pragma('busy_timeout = 5000');
db.pragma('synchronous = NORMAL');

/*
 * A rate is USD per one unit of the borrowed coin, so `usd = native * fx`.
 * A dollar pegged coin is exactly 1. Nothing anywhere inverts a rate.
 *
 * Each stage carries its own rate because each stage happened on its own day.
 * A loan taken in euros and repaid two months later is not one conversion, it
 * is four, and the difference between them is a real part of what the trade
 * made or lost in dollars.
 *
 * `*_fx_date` is the date the rate was actually published on, which is not
 * always the date of the transaction: the ECB publishes on business days, so a
 * Sunday purchase is converted at Friday's rate. Storing it means the figure
 * can be checked against the ECB's own tables rather than taken on trust.
 */
db.exec(`
  CREATE TABLE IF NOT EXISTS trades (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    borrow_date     TEXT    NOT NULL,
    borrow_amount   REAL    NOT NULL,
    borrow_currency TEXT    NOT NULL,
    borrow_apr      REAL    NOT NULL,
    buy_date        TEXT,
    buy_amount      REAL,
    buy_eth         REAL,
    sell_date       TEXT,
    sell_amount     REAL,
    sell_eth        REAL,
    repay_date      TEXT,
    repay_amount    REAL,
    notes           TEXT,
    borrow_gas_usd  REAL,
    buy_gas_usd     REAL,
    sell_gas_usd    REAL,
    repay_gas_usd   REAL,
    buy_lend_gas_usd     REAL,
    sell_unstake_gas_usd REAL,
    borrow_fx       REAL,
    borrow_fx_date  TEXT,
    buy_fx          REAL,
    buy_fx_date     TEXT,
    sell_fx         REAL,
    sell_fx_date    TEXT,
    repay_fx        REAL,
    repay_fx_date   TEXT,
    fx_source       TEXT,
    platform        TEXT,
    asset           TEXT    NOT NULL DEFAULT 'eth',
    wallet_id       INTEGER REFERENCES wallets(id),
    side            TEXT,
    user_id         INTEGER REFERENCES users(id),
    created_at      TEXT    NOT NULL,
    updated_at      TEXT    NOT NULL
  );

  -- Not idx_trades_borrow_date, its name before 4.0.0: that name is a view
  -- now (the release guard below).
  CREATE INDEX IF NOT EXISTS idx_trades_by_borrow_date ON trades (borrow_date);

  CREATE TABLE IF NOT EXISTS fx_rates (
    base       TEXT NOT NULL,
    quote      TEXT NOT NULL,
    date       TEXT NOT NULL,
    rate       REAL NOT NULL,
    rate_date  TEXT NOT NULL,
    source     TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (base, quote, date)
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS alerts (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    trade_id    INTEGER NOT NULL REFERENCES trades(id) ON DELETE CASCADE,
    goal_price  REAL    NOT NULL,
    direction   TEXT    NOT NULL,
    status      TEXT    NOT NULL,
    basis_price REAL,
    fired_at    TEXT,
    fired_price REAL,
    attempts    INTEGER NOT NULL DEFAULT 0,
    last_error  TEXT,
    market      TEXT,
    created_at  TEXT    NOT NULL,
    updated_at  TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_price (
    market     TEXT    PRIMARY KEY,
    price      REAL    NOT NULL,
    fetched_at TEXT    NOT NULL,
    change_1h  REAL,
    change_24h REAL,
    change_7d  REAL,
    change_30d REAL
  ) WITHOUT ROWID;

  -- A market's price at the close of a past day (the Trades tab values a past
  -- year's open positions at 31 Dec's), kept for good once fetched: a closed
  -- day's price does not change. Created if missing, so no migration.
  CREATE TABLE IF NOT EXISTS market_close (
    market     TEXT NOT NULL,
    day        TEXT NOT NULL,
    price      REAL NOT NULL,
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (market, day)
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS bot_state (
    id            INTEGER PRIMARY KEY CHECK (id = 1),
    holder        TEXT,
    lease_until   TEXT,
    next_offset   INTEGER NOT NULL DEFAULT 0,
    watch         INTEGER NOT NULL DEFAULT 0,
    watch_next_at TEXT,
    watch_chat    TEXT,
    updated_at    TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS wallets (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER REFERENCES users(id),
    network    TEXT    NOT NULL DEFAULT 'ethereum',
    address    TEXT    NOT NULL,
    name       TEXT    NOT NULL,
    created_at TEXT    NOT NULL,
    updated_at TEXT    NOT NULL,
    UNIQUE (user_id, network, address)
  );

  CREATE TABLE IF NOT EXISTS stage_tx (
    trade_id INTEGER NOT NULL REFERENCES trades(id) ON DELETE CASCADE,
    stage    TEXT    NOT NULL,
    hash     TEXT    NOT NULL,
    source   TEXT    NOT NULL,
    found_at TEXT    NOT NULL,
    PRIMARY KEY (trade_id, stage)
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS users (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    name                TEXT    NOT NULL,
    email               TEXT    NOT NULL UNIQUE,
    email_verified_at   TEXT,
    password_hash       TEXT,
    password_changed_at TEXT,
    disabled_at         TEXT,
    created_at          TEXT    NOT NULL,
    updated_at          TEXT    NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash   TEXT    NOT NULL UNIQUE,
    remember     INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT    NOT NULL,
    last_seen_at TEXT    NOT NULL,
    expires_at   TEXT    NOT NULL,
    reauth_at    TEXT,
    ip           TEXT,
    user_agent   TEXT,
    revoked_at   TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);

  CREATE TABLE IF NOT EXISTS auth_tokens (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT    NOT NULL,
    token_hash TEXT    NOT NULL UNIQUE,
    expires_at TEXT    NOT NULL,
    used_at    TEXT,
    created_at TEXT    NOT NULL,
    pending_hash TEXT,
    pending_name TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_auth_tokens_user ON auth_tokens (user_id, kind);

  CREATE TABLE IF NOT EXISTS passkeys (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    credential_id TEXT    NOT NULL UNIQUE,
    public_key    BLOB    NOT NULL,
    counter       INTEGER NOT NULL DEFAULT 0,
    transports    TEXT,
    device_type   TEXT,
    backed_up     INTEGER NOT NULL DEFAULT 0,
    name          TEXT    NOT NULL,
    created_at    TEXT    NOT NULL,
    last_used_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys (user_id);

  CREATE TABLE IF NOT EXISTS webauthn_challenges (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT    NOT NULL,
    challenge  TEXT    NOT NULL,
    expires_at TEXT    NOT NULL,
    used_at    TEXT
  );

  CREATE TABLE IF NOT EXISTS auth_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
    kind       TEXT    NOT NULL,
    ip         TEXT,
    user_agent TEXT,
    detail     TEXT,
    at         TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_auth_events_at ON auth_events (at);

  CREATE TABLE IF NOT EXISTS telegram_links (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    chat_id    TEXT    NOT NULL UNIQUE,
    title      TEXT,
    kind       TEXT,
    alerts     INTEGER NOT NULL DEFAULT 0,
    created_at TEXT    NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_telegram_links_user ON telegram_links (user_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_telegram_links_alerts
    ON telegram_links (user_id) WHERE alerts = 1;

  CREATE TABLE IF NOT EXISTS telegram_link_codes (
    code_hash  TEXT    PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT    NOT NULL,
    used_at    TEXT
  ) WITHOUT ROWID;

  CREATE TABLE IF NOT EXISTS telegram_watch (
    link_id INTEGER PRIMARY KEY REFERENCES telegram_links(id) ON DELETE CASCADE,
    next_at TEXT    NOT NULL
  );
`);

/**
 * Accounts, since 4.0.0. The ledger was one person's until then, guarded by
 * nginx's basic auth; now the app signs people in itself and every trade and
 * wallet belongs to one of them.
 *
 * Only `trades` and `wallets` carry `user_id`. Alerts and stage hashes hang off
 * a trade (ON DELETE CASCADE), so they belong to whoever owns it, and the rate,
 * price and close caches are market data shared by everyone. Stats, the CSV
 * and the Statement are worked out in the browser from the reader's own
 * trades, so nothing per user is stored for them.
 *
 * `email` is stored normalised (trimmed, NFC, lowercase: `normalEmail` in
 * auth.js), so the plain UNIQUE is the one-account-per-address rule.
 * `password_hash` is NULL on an account made by scripts/claim-legacy.mjs until
 * its setup link is used: there is no default password to guess. A session or
 * a one-time token stores only the SHA-256 of what the browser or the email
 * holds, so a copy of this file signs nobody in.
 *
 * `telegram_links` is which chat belongs to whom: a chat is linked to one
 * account (UNIQUE), by a code the account made (`telegram_link_codes`, hashed,
 * single use), and at most one of an account's chats takes its alerts (the
 * partial index). `telegram_watch` is /watch per chat, which bot_state's
 * single `watch` could not be once several people use the bot; bot_state
 * keeps the lease and the offset, which are the bot's own. A watch is keyed
 * by the link, not the chat, so unlinking a chat ends its watch with it: keyed
 * by chat, a watch set by one account went on reporting that account's
 * holdings into the chat after another account linked it.
 */

/**
 * The transaction behind each stage of a trade, found on Etherscan
 * (etherscan.js) or pasted, for Wallets > Onchain Data: `hash` lowercase, one
 * per stage ('borrow', 'buy', 'sell', 'repay'). Found once and kept, so a card
 * opened again asks Etherscan nothing.
 *
 * `source` is 'search' or 'manual'. A searched hash was matched on the stage's
 * date and amounts, the trade's wallet, coin and asset (`txBasis` in
 * etherscan.js), so a PATCH that changes any of those deletes it in the same
 * transaction as the write; a pasted one is kept, since its reader vouched
 * for it. Deleting the trade takes its hashes. An older copy of the app
 * ignores the table - and does not clear a searched hash when it edits a
 * trade, which is why the card says where a hash came from.
 */

/**
 * The wallets a trade can be run from, kept on the Wallets tab: a name and an address
 * on a network, Ethereum mainnet only for now (NETWORKS in lib/address.js).
 *
 * `network` was stored from the start, while it had one value, because SQLite
 * cannot change a UNIQUE constraint without rebuilding the table, and an
 * address is unique per network, not across them. Since 4.0.0 both keys are
 * per account (UNIQUE (user_id, network, address), `idx_wallets_user_name`),
 * which took the one rebuild of this table below.
 *
 * `address` is stored in its EIP-55 checksummed form and nothing else
 * (`parseAddress`), so one wallet has one spelling and the plain UNIQUE is
 * enough; typed in lowercase or in capitals it is the same row. Names are
 * unique in any case within an account, since they are how a wallet is picked.
 *
 * A trade names the wallet it was run from in `trades.wallet_id`, with no ON
 * DELETE action, nullable because a trade need not say: with `foreign_keys` ON
 * a wallet in use cannot be deleted, which is the rule wanted - a trade never
 * loses its wallet unseen. DELETE /api/wallets/:id refuses it first in words;
 * the key is what holds when the other copy links a trade at the same moment.
 * An older copy of the app pointed at this file never names the column, so its
 * trades are saved with no wallet and its edits leave one alone.
 */

/**
 * Everything the Telegram bot has to remember between one poll and the next,
 * in one row.
 *
 * Telegram hands an update to exactly one caller of `getUpdates`, and a second
 * caller gets an error rather than a copy. This app can legitimately be running
 * twice against this same file, so one of the two has to be the one that polls:
 * `holder` and `lease_until` are that lease, taken and renewed by the same kind
 * of conditional UPDATE the alerts use to claim a firing.
 *
 * `next_offset` is how far Telegram has been told we have read. It lives here
 * rather than in a variable because that is precisely what makes a handover
 * safe: whoever picks the lease up carries on from where the last holder got
 * to, instead of from whatever its own memory happened to say. It shares the
 * row with the lease because advancing it and renewing the lease have to be one
 * statement - only the holder may move it.
 *
 * `watch` and `watch_next_at` are the price report every twenty minutes. The
 * deadline is stored, not just the switch: keeping only the switch would reset
 * the phase on every restart, and a process that crashes and comes back would
 * send a report each time it did. `watch_chat` is the chat that asked, where
 * the reports go: with only the switch they all went to the group, so a
 * /watch from the private chat was acknowledged there and never reported to.
 *
 * Every time written here comes from JavaScript, never from SQLite's own
 * `datetime('now')`. The lease is compared as text, which is exact for ISO
 * strings ending in Z and quietly wrong for anything shaped differently. That
 * is also why the row is seeded from bot.js rather than in the DDL above.
 */

/**
 * A price alert, and the last ETH price anyone looked up.
 *
 * An alert has an id of its own, and a trade can have many. That is what lets a
 * fired one be kept: the bell on the card reads only the armed alert, so it
 * goes back to unselected once the message has gone and a new goal can be set,
 * while the one that fired stays in the Alerts view with the time it was sent.
 *
 * The rule that a trade has at most one *armed* alert is the partial unique
 * index below rather than the key. It is not decoration: the sweep and the
 * holding report both join alerts to trades by trade id with no limit, so a
 * second armed row would send one message twice and count one position twice.
 *
 * Deleting the trade takes every alert on it, for real, because `foreign_keys`
 * is ON above.
 *
 * What is *not* here is as deliberate. The alert window shows the amount, the
 * date and the price the ETH was bought at, and none of the three are stored:
 * they live on the trade, an edit can move any of them, and a copy taken when
 * the alert was set would quietly start disagreeing with the card beside it.
 * The two prices that are stored, `basis_price` and `fired_price`, are the
 * exception for the same reason the `*_fx` columns are: a price observed at a
 * moment cannot be recomputed later, so not keeping it loses it.
 *
 * `market_price` holds a row per market the app follows (`MARKETS`)
 * (MARKETS in lib/calc.js; cbBTC is valued at BTC, WBTC at its own). It is on disk rather than in a
 * module variable so a restart starts warm and a second copy of the app sees
 * the same figure, which matters because both poll. It replaced `eth_price`,
 * whose single row (`id = 1`) could not hold a second coin; that table is
 * dropped at startup (below), its ETH price carried across first.
 */

/**
 * The rate cache is keyed on the peg rather than on the coin, so EUR is looked
 * up once however many euro coins ever get added. `date` is the day that was
 * asked about and `rate_date` the day the rate was published on. On a weekend
 * those differ, which is the whole reason both are kept.
 */

/**
 * The one migration here that ALTER TABLE cannot do.
 *
 * `trade_id` used to be the primary key, which was the whole of the rule that a
 * trade had one alert - and so the reason a fired one had to be overwritten to
 * set another goal. Keeping it as history needs a key of its own, and SQLite
 * has no way to add one to a table that already exists. So the table is rebuilt
 * once: create, copy, drop, rename.
 *
 * Detected by shape rather than by a version number. A column named `id` is
 * exactly what the new table has and the old one cannot, which answers for a
 * fresh database (the CREATE TABLE above already made the new shape), an old
 * one (CREATE TABLE IF NOT EXISTS left it alone) and one already migrated, with
 * one predicate and nothing to keep in step.
 *
 * Foreign keys stay ON throughout. The usual advice to switch them off is for
 * renaming a *parent* table, where other tables' REFERENCES clauses have to be
 * rewritten; nothing in this schema references alerts, so there is nothing to
 * protect - and SQLite ignores a change to that pragma inside a transaction
 * anyway. Leaving them on is what checks each copied row against its trade.
 */
const ALERT_COLUMNS =
  'trade_id, goal_price, direction, status, basis_price, fired_at, ' +
  'fired_price, attempts, last_error, created_at, updated_at';

function alertsNeedRebuild() {
  const cols = db.pragma('table_info(alerts)');
  return cols.length > 0 && !cols.some((c) => c.name === 'id');
}

function rebuildAlerts() {
  // Read the shape again, now that the write lock is held. Two copies of this
  // app can boot against the same file at the same moment, and both would have
  // seen the old shape outside it; the loser must not rebuild what the winner
  // has just finished.
  if (!alertsNeedRebuild()) return false;

  db.exec(`
    CREATE TABLE alerts_rebuild (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      trade_id    INTEGER NOT NULL REFERENCES trades(id) ON DELETE CASCADE,
      goal_price  REAL    NOT NULL,
      direction   TEXT    NOT NULL,
      status      TEXT    NOT NULL,
      basis_price REAL,
      fired_at    TEXT,
      fired_price REAL,
      attempts    INTEGER NOT NULL DEFAULT 0,
      last_error  TEXT,
      created_at  TEXT    NOT NULL,
      updated_at  TEXT    NOT NULL
    )
  `);

  // Oldest first, so the new ids run in the order the alerts were set.
  //
  // The old rowid is deliberately not carried across: `trade_id` *was* the
  // rowid, so copying it would make every alert id equal to a trade id, which
  // is the one confusion the routes are now shaped to avoid.
  //
  // The WHERE drops a row whose trade is gone. ON DELETE CASCADE should mean
  // there are none, but a file edited with foreign keys off would otherwise
  // abort the migration, and a boot that fails on an orphan is worse than one
  // that leaves it behind.
  db.exec(`
    INSERT INTO alerts_rebuild (${ALERT_COLUMNS})
    SELECT ${ALERT_COLUMNS} FROM alerts
     WHERE trade_id IN (SELECT id FROM trades)
     ORDER BY created_at, trade_id
  `);

  db.exec('DROP TABLE alerts');
  db.exec('ALTER TABLE alerts_rebuild RENAME TO alerts');
  return true;
}

// `.immediate()` takes the write lock on the first statement rather than on the
// first write, which is what puts the re-check above inside it.
if (db.transaction(rebuildAlerts).immediate()) {
  console.log('Alerts rebuilt: each one now has its own id, so a fired alert is kept.');
}

/**
 * The second rebuild ALTER TABLE cannot do, for 4.0.0's accounts.
 *
 * A wallet's address was unique per network across the whole table, written
 * inline as UNIQUE (network, address), and SQLite cannot change a table
 * constraint in place. Left as it was, a second account saving an address the
 * first had saved would be refused "That address is already saved" - which
 * tells it someone else has that wallet. So the table is rebuilt once with
 * `user_id` and UNIQUE (user_id, network, address). Rows copied across keep
 * their ids (trades point at them) and get no owner: scripts/claim-legacy.mjs
 * gives them one.
 *
 * Unlike alerts, `wallets` is a parent: trades.wallet_id references it. With
 * foreign keys on, DROP TABLE wallets would first delete every row, which a
 * trade naming one refuses; so this follows SQLite's own procedure for
 * changing a parent - foreign keys off, which only takes effect outside a
 * transaction, the copy, drop and rename inside one, `foreign_key_check`
 * before the commit, then foreign keys back on. The rename leaves trades'
 * REFERENCES wallets(id) pointing at the new table by name.
 *
 * Detected by shape, as the alerts were: a `wallets` with no `user_id` column.
 */
function walletsNeedRebuild() {
  const cols = db.pragma('table_info(wallets)');
  return cols.length > 0 && !cols.some((c) => c.name === 'user_id');
}

function rebuildWallets() {
  // Read again under the write lock: another copy may have just done it.
  if (!walletsNeedRebuild()) return false;
  db.exec(`
    CREATE TABLE wallets_rebuild (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id    INTEGER REFERENCES users(id),
      network    TEXT    NOT NULL DEFAULT 'ethereum',
      address    TEXT    NOT NULL,
      name       TEXT    NOT NULL,
      created_at TEXT    NOT NULL,
      updated_at TEXT    NOT NULL,
      UNIQUE (user_id, network, address)
    )
  `);
  db.exec(`
    INSERT INTO wallets_rebuild (id, user_id, network, address, name, created_at, updated_at)
    SELECT id, NULL, network, address, name, created_at, updated_at FROM wallets ORDER BY id
  `);
  // The highest id ever handed out, not only the highest left: the copy
  // starts its count from the rows it took, so the id of a wallet deleted
  // before was handed out again, and a page still holding it named another.
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'wallets'").get()?.seq ?? 0;
  db.exec('DROP TABLE wallets');
  db.exec('ALTER TABLE wallets_rebuild RENAME TO wallets');
  db.prepare("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'wallets'").run(seq);
  db.prepare("INSERT INTO sqlite_sequence (name, seq) SELECT 'wallets', ? WHERE ? > 0 AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'wallets')").run(seq, seq);
  // Only what this rebuild could break: a trade naming a wallet that did not
  // come across. A whole-database check failed the boot on any old orphan
  // anywhere - a stage hash written with foreign keys off - which this did
  // not cause and the alerts rebuild deliberately tolerates.
  const broken = db.pragma('foreign_key_check(trades)').filter((r) => r.parent === 'wallets');
  // Thrown inside the transaction, so nothing above is kept.
  if (broken.length) throw new Error(`Rebuilding wallets left ${broken.length} trade(s) naming a missing wallet; nothing was changed.`);
  return true;
}

if (walletsNeedRebuild()) {
  db.pragma('foreign_keys = OFF');
  let rebuilt = false;
  try {
    rebuilt = db.transaction(rebuildWallets).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  if (rebuilt) console.log('Wallets rebuilt: an address is now unique per account, not across the ledger.');
}

/**
 * After the rebuild, so a fresh database and a migrated one arrive here by the
 * same path.
 */
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts (status);
  CREATE INDEX IF NOT EXISTS idx_alerts_trade  ON alerts (trade_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_one_armed
    ON alerts (trade_id) WHERE status = 'armed';
`);

/**
 * SQLite has no 'ADD COLUMN IF NOT EXISTS', and CREATE TABLE IF NOT EXISTS
 * leaves an existing table exactly as it found it. So read the shape back and
 * add only what is missing. Every ledger written before exchange rates existed
 * has to keep opening, unchanged, without anyone running a migration by hand.
 *
 * The same is true of the price cache, which gained the three change windows
 * when the bot learned to report them: an install from before that has a table
 * three columns short, and CREATE TABLE above will not touch it.
 */
const FX_COLUMN_TYPES = [
  ['borrow_fx', 'REAL'],
  ['borrow_fx_date', 'TEXT'],
  ['buy_fx', 'REAL'],
  ['buy_fx_date', 'TEXT'],
  ['sell_fx', 'REAL'],
  ['sell_fx_date', 'TEXT'],
  ['repay_fx', 'REAL'],
  ['repay_fx_date', 'TEXT'],
  ['fx_source', 'TEXT'],
];

// What each stage's transaction cost in gas, typed in dollars. Nullable on
// purpose: every trade recorded before fees were asked for has none, and an
// unrecorded fee is not a free one, so it stays NULL rather than becoming 0.
// The same pairing as above applies - the DDL and this list both carry them.
//
// The last two are the Aave legs of a loop: supplying the ETH once bought, and
// withdrawing it before the sale. Not every trade does either, so they are
// optional, and on them NULL means "none paid" rather than "not recorded".
const GAS_COLUMN_TYPES = [
  ['borrow_gas_usd', 'REAL'],
  ['buy_gas_usd', 'REAL'],
  ['sell_gas_usd', 'REAL'],
  ['repay_gas_usd', 'REAL'],
  ['buy_lend_gas_usd', 'REAL'],
  ['sell_unstake_gas_usd', 'REAL'],
];

// Where the loop was run, one of PLATFORMS in lib/calc.js. Nullable
// for the same reason as the fees: a trade recorded before it was asked for
// has none, and a default of 'aave' would state something nobody recorded.
// The API requires it on a new trade; scripts/set-platform.mjs fills in the
// old ones. Same pairing again - the DDL and this list both carry it.
const PLATFORM_COLUMNS = [['platform', 'TEXT']];

// What the loan bought, one of ASSETS in lib/calc.js. Unlike the
// platform, a trade from before it was asked for is known: ETH was the only
// choice, so the default fills every existing row with 'eth' as the column is
// added, and a new trade that names none starts there too, as the picker does.
// SQLite accepts NOT NULL on ADD COLUMN because the default is not NULL. Same
// pairing again - the DDL and this list both carry it.
const ASSET_COLUMNS = [['asset', "TEXT NOT NULL DEFAULT 'eth'"]];

// The wallet a trade was run from (`wallets` above). Nullable: optional on a
// trade, and unknown on one from before it was asked for. SQLite accepts a
// REFERENCES column on ADD COLUMN with foreign keys on only because its default
// is NULL. Same pairing again - the DDL and this list both carry it.
const WALLET_COLUMNS = [['wallet_id', 'INTEGER REFERENCES wallets(id)']];

// The side a trade was opened as, one of SIDES in lib/calc.js. Nullable, as
// the platform is: a trade from before it was asked for has none until
// scripts/set-side.mjs marks it, and a default would state something nobody
// recorded. Same pairing again - the DDL and this list both carry it.
const SIDE_COLUMNS = [['side', 'TEXT']];

// The market an alert's goal is a price of, 'ETH', 'BTC' or 'WBTC', written when it
// is saved. The trade's asset can change after an alert has fired, and a
// fired ETH goal read back off what is now a cbBTC trade would be listed as a
// BTC price. NULL on an alert from before cbBTC, which was an ETH goal. Same
// pairing again - the DDL and this list both carry it.
const ALERT_MARKET_COLUMNS = [['market', 'TEXT']];

// Where /watch's reports go (see bot_state above). NULL on a database from
// before, which sends them to the group as they always went.
const BOT_STATE_COLUMNS = [['watch_chat', 'TEXT']];

// Who a trade belongs to, since 4.0.0. Nullable as a column, because a ledger
// from before accounts has trades nobody owns until scripts/claim-legacy.mjs
// gives them to their owner, and SQLite adds a REFERENCES column only with a
// NULL default; rebuilding `trades` to make it NOT NULL would mean copying
// every trade of a live ledger. The triggers below hold the rule instead: no
// new row without an owner, and an owner, once set, never moves. Same pairing
// again - the DDL and this list both carry it.
const OWNER_COLUMNS = [['user_id', 'INTEGER REFERENCES users(id)']];

/**
 * A verify link's own sign-up: the password hash and name typed with it,
 * applied when that link is opened with that password. Kept on the user row
 * instead, a stranger signing up first with someone's address chose the
 * password the owner's click then confirmed.
 */
const AUTH_TOKEN_PENDING_COLUMNS = [
  ['pending_hash', 'TEXT'],
  ['pending_name', 'TEXT'],
];

/**
 * NOT NULL for `user_id`, held by triggers rather than by the column (see
 * OWNER_COLUMNS). A row is never inserted without an owner, an owner is never
 * changed or cleared (only NULL -> an account, which is what the claim script
 * does), and a trade can name only a wallet of its own owner's - the server
 * checks that first in words; this is what holds if anything ever forgets.
 */
const OWNER_TRIGGERS = {
  trades_owner_required: `BEFORE INSERT ON trades
    WHEN NEW.user_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'A trade needs an owner (user_id).'); END`,
  trades_owner_fixed: `BEFORE UPDATE OF user_id ON trades
    WHEN OLD.user_id IS NOT NULL AND NEW.user_id IS NOT OLD.user_id
    BEGIN SELECT RAISE(ABORT, 'A trade''s owner cannot change.'); END`,
  wallets_owner_required: `BEFORE INSERT ON wallets
    WHEN NEW.user_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'A wallet needs an owner (user_id).'); END`,
  wallets_owner_fixed: `BEFORE UPDATE OF user_id ON wallets
    WHEN OLD.user_id IS NOT NULL AND NEW.user_id IS NOT OLD.user_id
    BEGIN SELECT RAISE(ABORT, 'A wallet''s owner cannot change.'); END`,
  // INSERT OR REPLACE is a delete and an insert, which the UPDATE trigger
  // above never sees: it could hand a wallet to another account while the
  // first one's trades still named it. After the insert, so the row it
  // replaced is gone and only trades of another owner can be left.
  wallets_owner_matches_trades: `AFTER INSERT ON wallets
    WHEN EXISTS (SELECT 1 FROM trades WHERE wallet_id = NEW.id AND user_id IS NOT NEW.user_id)
    BEGIN SELECT RAISE(ABORT, 'A wallet''s owner cannot change.'); END`,
  // Only a wallet that exists: one that does not is the foreign key's to
  // refuse, in its own words, not "another owner's".
  trades_wallet_same_owner_insert: `BEFORE INSERT ON trades
    WHEN NEW.wallet_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM wallets WHERE id = NEW.wallet_id)
     AND (SELECT user_id FROM wallets WHERE id = NEW.wallet_id) IS NOT NEW.user_id
    BEGIN SELECT RAISE(ABORT, 'A trade can only name a wallet of its own owner.'); END`,
  trades_wallet_same_owner_update: `BEFORE UPDATE OF wallet_id, user_id ON trades
    WHEN NEW.wallet_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM wallets WHERE id = NEW.wallet_id)
     AND (SELECT user_id FROM wallets WHERE id = NEW.wallet_id) IS NOT NEW.user_id
    BEGIN SELECT RAISE(ABORT, 'A trade can only name a wallet of its own owner.'); END`,
};

// Dropped and made again on every start, in the same transaction: CREATE
// TRIGGER IF NOT EXISTS leaves an existing trigger as it was, so a fix to one
// would never reach a ledger that already had the old body.
function createOwnerTriggers() {
  for (const [name, body] of Object.entries(OWNER_TRIGGERS)) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    db.exec(`CREATE TRIGGER ${name} ${body}`);
  }
}

function addMissingColumns(table, columns) {
  const present = new Set(db.pragma(`table_info(${table})`).map((c) => c.name));
  const missing = columns.filter(([name]) => !present.has(name));
  for (const [name, type] of missing) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }
  return missing.length;
}

// Immediate, as the alerts rebuild is: the write lock is taken before the
// shape is read. Deferred, two copies booting together on a file that needed
// columns both read it, and the one left waiting to write held a stale read
// and got SQLITE_BUSY at once - the busy timeout does not cover that - and
// exited.
db.transaction(() => {
  addMissingColumns('trades', FX_COLUMN_TYPES);
  addMissingColumns('trades', GAS_COLUMN_TYPES);
  addMissingColumns('trades', PLATFORM_COLUMNS);
  addMissingColumns('trades', ASSET_COLUMNS);
  addMissingColumns('trades', WALLET_COLUMNS);
  addMissingColumns('trades', SIDE_COLUMNS);
  addMissingColumns('trades', OWNER_COLUMNS);
  addMissingColumns('auth_tokens', AUTH_TOKEN_PENDING_COLUMNS);
  db.exec('CREATE INDEX IF NOT EXISTS idx_trades_user ON trades (user_id)');
  // A name is unique per account now, as an address is. Before 4.0.0 it was
  // unique across the table; that index went with the rebuild above on an old
  // ledger, and is dropped here on one rebuilt by an earlier 4.0 build.
  db.exec('DROP INDEX IF EXISTS idx_wallets_name');
  // Its name is kept by a view, so a release from before 4.0.0 cannot start
  // on this ledger: its CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_name
  // fails on the name. It used to start, serve every account's trades with
  // no sign-in, and send every account's alerts to TELEGRAM_CHAT_ID.
  db.exec('CREATE VIEW IF NOT EXISTS idx_wallets_name AS SELECT 1 AS v4_needs_this_release');
  // The same for the releases from before wallets (2.2.0 and older), which
  // never ask for idx_wallets_name: 2.2.0 started on a 4.0.0 ledger and served
  // its trades with no sign-in. Every release since 0.0.1 creates this index
  // as it starts, so a view of its name stops all of them.
  db.exec('DROP INDEX IF EXISTS idx_trades_borrow_date');
  db.exec('CREATE VIEW IF NOT EXISTS idx_trades_borrow_date AS SELECT 1 AS v4_needs_this_release');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_user_name ON wallets (user_id, name COLLATE NOCASE)');
  // SQLite counts NULLs as distinct in a UNIQUE, so the two keys above hold
  // nothing among wallets nobody owns yet - a ledger from before accounts,
  // until it is claimed. These keep its names and addresses unique as they
  // were, so the claim cannot meet two wallets it is unable to give one owner.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_unowned_name ON wallets (name COLLATE NOCASE) WHERE user_id IS NULL');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_unowned_address ON wallets (network, address) WHERE user_id IS NULL');
  createOwnerTriggers();
  // After the column, which an existing ledger has only from the line above.
  // Deleting a wallet looks its trades up by it, and so does the foreign key.
  db.exec('CREATE INDEX IF NOT EXISTS idx_trades_wallet ON trades (wallet_id)');
  addMissingColumns('alerts', ALERT_MARKET_COLUMNS);
  addMissingColumns('bot_state', BOT_STATE_COLUMNS);
  // The single-row ETH cache `market_price` replaced, unread since. It was kept
  // while an older copy of the app might share this file; dropped in 3.1.3,
  // by the owner's call, so an install older than that must not be run on this
  // database again (NEXT.md). A ledger from before `market_price` still has its
  // ETH price carried across first, so its first boot starts warm; OR IGNORE
  // leaves a row already there alone. Its 1h-30d columns came later, so only
  // the ones it has are read.
  const old = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'eth_price'").get();
  if (old) {
    const has = new Set(db.prepare('PRAGMA table_info(eth_price)').all().map((c) => c.name));
    const changes = ['change_1h', 'change_24h', 'change_7d', 'change_30d'];
    const pick = changes.map((c) => (has.has(c) ? c : 'NULL'));
    db.exec(`
      INSERT OR IGNORE INTO market_price
        (market, price, fetched_at, ${changes.join(', ')})
      SELECT 'ETH', price, fetched_at, ${pick.join(', ')}
        FROM eth_price WHERE id = 1
    `);
    db.exec('DROP TABLE eth_price');
  }
}).immediate();

export const FIELDS = [
  'borrow_date',
  'borrow_amount',
  'borrow_currency',
  'borrow_apr',
  'buy_date',
  'buy_amount',
  'buy_eth',
  'sell_date',
  'sell_amount',
  'sell_eth',
  'repay_date',
  'repay_amount',
  'borrow_gas_usd',
  'buy_gas_usd',
  'sell_gas_usd',
  'repay_gas_usd',
  'buy_lend_gas_usd',
  'sell_unstake_gas_usd',
  'platform',
  'asset',
  'wallet_id',
  'side',
  'notes',
];

/**
 * Exchange rate columns are kept apart from FIELDS on purpose. FIELDS means
 * "things somebody types into a form"; these are resolved by the server from a
 * published rate and are never accepted from a request body, so a client cannot
 * post its own rate and move the dollar figures.
 */
export const FX_COLUMNS = [
  'borrow_fx',
  'borrow_fx_date',
  'buy_fx',
  'buy_fx_date',
  'sell_fx',
  'sell_fx_date',
  'repay_fx',
  'repay_fx_date',
  'fx_source',
];

/** The dollar pegged coins, quoted for SQL. Kept in step with lib/calc.js. */
const PEGGED_SQL = PEGGED_CURRENCIES.map((c) => `'${c}'`).join(', ');

/**
 * Prepared statements are expensive to build and safe to keep, but the PATCH
 * SQL varies with the set of columns being written. Cache by SQL text so each
 * distinct shape is compiled once for the life of the process rather than on
 * every request.
 */
const statementCache = new Map();

export function prepare(sql) {
  let stmt = statementCache.get(sql);
  if (!stmt) {
    stmt = db.prepare(sql);
    statementCache.set(sql, stmt);
  }
  return stmt;
}

/** Rows that still need a rate looked up, newest first. */
export function tradesMissingFx() {
  return prepare(`
    SELECT * FROM trades
    WHERE borrow_currency NOT IN (${PEGGED_SQL})
      AND (
        (borrow_date IS NOT NULL AND borrow_fx IS NULL) OR
        (buy_date    IS NOT NULL AND buy_fx    IS NULL) OR
        (sell_date   IS NOT NULL AND sell_fx   IS NULL) OR
        (repay_date  IS NOT NULL AND repay_fx  IS NULL)
      )
    ORDER BY borrow_date DESC, id DESC
  `).all();
}

/**
 * Rows whose rate came from a day earlier than the day of the transaction, and
 * whose day is recent enough that the real rate could still arrive. The ECB
 * had not published yet when these were entered, so asking again later can
 * replace a stand-in with the real thing.
 *
 * The cutoff is what makes the list finite. A transaction on a day the ECB
 * never publishes on is converted at the business day before it, permanently
 * and correctly. This used to be decided by asking whether the day was a
 * weekday, which is true of Christmas Day and every other ECB holiday, so
 * those rows sat in this list forever, re-fetched on every refresh and counted
 * as still missing each time. Nothing here needs the ECB's holiday calendar:
 * a day whose real rate has not appeared within a few days is a day that has
 * no rate of its own.
 */
const IS_REPLACEABLE = (fx, fxDate, date) =>
  `(${fx} IS NOT NULL AND ${fxDate} IS NOT NULL AND ${fxDate} < ${date} AND ${date} >= @since)`;

export function tradesWithSubstitutedFx(sinceISO) {
  return prepare(`
    SELECT * FROM trades
    WHERE borrow_currency NOT IN (${PEGGED_SQL})
      AND (
        ${IS_REPLACEABLE('borrow_fx', 'borrow_fx_date', 'borrow_date')} OR
        ${IS_REPLACEABLE('buy_fx', 'buy_fx_date', 'buy_date')} OR
        ${IS_REPLACEABLE('sell_fx', 'sell_fx_date', 'sell_date')} OR
        ${IS_REPLACEABLE('repay_fx', 'repay_fx_date', 'repay_date')}
      )
    ORDER BY borrow_date DESC, id DESC
  `).all({ since: sinceISO });
}

let closed = false;

/**
 * Flush the write ahead log back into the main database file and close the
 * handle. Without this, stopping the server leaves committed rows sitting in
 * a -wal sidecar and the connection is never released.
 */
export function closeDb() {
  if (closed) return;
  closed = true;
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    console.error('Could not checkpoint the database:', err.message);
  }
  try {
    db.close();
  } catch (err) {
    console.error('Could not close the database:', err.message);
  }
}

export const dbPath = dbFile;

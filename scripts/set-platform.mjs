#!/usr/bin/env node
/**
 * Fill in the platform on trades recorded before it was asked for.
 *
 *   node scripts/set-platform.mjs                       # dry run: what would change
 *   node scripts/set-platform.mjs --etherfi 25          # still a dry run
 *   node scripts/set-platform.mjs --etherfi 25 --apply  # write it
 *   node scripts/set-platform.mjs --user you@example.com --etherfi 25 --apply
 *
 * A ledger whose trades belong to more than one account needs --user (an
 * email or an account id), and only that account's trades are touched.
 *
 * The trades named with --etherfi (comma separated, or the flag repeated) are
 * set to Ether.fi, whatever they held. Every other trade with no platform is
 * set to Aave. A trade that already has one and is not named is left alone, so
 * running it twice changes nothing the second time.
 *
 * Against ETHROUNDTRIP_DB (or the older MYAAVE_DB), or data/myaave.db. It goes through db.js, so the column is
 * added first if the server has not been restarted on this version yet. Take a
 * backup first (./backupDatabase.sh); it writes in one transaction, and an
 * unknown id writes nothing at all.
 */
import { PLATFORMS, PLATFORM_META } from '../lib/calc.js';
import { normalEmail } from '../lib/input.js';
import { openLedger } from './open-ledger.mjs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node scripts/set-platform.mjs [--user <email or id>] [--etherfi <id>[,<id>...]] [--apply]');
  process.exit(0);
}

const etherfi = new Set();
let apply = false;
let userArg = null;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--apply') apply = true;
  else if (a === '--user' || a.startsWith('--user=')) {
    if (userArg !== null) fail('--user is given twice. Give it once.');
    userArg = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
    if (userArg === undefined || !userArg.trim()) fail('--user needs an email or an account id.');
  }
  else if (a === '--etherfi' || a.startsWith('--etherfi=')) {
    const value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[++i];
    if (value === undefined) fail('--etherfi needs a trade id.');
    const parts = value.split(',').map((s) => s.trim()).filter(Boolean);
    // An empty value is a mistake, not "none on Ether.fi": `--etherfi "$IDS"`
    // with the variable unset set every trade to Aave, the Ether.fi ones too.
    if (parts.length === 0) fail('--etherfi needs a trade id.');
    for (const part of parts) {
      // As the API reads an id (`idParam`): digits, no leading zero, so
      // "25abc" is not trade 25 and "007" is not trade 7.
      if (!/^[1-9]\d*$/.test(part)) fail(`"${part}" is not a trade id.`);
      etherfi.add(Number(part));
    }
  } else fail(`Unknown argument "${a}". Try --help.`);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

// Opened as the account scripts open it (open-ledger.mjs), which keeps what
// this did by hand: the ledger has to exist before db.js is loaded, because
// loading it creates one - run without the service's ETHROUNDTRIP_DB, or with
// a typo in it, this made an empty ledger and answered "Nothing to change." -
// and a ledger this user cannot write (its file, or the folder that holds its
// -wal and -shm) is refused in a sentence before anything is written, never
// with SQLite's stack trace (db.js refused one only by accident, and since
// 3.1.3 not at all: a dry run went ahead and --apply died in its first write).
//
// A dry run on a ledger from before 4.0.0 runs on a copy (`preview`). Opened
// itself, db.js upgraded it to accounts while the dry run said nothing was
// written, and the release still serving it could save no trade or wallet
// after that: each one failed "needs an owner", answered 500.
const { db } = await openLedger('set-platform.mjs', { preview: !apply });

const label = (p) => PLATFORM_META[p]?.label ?? '-';

// Whose trades. Since 4.0.0 a ledger holds several accounts' trades, and run
// over all of them this set every account's unrecorded trades and printed
// every account's in its dry run, and an --etherfi id mistyped by one wrote
// another account's trade. So a ledger whose trades have more than one owner
// needs --user, and with it only that account's trades are read, listed and
// written. Read inside the immediate transaction, so an account adding its
// first trade meanwhile cannot slip in.
const account =
  userArg === null
    ? null
    : /^\d+$/.test(userArg)
      ? db.prepare('SELECT id, email FROM users WHERE id = ?').get(Number(userArg))
      : db.prepare('SELECT id, email FROM users WHERE email = ?').get(normalEmail(userArg));
if (userArg !== null && !account) fail(`No account "${userArg}". scripts/account.mjs list shows them.`);
if (account) console.log(`Account #${account.id} ${account.email} only.`);

function tradesOf(columns) {
  if (account) return db.prepare(`SELECT ${columns} FROM trades WHERE user_id = ? ORDER BY id`).all(account.id);
  const owners = db.prepare('SELECT COUNT(DISTINCT IFNULL(user_id, 0)) AS n FROM trades').get().n;
  if (owners > 1) {
    throw new Error(`This ledger's trades belong to ${owners} accounts. Name one with --user <email or id> (scripts/account.mjs list shows them). Nothing was written.`);
  }
  return db.prepare(`SELECT ${columns} FROM trades ORDER BY id`).all();
}

const run = db.transaction(() => {
  const trades = tradesOf('id, borrow_date, borrow_currency, platform');
  const ids = new Set(trades.map((t) => t.id));
  const missing = [...etherfi].filter((id) => !ids.has(id));
  if (missing.length) {
    throw new Error(`No trade #${missing.join(', #')} ${account ? 'of that account' : 'in this ledger'}. Nothing was written.`);
  }

  const plan = trades.map((t) => ({
    ...t,
    next: etherfi.has(t.id) ? 'etherfi' : t.platform ?? 'aave',
  }));
  const changes = plan.filter((t) => t.next !== t.platform);
  if (!plan.every((t) => PLATFORMS.includes(t.next))) throw new Error('Unexpected platform. Nothing was written.');

  if (apply) {
    // updated_at moves with the row, as any other edit's does: a PATCH from the
    // page that read the row before this ran works its edit out again.
    const stmt = db.prepare('UPDATE trades SET platform = ?, updated_at = ? WHERE id = ?');
    const now = new Date().toISOString();
    for (const t of changes) stmt.run(t.next, now, t.id);
  }
  return { plan, changes };
});

let result;
try {
  // Immediate: the write lock is taken before the rows are read, so a second
  // copy of the app cannot change one in between.
  result = run.immediate();
} catch (err) {
  fail(err.message);
}

const { plan, changes } = result;
const pad = (v, n) => String(v).padEnd(n);
console.log(`${pad('id', 6)}${pad('borrowed', 12)}${pad('coin', 6)}${pad('platform', 10)}`);
for (const t of plan) {
  const now = t.next === t.platform ? label(t.platform) : `${label(t.platform)} -> ${label(t.next)}`;
  console.log(`${pad(`#${t.id}`, 6)}${pad(t.borrow_date, 12)}${pad(t.borrow_currency, 6)}${now}`);
}
console.log('');
if (!changes.length) console.log('Nothing to change.');
else if (apply) console.log(`Set the platform on ${changes.length} trade${changes.length === 1 ? '' : 's'}.`);
else console.log(`Dry run: ${changes.length} trade${changes.length === 1 ? '' : 's'} would change. Add --apply to write.`);

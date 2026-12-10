#!/usr/bin/env node
/**
 * Check every stored transaction hash against its trade.
 *
 *   node scripts/audit-hashes.mjs           # report only; the ledger is opened read-only
 *   node scripts/audit-hashes.mjs --apply   # also forget the *searched* hashes judged wrong
 *   node scripts/audit-hashes.mjs --user you@example.com   # one account's trades only (or its #id)
 *
 * Each hash's transaction is fetched on its trade's wallet's chain - Etherscan's
 * proxy calls for Ethereum and Arbitrum, the chain's node for Optimism and,
 * when BASE_RPC_URL is set, Base, and Solana's node (HELIUS_API_KEY) - and judged by the rules a search goes by
 * (`auditStage` in etherscan.js): it succeeded; it moves the trade's coin into
 * the wallet (loan, sale) or out of it (purchase, repayment) for about the
 * stage's amount; a loan or repayment is no swap within the coin, nor a
 * purchase or sale; a purchase or sale moves about the typed quantity of the
 * asset; it is dated within a day of the stage; and no other trade holds the
 * same hash. Hashes found before those rules were tightened (25 Nov 2026)
 * were never checked again, which is what this is for.
 *
 * WRONG is a hash that cannot be the stage; CHECK one that may be, worth a
 * look on the explorer. `--apply` forgets WRONG hashes that a search found,
 * so the magnifier or Get onchain data can look again; a pasted one is only
 * reported, its reader having vouched for it. A row changed since it was read
 * is left alone.
 *
 * Against ETHROUNDTRIP_DB (or the older MYAAVE_DB), or data/myaave.db, with
 * config.env's ETHERSCAN_API_KEY and node settings. On the VPS, as the user
 * that owns the ledger: sudo -u myaave node scripts/audit-hashes.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { setting } from '../env.js';
import { auditStage, swapsOf, txTransfers } from '../etherscan.js';
import { NETWORK_META, networkOf } from '../lib/address.js';
import { normalEmail } from '../lib/input.js';
import { argsOf, fail } from './open-ledger.mjs';

// The other scripts' parser, so --user= and a flag given twice read as
// they do there.
const args = argsOf(process.argv.slice(2), { apply: 'flag', user: 'value', help: 'flag' });
if (args.help || args._.includes('-h')) {
  console.log('Usage: node scripts/audit-hashes.mjs [--apply] [--user <email or id>]');
  process.exit(0);
}
if (args._.length) fail(`Unknown argument "${args._[0]}". Try --help.`);
const apply = Boolean(args.apply);
const userArg = args.user ?? null;
if (userArg !== null && !userArg.trim()) fail('--user needs an email or an account id.');

const dbFile = setting('DB') || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'myaave.db');
if (!fs.existsSync(dbFile)) {
  console.error(`No database at ${dbFile}. Set ETHROUNDTRIP_DB to the ledger's path.`);
  process.exit(1);
}
// Read-only unless asked to write: no migration, no lock held while the
// chain is asked about each hash.
const db = new Database(dbFile, { readonly: !apply, fileMustExist: true });
db.pragma('busy_timeout = 5000');

const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stage_tx'").get();
if (!hasTable) {
  console.log('No hashes stored yet: this ledger has never had the server of 2.2.1 or later run on it.');
  process.exit(0);
}

// One account's trades, when asked: an id, or an address read as the server
// reads one (normalEmail), so an address typed in another form is found.
let userId = null;
if (userArg !== null) {
  const hasUsers = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
  const u = hasUsers
    ? /^\d+$/.test(userArg)
      ? db.prepare('SELECT id, email FROM users WHERE id = ?').get(Number(userArg))
      : db.prepare('SELECT id, email FROM users WHERE email = ?').get(normalEmail(userArg))
    : null;
  if (!u) {
    console.error(`No account "${userArg}". scripts/account.mjs list shows them.`);
    process.exit(1);
  }
  userId = u.id;
  console.log(`Account #${u.id} ${u.email} only.`);
}

const rows = db
  .prepare(
    `SELECT s.trade_id, s.stage, s.hash, s.source, t.*, w.name AS wallet_name, w.address AS wallet_address,
            w.network AS wallet_network
       FROM stage_tx s
       JOIN trades t ON t.id = s.trade_id
       LEFT JOIN wallets w ON w.id = t.wallet_id
      ${userId === null ? '' : 'WHERE t.user_id = @user'}
      ORDER BY s.trade_id, CASE s.stage WHEN 'borrow' THEN 1 WHEN 'buy' THEN 2 WHEN 'sell' THEN 3 ELSE 4 END`,
  )
  .all(userId === null ? {} : { user: userId });
if (!rows.length) {
  console.log('No hashes stored yet.');
  process.exit(0);
}

const CARD = { borrow: 'Borrowed', buy: 'Bought', sell: 'Sold', repay: 'Repaid' };
const short = (h) => `${h.slice(0, 10)}…${h.slice(-6)}`;
// Per account: since 4.0.0 two accounts may hold one hash (the same wallet
// address in both), and neither's trades are weighed against the other's.
// Grouped by hash alone, --apply forgot one account's hash for the sake of
// another's trade, and named that trade in its notes.
const holderKey = (r) => `${r.user_id ?? 'none'}:${r.hash}`;
const holders = new Map();
for (const r of rows) {
  if (!holders.has(holderKey(r))) holders.set(holderKey(r), []);
  holders.get(holderKey(r)).push({ trade_id: r.trade_id, stage: r.stage });
}

// Each wallet's recorded purchases and sales, which no loan or repayment is.
const swapsBy = new Map();
const swapsOn = (walletId) => {
  if (!swapsBy.has(walletId)) swapsBy.set(walletId, swapsOf(db.prepare('SELECT * FROM trades WHERE wallet_id = ?').all(walletId)));
  return swapsBy.get(walletId);
};

// First each hash on its own trade, then across the stages that share one.
const judged = [];
for (const r of rows) {
  let verdict;
  let notes;
  if (r.wallet_id == null || !r.wallet_address) {
    verdict = 'unchecked';
    notes = ['the trade names no wallet, so no chain to look on'];
  } else {
    const wallet = { name: r.wallet_name, address: r.wallet_address, network: r.wallet_network };
    const tx = await txTransfers(networkOf(wallet), r.hash, wallet.address);
    if (tx === null) {
      verdict = 'wrong';
      notes = [`no such transaction on ${NETWORK_META[networkOf(wallet)].label}`];
    } else if (tx.missing) {
      // A node's "none" is not Etherscan's: one keeping no history that far
      // back, or behind, answers it for a real transaction, which WRONG had
      // --apply forget.
      verdict = 'check';
      notes = [`the ${NETWORK_META[networkOf(wallet)].label} node knows no such transaction: it may keep no history that far back; look it up on the explorer`];
    } else if (tx.reason) {
      verdict = 'unchecked';
      notes = [tx.reason];
    } else {
      ({ verdict, notes } = auditStage(r, r.stage, wallet, tx, swapsOn(r.wallet_id)));
    }
  }
  judged.push({ r, verdict, notes });
}

// A transaction is one stage of one trade. Where trades share a hash, the one
// it fits keeps it - a clean fit (OK) over a doubtful one (CHECK), as a
// purchase moving the asset fits a purchase better than a repayment - and the
// rest are wrong; where it fits more than one equally, all are to check.
// Marked wrong on every holder, --apply forgot the hash from the trade it fits
// as well as from the one it does not. Two stages of one trade are weighed
// the same way once a search stored either - a search never stores a hash
// its trade holds at another stage, and a purchase stored again as its own
// repayment was left in place - but two a reader pasted stand: a paste may
// name one transaction for two stages.
for (const [key, list] of holders) {
  if (list.length < 2) continue;
  const sharers = judged.filter((j) => holderKey(j.r) === key);
  if (new Set(list.map((h) => h.trade_id)).size < 2 && sharers.every((j) => j.r.source === 'manual')) continue;
  const best = ['ok', 'check'].map((v) => sharers.filter((j) => j.verdict === v)).find((g) => g.length) ?? [];
  const where = (j) =>
    sharers
      .filter((o) => o !== j)
      .map((o) => `the ${CARD[o.r.stage].toLowerCase()} stage of ${o.r.trade_id === j.r.trade_id ? 'this trade' : `trade #${o.r.trade_id}`}`)
      .join(', ');
  for (const j of sharers) {
    if (j.verdict === 'unchecked') continue;
    if (best.length === 1 && j === best[0]) {
      j.notes.push(`also stored as ${where(j)}, which it does not fit as well`);
    } else if (best.includes(j)) {
      j.verdict = 'check';
      j.notes.push(`also stored as ${where(j)}, which it fits as well: check which it is`);
    } else {
      j.verdict = 'wrong';
      j.notes.push(`also stored as ${where(j)}, which it fits better`);
    }
  }
}

const tally = { ok: 0, check: 0, wrong: 0, unchecked: 0 };
const toForget = [];
console.log(`${rows.length} stored hash${rows.length === 1 ? '' : 'es'}, ${dbFile}\n`);
for (const { r, verdict, notes } of judged) {
  const head = `#${r.trade_id} ${CARD[r.stage].padEnd(8)} ${(r.source === 'manual' ? 'pasted' : 'found').padEnd(6)} ${short(r.hash)}`;
  tally[verdict] += 1;
  const mark = { ok: 'OK   ', check: 'CHECK', wrong: 'WRONG', unchecked: '?    ' }[verdict];
  console.log(`${mark} ${head}${notes.length ? `\n        ${notes.join('\n        ')}` : ''}`);
  if (verdict === 'wrong' && r.source === 'search') toForget.push(r);
}

console.log(
  `\n${tally.ok} ok, ${tally.check} to check, ${tally.wrong} wrong` +
    `${tally.unchecked ? `, ${tally.unchecked} not checked` : ''}.`,
);
if (!toForget.length) process.exit(0);
if (!apply) {
  console.log(
    `${toForget.length} wrong hash${toForget.length === 1 ? ' was' : 'es were'} found by a search: ` +
      'run again with --apply to forget them, so they can be searched for again.',
  );
  process.exit(0);
}
// Only the row as it was read, and only a searched one: a hash replaced or
// pasted meanwhile is not this one.
const forget = db.prepare("DELETE FROM stage_tx WHERE trade_id = ? AND stage = ? AND hash = ? AND source = 'search'");
const gone = db.transaction(() => toForget.reduce((n, r) => n + forget.run(r.trade_id, r.stage, r.hash).changes, 0)).immediate();
console.log(`Forgot ${gone} wrong searched hash${gone === 1 ? '' : 'es'}. Pasted ones are only reported.`);

/**
 * Opens the ledger for a script that writes to it, as set-side.mjs does:
 * ETHROUNDTRIP_DB (or the older MYAAVE_DB), else data/myaave.db. Refuses a
 * file that does not exist - loading db.js creates one, and a typo in the
 * path made an empty ledger and an answer of "nothing to change" - and one
 * this user cannot write, before anything is written. Goes through db.js, so
 * the schema is brought up to date first, as the server would.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import { setting } from '../env.js';

export function fail(message) {
  console.error(message);
  process.exit(1);
}

/**
 * True for a ledger the v4 server has not opened yet: no accounts table, or
 * wallets without owners. Opening it through db.js upgrades it, and the
 * version before 4.0.0 can no longer save a trade or a wallet after that.
 */
function beforeAccounts(file) {
  let probe;
  try {
    probe = new Database(file, { readonly: true, fileMustExist: true });
    const users = probe.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'users'").get();
    const owned = probe.pragma('table_info(wallets)').some((c) => c.name === 'user_id');
    return !users || !owned;
  } catch (err) {
    refuseOpen(err, file);
  } finally {
    probe?.close();
  }
}

function refuseOpen(err, file) {
  if (err?.code === 'SQLITE_NOTADB') fail(`${file} is not a ledger (not an SQLite database). Check ETHROUNDTRIP_DB.`);
  if (err?.code === 'SQLITE_BUSY' || err?.code === 'SQLITE_LOCKED') {
    fail(`The ledger is busy: another program held it too long. Try again, or stop the service first. Nothing was written.`);
  }
}

/**
 * `preview`: the caller writes nothing (a dry run, a list). A ledger from
 * before 4.0.0 is then copied and the copy opened, so the upgrade db.js does
 * on opening is not done to the real one either: a dry run that upgraded it
 * broke the old version still serving it, while saying nothing was written.
 */
export async function openLedger(script, { preview = false } = {}) {
  const dbFile = setting('DB') || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'myaave.db');
  if (!fs.existsSync(dbFile)) fail(`No database at ${dbFile}. Set ETHROUNDTRIP_DB to the ledger's path.`);
  const unwritable = () =>
    fail(
      `Cannot write ${dbFile} as this user. Run it as the user the service runs as, ` +
        `for example: sudo -u <that user> node scripts/${script}. Nothing was written.`,
    );
  try {
    fs.accessSync(dbFile, fs.constants.R_OK | fs.constants.W_OK);
    fs.accessSync(path.dirname(dbFile), fs.constants.W_OK);
  } catch {
    unwritable();
  }
  let copied = null;
  if (preview && beforeAccounts(dbFile)) {
    copied = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ethroundtrip-preview-')), 'ledger.db');
    const src = new Database(dbFile, { readonly: true });
    await src.backup(copied);
    src.close();
    process.env.ETHROUNDTRIP_DB = copied;
    process.on('exit', () => fs.rmSync(path.dirname(copied), { recursive: true, force: true }));
    console.log('This ledger is from before 4.0.0, so this ran on a copy of it, brought up to date there; the ledger itself was not opened for writing.\n');
  }
  try {
    const mod = await import('../db.js');
    return { ...mod, dbFile, copied };
  } catch (err) {
    if (err?.code === 'SQLITE_READONLY' || err?.code === 'SQLITE_CANTOPEN') unwritable();
    refuseOpen(err, dbFile);
    throw err;
  }
}

/**
 * `--name value` or `--name=value` from argv. `known` maps each name to
 * 'value' or 'flag'; a flag never takes the next word as its value.
 */
export function argsOf(argv, known) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      out._.push(a);
      continue;
    }
    const [key, inline] = a.slice(2).split(/=(.*)/s);
    if (!Object.hasOwn(known, key)) fail(`Unknown argument "${a}". Try --help.`);
    // Given twice, the last one silently won: --email a --email b acted on b.
    if (Object.hasOwn(out, key)) fail(`--${key} is given twice. Give it once.`);
    if (known[key] === 'flag') {
      if (inline !== undefined) fail(`--${key} takes no value.`);
      out[key] = true;
    } else if (inline !== undefined) out[key] = inline;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) out[key] = argv[++i];
    else fail(`--${key} needs a value.`);
  }
  return out;
}

/**
 * Opens the ledger for a script that writes to it, as set-side.mjs does:
 * ETHROUNDTRIP_DB (or the older MYAAVE_DB), else data/myaave.db. Refuses a
 * file that does not exist - loading db.js creates one, and a typo in the
 * path made an empty ledger and an answer of "nothing to change" - and one
 * this user cannot write, before anything is written. Goes through db.js, so
 * the schema is brought up to date first, as the server would.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setting } from '../env.js';

export function fail(message) {
  console.error(message);
  process.exit(1);
}

export async function openLedger(script) {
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
  try {
    const mod = await import('../db.js');
    return { ...mod, dbFile };
  } catch (err) {
    if (err?.code === 'SQLITE_READONLY' || err?.code === 'SQLITE_CANTOPEN') unwritable();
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
    if (known[key] === 'flag') {
      if (inline !== undefined) fail(`--${key} takes no value.`);
      out[key] = true;
    } else if (inline !== undefined) out[key] = inline;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) out[key] = argv[++i];
    else fail(`--${key} needs a value.`);
  }
  return out;
}

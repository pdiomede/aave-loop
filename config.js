/**
 * Settings that live in a file rather than in the shell.
 *
 * The ledger has always read its knobs straight off `process.env`, which is
 * right for a port or a database path: they change per run and belong to
 * whoever starts the process. A Telegram bot token is not that. It is a
 * long lived secret that has to survive a reboot, so it goes in `config.env`
 * next to this file and is read once at startup.
 *
 * `process.env` still wins. Every other setting in this project can be
 * overridden by exporting it before `npm start`, and this must not be the one
 * exception, or testing a second group means editing the file each time.
 *
 * Nothing here can stop the app: a missing file, an unreadable one or a
 * half filled one all resolve to "not configured". The ledger is a ledger
 * first and an alarm clock second.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setting } from './env.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const FILE = setting('CONFIG') || path.join(root, 'config.env');

/**
 * KEY=value, one per line. `#` comments, blank lines and a leading `export `
 * are tolerated because people paste these in from a shell. The split is on
 * the first `=` only, so a value containing one survives, and a single
 * matching pair of surrounding quotes is stripped.
 *
 * Deliberately not a dotenv: no interpolation, no escapes, no multi-line. A
 * bot token has none of those in it, and every feature here is a way to read a
 * secret wrong.
 */
function parse(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).replace(/^export\s+/, '').trim();
    if (!key) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (value.length > 1 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/**
 * The file, or why not.
 *
 * `problem` is the difference between a file nobody has written yet and one
 * that is sitting right there unreadable, and it exists because those two were
 * reported with the same sentence. An install whose config.env was owned by
 * the wrong user - the checkout belongs to one account and the service runs as
 * another, which is an ordinary arrangement - was told "No config.env yet" six
 * restarts running, while the real cause sat on a line of its own that nobody
 * had reason to grep for.
 */
function readFile() {
  try {
    return { values: parse(fs.readFileSync(FILE, 'utf8')), problem: null };
  } catch (err) {
    if (err.code === 'ENOENT') return { values: null, problem: null };

    const name = path.basename(FILE);
    console.error(`Could not read ${name}: ${err.message}`);
    return {
      values: null,
      problem:
        err.code === 'EACCES'
          ? `${name} exists but this process cannot read it. Check that it is owned by the ` +
            'user the app runs as.'
          : // The code, not `err.message`: that holds the absolute path, and
            // this text is served to the page by /api/alerts and the test
            // send. The log line above keeps the whole message.
            `${name} could not be read (${err.code ?? 'unknown error'}).`,
    };
  }
}

// Read once. The file cannot change without a restart, and re-reading it per
// poll would be a syscall a minute for a file nobody is editing.
const { values: fileValues, problem: fileProblem } = readFile();
const fileFound = fileValues !== null;
const values = fileValues || {};

const clean = (v) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);

/**
 * Shell first, file second, so an export can always override for one run.
 *
 * Each source is cleaned before the fallback, not after. `process.env[key] ??`
 * only falls through on undefined, so a variable exported empty - which is
 * what `TELEGRAM_CHAT_ID=` in a wrapper script leaves behind - counted as a
 * value, hid the one in the file, and reported the alerts as unconfigured
 * while the file sat there correctly filled in.
 */
const get = (key) => clean(process.env[key]) ?? clean(values[key]);

/**
 * Warn, once, on a file anyone on the machine can read. Not an error: a
 * single user laptop is the normal deployment and the mode is often 644 by
 * nothing more than the umask that created it.
 */
function checkPermissions() {
  if (!fileFound) return;
  try {
    const mode = fs.statSync(FILE).mode & 0o077;
    if (mode !== 0) {
      console.warn(`${path.basename(FILE)} is readable by other users. chmod 600 it.`);
    }
  } catch {
    /* the mode is a courtesy, not a requirement */
  }
}

// Every sentence this appears in already says Telegram, so this must not say
// it again: "send this to your Telegram chat on Telegram" is what it read
// before.
const FALLBACK_NAME = 'your chat';

/**
 * What the alert subsystem needs, and a sentence explaining what is missing
 * when it cannot work. The sentence is shown in the alert window, so it is
 * written for someone who has not read this file.
 *
 * The token and the chat ids are in here because the sender needs them. They
 * never leave the process: the API deliberately serves only `configured` and
 * `chatName`.
 *
 * `ownerId` is optional and changes nothing when it is absent. Set to your own
 * user id it lets the bot answer you in a private chat as well as in the chat
 * alerts go to, which is the only way to reach Telegram's Menu button: that is
 * drawn in private chats and nowhere else, so in a group there is nothing to
 * turn on. Only worth setting when `chatId` is a group; if it is already you,
 * this is the same number. Alerts go to `chatId` either way.
 */
export function telegramConfig() {
  const token = get('TELEGRAM_BOT_TOKEN');
  const chatId = get('TELEGRAM_CHAT_ID');
  const ownerId = get('TELEGRAM_OWNER_ID');
  // Where alerts go does not have to be a group. A user id sends them to that
  // person's private chat with the bot, which is the whole setup for someone
  // who is the only reader, so the name of the setting does not say group.
  const chatName = get('TELEGRAM_CHAT_NAME') || FALLBACK_NAME;

  // The file by the name it has: `ETHROUNDTRIP_CONFIG` can call it anything, and
  // "missing from config.env" sent the reader to a file the app never read.
  const name = path.basename(FILE);
  let reason = null;
  // Since 4.0.0 the token is all the bot needs: where a message goes is each
  // account's linked chat (tglinks.js). TELEGRAM_CHAT_ID and TELEGRAM_OWNER_ID
  // are still read, by scripts/claim-legacy.mjs, which links them to the
  // ledger's first account; the server itself no longer sends to them.
  if (fileProblem && !token) {
    // Said before anything else: a file that cannot be opened is not a file
    // that is missing, and the advice for the two is not the same. Whenever
    // something is missing, not only when everything is: with the token
    // exported in the shell and the file unreadable, this said the chat id was
    // missing from a file that in fact held it.
    reason = fileProblem;
  } else if (!token) {
    reason = fileFound
      ? `${name} has no Telegram bot token yet, so the ledger cannot send an alert.`
      : `No ${name} yet, so the ledger cannot send an alert.`;
  }

  // `chatNameSet`: whether TELEGRAM_CHAT_NAME is set at all, apart from the
  // fallback; `file`: the file's state, so a script can tell a config.env that
  // names no chat from one it could not read or did not find.
  return {
    configured: Boolean(token),
    token,
    chatId,
    ownerId,
    chatName,
    chatNameSet: Boolean(get('TELEGRAM_CHAT_NAME')),
    reason,
    file: { path: FILE, found: fileFound, problem: fileProblem },
  };
}

/** One line at startup. Said once, so it is read rather than scrolled past. */
export function reportConfig() {
  checkPermissions();
  const { configured, reason, chatId, ownerId } = telegramConfig();
  if (configured) console.log('Price alerts go to the chat each account links in Settings > Telegram.');
  else console.log(`Price alerts are not configured: ${reason}`);
  if (chatId || ownerId) {
    console.log(
      'TELEGRAM_CHAT_ID / TELEGRAM_OWNER_ID are no longer where alerts go; scripts/claim-legacy.mjs links them to the first account.',
    );
  }
}

export const configPath = FILE;

/**
 * The Etherscan API key, for finding a trade's transactions (etherscan.js),
 * or why there is none: a sentence for the card that asked. Read like the
 * Telegram token - the shell first, then the file - and, like it, never sent
 * to the browser.
 */
export function etherscanKey() {
  const key = get('ETHERSCAN_API_KEY');
  if (key) return { key, reason: null };
  const name = path.basename(FILE);
  return { key: null, reason: fileProblem || `No ETHERSCAN_API_KEY in ${name}, so Etherscan cannot be searched.` };
}

// The node a chain is searched on when Etherscan's free plan refuses it
// (chainnode.js). Optimism's own public node answers old blocks with no key;
// no keyless one does for Base, so Base has none until BASE_RPC_URL names one.
// A URL can carry a token, so it lives here with the other secrets.
const NODE_SETTINGS = { optimism: 'OPTIMISM_RPC_URL', base: 'BASE_RPC_URL' };
const NODE_DEFAULTS = { optimism: 'https://mainnet.optimism.io' };

export function nodeUrl(network) {
  const name = NODE_SETTINGS[network];
  if (!name) return null;
  return get(name) || NODE_DEFAULTS[network] || null;
}

/**
 * The Solana node a Solana wallet's transactions are read from (solana.js),
 * and the secret to take out of anything said about it: `{ url, secret,
 * reason }`. SOLANA_RPC_URL names any node; otherwise Helius's, with
 * HELIUS_API_KEY - Solscan's own API is paid and the public node refuses most
 * history lookups, so with neither there is no search, and `reason` says why.
 * `ETHROUNDTRIP_SOLANA_URL` points it at a mock for the checks.
 */
export function solanaNode() {
  const own = get('SOLANA_RPC_URL');
  const key = get('HELIUS_API_KEY');
  const base = setting('SOLANA_URL');
  if (own) return { url: own, secret: own, reason: null };
  if (key) {
    const url = new URL(base || 'https://mainnet.helius-rpc.com/');
    url.searchParams.set('api-key', key);
    return { url: url.toString(), secret: key, reason: null };
  }
  const name = path.basename(FILE);
  return { url: null, secret: null, reason: fileProblem || `No HELIUS_API_KEY in ${name}, so Solana cannot be searched.` };
}

/**
 * Accounts, since 4.0.0: sign-up, the email the app sends, and passkeys.
 * Read like everything else in this file - the shell first, then the file -
 * and, like the Telegram token, the Gmail password never leaves the process.
 *
 * `REGISTRATION_ENABLED` is off unless it says true (1, yes, on): a ledger
 * that holds one person's trades does not open sign-up to the internet by
 * leaving a line out. `APP_BASE_URL` is where the links in an email point and
 * what decides whether the session cookie is Secure; without it the app
 * assumes it is being run on this machine, at http://localhost and its port.
 * `WEBAUTHN_RP_ID` defaults to that URL's host, and `WEBAUTHN_ORIGIN` (a comma
 * list) to its origin: a passkey is bound to the site it was made on, so
 * these must name the address the reader actually types.
 */
const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? ''));

export function accountConfig(port) {
  const local = `http://localhost:${port}`;
  let base = get('APP_BASE_URL') || local;
  let url;
  try {
    url = new URL(base);
  } catch {
    console.warn(`APP_BASE_URL is not a URL (${base}); using ${local}.`);
    base = local;
    url = new URL(local);
  }
  base = url.origin;
  const origins = (get('WEBAUTHN_ORIGIN') || base)
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  // Run on this machine, the page is also reached at localhost on the port the
  // launcher found, which a passkey made there is bound to.
  if (url.hostname === 'localhost' && !origins.includes(local)) origins.push(local);
  const gmailUser = get('GMAIL_USER');
  const gmailPassword = get('GMAIL_APP_PASSWORD');
  return {
    registrationEnabled: truthy(get('REGISTRATION_ENABLED')),
    baseUrl: base,
    secureCookies: url.protocol === 'https:',
    mail: {
      configured: Boolean(gmailUser && gmailPassword),
      user: gmailUser,
      password: gmailPassword,
      fromName: get('EMAIL_FROM_NAME') || 'ETH Roundtrip',
    },
    webauthn: {
      rpId: get('WEBAUTHN_RP_ID') || url.hostname,
      rpName: get('WEBAUTHN_RP_NAME') || 'ETH Roundtrip',
      origins,
    },
  };
}

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { db, prepare, closeDb, FIELDS, FX_COLUMNS } from './db.js';
import {
  derive,
  summaryReport,
  parseDate,
  parseAmount,
  goalInRange,
  goalNearPrice,
  goalFarText,
  GOAL_KINDS,
  gainTargetError,
  gainTargetText,
  unitPriceInRange,
  swapPriceText,
  assetSwitchError,
  FIGURE_MAX,
  qtyAsPrinted,
  SELL_OVER_BUY,
  rebuyRange,
  stages,
  reachedStages,
  tracksGas,
  gasKey,
  todayISO,
  intervalMs,
  cents,
  asPrinted,
  CURRENCIES,
  isUsdPegged,
  PLATFORMS,
  PLATFORM_META,
  SIDES,
  SIDE_META,
  sideSwitchError,
  isShort,
  ASSETS,
  ASSET_META,
  MARKETS,
  assetMeta,
  assetOf,
  marketOf,
  FX_STAGES,
  STATUS,
} from './lib/calc.js';
import {
  fillFxColumns,
  staleFxColumns,
  backfillRates,
  resolveRate,
  fxStatus,
  startFxRefresher,
  stopFxRefresher,
} from './fx.js';
import { telegramConfig, reportConfig, configPath } from './config.js';
import { alertChatOf, linksOf, newLinkCode, linkQr, unlink, chooseAlertChat, openCodeExpiry, sendFollowing } from './tglinks.js';
import { botUsername } from './bot.js';
import { marketPrices, marketPrice, cachedMarketPrice, cachedMarketPrices, priceStatus, closingPrices } from './prices.js';
import {
  armedAlerts,
  alertLog,
  saveAlert,
  deleteAlert,
  deleteAllAlerts,
  previewMessage,
  goalForTarget,
  gainKnown,
  rateToday,
  goalDirection,
  startAlertPoller,
  stopAlertPoller,
  alertSweepDone,
  writeOwedResults,
  closeUnwatched,
  closeForAssetChange,
  freshPrice,
  priceFreshMs,
} from './alerts.js';
import { startBotPoller, stopBotPoller, botTickDone } from './bot.js';
import { setting, oldSettingsNote } from './env.js';
import { initAuth, authRouter, requireUser, needRecentAuth, sessionOf, startAuthSweeper, stopAuthSweeper, limit } from './auth.js';
import { passkeyRouter } from './passkeys.js';
import { labelOf } from './lib/input.js';
import { fmtDate, n2, qty } from './format.js';
import { NETWORKS, NETWORK_META, networkOf, parseAddress, parseTxHash, walletName, walletNameError } from './lib/address.js';
import {
  anchorsOf,
  TX_STAGES,
  FIGURE_KEYS,
  auditStage,
  findStageTx,
  matchesChain,
  readTx,
  stageFigures,
  stageRecorded,
  swapsOf,
  txBasis,
} from './etherscan.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const PORT = Number(process.env.PORT) || 3000;

const app = express();

// Says nothing about the stack to anyone who asks.
app.disable('x-powered-by');

// nginx sits in front in production and says who connected in
// X-Forwarded-For; only a proxy on this machine is believed, so a request
// from anywhere else cannot name its own IP and dodge the sign-in limits.
app.set('trust proxy', 'loopback');

// Accounts (auth.js): the settings are read once, against the port this
// process listens on, which is what a link in an email falls back to.
const accounts = initAuth(PORT);

/**
 * How this page may be embedded, and what a browser may assume about it.
 *
 * The ledger used to be reachable only from the machine running it, where
 * framing was moot. Behind a proxy it is not: without this an attacker's page
 * can frame the app against a logged in session and land a click on Delete
 * trade. `frame-ancestors` is the modern form and X-Frame-Options the one
 * older browsers read, so both are sent.
 *
 * It stops at framing on purpose. This header goes on everything served here,
 * and the landing page and the 404 page run inline scripts, so a script-src
 * policy would block them whenever the app runs without nginx; in production
 * nginx sets their policy, pinning those scripts by hash. The ledger page has
 * no inline script (its theme runs from public/theme.js).
 */
app.use((_req, res, next) => {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// The ledger has no authentication; the loopback bind is the whole of its
// protection. A request has to be addressed to loopback as well, or a page on
// the internet can point its own hostname at 127.0.0.1 and reach this API as a
// same origin, reading and deleting the entire ledger.
//
// Running behind a reverse proxy is a legitimate deployment, and there the Host
// is the public name rather than loopback, so the proxy's hostname has to be
// named. Naming it explicitly is what keeps the protection above intact: a page
// on the internet that points its own hostname at 127.0.0.1 still fails this
// check, because its name is not on the list. Left unset, this is exactly the
// loopback-only ledger it has always been.
const EXTRA_HOSTS = (setting('ALLOWED_HOSTS') || '')
  .split(',')
  .map((h) => h.trim().toLowerCase())
  .filter(Boolean);

const ALLOWED_HOSTS = new Set([
  ...['localhost', '127.0.0.1', '[::1]'].flatMap((h) => [h, `${h}:${PORT}`]),
  ...EXTRA_HOSTS,
]);

app.use((req, res, next) => {
  if (!ALLOWED_HOSTS.has(String(req.headers.host || '').toLowerCase())) {
    return res
      .status(403)
      .type('text/plain')
      .send(
        'This ledger only answers on localhost. Behind a proxy, name the host in ' +
          'ETHROUNDTRIP_ALLOWED_HOSTS.',
      );
  }
  next();
});

// Cross-site requests. A browser sends the session cookie with any request
// to the origin - including a form another site posts at it - so a hidden
// form on any page could press Send test message or Delete trade on your
// behalf. (Before 4.0.0 the same was true of basic auth's credentials.)
// Every write here is therefore required to come as JSON: an HTML form cannot
// send that content type, and a script on another site cannot either without
// a CORS preflight, which this server never answers. The app's own `api()`
// sends it on every call.
//
// Read from the header rather than through `req.is`, which answers null for a
// request with no body - and the app's own DELETEs have none.
//
// Since accounts, a write must also come from a page of this site, when the
// browser says where it came from: `Sec-Fetch-Site` of another site, or an
// `Origin` whose host is not one this server answers to, is refused. The
// cookie's SameSite=Lax already keeps it off cross-site writes; this is the
// second lock on the same door, for a browser that ignores the first.
const READS = new Set(['GET', 'HEAD', 'OPTIONS']);
app.use('/api', (req, res, next) => {
  const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (READS.has(req.method)) return next();
  if (type !== 'application/json') {
    return res.status(415).json({ error: 'Send this request as JSON, with Content-Type: application/json.' });
  }
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') {
    return res.status(403).json({ error: 'This request did not come from this site.' });
  }
  const origin = req.headers.origin;
  if (origin) {
    let host = null;
    try {
      host = new URL(origin).host.toLowerCase();
    } catch {
      /* "null" or garbage: refused below */
    }
    if (!host || !ALLOWED_HOSTS.has(host)) {
      return res.status(403).json({ error: 'This request did not come from this site.' });
    }
  }
  next();
});

app.use(express.json());

// Everything here is a small local file, so correctness beats caching. Without
// this the browser can keep serving a stale stylesheet or script from memory
// after an edit, leaving the page looking unchanged.
const staticOptions = {
  etag: true,
  maxAge: 0,
  setHeaders(res) {
    res.setHeader('Cache-Control', 'no-cache');
  },
};

/**
 * The ledger's page, to a reader signed in; anyone else is sent to sign in.
 * The page itself holds no figures - they come from /api, which the gate below
 * guards - but a stranger has no reason to load an empty ledger that then
 * bounces them. A redirect keeps the URL's fragment, so /app#stats comes back
 * to Stats after signing in.
 */
function ledgerPage(req, res, next) {
  if (!sessionOf(req, res)) return res.redirect(302, '/login');
  res.sendFile(path.join(root, 'public', 'index.html'), (err) => {
    if (err) next(err);
  });
}

// Before the static mount, which would otherwise hand out index.html at / to
// anyone.
app.get('/', ledgerPage);
// Every spelling of the page's file, not only Express's: the static mount
// below decodes and normalises a path itself, so /%69ndex.html and
// /./index.html were served to anyone while /index.html redirected.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let p;
  try {
    p = path.posix.normalize(decodeURIComponent(req.path)).toLowerCase();
  } catch {
    return next();
  }
  return p === '/index.html' ? ledgerPage(req, res, next) : next();
});

app.get('/login', (req, res, next) => {
  res.sendFile(path.join(root, 'public', 'login.html'), (err) => {
    if (err) next(err);
  });
});

// The Online Docs (public/docs): open to anyone, so they can be read before an
// account is made. Here, before the static mount, which would answer /docs
// with a redirect to /docs/ that then found no index.
app.get('/docs', (_req, res, next) => {
  res.sendFile(path.join(root, 'public', 'docs', 'index.html'), (err) => {
    if (err) next(err);
  });
});

app.use(express.static(path.join(root, 'public'), { ...staticOptions, index: false }));
app.use('/lib', express.static(path.join(root, 'lib'), staticOptions));
// In production nginx serves landing/ itself and requests never arrive here.
// This is for running without a proxy, where the 404 page below would otherwise
// be handed to a browser that cannot fetch the stylesheet it asks for.
app.use('/landing', express.static(path.join(root, 'landing'), staticOptions));

// The landing page's three calls to action point at /app, and so does the
// recovery link on the 404 page. In production nginx maps that to the ledger
// and this never runs; served from here, as the mount above exists to allow,
// every one of them answered with the 404 page - including the one on the 404
// page itself. Same file the static mount serves at /, so there is one ledger
// at two paths rather than a redirect that argues with the link.
app.get('/app', ledgerPage);

// API responses carried an ETag but no Cache-Control, which let the browser
// heuristically cache them and show a stale ledger after a change. These are
// live figures, so they must never be reused from cache.
app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// Sign-up, sign-in and the reader's own account (auth.js), then the gate:
// every other /api route answers only a signed-in reader, and reads whose
// trades it may touch from `req.user`, never from the request. /api/version
// stays open - it is printed on the landing page anyway - so an uptime
// monitor needs no account.
app.use('/api', authRouter);
app.use('/api', passkeyRouter);
// Compared as Express routes it - any case, a trailing slash or not - or
// /api/version/ was refused while the route itself would have answered it.
const OPEN_API = (p) => p.toLowerCase().replace(/\/+$/, '') === '/version';
app.use('/api', (req, res, next) => (OPEN_API(req.path) ? next() : requireUser(req, res, next)));

/* ---------------------------------------------------------------- helpers */

class BadRequest extends Error {
  constructor(message, field) {
    super(message);
    this.field = field;
  }
}

/**
 * A save refused because a field it writes was changed by someone else since
 * the form was opened. Carries the row as it is now, so the page can show it.
 */
class Conflict extends Error {
  // `view` is how the row is sent back: a trade with its derived figures, a
  // wallet as it is stored.
  constructor(message, field, current, view = (row) => withDerived(row)) {
    super(message);
    this.field = field;
    this.current = current;
    this.view = view;
  }
}

/**
 * The fields of `patch` that someone else has changed since the form was
 * opened, read against `base`: what the page says those fields held then.
 *
 * Last write won. A Sold card left open on the Mac while the same sale was
 * corrected on the phone saved over the correction, with nothing said. The
 * trade's own `updated_at` cannot be the test: the server writes rows itself -
 * the hourly rate refresher fills a rate in - and a save would then be refused
 * for a change nobody made. So it is field by field, and only the fields this
 * save writes: an edit to another stage, or a rate filled in, is no conflict.
 * A caller that sends no `base` - an older page, a script - is not checked.
 */
function changedSince(base, patch, current) {
  if (!base || typeof base !== 'object' || Array.isArray(base)) return null;
  const same = (a, b) => (a ?? null) === (b ?? null);
  return Object.keys(patch).find((k) => Object.prototype.hasOwnProperty.call(base, k) && !same(current[k], base[k])) ?? null;
}

function conflictMessage(key, current) {
  const v = current[key];
  const now = key === 'wallet_id' ? walletNow(v) : v == null || v === '' ? 'blank' : conflictValue(key, v, current);
  return (
    `${labelOf(key, current)} was changed elsewhere after this form was opened: it is now ${now}. ` +
    'Your figures are still here; save again to replace it.'
  );
}

/**
 * A field's value as its card prints it. Raw, the message read "it is now
 * 33,500" under a card showing 33,500.00 USDC, and "cbbtc", "etherfi",
 * "2026-12-06" where the page says cbBTC, Ether.fi and 6 Dec 2026.
 */
function conflictValue(key, v, t) {
  if (key.endsWith('_date')) return fmtDate(v);
  if (key.endsWith('_gas_usd')) return `$${n2(v)}`;
  if (key === 'asset') return ASSET_META[v]?.ticker ?? String(v);
  if (key === 'platform') return PLATFORM_META[v]?.label ?? String(v);
  if (key === 'side') return SIDE_META[v]?.label ?? String(v);
  if (key === 'borrow_apr') return `${n2(v)}%`;
  if (typeof v !== 'number') return String(v);
  // A quantity of the asset: a swap's, and a short's loan and repayment.
  if (key === 'buy_eth' || key === 'sell_eth' || (isShort(t) && (key === 'borrow_amount' || key === 'repay_amount'))) {
    return qty(v, t);
  }
  return `${n2(v)} ${t.borrow_currency}`;
}

// A wallet is named in a conflict, never by its id: "it is now 3" says nothing.
function walletNow(id) {
  if (id == null) return 'no wallet';
  const w = prepare('SELECT name FROM wallets WHERE id = ?').get(id);
  return w ? `"${w.name}"` : `wallet #${id}`;
}

/**
 * The wallet a request links a trade to: null to unlink, or the id of a saved
 * wallet. Only a whole number, sent as one or as its digits - "1.5", "3abc"
 * and true were not ids, and SQLite would have stored the text and refused it
 * only as a foreign key, unreadably.
 */
// Only the reader's own: another account's wallet id is refused in the same
// words as one that does not exist.
function walletIdIn(raw, owner) {
  if (isBlank(raw)) return null;
  const text = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : '';
  const id = /^[1-9]\d{0,15}$/.test(text) ? Number(text) : null;
  if (id === null || !Number.isSafeInteger(id) || !prepare('SELECT 1 FROM wallets WHERE id = ? AND user_id = ?').get(id, owner)) {
    throw new BadRequest('Pick one of your saved wallets.', 'wallet_id');
  }
  return id;
}

// A value of only whitespace is blank, not zero. Untrimmed, `toNumber(' ')`
// cleaned it to '' and `Number('')` made it 0, so a mistyped APR was stored as
// a silent 0% loan.
const isBlank = (v) =>
  v === undefined || v === null || (typeof v === 'string' ? v.trim() === '' : v === '');

const REQUIRED_BORROW = [
  ['borrow_date', 'Borrow date'],
  ['borrow_amount', 'Borrow amount'],
  ['borrow_currency', 'Currency'],
  ['borrow_apr', 'Borrow APR'],
  ['platform', 'Platform'],
  ['side', 'Long or short'],
];

function toNumber(value, field, label, { allowZero = false, money = false } = {}) {
  // Same parser the browser uses, so the two can no longer disagree about what
  // a value means: "1e5" was 15 in the form and 100000 here.
  const n = parseAmount(value);
  if (n === null) throw new BadRequest(`${label} must be a number.`, field);
  if (allowZero ? n < 0 : n <= 0) {
    throw new BadRequest(
      `${label} must be ${allowZero ? 'zero or more' : 'greater than zero'}.`,
      field,
    );
  }
  if (n > FIGURE_MAX) throw new BadRequest('That looks like a slipped digit.', field);
  // An amount of the coin is printed to the cent, and `derive` works from the
  // printed figure, so one that prints as 0.00 is zero however it was typed:
  // 0.004 USDC for 0.000002 ETH passed "greater than zero" and the price check
  // on its raw figures, and was saved as ETH bought at $0.00.
  if (money && cents(n) === 0) throw new BadRequest(`${label} must be at least 0.01.`, field);
  return n;
}

function toDate(value, field, label) {
  // Text only. `String()` on an object with a `toString` key threw, and the
  // request was answered 500 with a stack in the log instead of a 400.
  if (typeof value !== 'string') throw new BadRequest(`${label} must be a valid date.`, field);
  const iso = value.trim();
  const ts = parseDate(iso);
  if (ts === null) throw new BadRequest(`${label} must be a valid date.`, field);
  // One calendar day of slack, counted in calendar days and no more. The old
  // 36 hour slack was measured from `Date.now()` while `parseDate` returns UTC
  // midnight, so it was never the bound it claimed to be. Then the check was
  // tightened to the server's own today, assuming the browser and the server
  // were one machine - which in production they are not: a reader in Rome with
  // the service on UTC is a day ahead of it from midnight to two, and the
  // form's own default date was refused as being in the future.
  //
  // No timezone is more than a day ahead of another, so tomorrow by the
  // server's clock is the latest anyone's today can be, and the form still
  // caps the date at the reader's own today. The negative span the tighter
  // check prevented only exists by the server's clock, for those hours: the
  // browser derives with its own date and never sees it, and on the server
  // `accruedInterest` answers null for a negative span, so a Telegram report
  // in that window says the gain is unknown rather than printing a wrong one.
  const now = parseDate(todayISO());
  const tomorrow = new Date(now + 86_400_000).toISOString().slice(0, 10);
  if (iso > tomorrow) {
    throw new BadRequest(`${label} cannot be in the future.`, field);
  }
  if (ts < Date.UTC(2015, 6, 30)) {
    throw new BadRequest(`${label} is before Ethereum existed. Check the year.`, field);
  }
  return iso;
}

/**
 * Normalise an incoming payload into database columns.
 * Only keys actually present are returned, so PATCH can send one stage.
 * A key sent as null or '' clears that column, which is how a stage is undone.
 */
const GRAPHEMES = new Intl.Segmenter('en', { granularity: 'grapheme' });

function normalise(body, { requireBorrow, asset = null, side = null, owner }) {
  const out = {};
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);

  // A short borrows its asset and repays it, so its loan and repayment are
  // quantities, read as a purchase's is (`buy_eth`): not to the cent, where
  // 0.0062 ETH of interest is 0.01. The side this request sets, else the
  // trade's own (`side`, read by the caller).
  const sideNow = has('side') && typeof body.side === 'string' ? body.side.trim().toLowerCase() : side;
  const short = sideNow === 'short';

  // One of ASSETS, by id in any case. Never blank: the column is NOT NULL and a
  // purchase is always of something. Read first, as the fields' labels name it
  // ("cbBTC purchased").
  if (has('asset')) {
    const a = typeof body.asset === 'string' ? body.asset.trim().toLowerCase() : '';
    if (!ASSETS.includes(a)) throw new BadRequest('Pick an asset.', 'asset');
    out.asset = a;
  }
  // The quantities are named for the asset they count: the one this request
  // sets, else the trade's own (`asset`, read by the caller), else ETH.
  const assetKey = out.asset ?? (ASSETS.includes(asset) ? asset : ASSETS[0]);

  // Each field named as the page's form names it (`labelOf`), so a refusal
  // reads the same from either: with labels of their own, a short's Rebought
  // fields were refused as "ETH purchased" and "Purchase date", and a long's
  // Amount spent as "Purchase amount".
  const label = (key) => labelOf(key, { side: sideNow, asset: assetKey });
  const numericField = (key, opts) => {
    if (!has(key)) return;
    out[key] = isBlank(body[key]) ? null : toNumber(body[key], key, label(key), opts);
  };
  const dateField = (key) => {
    if (!has(key)) return;
    out[key] = isBlank(body[key]) ? null : toDate(body[key], key, label(key));
  };

  dateField('borrow_date');
  numericField('borrow_amount', { money: !short });
  // A promotional or incentivised borrow really can sit at 0%.
  numericField('borrow_apr', { allowZero: true });
  // Gas can genuinely be nothing - a sponsored or batched transaction - so 0
  // is a figure. Blank is stored as NULL, not recorded, on the borrow and the
  // repayment; `checkSwapFee` refuses it on a swap being written.
  numericField('borrow_gas_usd', { allowZero: true });
  if (has('borrow_currency')) {
    const c = typeof body.borrow_currency === 'string' ? body.borrow_currency.toUpperCase() : '';
    if (!CURRENCIES.includes(c)) throw new BadRequest('Pick a supported currency.', 'borrow_currency');
    out.borrow_currency = c;
  }
  // Blank falls through to the required check below, which names the field;
  // anything else has to be one of the platforms, by id, in any case.
  if (has('platform')) {
    if (isBlank(body.platform)) out.platform = null;
    else {
      const p = typeof body.platform === 'string' ? body.platform.trim().toLowerCase() : '';
      if (!PLATFORMS.includes(p)) throw new BadRequest('Pick a platform.', 'platform');
      out.platform = p;
    }
  }

  // Long or short, by id in any case; blank falls through to the required
  // check below, as the platform does.
  if (has('side')) {
    if (isBlank(body.side)) out.side = null;
    else {
      const side = typeof body.side === 'string' ? body.side.trim().toLowerCase() : '';
      if (!SIDES.includes(side)) throw new BadRequest('Pick long or short.', 'side');
      out.side = side;
    }
  }

  // Optional: blank unlinks the trade from its wallet.
  if (has('wallet_id')) out.wallet_id = walletIdIn(body.wallet_id, owner);

  dateField('buy_date');
  numericField('buy_amount', { money: true });
  numericField('buy_eth');
  numericField('buy_gas_usd', { allowZero: true });
  // Optional: not every loop supplies the ETH (or cbBTC) on Aave, so blank is accepted.
  numericField('buy_lend_gas_usd', { allowZero: true });

  dateField('sell_date');
  numericField('sell_amount', { money: true });
  numericField('sell_eth');
  numericField('sell_gas_usd', { allowZero: true });
  numericField('sell_unstake_gas_usd', { allowZero: true });

  // A quantity prints to its asset's places, so one that prints 0.0000 is no
  // quantity on its card: 0.00004 ETH for 0.12 USDC was saved, and read
  // "Bought 0.0000 ETH" at $3,000.00 - the quantity's side of the amounts
  // refused above for printing 0.00.
  const dp = ASSET_META[assetKey].dp;
  const qtyKeys = ['buy_eth', 'sell_eth'];
  if (short) qtyKeys.push('borrow_amount');
  for (const key of qtyKeys) {
    if (typeof out[key] === 'number' && qtyAsPrinted(out[key], assetKey) === 0) {
      throw new BadRequest(`${label(key)} must be at least ${(10 ** -dp).toFixed(dp)}.`, key);
    }
  }

  dateField('repay_date');
  numericField('repay_amount', { money: !short });
  if (short && typeof out.repay_amount === 'number' && qtyAsPrinted(out.repay_amount, assetKey) === 0) {
    throw new BadRequest(`${label('repay_amount')} must be at least ${(10 ** -dp).toFixed(dp)}.`, 'repay_amount');
  }
  numericField('repay_gas_usd', { allowZero: true });

  if (has('notes')) {
    // Text or nothing. Anything else was coerced - {"a":1} stored as
    // "[object Object]" - or threw on a `toString` key and answered 500.
    if (!isBlank(body.notes) && typeof body.notes !== 'string') {
      throw new BadRequest('Notes must be text.', 'notes');
    }
    // Cut by visible character, not by UTF-16 unit or code point: `slice`
    // split an emoji at the 2000th unit and stored half of it, which read back
    // as three U+FFFD, and a cut by code point still split a flag or a
    // skin-toned emoji into a stray letter.
    out.notes = isBlank(body.notes)
      ? null
      : [...GRAPHEMES.segment(body.notes)].slice(0, 2000).map((g) => g.segment).join('');
  }

  // Exchange rates are resolved here from a published source, never accepted
  // from the caller. A request that could set its own rate could move every
  // dollar figure in the ledger without touching a single amount.
  for (const stage of FX_STAGES) {
    for (const key of [`${stage}_fx`, `${stage}_fx_date`]) {
      if (has(key)) throw new BadRequest('Exchange rates are looked up, not submitted.', key);
    }
  }
  if (has('fx_source')) throw new BadRequest('Exchange rates are looked up, not submitted.', 'fx_source');

  for (const [key, label] of REQUIRED_BORROW) {
    // A short's coin is picked on its sale, not its borrow: nothing in the coin
    // moves before then (`sellFields` on the page). Still never blanked.
    if (key === 'borrow_currency' && short && !has(key)) continue;
    // On create the field has to be there. On update it may be absent, but if
    // it was sent it cannot be blanked: the column is NOT NULL, so clearing it
    // used to fail deep in SQLite as an opaque 500.
    if (requireBorrow ? isBlank(out[key]) : has(key) && isBlank(out[key])) {
      throw new BadRequest(`${label} is required.`, key);
    }
  }

  // APR is a percentage, not a fraction. Reject an obviously wrong magnitude.
  if (out.borrow_apr != null && out.borrow_apr > 100) {
    throw new BadRequest('APR looks too high. Enter it as a percent, for example 4.27.', 'borrow_apr');
  }

  return out;
}

/** A stage cannot be dated before the loan that funded it. */
function checkChronology(row) {
  if (isShort(row)) return checkShortChronology(row);
  const ticker = assetMeta(row).ticker;
  const order = [
    ['buy_date', 'The purchase'],
    ['sell_date', 'The sale'],
    ['repay_date', 'The repayment'],
  ];
  for (const [key, label] of order) {
    if (row[key] && parseDate(row[key]) < parseDate(row.borrow_date)) {
      throw new BadRequest(`${label} cannot be dated before the borrow.`, key);
    }
  }
  if (row.sell_date && row.buy_date && parseDate(row.sell_date) < parseDate(row.buy_date)) {
    throw new BadRequest('The sale cannot be dated before the purchase.', 'sell_date');
  }
  if (row.repay_date && row.sell_date && parseDate(row.repay_date) < parseDate(row.sell_date)) {
    throw new BadRequest('The repayment cannot be dated before the sale.', 'repay_date');
  }
  // The interface only opens a stage once the previous one is filled in. The
  // API enforces the same order, otherwise a trade can reach states the maths
  // has no answer for, such as repaid without ever having been sold.
  if (row.sell_date != null && row.buy_date == null) {
    throw new BadRequest(`Record the ${ticker} purchase before the sale.`, 'sell_date');
  }
  if (row.repay_date != null && row.sell_date == null) {
    throw new BadRequest(`Record the ${ticker} sale before the repayment.`, 'repay_date');
  }

  // Those checks only look at the dates. Clearing `buy_amount` or `sell_eth`
  // through the API left a row still labelled CLOSED whose net gain had become
  // null, so it silently dropped out of every realized total while being
  // counted as an open position. A stage counts as filled only when its
  // amounts are there too.
  const st = stages(row);
  if (st.sold && !st.bought) {
    throw new BadRequest(`Record the ${ticker} purchase before the sale.`, 'buy_amount');
  }
  if (st.repaid && !st.sold) {
    throw new BadRequest(`Record the ${ticker} sale before the repayment.`, 'sell_amount');
  }

  if (row.sell_eth != null && row.buy_eth != null && row.sell_eth > row.buy_eth * SELL_OVER_BUY) {
    throw new BadRequest(`That is more than 10% above the ${ticker} you bought.`, 'sell_eth');
  }

  if (row.repay_amount != null && row.borrow_amount != null) {
    // Repaying less than the principal made the implied interest negative,
    // which the net gain then counted as profit. A $20,000 repayment on a
    // $32,000 loan reported a $12,000 gain out of nowhere.
    // Compared as printed, in whole cents, because that is how `derive` takes
    // them: a raw 0.005 of slack let 10,000.00 repay a 10,000.005 loan, which
    // the cards print as 10,000.01 - interest of -$0.01 and a flat trade
    // scored a win.
    //
    // Quoted as printed too, to the cent as the card and the form show it: the
    // default format quoted a loan typed as 10,000.005 as "10,000.005", a
    // figure shown nowhere else.
    const loan = row.borrow_amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (cents(row.repay_amount) < cents(row.borrow_amount)) {
      throw new BadRequest(
        `A repayment cannot be less than the ${loan} borrowed.`,
        'repay_amount',
      );
    }
    // Interest can never double a loan over the spans this tracks, so a figure
    // that far out is a slipped digit rather than a real number.
    if (row.repay_amount > row.borrow_amount * 2) {
      throw new BadRequest(
        `That is a long way above the ${loan} borrowed. Check the figure.`,
        'repay_amount',
      );
    }
  }
}

/**
 * `checkChronology` for a short, whose stages run borrow, sale, buy-back,
 * repayment: each dated on or after the one before, each recorded only after
 * it, and its loan and repayment quantities of the asset. A sale of more than
 * was borrowed sells what was never there; a repayment under the loan made
 * the interest negative and counted it as profit, as on a long.
 */
function checkShortChronology(row) {
  const asset = assetOf(row);
  const { ticker, dp } = ASSET_META[asset];
  const steps = [
    ['sell_date', 'The sale', 'borrow_date', 'the borrow'],
    ['buy_date', 'The buy-back', 'sell_date', 'the sale'],
    ['repay_date', 'The repayment', 'buy_date', 'the buy-back'],
  ];
  for (const [key, label, prev, prevLabel] of steps) {
    if (row[key] && parseDate(row[key]) < parseDate(row.borrow_date)) {
      throw new BadRequest(`${label} cannot be dated before the borrow.`, key);
    }
    if (row[key] && row[prev] && parseDate(row[key]) < parseDate(row[prev])) {
      throw new BadRequest(`${label} cannot be dated before ${prevLabel}.`, key);
    }
  }
  const st = stages(row);
  if ((row.buy_date != null || st.bought) && !st.sold) {
    throw new BadRequest(`Record the ${ticker} sale before the buy-back.`, row.buy_date != null ? 'buy_date' : 'sell_amount');
  }
  if ((row.repay_date != null || st.repaid) && !st.bought) {
    throw new BadRequest(`Record the ${ticker} buy-back before the repayment.`, 'repay_date');
  }
  const q = (v) => qtyAsPrinted(v, asset);
  const shown = (v) => q(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
  if (row.sell_eth != null && row.borrow_amount != null && q(row.sell_eth) > q(row.borrow_amount)) {
    throw new BadRequest(`That is more than the ${shown(row.borrow_amount)} ${ticker} borrowed.`, 'sell_eth');
  }
  // Bought back in full: what was sold and what was owed, within a tenth
  // (`rebuyRange`). A slipped digit inside the asset's price range saved.
  if (row.buy_eth != null) {
    const { sold, owed, min, max } = rebuyRange(row);
    if (max !== null && row.buy_eth > max) {
      throw new BadRequest(`That is more than 10% above the ${shown(owed)} ${ticker} owed on that day.`, 'buy_eth');
    }
    if (min !== null && row.buy_eth < min) {
      throw new BadRequest(`That is more than 10% below the ${shown(sold)} ${ticker} sold.`, 'buy_eth');
    }
  }
  if (row.repay_amount != null && row.borrow_amount != null) {
    if (q(row.repay_amount) < q(row.borrow_amount)) {
      throw new BadRequest(`A repayment cannot be less than the ${shown(row.borrow_amount)} ${ticker} borrowed.`, 'repay_amount');
    }
    if (row.repay_amount > row.borrow_amount * 2) {
      throw new BadRequest(
        `That is a long way above the ${shown(row.borrow_amount)} ${ticker} borrowed. Check the figure.`,
        'repay_amount',
      );
    }
  }
}

/**
 * A trade's side decides what its loan is - the coin on a long, the asset on a
 * short - so it can change only while nothing but the loan is recorded, and
 * then with the loan's amount sent again in the new unit: 4,000 USDC kept as a
 * short read as 4,000 ETH.
 */
function checkSideChange(patch, current) {
  if (!('side' in patch) || (patch.side ?? null) === (current.side ?? null)) return;
  // A side recorded for the first time on a trade from before it was asked
  // for, as Long, changes nothing: it was worked out as a long already.
  if (current.side == null && patch.side !== 'short') return;
  // In the form's words, which judges the pick with the same function.
  const locked = sideSwitchError(current, patch.side);
  if (locked) throw new BadRequest(locked, 'side');
  if (!('borrow_amount' in patch)) {
    throw new BadRequest('Enter the borrow amount again for the new side.', 'borrow_amount');
  }
}

/**
 * The asset is named by the request that first commits a trade to one: a
 * short's loan (created short, or switched to short), which is a quantity of
 * it, and a long's first purchase. The column's `DEFAULT 'eth'` is a fact for
 * trades from before there was a choice, not a pick: left to it, a SOL
 * purchase of 100 at $150 saved as ETH, inside ETH's price range, where the
 * page makes its reader pick (`startingAsset`). Once a quantity is recorded
 * the trade's own asset stands, and a later edit need not repeat it.
 */
function checkAssetNamed(patch, current = null) {
  if ('asset' in patch) return;
  const side = 'side' in patch ? patch.side : current?.side;
  const toShort = side === 'short' && (current === null || current.side !== 'short');
  const firstBuy = side !== 'short' && typeof patch.buy_eth === 'number' && typeof current?.buy_eth !== 'number';
  if (toShort || firstBuy) throw new BadRequest('Pick an asset.', 'asset');
}

/**
 * A swap costs something - gas, and the DEX or aggregator's own fee - so a
 * purchase or a sale being written has to say how much. The borrow and the
 * repayment may leave their gas blank, as not recorded.
 *
 * Scoped to the stages this request touches. Trades recorded before fees were
 * asked for have none, and requiring both on every write would refuse a sale
 * on such a trade until its purchase, long since done, was edited too. A swap
 * this request writes and that ends up reached must leave with a cost;
 * clearing a stage altogether needs none, since it is no longer reached.
 */
const SWAP_FEE = 'Costs & Fees (swap)';
const SWAP_KEYS = {
  buy: ['buy_date', 'buy_amount', 'buy_eth'],
  sell: ['sell_date', 'sell_amount', 'sell_eth'],
};

function checkSwapFee(patch, row, current = null) {
  // A Solana platform's trade records no gas, swap costs included (`tracksGas`).
  if (!tracksGas(row)) return;
  const reached = new Set(reachedStages(stages(row)));
  const changes = (k) => k in patch && (current === null || patch[k] !== current[k]);
  for (const [stage, keys] of Object.entries(SWAP_KEYS)) {
    const key = gasKey(stage);
    // Sent by the other swap's form, and unchanged, is not written: the
    // Bought card sends the sale's quantity again with a change of asset
    // (`resold`), and a sale from before fees were asked for refused it for a
    // fee that card does not show. Its own form, or a bare call, still asks.
    const otherForm = !(key in patch) && gasKey(stage === 'buy' ? 'sell' : 'buy') in patch;
    const touched = otherForm ? keys.some(changes) : [...keys, key].some((k) => k in patch);
    if (touched && reached.has(stage) && row[key] == null) {
      // A fee asked of a form that has no field for it is said with the card
      // it is on, not as a field the reader cannot find.
      const where = key in patch ? '' : ` Record it on the ${stage === 'buy' ? 'Bought' : 'Sold'} card first.`;
      throw new BadRequest(`${SWAP_FEE} is required.${where}`, key);
    }
  }
}

/**
 * The price a purchase or sale implies, per ETH or per cbBTC, has to be one it
 * could trade at (`unitPriceInRange`, its asset's own range). Scoped to the stages this request writes,
 * like `checkSwapFee`, so a row saved before the check existed is not refused
 * an unrelated edit - and to a change of asset, which changes what the price
 * is a price of.
 */
function checkUnitPrice(patch, row, current = null) {
  const ticker = assetMeta(row).ticker;
  // A change of asset, not its mere presence: the Bought form always sends the
  // asset it shows, so editing a purchase's fee re-checked the sale's price,
  // and an old row's refused the edit with an error about a field not in it.
  const assetChanged = 'asset' in patch && (current === null || patch.asset !== assetOf(current));
  for (const stage of ['buy', 'sell']) {
    const [amountKey, ethKey] = [`${stage}_amount`, `${stage}_eth`];
    if (!(amountKey in patch || ethKey in patch || assetChanged)) continue;
    if (row[amountKey] == null || row[ethKey] == null) continue;
    // From the amount as printed, as `derive` works out the price the card shows.
    const price = asPrinted(row[amountKey]) / row[ethKey];
    if (!unitPriceInRange(price, assetOf(row))) {
      // A short's asset refused alone, its swap untouched: the asset is the
      // field at fault. Named as the swap's quantity, an asset picked on the
      // Borrowed card was refused on the Rebought quantity, a field not on
      // that card. A long's asset sits on its Bought card beside the
      // quantity, which is named, as before.
      if (isShort(row) && !(amountKey in patch || ethKey in patch)) {
        throw new BadRequest(swapPriceText(stage === 'sell' ? 'sale' : 'buy-back', price, row.borrow_currency, ticker), 'asset');
      }
      const shown = price.toLocaleString('en-US', { maximumSignificantDigits: 4 });
      throw new BadRequest(
        `That is ${shown} ${row.borrow_currency} per ${ticker}. Check the amount and the ${ticker}.`,
        ethKey,
      );
    }
  }
}

const withDerived = (row) => ({ ...row, derived: derive(row) });

/**
 * A field a found hash was searched from (`txBasis`), as the search read it.
 * The side only as long or short: a trade with no side was searched as a
 * long, and recording Long on it - the Borrowed editor, set-side.mjs - forgot
 * every hash found for it.
 */
const basisValue = (k, row) => (k === 'side' ? isShort(row) : row[k] ?? null);

/**
 * A row id from the path: digits, as the page writes them, or null. Read with
 * `Number()`, "0x1", "1e0", "+1" and "1.0" were all trade 1, so a malformed id
 * edited, armed or deleted a real row rather than finding nothing.
 */
function idParam(raw) {
  const n = /^[1-9]\d*$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * One writer at a time per trade.
 *
 * PATCH became asynchronous when rate lookups moved into it, so two requests
 * for the same trade now interleave across the await: the second reads the row
 * before the first has written, decides which rates are stale from that older
 * snapshot, and answers the browser with a row missing the change the first one
 * just made. Two tabs, or a rate backfill overlapping an edit, is enough.
 */
const tradeLocks = new Map();

function withTradeLock(id, fn) {
  const run = (tradeLocks.get(id) ?? Promise.resolve()).then(() => fn());
  // The next waiter must not inherit this one's rejection.
  const tail = run.then(
    () => {},
    () => {},
  );
  tradeLocks.set(id, tail);
  tail.then(() => {
    if (tradeLocks.get(id) === tail) tradeLocks.delete(id);
  });
  return run;
}

// A reader's trades, and one of them. Every read of a trade goes through one
// of these with the reader's id (or, inside a helper, the trade's own owner),
// so an id belonging to another account is simply not found: 404, never 403,
// which would say it exists.
const selectAll = prepare('SELECT * FROM trades WHERE user_id = ? ORDER BY borrow_date DESC, id DESC');
const selectOne = prepare('SELECT * FROM trades WHERE id = ? AND user_id = ?');

/* ------------------------------------------------------------------ routes */

app.get('/api/version', (_req, res) => res.json({ version: pkg.version }));

// `?derived=0` answers the rows alone. The page works every figure out itself,
// on its reader's calendar, and dropped the server's (`withoutDerived`): yet
// each load derived every trade here and sent them, 60% of the reply - at
// 5,000 trades 8.7 MB and 54 ms of work, where the rows are 3.5 MB. Without
// it, as before, for any other caller.
app.get('/api/trades', (req, res) => {
  const rows = selectAll.all(req.user.id);
  res.json(req.query.derived === '0' ? rows : rows.map(withDerived));
});

app.get('/api/summary', (req, res) => {
  res.json(summaryReport(selectAll.all(req.user.id)));
});

app.post('/api/trades', async (req, res, next) => {
  try {
    const patch = normalise(req.body || {}, { requireBorrow: true, owner: req.user.id });
    // Built over both lists before the INSERT names them, or better-sqlite3
    // refuses the statement for a parameter it was never handed.
    const row = Object.fromEntries([...FIELDS, ...FX_COLUMNS].map((f) => [f, patch[f] ?? null]));
    // Named, because the INSERT names every column: a NULL would not fall back
    // to the column's default, it would fail NOT NULL.
    row.asset = patch.asset ?? ASSETS[0];
    // A short created with no coin yet: the column is NOT NULL, and the first
    // coin stands in until the sale names its own. No figure reads it before
    // then - a short's loan and its interest are in its asset.
    row.borrow_currency = patch.borrow_currency ?? CURRENCIES[0];
    checkAssetNamed(patch);
    checkChronology(row);
    checkSwapFee(patch, row);
    checkUnitPrice(patch, row);
    Object.assign(row, await fillFxColumns(row));

    const now = new Date().toISOString();
    // The owner is the session's reader, never anything the body says.
    const cols = [...FIELDS, ...FX_COLUMNS, 'user_id', 'created_at', 'updated_at'];
    const stmt = prepare(
      `INSERT INTO trades (${cols.join(', ')}) VALUES (${cols.map((c) => `@${c}`).join(', ')})`,
    );
    const info = stmt.run({ ...row, user_id: req.user.id, created_at: now, updated_at: now });
    res.status(201).json(withDerived(selectOne.get(info.lastInsertRowid, req.user.id)));
  } catch (err) {
    next(err);
  }
});

app.patch('/api/trades/:id', async (req, res, next) => {
  try {
    const id = idParam(req.params.id);
    if (id === null) return res.status(404).json({ error: 'Trade not found.' });
    // Validate the body before queueing, so a bad request is refused at once
    // rather than after waiting behind someone else's rate lookup.
    // The trade's asset only names the fields in an error ("cbBTC purchased
    // must be a number"); the checks below run on the row as read in the lock.
    const stored = selectOne.get(id, req.user.id);
    // A trade that is not there is the answer, whatever the body says: judged
    // first, a bad body to a deleted trade answered 400 with a field to fix,
    // for a trade no fix could save. Deleted meanwhile, the lock below says so.
    if (!stored) return res.status(404).json({ error: 'Trade not found.' });
    const patch = normalise(req.body || {}, { requireBorrow: false, asset: stored.asset, side: stored.side, owner: req.user.id });

    const row = await withTradeLock(id, async () => {
      // The lock only orders writers in this process. The other copy of the
      // app can change the row while the rate lookup below is away - seconds,
      // for a euro trade - and writing regardless pinned a rate looked up for
      // the old date to the new one (`buy_fx` for 2 September on a purchase
      // moved to the 10th, never asked about again) and let a purchase be
      // moved past a sale recorded meanwhile, checked against a row that was
      // no longer the row. So the write only lands on the row it was worked
      // out from, and is worked out again from a fresh read when it was not:
      // the rates are cached by then, so the second pass is quick.
      for (let pass = 0; pass < 3; pass += 1) {
        // Read inside the lock: anything queued ahead of us has finished writing.
        const current = selectOne.get(id, req.user.id);
        if (!current) return null;
        if (Object.keys(patch).length === 0) return current;

        // Against the row as read here, on every pass: a field changed by the
        // other copy while this save waited is changed all the same.
        const changed = changedSince(req.body?.base, patch, current);
        if (changed) throw new Conflict(conflictMessage(changed, current), changed, current);

        checkSideChange(patch, current);
        checkAssetNamed(patch, current);
        // Never between ETH and SOL or PSOL once a quantity is recorded: their
        // ranges overlap, so the price check below cannot refuse it.
        const switched = 'asset' in patch ? assetSwitchError(current, patch.asset) : null;
        if (switched) throw new BadRequest(switched, 'asset');
        const merged = { ...current, ...patch };
        checkChronology(merged);
        checkSwapFee(patch, merged, current);
        checkUnitPrice(patch, merged, current);

        // An edit can invalidate a rate that was right when it was stored. Clear
        // those first, then look up replacements, so the write carries the change
        // and its consequences in one statement rather than two.
        const stale = staleFxColumns(current, patch);
        Object.assign(merged, stale);
        const fresh = await fillFxColumns(merged);

        const write = { ...patch, ...stale, ...fresh };
        const keys = Object.keys(write);

        // A change of asset ends the armed alert in the same transaction as
        // the write: its goal is a price in the other market, and a sweep
        // claiming it between the two would send "BTC reached your $3,000.00
        // goal" off ETH's figure. The claim re-reads the status, so after this
        // commits it finds nothing to send.
        const assetChanged = 'asset' in patch && patch.asset !== current.asset;
        const written = db.transaction(() => {
          const info = prepare(
            `UPDATE trades SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @updated_at ` +
              'WHERE id = @id AND updated_at IS @seen',
          ).run({ ...write, updated_at: new Date().toISOString(), id: current.id, seen: current.updated_at });
          if (info.changes === 1 && assetChanged) closeForAssetChange(current.id);
          // A hash found on Etherscan from figures this edit changes no longer
          // stands for them: gone with the write that made it so. Pasted ones
          // stay (`stage_tx` in db.js).
          if (info.changes === 1) {
            const moved = TX_STAGES.filter((st) =>
              txBasis(st, current).some((k) => k in patch && basisValue(k, patch) !== basisValue(k, current)),
            );
            for (const st of moved) {
              if (keepsChainHash(current, { ...current, ...write }, st, patch)) continue;
              prepare("DELETE FROM stage_tx WHERE trade_id = ? AND stage = ? AND source = 'search'").run(current.id, st);
            }
            // Moved to a wallet on another chain, or to none: a pasted hash is
            // a transaction on the old chain, and kept it was drawn as a link
            // to the new chain's explorer, a page for no such transaction.
            if ('wallet_id' in patch && chainOfWallet(patch.wallet_id) !== chainOfWallet(current.wallet_id)) {
              prepare('DELETE FROM stage_tx WHERE trade_id = ?').run(current.id);
            }
            // A stage undone takes its hash, pasted or found: kept, it stood
            // for a stage the trade no longer records, out of sight on its
            // card and read by the audit as "the purchase is 0.00".
            const after = { ...current, ...write };
            for (const st of TX_STAGES) {
              if (!stageRecorded(after, st)) prepare('DELETE FROM stage_tx WHERE trade_id = ? AND stage = ?').run(current.id, st);
            }
          }
          return info;
        }).immediate();
        if (written.changes !== 1) continue;

        // A sale just recorded ends the trade's alert, now rather than at the
        // next sweep, so the Alerts list says so as soon as it is opened.
        closeUnwatched();
        return selectOne.get(current.id, req.user.id);
      }
      // Overtaken three times running: the other copy is busy with this very
      // trade. Answered as the busy ledger it is, so the form says try again.
      throw Object.assign(new Error('The trade kept changing while it was being saved.'), {
        code: 'SQLITE_BUSY_RETRY',
      });
    });

    if (!row) return res.status(404).json({ error: 'Trade not found.' });
    res.json(withDerived(row));
  } catch (err) {
    next(err);
  }
});

/*
 * The rate endpoints answer 200 even when they could not reach anything. Being
 * unable to look a rate up is a result the interface is built to show, not a
 * server fault, and the browser's api() helper throws on any status that is not
 * ok, which would turn "no rate yet" into an error toast.
 */

app.get('/api/fx/rate', async (req, res, next) => {
  try {
    await rateLookup(req, res);
  } catch (err) {
    // Express 4 does not catch a rejected async handler. Without this the
    // rejection became an uncaughtException, the process exited, and the
    // request was left hanging with no response at all.
    next(err);
  }
});

async function rateLookup(req, res) {
  const currency = typeof req.query.currency === 'string' ? req.query.currency.toUpperCase() : '';
  const raw = typeof req.query.date === 'string' ? req.query.date.trim() : '';
  // The same bounds as a trade's own dates. Any parseable date was asked for:
  // one before 1999 is refused by the service, which put every rate lookup -
  // saves included - to sleep for a minute, and one in the future cached a
  // stand-in under a day that has not happened.
  let date = null;
  try {
    date = toDate(raw, 'date', 'Date');
  } catch {
    date = null;
  }
  if (!CURRENCIES.includes(currency) || date === null) {
    return res.json({ currency, date: raw, rate: null, reason: 'That is not a currency and date I can look up.' });
  }
  const hit = await resolveRate(currency, date);
  if (!hit) {
    const status = fxStatus();
    return res.json({
      currency, date, rate: null,
      reason: status.offline
        ? 'Rate lookups are switched off.'
        : status.lastError || 'No rate has been published for that date yet.',
    });
  }
  res.json({ currency, date, rate: hit.rate, rateDate: hit.rateDate, source: hit.source });
}

app.get('/api/fx/status', (req, res) => {
  const trades = selectAll.all(req.user.id).map(withDerived);
  const missing = trades.filter((t) => !t.derived.fxComplete);
  // The rate service is shared, and so is its state, but not when it was last
  // asked: `lastTriedAt` (and `cooldownUntil`, a failure's time plus a minute)
  // moved to the millisecond when another account saved a euro trade, outside
  // the refresher's hourly beat, so one account could time another's saves.
  // Whether it is out (`sleeping`) and why (`lastError`) are all a reader needs.
  const { lastTriedAt, cooldownUntil, ...status } = fxStatus();
  res.json({
    ...status,
    missing: {
      count: missing.length,
      tradeIds: missing.map((t) => t.id),
    },
  });
});

app.post('/api/fx/backfill', async (req, res, next) => {
  try {
    res.json(await backfillRates({ refresh: req.body?.refresh === true, userId: req.user.id }));
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------ price alerts */

/**
 * How often the page polls for the header ticker's prices, and what the cache
 * window below is cut from, so the two cannot drift: asking more often than the
 * cache allows would return the same figure and spend a request doing it.
 *
 * Overridable for the same reason `ETHROUNDTRIP_ALERT_POLL_MS` is - five minutes is
 * a long time to sit watching a ticker to find out whether it ticks. The page
 * refuses anything under thirty seconds whatever this says.
 */
const PRICE_TICKER_MS = intervalMs(setting('ETH_POLL_MS'), 300_000);

/**
 * How old a cached quote `/api/prices` serves rather than asking again: a tenth
 * of the poll under it (at most 30 s), and never past what `freshPrice` calls
 * fresh. At the poll itself, a quote fetched on the last poll is the poll less
 * the service's answer time old - inside a window of the whole poll - so every
 * other poll got the cached figure and the ticker moved every ten minutes, not
 * five. And with `ETHROUNDTRIP_ALERT_POLL_MS` under 150 s the window outlasted
 * the freshness one, and the endpoint served quotes it marked stale itself
 * rather than fetch a fresh one.
 */
const PRICE_CACHE_MS = Math.min(PRICE_TICKER_MS - Math.min(30_000, PRICE_TICKER_MS / 10), priceFreshMs);

/**
 * One quote as the page reads it: the header ticker and the alert window take
 * the same shape, so the two cannot come to show different figures for one
 * price. `stale` is `freshPrice`'s answer, the very test a goal's save and
 * the sweep apply, so the window never shows as "now" a price the save is
 * about to ignore. It was `ageMs > alertPollMs` - fifteen minutes against the
 * sweep's ten - and the window was never told: a twelve-minute-old $3,000 read
 * "ETH now", a goal of $2,800 was saved to wait for a rise from the purchase
 * price, and fired at once. An age nobody knows is stale too.
 */
function quoteView(quote) {
  if (!quote) return { price: null, fetchedAt: null, stale: true, reason: priceStatus().lastError };
  return {
    price: quote.price,
    fetchedAt: quote.fetchedAt,
    ageMs: quote.ageMs,
    stale: freshPrice(quote) === null,
    change1h: quote.change1h,
    change24h: quote.change24h,
    change7d: quote.change7d,
  };
}

/** Every market's quote, keyed by `MARKETS`, as `quoteView` gives each. */
const pricesView = (quotes) => Object.fromEntries(MARKETS.map((m) => [m, quoteView(quotes[m])]));

/**
 * Everything the alert window needs, in one call: whether there is anywhere to
 * send a message, what each market last cost, and every alert keyed by its
 * trade.
 *
 * `alerts` is the *armed* ones, keyed by trade, which is what the bell on a
 * card reads. A trade can have many alerts now that a fired one is kept, so a
 * map keyed by trade is only well defined for the one status it can have at
 * most one of. The whole list lives at /api/alerts/log.
 *
 * The bot token and the chat id are not in here and must never be. The browser
 * needs to know that sending works and what the chat is called; it has no use
 * for the credentials, and this server answers anything that can reach
 * loopback.
 */
app.get('/api/alerts', async (req, res, next) => {
  try {
    // `refresh` asks for a price fetched now rather than whatever the last
    // sweep left behind. The window opening is the one moment that figure is
    // read by a person and compared against a goal, and on a ledger with no
    // armed alerts nothing has asked for a price in hours. Page load does not
    // send it, because a boot should not wait on an outside service.
    //
    // Its answer is used, rather than the cache read back after it: a write to
    // the cache that was refused left the window on a price from days before.
    const quotes = req.query.refresh === '1' ? await marketPrices() : cachedMarketPrices();

    res.json({
      // The file's own name, for the window's "once ... is filled in": it named
      // config.env whatever ETHROUNDTRIP_CONFIG pointed at. Not the path.
      config: telegramView(req.user.id),
      // The change windows ride along, so this answer can feed the header
      // ticker as well as the window. Without them the page had two sources
      // for one price: opening the bell refreshes at a tighter freshness than
      // the ticker polls at, so the window showed $3,333 while the header
      // beside it still said $3,000.
      prices: pricesView(quotes),
      alerts: armedAlerts(req.user.id),
    });
  } catch (err) {
    next(err);
  }
});

/**
 * Whether the reader's alerts can be sent, and where: the bot token is the
 * server's, the chat is the reader's own (tglinks.js). `linked` false means
 * the bot works but this account has linked no chat yet, which the page
 * answers with a pointer to Settings > Telegram rather than to config.env.
 */
function telegramView(userId) {
  const { configured: bot, reason } = telegramConfig();
  const chat = alertChatOf(userId);
  return {
    configured: bot && Boolean(chat),
    bot,
    linked: Boolean(chat),
    chatName: chat?.title ?? null,
    reason: !bot ? reason : chat ? null : 'No Telegram chat is linked to your account yet. Link one in Settings > Telegram.',
    file: path.basename(configPath),
  };
}

/**
 * What every market costs, for the ticker in the page header (BTC, ETH, SOL
 * and PSOL, `TICKER_MARKETS`) and every estimate (WBTC's too): `{ pollMs,
 * prices }`, keyed by `MARKETS`, one quote per market in the shape `quoteView` gives. It was
 * /api/eth while ETH was the only one.
 *
 * Its own route rather than a field on /api/alerts, which is the same argument
 * that split the alert log out below: that one carries the armed-alert map and
 * the Telegram configuration, and a header that asks every five minutes has no
 * use for either. It also strips the change windows, which are the whole point
 * here.
 *
 * `maxAgeMs` is the refresh interval the page polls at, so a cached price is
 * served without a fetch and this endpoint reaches the price service at most
 * once in five minutes however many tabs are open - `marketPrices` shares one
 * request between concurrent callers and caches the answer on disk, and the
 * alert sweep asks on the same window. Going past the free tier's limit would
 * not just stop the ticker: a 429 parks the whole module for ten minutes and
 * takes the alert sweep's price lookups with it.
 */
app.get('/api/prices', async (_req, res, next) => {
  try {
    const quotes = await marketPrices({ maxAgeMs: PRICE_CACHE_MS });
    // `pollMs` is served rather than written into the page, so the cadence the
    // browser polls at and the window this endpoint caches for come from one
    // number. `freshMs` is `freshPrice`'s window, so the page can tell a quote
    // has aged past it while this endpoint cannot be reached: `stale` is only
    // what was true when the reply left.
    res.json({ pollMs: PRICE_TICKER_MS, freshMs: priceFreshMs, prices: pricesView(quotes) });
  } catch (err) {
    next(err);
  }
});

/**
 * A past year's close, for the Trades tab's year: every market's price at the
 * close of 31 Dec and each non-dollar coin's rate for that day, so the year's
 * open positions are valued as they stood then rather than at today's prices.
 * Only a year already over: the current one is valued live. A price or rate
 * nobody could get is null, never a guess, and the reason is in `problems`.
 * The rates are the ECB's for the day, or the last business day before it.
 */
app.get('/api/year-end', async (req, res, next) => {
  try {
    const raw = typeof req.query.year === 'string' ? req.query.year.trim() : '';
    const current = Number(todayISO().slice(0, 4));
    const year = /^\d{4}$/.test(raw) ? Number(raw) : NaN;
    if (!(year >= 2015 && year < current)) {
      return res.status(400).json({ error: 'Ask for a year that is already over.', field: 'year' });
    }
    const day = `${year}-12-31`;
    const { prices, problems } = await closingPrices(day);
    const fx = {};
    for (const currency of CURRENCIES.filter((c) => !isUsdPegged(c))) {
      const hit = await resolveRate(currency, day);
      fx[currency] = hit?.rate ?? null;
      if (!hit) problems[currency] = fxStatus().lastError || `No ${currency} rate for ${day}.`;
    }
    res.json({ year: String(year), day, prices, fx, problems });
  } catch (err) {
    next(err);
  }
});

/**
 * Every alert ever set, newest first, for the Alerts view.
 *
 * Its own call rather than a field on the one above: that one is fetched at
 * boot and again every time the alert window opens, where `refresh` sends it
 * to the price service, and a tab sitting on the Alerts view has no business
 * doing that. Its map is also keyed by trade, which a history of several
 * alerts on one trade cannot be.
 */
app.get('/api/alerts/log', (req, res) => res.json({ alerts: alertLog(req.user.id) }));

/**
 * Set the goal price for a trade. Scoped to the trade, because that is what a
 * goal belongs to, and a PUT because a trade has one *armed* alert: saving the
 * same goal twice is the same ledger either way.
 *
 * Everything under /api/alerts is scoped to an alert instead, now that they
 * have ids of their own. Moving this rather than redefining
 * `DELETE /api/alerts/:id` is deliberate: a browser tab left open from before
 * the change still holds the old script, and its delete would otherwise have
 * removed a different trade's alert and answered 204. This way it 404s.
 */
// A goal is held to its market's own range (`goalInRange` in lib/calc.js),
// shared with the form. Under a dollar was saved and armed - "fell to your
// $0.00 goal", a goal that never fires - and the preview rendered goals above
// the ceiling that the save then refused.

/**
 * Why a trade takes no goal now, in its side's words: a short's position is
 * open from its sale to its buy-back, and it never holds its asset, so "only
 * applies while the ETH is held" told it nothing it could act on.
 */
const notHeldText = (trade) =>
  isShort(trade)
    ? 'A price alert only applies while the short is open: sold, and not yet rebought.'
    : `A price alert only applies while the ${assetMeta(trade).ticker} is held.`;

/**
 * The goal a request asks for (`GOAL_KINDS`): a price of the market, as
 * `goal_price`, or a gain on the trade, as `value`, in a percentage or in
 * dollars. Answers its kind, the field the form holds it in - a refusal is
 * drawn under it - and the figure, read by the form's own parser. A caller
 * that names no kind sets a price, as before there were others.
 */
function goalAsked(src, market, side = null) {
  const kind = src?.kind ?? 'price';
  if (!GOAL_KINDS.includes(kind)) throw new BadRequest('That is not a kind of goal.', 'goal_price');
  if (kind === 'price') {
    const goal = asPrinted(toNumber(src?.goal_price ?? src?.value, 'goal_price', `${market} goal price`));
    if (!goalInRange(goal, market)) {
      throw new BadRequest('That looks like a slipped digit. The price is in dollars.', 'goal_price');
    }
    return { kind, field: 'goal_price', target: goal };
  }
  const target = parseAmount(src?.value);
  if (target === null) throw new BadRequest('Gain goal must be a number.', kind);
  const wrong = gainTargetError(kind, target, side);
  if (wrong) throw new BadRequest(wrong, kind);
  return { kind, field: kind, target };
}

/**
 * The price a goal is watched at: a price goal itself, a gain the price at
 * which it is reached (`goalForTarget`), worked out from `trade` as it stands,
 * `price`, the market's fresh price or null, and `fx`, today's rate as the
 * send will take it (`rateToday`). Refused, in the gain's own words, when no
 * price reaches it or the one that does is out of the market's range or
 * nowhere near its price now (`farFrom`, any price will do).
 */
function goalPriceFor(trade, asked, market, price, farFrom, fx) {
  const goal = goalForTarget(trade, asked.kind, asked.target, price, fx);
  if (asked.kind === 'price') {
    if (!goalNearPrice(goal, farFrom)) throw new BadRequest(goalFarText(market, farFrom), asked.field);
    return goal;
  }
  const gain = gainTargetText(asked.kind, asked.target);
  // Told apart from a gain no price reaches: a euro trade whose rate is not in
  // yet was told no price brought it +10%, as if the goal were the trouble.
  // Nor on the purchase's rate for want of today's, which the send marks
  // the trade at: the goal would be a whole currency move off.
  if (goal === null && fx === null) {
    throw new BadRequest(
      `Today's ${trade.borrow_currency} rate is not in yet, so a gain cannot be turned into a price: set the goal as a price instead.`,
      asked.field,
    );
  }
  if (goal === null && !gainKnown(trade, price, fx)) {
    throw new BadRequest(`The gain on this trade cannot be worked out yet: set the goal as a price instead.`, asked.field);
  }
  if (goal === null) throw new BadRequest(`No ${market} price brings this trade a ${gain} gain.`, asked.field);
  const at = `$${goal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (!goalInRange(goal, market)) {
    throw new BadRequest(`A ${gain} gain would need ${market} at ${at}, not a price it trades at.`, asked.field);
  }
  if (!goalNearPrice(goal, farFrom)) {
    const now = `$${farFrom.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    throw new BadRequest(`A ${gain} gain would need ${market} at ${at}, nowhere near its price now, ${now}.`, asked.field);
  }
  return goal;
}

app.put('/api/trades/:id/alert', async (req, res, next) => {
  try {
    const id = idParam(req.params.id);
    const trade = id === null ? undefined : selectOne.get(id, req.user.id);
    if (!trade) return res.status(404).json({ error: 'Trade not found.' });

    if (derive(trade).status !== STATUS.HOLDING) throw new BadRequest(notHeldText(trade), 'goal_price');

    // The same parser the browser uses, so "3,000" cannot mean one thing in
    // the form and another here.
    // To the cent, as every place that shows a goal prints it: kept whole,
    // 3449.996 was shown as $3,450.00 and did not fire with ETH at $3,450.00
    // from below, so the goal on screen was not the goal being watched.
    // A goal is a price in the trade's market: BTC's for a cbBTC trade.
    const market = marketOf(trade);
    // The window sends the market it was drawn in. One opened while the trade
    // held ETH and saved after its asset became cbBTC elsewhere stored the
    // $3,500 typed as an ETH goal as a BTC one, which fired at once. Optional,
    // so a caller that names no market is held to the trade's, as before.
    if (req.body?.market != null && req.body.market !== market) {
      throw new BadRequest('The trade changed since this window opened. Close it and open it again.', 'goal_price');
    }
    const asked = goalAsked(req.body, market, trade.side);

    // Before the save, not after: the direction is decided from this price, so
    // a goal set while the last quote is hours old would be read against the
    // wrong side of the market. `marketPrice` never throws and falls back to
    // the cache, so an unreachable service costs a moment and nothing else.
    // And today's rate for a gain, as the send will ask it (`rateToday`).
    const [quote, fx] = await Promise.all([marketPrice(market), asked.kind === 'price' ? {} : rateToday(trade)]);
    // Nor a thousand times off the price now (`goalNearPrice`): ETH's own range
    // starts at $1, so "3.500" was saved as a $3.50 goal. Any price will do to
    // catch that, a cached one too. Judged here, before the lock, for the
    // refusal's sake; a gain is worked out again inside it, from the trade as
    // it is then.
    goalPriceFor(trade, asked, market, freshPrice(quote), quote?.price, fx);

    // Asked again after the wait, which can be seconds: a sale recorded in the
    // meantime still had a goal saved on it - an armed alert on a sold trade -
    // and a delete made the insert fail its foreign key and answer 500.
    //
    // Inside the write's own immediate transaction, not before it. The save
    // waits for the write lock while the other copy of the app holds it, and
    // a trade deleted there in that wait failed the insert's foreign key all
    // the same - answered 409 "That wallet was deleted", about a wallet
    // nobody touched - while a sale recorded there left the window showing
    // an armed goal the next line closed.
    const saved = db
      .transaction(() => {
        const live = selectOne.get(id, req.user.id);
        if (!live) return null;
        if (derive(live).status !== STATUS.HOLDING) throw new BadRequest(notHeldText(live), 'goal_price');
        // Nor across a change of asset meanwhile: the price read above was the
        // other market's, and the goal was typed against it.
        if (marketOf(live) !== market) {
          throw new BadRequest('The trade changed while the alert was being saved. Try again.', 'goal_price');
        }
        // A stale quote is no price: the direction comes from what was paid, as
        // it does when no price could be had at all (`freshPrice`). A gain is
        // turned into its price from the row read under the lock: an edit to
        // the purchase in the wait moved the price it is reached at.
        // The rate was asked for the coin as it was: one changed meanwhile is
        // another trade's goal.
        if (live.borrow_currency !== trade.borrow_currency) {
          throw new BadRequest('The trade changed while the alert was being saved. Try again.', asked.field);
        }
        const fresh = freshPrice(quote);
        return saveAlert(live, goalPriceFor(live, asked, market, fresh, quote?.price, fx), fresh);
      })
      .immediate();
    if (!saved) return res.status(404).json({ error: 'Trade not found.' });
    // This trade was judged inside the lock above; any other goal an edit
    // elsewhere left armed on a trade that no longer holds is closed now, as
    // the sweep would close it.
    closeUnwatched();
    res.json(saved);
  } catch (err) {
    next(err);
  }
});

/** One alert, by its own id. */
app.delete('/api/alerts/:id', (req, res) => {
  const id = idParam(req.params.id);
  if (id === null || !deleteAlert(id, req.user.id)) {
    return res.status(404).json({ error: 'No such alert.' });
  }
  res.status(204).end();
});

/**
 * Everything, armed ones included. Answers with the count rather than 204,
 * because the only honest thing the interface can say afterwards is how many
 * went.
 *
 * A sweep can be away at Telegram while this lands. Its follow-up write then
 * matches nothing, which is correct: the message was already sent, and there is
 * no row left to record that on.
 */
//
// A strict path. Express routes ignore a trailing slash by default, so
// `DELETE /api/alerts/` - an alert id that came out empty - matched this rather
// than `/api/alerts/:id` and deleted every alert. It now falls to the JSON 404.
//
// `?through=<id>` deletes only up to the newest alert the page showed (see
// `deleteAllAlerts`). Digits only, like a trade id; anything else is refused
// rather than read as "everything".
app.delete(/^\/api\/alerts$/i, (req, res) => {
  const raw = req.query.through;
  if (raw !== undefined && !(typeof raw === 'string' && /^[1-9]\d*$/.test(raw))) {
    throw new BadRequest('Not an alert id.', 'through');
  }
  res.json({ deleted: deleteAllAlerts(req.user.id, raw === undefined ? null : Number(raw)) });
});

/*
 * A dry run. Proving the token and the chat id are right by waiting for ETH to
 * move is no way to find out they are wrong, so this sends one message now.
 *
 * It answers 200 even when the send fails, for the same reason the rate
 * endpoints above do: "Telegram would not take it" is a result this interface
 * is built to show, not a fault in this server.
 */
// Per account: one reader's test does not make another wait.
const lastTestAt = new Map();
const TEST_EVERY_MS = 10_000;

app.post('/api/alerts/test', async (req, res, next) => {
  try {
    const since = Date.now() - (lastTestAt.get(req.user.id) ?? 0);
    if (since < TEST_EVERY_MS) {
      return res.json({ ok: false, error: 'Give it a few seconds before testing again.' });
    }
    // To the reader's own alerts chat, the only one a test may reach.
    const chat = alertChatOf(req.user.id);
    if (!chat) return res.json({ ok: false, error: telegramView(req.user.id).reason });
    // Only a test that goes out counts: one refused for want of a chat made
    // the first test after linking one wait.
    lastTestAt.set(req.user.id, Date.now());
    const sent = await sendFollowing(
      `Test message from the ETH Roundtrip ledger. Price alerts will arrive here, in ${chat.title}.`,
      { chatId: chat.chat_id },
    );
    res.json({ ok: sent.ok, error: sent.error });
  } catch (err) {
    next(err);
  }
});

/**
 * The message a goal would send, shown in the window while it is being typed.
 *
 * Takes the goal as a query rather than reading a saved alert, because the
 * moment it is most worth reading is before anything has been saved. Answers
 * 200 with a null text when the goal is not a number yet, since a half typed
 * figure is an ordinary state of a form and not an error.
 */
app.get('/api/trades/:id/alert/preview', async (req, res, next) => {
  try {
    res.json(await alertPreview(req));
  } catch (err) {
    next(err);
  }
});

async function alertPreview(req) {
  const id = idParam(req.params.id);
  const trade = id === null ? undefined : selectOne.get(id, req.user.id);
  // Answered by the error handler as the route's own 404 was.
  if (!trade) throw Object.assign(new Error('Trade not found.'), { public: true, status: 404 });
  const market = marketOf(trade);

  // The save's own bounds, so the window never previews a goal it would refuse
  // - the trade's as well as the goal's. Without the status test a trade sold
  // while the window was open went on previewing a message the save then
  // refused, and one with no purchase read "Bought: - ETH".
  // Nor a goal typed in another market than the trade's now (see the save).
  const inMarket = req.query.market;
  if (derive(trade).status !== STATUS.HOLDING || (inMarket != null && inMarket !== '' && inMarket !== market)) {
    return { text: null, goal: null };
  }

  // The live price only settles which way the alert reads, and where a gain is
  // searched from; the message itself is written at the goal, because that is
  // the position it will describe when it goes out. Quoting today's price in
  // it read as a contradiction. A gain is worked out as the save works it out,
  // on a fresh price or else what was paid, so the price shown is the one saved.
  const quote = cachedMarketPrice(market);
  const now = quote?.price ?? null;
  let asked = null;
  let goal;
  try {
    // `goal` is the price, as this route took it before there were kinds.
    asked = goalAsked({ kind: req.query.kind, goal_price: req.query.goal, value: req.query.value }, market, trade.side);
    // Today's rate as the save asks it, so the price shown is the one saved;
    // cached after the first figure typed.
    const fx = asked.kind === 'price' ? {} : await rateToday(trade);
    goal = goalPriceFor(trade, asked, market, freshPrice(quote), now, fx);
  } catch (err) {
    if (!(err instanceof BadRequest)) throw err;
    // A half-typed figure is an ordinary state of a form and says nothing. A
    // gain no price reaches is said, as the save would say it: the window
    // cannot work that out for itself.
    return { text: null, goal: null, reason: asked && asked.kind !== 'price' ? err.message : null };
  }
  return {
    text: previewMessage(trade, goal, now),
    goal,
    // Which way it would wait, as the save decides it (`goalDirection`).
    direction: goalDirection(trade, goal, freshPrice(quote)),
  };
}

app.delete('/api/trades/:id', (req, res) => {
  const id = idParam(req.params.id);
  const info = id === null ? { changes: 0 } : prepare('DELETE FROM trades WHERE id = ? AND user_id = ?').run(id, req.user.id);
  if (info.changes === 0) return res.status(404).json({ error: 'Trade not found.' });
  res.status(204).end();
});

/* --------------------------------------------------------------- telegram */

/**
 * The reader's linked chats, and the means to link another (tglinks.js): a
 * code to send the bot, with the t.me links that send it by themselves - in a
 * private chat (`start`) or into a group (`startgroup`). The bot's username is
 * asked of Telegram once; without it the code is still shown, to type.
 */
const TG_CODE_EVERY_MS = 3_000;
const lastCodeAt = new Map();

app.get('/api/me/telegram', async (req, res, next) => {
  try {
    // `codeOpen`: whether a link code of this account is still waiting. A code
    // sent from a chat already linked is spent with no new chat to show, and
    // the page went on offering it for its ten minutes.
    // `codeExpiresAt` names which code: a page whose code was voided by a newer
    // one, made in another tab, kept offering it for ten minutes, since some
    // code was open.
    const codeExpiresAt = openCodeExpiry(req.user.id);
    res.json({
      ...telegramView(req.user.id),
      chats: linksOf(req.user.id),
      codeOpen: Boolean(codeExpiresAt),
      codeExpiresAt,
      botName: await botUsername(),
    });
  } catch (err) {
    next(err);
  }
});

app.post('/api/me/telegram/code', async (req, res, next) => {
  try {
    if (!telegramConfig().configured) throw new BadRequest(telegramConfig().reason, 'telegram');
    // A linked chat answers for the account and can take its alerts, so a
    // code asks for recent proof, as adding a passkey does.
    needRecentAuth(req);
    // Ten tries an hour (`link:user`), then the gap: the gap alone let a code
    // be made every three seconds for as long as anyone liked.
    limit('link:user', req.user.id);
    if (Date.now() - (lastCodeAt.get(req.user.id) ?? 0) < TG_CODE_EVERY_MS) {
      throw new BadRequest('Give it a few seconds before asking for another code.', 'telegram');
    }
    lastCodeAt.set(req.user.id, Date.now());
    const { code, expiresAt, expiresInMs } = newLinkCode(req.user.id);
    const bot = await botUsername();
    const privateUrl = bot ? `https://t.me/${bot}?start=${code}` : null;
    const groupUrl = bot ? `https://t.me/${bot}?startgroup=${code}` : null;
    // `known`: the chats linked as the code was made, for the page to tell a
    // chat this code links from one linked a moment before (its own list lags
    // a tick). `expiresInMs`, so it times the code on its own clock, not by
    // the server's `expiresAt`: a computer ten minutes fast never saw one.
    res.json({
      code,
      expiresAt,
      expiresInMs,
      known: linksOf(req.user.id).map((c) => c.id),
      botName: bot,
      privateUrl,
      groupUrl,
      privateQr: linkQr(privateUrl),
      groupQr: linkQr(groupUrl),
    });
  } catch (err) {
    next(err);
  }
});

app.put('/api/me/telegram/:id/alerts', (req, res) => {
  const id = idParam(req.params.id);
  // Where the alerts go is a way to read them: recent proof, as for a code.
  needRecentAuth(req);
  if (id === null || !chooseAlertChat(req.user.id, id)) return res.status(404).json({ error: 'No such chat.' });
  res.json({ ...telegramView(req.user.id), chats: linksOf(req.user.id) });
});

app.delete('/api/me/telegram/:id', (req, res) => {
  const id = idParam(req.params.id);
  if (id === null || !unlink(req.user.id, id)) return res.status(404).json({ error: 'No such chat.' });
  res.json({ ...telegramView(req.user.id), chats: linksOf(req.user.id) });
});

/* ---------------------------------------------------------------- wallets */

/*
 * The addresses kept on the Wallets tab (`wallets` in db.js). Each write runs in an
 * immediate transaction, so its checks for a duplicate and the write itself
 * hold the write lock together: the other copy of the app cannot save the same
 * address, or the same name, between the two, and a duplicate is answered with
 * the sentence below rather than a constraint error as a 500.
 */
// Each account's own, by the same rule as trades: another account's wallet is
// not found, and its name or address takes nothing from this one's.
const selectWallets = prepare('SELECT * FROM wallets WHERE user_id = ? ORDER BY name COLLATE NOCASE, id');
const selectWallet = prepare('SELECT * FROM wallets WHERE id = ? AND user_id = ?');
const walletAt = prepare('SELECT * FROM wallets WHERE user_id = ? AND network = ? AND address = ?');
const walletNamed = prepare('SELECT * FROM wallets WHERE user_id = ? AND name = ? COLLATE NOCASE');

const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

/** The name a request asks for, as it is stored, or a 400 naming the field. */
function walletNameIn(body) {
  const error = walletNameError(body.name);
  if (error) throw new BadRequest(error, 'name');
  return walletName(body.name);
}

/** Names are how a wallet will be picked, so two cannot share one in any case. */
function refuseTakenName(name, ownId, owner) {
  const other = walletNamed.get(owner, name);
  if (other && other.id !== ownId) throw new BadRequest(`Another address is already called "${other.name}".`, 'name');
}

app.get('/api/wallets', (req, res) => res.json({ wallets: selectWallets.all(req.user.id) }));

app.post('/api/wallets', (req, res) => {
  const body = bodyOf(req);
  const network =
    body.network === undefined ? NETWORKS[0] : typeof body.network === 'string' ? body.network.trim().toLowerCase() : '';
  // Absent is Ethereum, for a caller from before chains could be picked; the
  // page's form makes its reader pick one.
  if (!NETWORKS.includes(network)) {
    throw new BadRequest(`Pick a chain: ${NETWORKS.map((n) => NETWORK_META[n].label).join(', ')}.`, 'network');
  }
  // In the form's order, so the first field it flags is the first one wrong.
  // The chain first: it says how the address is read (base58 on Solana).
  const name = walletNameIn(body);
  const parsed = parseAddress(body.address, network);
  if (parsed.error) throw new BadRequest(parsed.error, 'address');

  const row = db
    .transaction(() => {
      const same = walletAt.get(req.user.id, network, parsed.address);
      if (same) {
        throw new BadRequest(`That address is already saved on ${NETWORK_META[network].label}, as "${same.name}".`, 'address');
      }
      refuseTakenName(name, null, req.user.id);
      const now = new Date().toISOString();
      const info = prepare(
        'INSERT INTO wallets (user_id, network, address, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(req.user.id, network, parsed.address, name, now, now);
      return selectWallet.get(info.lastInsertRowid, req.user.id);
    })
    .immediate();
  res.status(201).json(row);
});

/**
 * A new name, and nothing else. The address is what trades will be linked by,
 * so changing it in place would move every one of them to another wallet
 * unseen: it is deleted and added again instead.
 *
 * `base` is the name the page showed when Rename was pressed. Renamed in the
 * meantime from another tab, the save is refused with the name as it is now,
 * as a stage save is (`changedSince`), rather than writing over it unseen.
 */
app.patch('/api/wallets/:id', (req, res) => {
  const id = idParam(req.params.id);
  if (id === null) return res.status(404).json({ error: 'No such address.' });
  const body = bodyOf(req);
  for (const key of ['address', 'network']) {
    if (Object.prototype.hasOwnProperty.call(body, key)) {
      throw new BadRequest("An address can't be changed: delete it and add it again.", key);
    }
  }
  const name = walletNameIn(body);
  const base = body.base && typeof body.base === 'object' && !Array.isArray(body.base) ? body.base : null;

  const row = db
    .transaction(() => {
      const current = selectWallet.get(id, req.user.id);
      if (!current) return null;
      if (base && Object.prototype.hasOwnProperty.call(base, 'name') && base.name !== current.name) {
        throw new Conflict(
          `This address was renamed elsewhere after you pressed Rename: it is now "${current.name}". ` +
            'Your name is still here; save again to replace it.',
          'name',
          current,
          (r) => r,
        );
      }
      if (name === current.name) return current;
      refuseTakenName(name, id, req.user.id);
      prepare('UPDATE wallets SET name = ?, updated_at = ? WHERE id = ? AND user_id = ?').run(name, new Date().toISOString(), id, req.user.id);
      return selectWallet.get(id, req.user.id);
    })
    .immediate();
  if (!row) return res.status(404).json({ error: 'No such address.' });
  res.json(row);
});

/**
 * Refused while a trade is linked to the wallet: the trade would lose it
 * unseen. Said in words, naming the trades, inside the same immediate
 * transaction as the delete; the foreign key on `trades.wallet_id` still holds
 * if the other copy links one in between (the error handler answers that).
 */
app.delete('/api/wallets/:id', (req, res) => {
  const id = idParam(req.params.id);
  const gone = () => res.status(404).json({ error: 'No such address.' });
  if (id === null) return gone();
  const deleted = db
    .transaction(() => {
      const w = selectWallet.get(id, req.user.id);
      if (!w) return false;
      const used = prepare('SELECT id FROM trades WHERE wallet_id = ? ORDER BY id DESC').all(id).map((t) => t.id);
      if (used.length) {
        const shown = used.slice(0, 5).map((t) => `#${t}`).join(', ');
        const more = used.length > 5 ? ` and ${used.length - 5} more` : '';
        throw new Conflict(
          `${w.name} is linked to ${used.length} trade${used.length === 1 ? '' : 's'} (${shown}${more}). ` +
            'Pick another wallet, or none, on their Borrowed card first.',
          'wallet_id',
          { ...w, trades: used.length },
          (r) => r,
        );
      }
      return prepare('DELETE FROM wallets WHERE id = ? AND user_id = ?').run(id, req.user.id).changes === 1;
    })
    .immediate();
  if (!deleted) return gone();
  res.status(204).end();
});

/* ----------------------------------------------------------- transactions */

/*
 * The transaction behind each stage of a trade (`stage_tx` in db.js), for
 * Wallets > Onchain Data: found on Etherscan once and kept, or pasted.
 */
const selectStageTx = prepare('SELECT * FROM stage_tx WHERE trade_id = ? AND stage = ?');
const txView = (row) => ({ hash: row.hash, source: row.source, found_at: row.found_at });
const STAGE_NAMES = { borrow: 'loan', buy: 'purchase', sell: 'sale', repay: 'repayment' };

app.get('/api/stage-txs', (req, res) => {
  const out = {};
  for (const row of prepare('SELECT s.* FROM stage_tx s JOIN trades t ON t.id = s.trade_id WHERE t.user_id = ?').all(req.user.id)) {
    (out[row.trade_id] ??= {})[row.stage] = txView(row);
  }
  res.json(out);
});

/** The trade and stage a request names, or null after answering 404. */
function txTarget(req, res) {
  const id = idParam(req.params.id);
  const stage = req.params.stage;
  const trade = id === null || !TX_STAGES.includes(stage) ? null : selectOne.get(id, req.user.id);
  if (!trade) {
    res.status(404).json({ error: 'No such trade or stage.' });
    return null;
  }
  return { trade, stage };
}

/**
 * The hashes other trades already hold, at any stage: never offered again. A
 * transaction is one stage of one trade; excluded only from the same stage,
 * one trade's purchase was linked as another's repayment.
 *
 * Other trades *of the same account* (`OWN_PEERS`). Two accounts can watch
 * the same address, and one's hashes must neither hide a transaction from the
 * other nor be named to it ("already the purchase of trade #12").
 */
const OWN_PEERS = 'trade_id IN (SELECT id FROM trades WHERE user_id = (SELECT user_id FROM trades WHERE id = @trade))';
function claimedHashes(tradeId) {
  return new Set(
    prepare(`SELECT hash FROM stage_tx WHERE trade_id != @trade AND ${OWN_PEERS}`).all({ trade: tradeId }).map((r) => r.hash),
  );
}

// One search per trade and stage at a time: a second click, or a second tab,
// waits for the first rather than asking Etherscan the same thing again.
const txSearches = new Map();

// And one account's searches and checks one at a time, behind each other.
// Every account shares one Etherscan key and one Solana node, and their queue
// is first come first served: an account scanning a hundred stages at once
// would otherwise hold everyone else's magnifier behind all of it. The page's
// own scan already goes a stage at a time, so this costs it nothing.
const userChains = new Map();
function oneAtATime(userId, fn) {
  const run = (userChains.get(userId) ?? Promise.resolve()).then(() => fn());
  const tail = run.then(
    () => {},
    () => {},
  );
  userChains.set(userId, tail);
  tail.then(() => {
    if (userChains.get(userId) === tail) userChains.delete(userId);
  });
  return run;
}

/** The chain of a wallet by id, or null for none. */
function chainOfWallet(id) {
  return id == null ? null : (prepare('SELECT network FROM wallets WHERE id = ?').get(id)?.network ?? null);
}

/**
 * The trade's own pasted hashes, by stage: what a loan's or repayment's tie is
 * settled against. Pasted only. A searched one may itself have been a guess
 * between equal fits, and that doubt is not stored, so it is worked out again
 * with its doubt, which the loan then carries; taken as fact, a guessed
 * purchase made the loan it settled read as certain.
 */
function ownHashes(tradeId) {
  return Object.fromEntries(
    prepare("SELECT stage, hash FROM stage_tx WHERE trade_id = ? AND source = 'manual'").all(tradeId).map((r) => [r.stage, r.hash]),
  );
}

/**
 * Forget the searched hash that was settled by this stage's, now changed: a
 * long's loan by its purchase, a short's by its sale (`anchorsOf`).
 */
// Only ever called for a trade its route has already found as the reader's.
function dropDependent(tradeId, stage) {
  const trade = prepare('SELECT * FROM trades WHERE id = ?').get(tradeId);
  const dependent = Object.entries(anchorsOf(trade)).find(([, anchor]) => anchor === stage)?.[0];
  if (!dependent) return 0;
  return prepare("DELETE FROM stage_tx WHERE trade_id = ? AND stage = ? AND source = 'search'").run(tradeId, dependent).changes;
}

const takenBy = (hash, tradeId) =>
  prepare(`SELECT trade_id, stage FROM stage_tx WHERE hash = @hash AND trade_id != @trade AND ${OWN_PEERS}`).get({ hash, trade: tradeId });

/**
 * The trade's own hashes at its other stages: never found again for this one.
 * Only other trades' were left out, and a repayment with no plain transfer to
 * find (repaid with collateral, or from another wallet) was stored as the
 * trade's own purchase, which moves the coin out within 0.05% of it. A paste
 * may still name one transaction for two stages - a loop contract can borrow
 * and swap in one - since its reader vouched for it.
 */
function ownElsewhere(tradeId, stage) {
  return new Set(prepare('SELECT hash FROM stage_tx WHERE trade_id = ? AND stage != ?').all(tradeId, stage).map((r) => r.hash));
}

/**
 * The purchases and sales recorded on a wallet, this trade's own included,
 * with the coin each was in, as the search reads a swap: none of them is a
 * loan or repayment. A repayment searched before its purchase took the
 * purchase - coin out, asset in - when no plain repayment transfer existed;
 * one searched before another loop's purchase took that loop's. Every coin,
 * not the trade's alone: a short's loan brings its asset in, as any purchase
 * of it does, and a short in EURC took a long's purchase made in USDC for its
 * loan. The search compares a long's loan only with swaps in its own coin.
 */
function walletSwaps(trade) {
  return swapsOf(prepare('SELECT * FROM trades WHERE wallet_id = ? AND user_id = ?').all(trade.wallet_id, trade.user_id));
}

/** Who holds `hash`, other than this trade's own `stage`: what a search may not store over. */
const heldBesides = (hash, tradeId, stage) =>
  prepare(`SELECT trade_id, stage FROM stage_tx WHERE hash = @hash AND NOT (trade_id = @trade AND stage = @stage) AND ${OWN_PEERS}`).get({
    hash,
    trade: tradeId,
    stage,
  });

/**
 * Whether an edit keeps a stage's searched hash after all: it wrote only that
 * stage's own figures (`FIGURE_KEYS`), and wrote them as the transaction moved
 * them, by the read a check already made (`matchesChain`). Onchain Data's Use
 * button saves the chain's figure, and dropping the hash that figure came from
 * sent the stage back to its magnifier. Any other change - a date, the wallet,
 * the coin, the figures of the stage it was settled against - drops it, as
 * before: those are what it was found by.
 */
function keepsChainHash(before, after, stage, patch) {
  const changed = txBasis(stage, before).filter((k) => k in patch && basisValue(k, patch) !== basisValue(k, before));
  if (!changed.length || !changed.every((k) => FIGURE_KEYS[stage].includes(k))) return false;
  const row = selectStageTx.get(before.id, stage);
  if (!row || row.source !== 'search' || after.wallet_id == null) return false;
  const wallet = selectWallet.get(after.wallet_id, before.user_id);
  return Boolean(wallet) && matchesChain(after, stage, wallet, row.hash, changed);
}

async function searchAndStore(trade, stage, wallet) {
  // Twice at most: a hash another trade took while this one searched is
  // searched past, as it would have been had it been taken first; and a
  // purchase or sale pasted meanwhile is searched against, as it would have
  // been had it been pasted first.
  const anchor = anchorsOf(trade)[stage];
  for (let pass = 0; pass < 2; pass += 1) {
    const own = ownHashes(trade.id);
    const r = await findStageTx(
      trade, stage, wallet, claimedHashes(trade.id), own, ownElsewhere(trade.id, stage), walletSwaps(trade),
    );
    if (!r.found) return r;
    // Seconds have passed. Stored only if what the search went by is
    // unchanged, if no other trade took that hash meanwhile - the hashes it
    // excluded were read before the wait, and two magnifiers pressed together
    // linked one loan to both trades - and if nothing was stored for this
    // stage meanwhile, by a paste or the other copy, which then stands and is
    // what is answered.
    const out = db
      .transaction(() => {
        const now = selectOne.get(trade.id, trade.user_id);
        if (!now) return { found: false, reason: 'The trade was deleted while it was being searched.' };
        if (txBasis(stage, trade).some((k) => basisValue(k, now) !== basisValue(k, trade))) {
          return { found: false, reason: 'The trade was edited while it was being searched. Search again.' };
        }
        // The loan or repayment was settled against the pasted purchase or
        // sale as it was read before the wait. Pasted, replaced or forgotten
        // since, this is not its answer: a loan searched while its purchase
        // was pasted was stored from the guessed purchase, beside the pasted
        // one, and the paste's `dropDependent` had found no loan to drop yet.
        if (anchor && (ownHashes(trade.id)[anchor] ?? null) !== (own[anchor] ?? null)) {
          return { again: `The ${STAGE_NAMES[anchor]}'s hash changed while this was searched. Search again.` };
        }
        const taken = heldBesides(r.hash, trade.id, stage);
        if (taken) {
          const whose = taken.trade_id === trade.id ? `this trade's ${STAGE_NAMES[taken.stage]}` : `trade #${taken.trade_id}`;
          return { again: `That transaction was linked to ${whose} while this one was searched. Search again.` };
        }
        prepare(
          'INSERT INTO stage_tx (trade_id, stage, hash, source, found_at) VALUES (?, ?, ?, ?, ?) ' +
            'ON CONFLICT (trade_id, stage) DO NOTHING',
        ).run(trade.id, stage, r.hash, 'search', new Date().toISOString());
        const row = selectStageTx.get(trade.id, stage);
        const mine = row.hash === r.hash;
        return { found: true, ...txView(row), at: mine ? r.at : null, others: mine ? r.others : 0 };
      })
      .immediate();
    if (!out.again) return out;
    if (pass === 1) return { found: false, reason: out.again };
  }
  return { found: false, reason: 'The search failed. Try again.' };
}

/**
 * Find a stage's transaction: the stored one when there is one - found once,
 * never asked for again - otherwise a search. Found or not, the answer is
 * 200: not finding one is a result the card shows, as the rate endpoints do.
 */
app.post('/api/trades/:id/tx/:stage/find', async (req, res, next) => {
  try {
    const target = txTarget(req, res);
    if (!target) return;
    const { trade, stage } = target;
    const stored = selectStageTx.get(trade.id, stage);
    if (stored) return res.json({ found: true, ...txView(stored) });
    if (!stageRecorded(trade, stage)) throw new BadRequest(`Record the ${STAGE_NAMES[stage]} before searching for it.`, 'stage');
    if (trade.wallet_id == null) throw new BadRequest('Link a wallet on the Borrowed card first.', 'wallet_id');
    const wallet = selectWallet.get(trade.wallet_id, req.user.id);
    const key = `${trade.id}:${stage}`;
    let run = txSearches.get(key);
    if (!run) {
      run = oneAtATime(req.user.id, () => searchAndStore(trade, stage, wallet)).finally(() => txSearches.delete(key));
      txSearches.set(key, run);
    }
    res.json(await run);
  } catch (err) {
    next(err);
  }
});

/**
 * Check a stage against its stored transaction: what the chain says it moved
 * (`stageFigures`) and anything else the audit's rules find (`auditStage`),
 * worked out afresh against the trade as it is now, so an edit re-checks at
 * once, from a transaction read once for the process (`readTx`). Answered 200
 * whatever the outcome, as a search is: `{ checked: true, hash, verdict, at,
 * figures, issues }`, or `{ checked: false, hash, reason, kind }` when the
 * transaction could not be read - never as matching. `issues` are the
 * audit's notes about anything but the figures and the date, which the page
 * draws itself (the date on its reader's calendar).
 */
/**
 * What the transaction cost the wallet in gas, for the hint under its Costs &
 * Fees field: `{ eth, usd }`, `usd` at ETH's close on the transaction's UTC day
 * (null until that close is out, or when it cannot be had), or null when the
 * wallet did not pay it. Never written into the trade: a swap's fee also holds
 * the DEX's own, which no receipt states.
 */
async function gasPaid(tx) {
  if (!Number.isFinite(tx?.gasEth)) return null;
  const day = new Date(tx.at).toISOString().slice(0, 10);
  const { prices } = await closingPrices(day, ['ETH']);
  return { eth: tx.gasEth, usd: Number.isFinite(prices.ETH) ? asPrinted(tx.gasEth * prices.ETH) : null };
}

app.get('/api/trades/:id/tx/:stage/check', async (req, res, next) => {
  try {
    const target = txTarget(req, res);
    if (!target) return;
    const { trade, stage } = target;
    const stored = selectStageTx.get(trade.id, stage);
    if (!stored) return res.status(404).json({ error: 'No transaction is stored for that stage.' });
    // A hash is deleted with its trade's wallet, so this is the other copy
    // having just done so.
    const wallet = trade.wallet_id == null ? null : selectWallet.get(trade.wallet_id, req.user.id);
    if (!wallet) throw new BadRequest('Link a wallet on the Borrowed card first.', 'wallet_id');
    const network = networkOf(wallet);
    const label = NETWORK_META[network].label;
    const { hash } = stored;
    const tx = await oneAtATime(req.user.id, () => readTx(network, hash, wallet.address, req.user.id));
    if (tx?.reason) return res.json({ checked: false, hash, reason: tx.reason, ...(tx.kind ? { kind: tx.kind } : {}) });
    if (tx?.missing) {
      return res.json({
        checked: false,
        hash,
        reason: `The ${label} node knows no such transaction: it may keep no history that far back. Look it up on the explorer.`,
      });
    }
    // The read can take seconds: judged against the trade as it is after it.
    const now = selectOne.get(trade.id, req.user.id);
    if (!now) return res.status(404).json({ error: 'No such trade or stage.' });
    if (now.wallet_id !== wallet.id) {
      return res.json({ checked: false, hash, reason: "The trade's wallet was changed while this was checked. Check again." });
    }
    if (tx === null) {
      return res.json({
        checked: true, hash, verdict: 'wrong', at: null, figures: [], issues: [{ level: 'wrong', note: `no such transaction on ${label}` }],
      });
    }
    const audit = auditStage(now, stage, wallet, tx, walletSwaps(now));
    res.json({
      checked: true,
      hash,
      verdict: audit.verdict,
      at: new Date(tx.at).toISOString(),
      figures: audit.verdict === 'unchecked' || !stageRecorded(now, stage) ? [] : stageFigures(now, stage, wallet, tx),
      issues: audit.issues.filter((i) => i.kind === 'other').map(({ level, note }) => ({ level, note })),
      gas: await gasPaid(tx),
    });
  } catch (err) {
    next(err);
  }
});

/** A hash pasted by hand, kept over anything stored: its reader vouched for it. */
app.put('/api/trades/:id/tx/:stage', (req, res) => {
  const target = txTarget(req, res);
  if (!target) return;
  const { trade, stage } = target;
  if (!stageRecorded(trade, stage)) throw new BadRequest(`Record the ${STAGE_NAMES[stage]} first.`, 'stage');
  // A hash is a transaction on one chain, the trade's wallet's: with no
  // wallet, its link would guess one.
  if (trade.wallet_id == null) throw new BadRequest('Link a wallet on the Borrowed card first: a hash is on its chain.', 'wallet_id');
  // Read for that chain: an EVM hash lowercase, a Solana signature exactly as
  // pasted - lowercased, it named a transaction that does not exist.
  const chain = chainOfWallet(trade.wallet_id);
  const parsed = parseTxHash(bodyOf(req).hash, chain);
  if (parsed.error) throw new BadRequest(parsed.error, 'hash');
  const { hash } = parsed;
  const row = db
    .transaction(() => {
      // The checks above again, on the trade as it is inside the lock: the
      // other copy of the app can undo the stage, unlink the wallet, move it
      // to another chain or delete the trade in between. Unchecked, a hash was
      // kept on a trade with no wallet, and one on a deleted trade failed its
      // foreign key, answered as a wallet deleted.
      const now = selectOne.get(trade.id, req.user.id);
      if (!now) return null;
      if (!stageRecorded(now, stage)) throw new BadRequest(`Record the ${STAGE_NAMES[stage]} first.`, 'stage');
      if (now.wallet_id == null) {
        throw new BadRequest('Link a wallet on the Borrowed card first: a hash is on its chain.', 'wallet_id');
      }
      if (chainOfWallet(now.wallet_id) !== chain) {
        throw new BadRequest("The trade's wallet moved to another chain just now. Paste the hash again.", 'hash');
      }
      const other = takenBy(hash, trade.id);
      if (other) {
        throw new BadRequest(`That transaction is already the ${STAGE_NAMES[other.stage]} of trade #${other.trade_id}.`, 'hash');
      }
      // A loan or repayment found by way of the purchase or sale this
      // replaces was settled against the old one.
      if (selectStageTx.get(trade.id, stage)?.hash !== hash) dropDependent(trade.id, stage);
      // A purchase or sale pasted onto the transaction a search stored as the
      // trade's loan or repayment: that one was wrong, since a search never
      // takes a recorded swap for either, and a purchase pasted beside the
      // repayment a search had taken it for left both. Not the other way: a
      // repayment pasted onto a found purchase may be one transaction doing
      // both, and a pasted one stands - its reader vouched for it.
      const swapStage = stage === 'buy' || stage === 'sell';
      for (const { stage: was } of swapStage
        ? prepare(
            "SELECT stage FROM stage_tx WHERE trade_id = ? AND stage IN ('borrow', 'repay') AND hash = ? AND source = 'search'",
          ).all(trade.id, hash)
        : []) {
        prepare('DELETE FROM stage_tx WHERE trade_id = ? AND stage = ?').run(trade.id, was);
        dropDependent(trade.id, was);
      }
      prepare(
        'INSERT INTO stage_tx (trade_id, stage, hash, source, found_at) VALUES (?, ?, ?, ?, ?) ' +
          "ON CONFLICT (trade_id, stage) DO UPDATE SET hash = excluded.hash, source = 'manual', found_at = excluded.found_at",
      ).run(trade.id, stage, hash, 'manual', new Date().toISOString());
      return selectStageTx.get(trade.id, stage);
    })
    .immediate();
  if (!row) return res.status(404).json({ error: 'No such trade or stage.' });
  res.json(txView(row));
});

app.delete('/api/trades/:id/tx/:stage', (req, res) => {
  const target = txTarget(req, res);
  if (!target) return;
  // `?hash=` is the one the page showed and asked about. Forgetting whatever
  // was stored now lost a hash pasted from another tab meanwhile, unseen, and
  // the loan or repayment found by way of it. Without it, as before.
  const shown = typeof req.query.hash === 'string' && req.query.hash ? req.query.hash : null;
  const info = db
    .transaction(() => {
      const row = selectStageTx.get(target.trade.id, target.stage);
      if (!row) return { gone: 0 };
      if (shown !== null && row.hash !== shown) return { moved: row };
      const gone = prepare('DELETE FROM stage_tx WHERE trade_id = ? AND stage = ?').run(target.trade.id, target.stage).changes;
      if (gone) dropDependent(target.trade.id, target.stage);
      return { gone };
    })
    .immediate();
  if (info.moved) {
    return res.status(409).json({
      error: `The ${STAGE_NAMES[target.stage]}'s hash was changed elsewhere since this page showed it, so nothing was forgotten.`,
      current: txView(info.moved),
    });
  }
  if (info.gone === 0) return res.status(404).json({ error: 'No transaction is stored for that stage.' });
  res.status(204).end();
});

/**
 * Anything reaching here matched no route and no file on disk.
 *
 * An API caller gets JSON, because every other answer from /api is JSON and
 * handing a client an HTML page is a confusing way to say "no such path". A
 * browser gets the same page nginx serves for a missing public file, so the two
 * layers agree on what a missing page looks like.
 *
 * This sits after every route and before the error handler below on purpose.
 * Earlier and it would answer for the static mounts before they could; after
 * the error handler and it would never run at all, since Express dispatches a
 * four argument handler only when something has thrown.
 */
app.use((req, res, next) => {
  // `/api` exactly, as well as anything under it. Matching only the trailing
  // slash handed an API caller the browser's HTML error page for the one path
  // most likely to be typed by hand.
  // Any case, as the routes and the guards above match it: `/API/nope` was
  // handed the HTML page while `/API/version` answered JSON.
  const p = req.path.toLowerCase();
  if (p === '/api' || p.startsWith('/api/')) {
    return res.status(404).json({ error: 'No such endpoint.' });
  }
  res.status(404).sendFile(path.join(root, 'landing', '404.html'), (err) => {
    // The page is part of the repo, so a failure here means a broken checkout
    // rather than a bad request. Fall back to something rather than hanging.
    if (err) next(err);
  });
});

app.use((err, _req, res, _next) => {
  // Refusals from auth.js, written for the reader: a wrong field, too many
  // tries, a change that needs the password again.
  if (err && err.public && Number.isInteger(err.status)) {
    // `auth`: signed out under the request (`signedOut`), so the page goes to
    // sign in as it does on the gate's own 401.
    return res
      .status(err.status)
      .json({ error: err.message, field: err.field, reauth: err.reauth || undefined, auth: err.auth || undefined });
  }
  if (err instanceof BadRequest) {
    return res.status(400).json({ error: err.message, field: err.field });
  }
  if (err instanceof Conflict) {
    return res.status(409).json({ error: err.message, field: err.field, current: err.view(err.current) });
  }
  // express.json() rejects unparseable bodies with a SyntaxError.
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ error: 'That request body was not valid JSON.' });
  }
  // An oversized body is the caller's problem, not a server fault.
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'That request body was too large.' });
  }
  // `trades.wallet_id` naming a wallet that is no longer there, or a wallet
  // deleted from under a trade: each checked first, so only the other copy of
  // the app, acting between that check and the write - a wallet deleted while
  // a new trade's rate was looked up - gets here. Not a server fault.
  if (err && err.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
    return res.status(409).json({
      error: 'That wallet was deleted or linked elsewhere just now. Reload, then try again.',
      field: 'wallet_id',
    });
  }
  // A second instance on the same file held the write lock for longer than the
  // busy timeout. Reporting that as a 500 read as data loss.
  if (err && typeof err.code === 'string' && err.code.startsWith('SQLITE_BUSY')) {
    return res.status(503).json({
      error: 'The ledger is busy, probably a second copy of the app writing to it. Try again.',
    });
  }
  // Anything else Express or the body parser already judged the caller's fault:
  // a path that is not valid percent-encoding, a body compressed in a way it
  // is not. Both are tagged 4xx and were answered 500, read as a server fault.
  if (err && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: 'That request could not be read.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

/**
 * The day this process counts to, said at startup. Interest, days held and
 * the bot's replies are worked out on the server's own calendar (`todayISO`),
 * the page's on the reader's: on a VPS left on UTC, /holding and /summary
 * counted a day's interest less than the page from midnight to 1am in Rome
 * (2am in summer). `TZ=Europe/Rome` in the service puts both on one calendar;
 * the hint shows only while the server is on UTC, where it is most likely
 * unset rather than chosen.
 */
function calendarNote() {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const utc = /^(Etc\/)?(UTC|GMT|UCT|Universal|Zulu)$/.test(zone);
  return (
    `Dates: today is ${todayISO()} on ${zone} time.` +
    (utc ? ' Set TZ in the service to your own zone (TZ=Europe/Rome) so the bot counts days as the page does.' : '')
  );
}

// Loopback only. Even with accounts, the app is meant to sit behind nginx,
// which holds the certificate; nothing else on the network should reach it.
const server = app.listen(PORT, '127.0.0.1', () => {
  console.log(`ETH Roundtrip v${pkg.version} running at http://localhost:${PORT}`);
  const oldNames = oldSettingsNote();
  if (oldNames) console.log(oldNames);
  console.log(calendarNote());
  // Started here rather than at import, so the port being taken below cannot
  // leave a poller running in a process that is on its way out.
  reportConfig();
  console.log(
    `Accounts: sign-up is ${accounts.registrationEnabled ? 'open' : 'closed'}; links in email point at ${accounts.baseUrl}` +
      (setting('MAIL_DIR')
        ? `; email is written to ${setting('MAIL_DIR')}, not sent.`
        : accounts.mail.configured
          ? '.'
          : '; email is not configured (GMAIL_USER, GMAIL_APP_PASSWORD), so none is sent.'),
  );
  startAuthSweeper();
  // Alerts left armed on trades sold before alerts were closed on a sale.
  const closed = closeUnwatched();
  if (closed) console.log(`Closed ${closed} alert${closed === 1 ? '' : 's'} on trades no longer holding what they bought.`);
  startAlertPoller();
  startBotPoller();
  startFxRefresher();
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Try ./runETHRoundTrip.sh, which picks a free one.`);
  } else {
    console.error(err);
  }
  stopAlertPoller();
  stopBotPoller();
  stopFxRefresher();
  stopAuthSweeper();
  closeDb();
  process.exit(1);
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n${signal} received, shutting down.`);
  // Before the database closes, or a tick landing mid-shutdown finds the
  // connection gone. The bot poller also aborts its long poll here, without
  // which stopping would wait out the rest of a fifty second request.
  stopAlertPoller();
  stopBotPoller();
  stopFxRefresher();
  stopAuthSweeper();
  // A sweep mid-send is let finish before the database closes, so its result
  // is written: closed under it, an alert claimed as fired stayed fired though
  // the send failed or never completed (`alertSweepDone`). So is a bot batch
  // being answered: its offset is already confirmed, so commands cut off here
  // are never handed out again (`botTickDone`). A send gives up after ten
  // seconds, so twelve is enough to wait.
  const finish = async () => {
    await Promise.race([
      Promise.all([alertSweepDone(), botTickDone()]),
      new Promise((r) => setTimeout(r, 12_000).unref()),
    ]);
    // A send's result refused earlier, written while there is still a ledger
    // to write it to: left for the next sweep, it went with the process.
    writeOwedResults();
    closeDb();
    process.exit(0);
  };
  server.close(finish);
  // Do not let a hung connection hold the database open indefinitely - but
  // later than the sweep above may take, or this would cut it short.
  setTimeout(() => {
    closeDb();
    process.exit(0);
  }, 13_000).unref();
}

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal));
process.on('uncaughtException', (err) => {
  console.error(err);
  stopAlertPoller();
  stopBotPoller();
  stopFxRefresher();
  closeDb();
  process.exit(1);
});

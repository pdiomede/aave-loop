import crypto from 'node:crypto';
import net from 'node:net';
import { promisify } from 'node:util';
import express from 'express';
import { db, prepare } from './db.js';
import { accountConfig } from './config.js';
import { setting } from './env.js';
import { intervalMs } from './lib/calc.js';
import { normalEmail } from './lib/input.js';
import { canSendMail, sendMail } from './mail.js';

/**
 * Accounts, since 4.0.0: who is asking, and the routes that let them in.
 *
 * Until then nginx's basic auth was the ledger's only door, and everything
 * behind it was one person's. Now the app signs people in itself and every
 * request to /api carries a session, from which - and only from which - the
 * server takes whose trades it may read. Nothing a request sends names a user.
 *
 * Server-only, at the root with the other modules that hold secrets.
 *
 * The rules, each of which a check in scripts/check-auth.mjs holds:
 *
 * - **A password is hashed with scrypt** (Node's own, so nothing native to
 *   rebuild on a Node upgrade), at N=2^15, r=8, p=3: OWASP's 32 MiB setting,
 *   as strong as its 128 MiB one and gentler on a small VPS that hosts other
 *   sites. At most two hashes run at once.
 * - **A session is a random token in an HttpOnly cookie**; the database keeps
 *   only its SHA-256, so a copy of the file signs nobody in. Remember me keeps
 *   it for 30 days of use (`Max-Age`, sliding); without it the browser drops
 *   it on close and the server after 12 idle hours. Every sign-in is a new
 *   token, a password change ends every other session and a reset every one.
 * - **Nothing here says whether an address has an account.** Sign-up, Resend
 *   and Forgot answer the same words either way, and send their email in the
 *   background so they take the same time too; a failed sign-in is one
 *   sentence whatever was wrong, and an unknown address still costs a hash.
 * - **Sensitive changes need a recent sign-in** (`reauth_at`, ten minutes):
 *   a new password, adding or removing a passkey.
 * - **Tries are counted** per address and per IP (in memory, per process,
 *   which is enough for production's one copy), and a failed sign-in is
 *   logged with its IP alone - the line a fail2ban jail can watch.
 */

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// How long a session lasts. Read through intervalMs, so the checks can shorten
// them and a nonsense value falls back to the default rather than to 1 ms.
const IDLE_MS = intervalMs(setting('SESSION_IDLE_MS'), 12 * HOUR);
const REMEMBER_MS = intervalMs(setting('SESSION_REMEMBER_MS'), 30 * DAY);
const MAX_AGE_MS = 90 * DAY;
const REAUTH_MS = 10 * MINUTE;

export const TOKEN_TTL = { verify: DAY, reset: 30 * MINUTE, setup: DAY };

const PASSWORD_MIN = 10;
const PASSWORD_MAX = 200;
const NAME_MAX = 80;

let config = null;

/** Called once by server.js with the port it listens on. */
export function initAuth(port) {
  config = accountConfig(port);
  return config;
}

export const authConfig = () => config;

/* ------------------------------------------------------------- primitives */

export const newToken = () => crypto.randomBytes(32).toString('base64url');
export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const nowISO = () => new Date().toISOString();
const isoIn = (ms) => new Date(Date.now() + ms).toISOString();

// The one reading of an address, shared with the scripts (lib/input.js).
export { normalEmail };

/**
 * A display name: trimmed, one line, no control or format characters. Format
 * characters (zero-width, bidi overrides) go as a passkey name's do: kept, a
 * name of two zero-width spaces was accepted as a blank-looking one, and a
 * right-to-left override reversed the rest of the line wherever the name is
 * printed - the bot's "Linked to ...'s account" in a group, `account.mjs list`
 * in the owner's terminal. C1 controls too, which a terminal may act on.
 */
export function cleanName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.normalize('NFC').replace(/\p{Cc}/gu, ' ').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
  return name && name.length <= NAME_MAX ? name : null;
}

/** Why a new password is refused, or null. */
export function passwordError(password, email) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
    return `Use at least ${PASSWORD_MIN} characters.`;
  }
  if (password.length > PASSWORD_MAX) return `Use at most ${PASSWORD_MAX} characters.`;
  if (email && password.trim().toLowerCase() === email) return 'Do not use your email address as your password.';
  return null;
}

// Two at a time: each scrypt holds 32 MiB, and a burst of sign-ins should
// queue rather than take the memory of the sites sharing the server.
let hashing = 0;
const hashQueue = [];
async function withHashSlot(fn) {
  if (hashing >= 2) await new Promise((r) => hashQueue.push(r));
  hashing++;
  try {
    return await fn();
  } finally {
    hashing--;
    hashQueue.shift()?.();
  }
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await withHashSlot(() => scryptAsync(password, salt, KEY_LEN, SCRYPT));
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

// What an unknown address is checked against, so it takes as long as a real
// one. Made once, lazily.
let dummyHash = null;

export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || password.length > PASSWORD_MAX) return false;
  if (!stored) {
    dummyHash ??= await hashPassword(crypto.randomBytes(12).toString('hex'));
    await verifyPassword('x', dummyHash);
    return false;
  }
  const [scheme, N, r, p, salt, key] = String(stored).split('$');
  if (scheme !== 'scrypt' || !salt || !key) return false;
  const want = Buffer.from(key, 'base64url');
  const params = { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem };
  const got = await withHashSlot(() => scryptAsync(password, Buffer.from(salt, 'base64url'), want.length, params));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/* --------------------------------------------------------------- counting */

/**
 * Fixed windows per key. A key is a kind and an IP or an address; nothing is
 * stored beyond the window, and the map is swept as it is read.
 */
const buckets = new Map();
const LIMITS = {
  'signin:ip': [30, 15 * MINUTE],
  'signin:email': [8, 15 * MINUTE],
  'register:ip': [10, HOUR],
  'mail:ip': [10, HOUR],
  'mail:email': [3, HOUR],
  'token:ip': [30, 15 * MINUTE],
  'passkey:ip': [30, 15 * MINUTE],
  // A signed-in reader's own passkey calls, apart from strangers' sign-ins
  // from the same address, which held an add back in the same bucket.
  'passkey:user': [30, 15 * MINUTE],
  'reauth:user': [8, 15 * MINUTE],
  'link:user': [10, HOUR],
};

/** Counts one try; answers the minutes to wait when over the limit, else 0. */
export function overLimit(kind, who) {
  const [limit, windowMs] = LIMITS[kind];
  const key = `${kind}:${who}`;
  const now = Date.now();
  if (buckets.size > 10_000) for (const [k, b] of buckets) if (b.until <= now) buckets.delete(k);
  let b = buckets.get(key);
  if (!b || b.until <= now) {
    b = { n: 0, until: now + windowMs };
    buckets.set(key, b);
  }
  b.n++;
  return b.n > limit ? Math.max(1, Math.ceil((b.until - now) / MINUTE)) : 0;
}

/** Forgets the tries of `kind` for `who`, after a sign-in that worked. */
export const forgetTries = (kind, who) => buckets.delete(`${kind}:${who}`);

/**
 * Gives `n` tries of `kind` back to `who`: a sign-in that worked is not one
 * the limit is for. Counted, thirty people signing in from one office (one
 * address, as nginx sees it) in a quarter hour - or one passkey sign-in each
 * for fifteen, as each costs two calls - locked every account there out for
 * the rest of it, right password or not. Only what was counted is given back.
 */
export function giveBack(kind, who, n = 1) {
  const b = buckets.get(`${kind}:${who}`);
  if (b && b.until > Date.now()) b.n = Math.max(0, b.n - n);
}

/**
 * Who a limit counts a request against: its IPv4 address, or its IPv6
 * address's /64. One connection, home or server, is given a whole /64 and
 * picks any address in it at will, and Cloudflare passes each one on as the
 * client's own: counted per address, one VPS tried a password from a new one
 * each time, and the eight per account and IP never came. An IPv4 address
 * written as IPv6 (::ffff:1.2.3.4) is that IPv4 address.
 */
export function clientOf(req) {
  const ip = String(req?.ip ?? '');
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!net.isIPv6(ip)) return ip;
  let s = ip.split('%')[0].toLowerCase();
  // A dotted tail is the last two groups.
  const tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number);
    s = `${s.slice(0, -tail[0].length)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = s.includes('::') ? s.split('::') : [s, null];
  const left = head ? head.split(':') : [];
  const right = rest ? rest.split(':') : [];
  const groups = rest === null ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/**
 * Whether a mail of `kind` may go to `email` now. Counted only when a mail
 * would really be sent, and over the cap the reply stays the same and nothing
 * is sent: a refusal told strangers which addresses have accounts, and a cap
 * on asking (rather than on sending) let anyone keep an owner from Forgot
 * password. Whoever fills the cap fills the owner's inbox, whose newest link
 * still works.
 */
const mayMail = (kind, email) => !overLimit('mail:email', `${kind}:${email}`);

class TooMany extends Error {
  constructor(minutes) {
    super(`Too many tries. Wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`);
    this.status = 429;
    this.public = true;
  }
}

export function limit(kind, who) {
  const minutes = overLimit(kind, who);
  if (minutes) throw new TooMany(minutes);
}

/* ---------------------------------------------------------------- events */

const insertEvent = () =>
  prepare('INSERT INTO auth_events (user_id, kind, ip, user_agent, detail, at) VALUES (?, ?, ?, ?, ?, ?)');

/** A line in auth_events. Never a password, a token or a code. */
export function logEvent(req, kind, userId = null, detail = null) {
  try {
    insertEvent().run(userId, kind, req?.ip ?? null, uaOf(req), detail, nowISO());
  } catch {
    /* the audit trail must not take a sign-in down with it */
  }
}

const uaOf = (req) => (req?.headers?.['user-agent'] ? String(req.headers['user-agent']).slice(0, 300) : null);

/* --------------------------------------------------------------- sessions */

const cookieName = () => (config.secureCookies ? '__Host-ert_sid' : 'ert_sid');

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) {
      const v = part.slice(i + 1).trim();
      return /^[\w-]{20,100}$/.test(v) ? v : null;
    }
  }
  return null;
}

// `expiresAt` is the session's own end, so the cookie never outlives it nor
// dies before it; a browser-session cookie (no Remember me) carries none.
function setSessionCookie(res, token, remember, expiresAt = null) {
  const parts = [`${cookieName()}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (config.secureCookies) parts.push('Secure');
  if (remember) {
    const ms = expiresAt ? Date.parse(expiresAt) - Date.now() : REMEMBER_MS;
    parts.push(`Max-Age=${Math.max(0, Math.floor(ms / 1000))}`);
  }
  res.append('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  const parts = [`${cookieName()}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (config.secureCookies) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

const idleOf = (remember) => (remember ? REMEMBER_MS : IDLE_MS);

/** Where a session ends if nothing touches it: idle, but never past its cap. */
function expiryOf(createdAt, remember) {
  const cap = Date.parse(createdAt) + MAX_AGE_MS;
  return new Date(Math.min(Date.now() + idleOf(remember), cap)).toISOString();
}

/**
 * Opens a session for `userId` and sets its cookie. With `passwordHash`, only
 * while the account's password is still that one: a sign-in checks the
 * password for a good part of a second, and a reset or password change that
 * landed meanwhile - ending every session - was followed by a new one made
 * with the old password. Never for a switched-off account, however it signed
 * in: a passkey sign-in checks the account, then the signature, and a
 * `disable` landing in between left a session that `enable` brought back to
 * life, though `disable` exists to end them all. False when it was not opened.
 */
export function startSession(req, res, userId, remember, passwordHash = undefined) {
  const token = newToken();
  const now = nowISO();
  const opened = prepare(`
    INSERT INTO sessions (user_id, token_hash, remember, created_at, last_seen_at, expires_at, reauth_at, ip, user_agent)
    SELECT @user, @hash, @remember, @now, @now, @expires, @now, @ip, @ua
     WHERE EXISTS (SELECT 1 FROM users WHERE id = @user AND disabled_at IS NULL AND (@any OR password_hash IS @pw))
  `).run({
    user: userId,
    hash: hashToken(token),
    remember: remember ? 1 : 0,
    now,
    expires: expiryOf(now, remember),
    ip: req.ip ?? null,
    ua: uaOf(req),
    any: passwordHash === undefined ? 1 : 0,
    pw: passwordHash ?? null,
  }).changes;
  if (!opened) return false;
  setSessionCookie(res, token, remember);
  return true;
}

/**
 * Runs `fn` just before `res` writes its headers, however the answer is sent
 * (Express's json, send, end, sendFile and redirect all end in writeHead).
 */
function beforeHeaders(res, fn) {
  const writeHead = res.writeHead;
  let done = false;
  res.writeHead = function (...args) {
    if (!done) {
      done = true;
      try {
        if (!res.headersSent) fn();
      } catch {
        /* a busy ledger: the cookie is sent again on a later slide */
      }
    }
    return writeHead.apply(this, args);
  };
}

const selectSession = () =>
  prepare(`
    SELECT s.id AS session_id, s.remember, s.created_at, s.last_seen_at, s.expires_at, s.reauth_at,
           u.id, u.name, u.email, u.password_hash, u.email_verified_at, u.disabled_at, u.created_at AS user_created_at
      FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?
       AND u.disabled_at IS NULL AND u.email_verified_at IS NOT NULL
  `);

// How often a session's last use is written: often enough for the Sessions
// list to be right to the minute that matters, rarely enough that reading the
// ledger is not a write per request.
const TOUCH_MS = Math.min(5 * MINUTE, Math.floor(IDLE_MS / 4));

/**
 * The signed-in reader of `req`, or null. Slides the session's expiry, and
 * with `res` the cookie's too: a remembered session slid only on the server
 * still ended in the browser 30 days after sign-in, however often it was used.
 */
export function sessionOf(req, res = null) {
  const token = readCookie(req, cookieName());
  if (!token) return null;
  const row = selectSession().get(hashToken(token), nowISO());
  if (!row) return null;
  // A page's own timers (`X-Background`: the price poll and what rides it,
  // the Telegram card's wait for a linked chat) are not someone using it. Slid
  // by them, a ledger left open on a screen polled its session alive every
  // five minutes and never reached its 12 idle hours, nor a remembered one
  // its 30 days: a shared computer stayed signed in until the 90-day cap.
  const background = req.get?.('X-Background') === '1';
  if (!background && Date.now() - Date.parse(row.last_seen_at) >= TOUCH_MS) {
    const expires = expiryOf(row.created_at, row.remember);
    try {
      const moved = prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ? AND revoked_at IS NULL').run(
        nowISO(),
        expires,
        row.session_id,
      ).changes;
      if (moved && res && row.remember) beforeHeaders(res, () => {
        // Sent only if this token is still the session's when the answer
        // leaves: a proof given meanwhile (reauth, a password change) gives
        // the session a new token and cookie, and a slower request that slid
        // it before then set the old cookie back after it, signing the
        // reader out on their next click.
        if (prepare('SELECT 1 FROM sessions WHERE id = ? AND token_hash = ? AND revoked_at IS NULL').get(row.session_id, hashToken(token))) {
          setSessionCookie(res, token, true, expires);
        }
      });
    } catch {
      /* a busy ledger must not sign anyone out; the next request tries again */
    }
  }
  return row;
}

/**
 * The gate. Sets `req.user` ({ id, name, email }) and `req.sessionId` from the
 * session cookie, or answers 401. `auth: true` tells the page to go to sign-in
 * rather than show the error.
 */
export function requireUser(req, res, next) {
  const row = sessionOf(req, res);
  if (!row) return res.status(401).json({ error: 'Sign in to continue.', auth: true });
  // The page says which account it was drawn for. A tab left open under one
  // account, after another signed in elsewhere in the same browser, sent the
  // new cookie with the old page's edits: one renamed the other's account,
  // and a trade saved there would have gone into the other's ledger.
  const drawnFor = req.get('X-Account');
  if (drawnFor && drawnFor !== String(row.id)) {
    return res.status(401).json({ error: 'Another account signed in on this browser.', auth: true, switched: true });
  }
  // And says back whose it is, so a page whose /api/me failed as it loaded
  // learns its account from the first answer that lands, and names it from
  // then on: until it did, it sent no X-Account, and a sign-in to another
  // account in the next tab took its writes.
  res.set('X-Account', String(row.id));
  req.user = { id: row.id, name: row.name, email: row.email };
  req.sessionId = row.session_id;
  req.reauthAt = row.reauth_at;
  req.remember = Boolean(row.remember);
  next();
}

/**
 * Whether `req`'s session still holds now, read again inside the write that
 * needs it. The gate read it when the request came in, and a password change
 * then hashes for most of a second: a device signed out from another (or by
 * a password change there, or `account.mjs disable`) meanwhile still changed
 * the password and signed the owner out everywhere, whoever held it knowing
 * the new one.
 */
export function stillSignedIn(req) {
  return Boolean(
    prepare(`
      SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.disabled_at IS NULL
    `).get(req.sessionId, nowISO()),
  );
}

/** The gate's own 401, thrown from a route: the page goes to sign in. */
export function signedOut() {
  const err = new Error('Sign in to continue.');
  err.status = 401;
  err.auth = true;
  err.public = true;
  return err;
}

/** True when the reader signed in, or proved it again, in the last ten minutes. */
export const recentlyAuthed = (req) => Boolean(req.reauthAt) && Date.now() - Date.parse(req.reauthAt) < REAUTH_MS;

export function needRecentAuth(req) {
  if (!recentlyAuthed(req)) {
    const err = new Error('Confirm it is you first.');
    err.status = 403;
    err.reauth = true;
    err.public = true;
    throw err;
  }
}

/**
 * Proving it again swaps the session's token for a new one, so a token that
 * leaked before it is worth nothing after.
 */
export function refreshSession(req, res) {
  const token = newToken();
  const now = nowISO();
  prepare('UPDATE sessions SET token_hash = ?, reauth_at = ?, last_seen_at = ? WHERE id = ?').run(hashToken(token), now, now, req.sessionId);
  const row = prepare('SELECT expires_at FROM sessions WHERE id = ?').get(req.sessionId);
  setSessionCookie(res, token, req.remember, row?.expires_at ?? null);
  req.reauthAt = now;
}

/** Ends every session of `userId` but `exceptId` (null ends them all). */
export function revokeSessions(userId, exceptId = null) {
  return prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id IS NOT ?').run(nowISO(), userId, exceptId).changes;
}

/* ------------------------------------------------------- one-time tokens */

/**
 * A token for a link in an email (or, for `setup`, printed by
 * scripts/account.mjs). A new one voids the account's older ones of the same
 * kind, so only the latest email works - except a verify link, which carries
 * its own sign-up's password (`pending`) and is opened only with it: voiding
 * them, a stranger's sign-up with the same address killed the owner's link.
 */
export function issueToken(userId, kind, pending = null) {
  const token = newToken();
  const now = nowISO();
  db.transaction(() => {
    if (kind !== 'verify') {
      prepare('UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND kind = ? AND used_at IS NULL').run(now, userId, kind);
    }
    prepare(
      'INSERT INTO auth_tokens (user_id, kind, token_hash, expires_at, created_at, pending_hash, pending_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(userId, kind, hashToken(token), isoIn(TOKEN_TTL[kind]), now, pending?.hash ?? null, pending?.name ?? null);
  }).immediate();
  return token;
}

/** An unspent, unexpired token's row, or null; spends nothing. */
function openToken(token, kinds) {
  if (typeof token !== 'string' || !/^[\w-]{20,100}$/.test(token)) return null;
  const row = prepare('SELECT * FROM auth_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?').get(hashToken(token), nowISO());
  return row && kinds.includes(row.kind) ? row : null;
}

/**
 * Uses a token once: the conditional UPDATE is the claim, so of two tabs
 * opening the same link one gets the account and the other a refusal.
 * Answers the user id, or null.
 */
function useToken(token, kinds) {
  if (typeof token !== 'string' || !/^[\w-]{20,100}$/.test(token)) return null;
  const hash = hashToken(token);
  const row = prepare(`SELECT id, user_id, kind FROM auth_tokens WHERE token_hash = ?`).get(hash);
  if (!row || !kinds.includes(row.kind)) return null;
  // Not for a switched-off account: a setup link printed before `disable`
  // set a password after it, and that password opened the account once it
  // was turned on again.
  const won = prepare(
    'UPDATE auth_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ? AND NOT EXISTS (SELECT 1 FROM users WHERE id = ? AND disabled_at IS NOT NULL)',
  ).run(nowISO(), row.id, nowISO(), row.user_id).changes;
  return won === 1 ? { userId: row.user_id, kind: row.kind } : null;
}

/**
 * Voids every link of `userId`'s not used yet, of any kind: called wherever a
 * password is set. Each of them sets one too, so one asked for or printed
 * before would undo the change - a setup link printed for an account was
 * still good after its owner changed the password, and replaced it with
 * whatever its holder chose, signing the owner out. Only reset links were
 * voided then.
 */
const voidLinks = (userId, now) =>
  prepare('UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(now, userId);

const linkTo = (kind, token) => `${config.baseUrl}/login#${kind}=${token}`;

/* ----------------------------------------------------------------- users */

const userByEmail = () => prepare('SELECT * FROM users WHERE email = ?');
const userById = () => prepare('SELECT * FROM users WHERE id = ?');

export const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email });

const when = () => new Date().toISOString().slice(0, 16).replace('T', ' ');

/* ---------------------------------------------------------------- routes */

// An error thrown with `public` set carries words meant for the reader; the
// server's error handler sends them as they are, with `field` and `reauth`.

export const authRouter = express.Router();

// The routes below run before the gate. Errors thrown here reach the
// server's own handler, which knows a 4xx from a 500.
const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function bad(message, field) {
  const err = new Error(message);
  err.status = 400;
  err.field = field;
  err.public = true;
  return err;
}

const SENT = 'If that address can be used, an email is on its way. It can take a minute; check spam too.';

/**
 * Refuses a step whose whole point is a mail, when the server can send none
 * (no GMAIL_* yet, as a ledger may run for a while after the cutover). It
 * answered SENT all the same: Forgot password promised a link that never
 * came, and a sign-up made an account its link could never confirm. The
 * answer is the same for every address, so it says nothing about accounts.
 */
function needMail(res, why) {
  if (canSendMail(config)) return false;
  res.status(503).json({ error: `This ledger cannot send email yet, so ${why}` });
  return true;
}

/** What the sign-in page needs to know before anyone signs in. */
authRouter.get('/auth/state', (req, res) => {
  res.json({ registration: config.registrationEnabled, signedIn: Boolean(sessionOf(req)) });
});

authRouter.post(
  '/auth/register',
  route(async (req, res) => {
    if (!config.registrationEnabled) {
      return res.status(403).json({ error: 'Sign-up is closed on this ledger for now.' });
    }
    if (needMail(res, 'a sign-up could not be confirmed. Ask its owner for an account.')) return;
    limit('register:ip', clientOf(req));
    const name = cleanName(req.body?.name);
    if (!name) throw bad(`Enter your name, up to ${NAME_MAX} characters.`, 'name');
    const email = normalEmail(req.body?.email);
    if (!email) throw bad('Enter a valid email address.', 'email');
    const password = req.body?.password;
    const why = passwordError(password, email);
    if (why) throw bad(why, 'password');
    if (password !== req.body?.confirm) throw bad('The two passwords are not the same.', 'confirm');

    // Hashed whether or not the address is free, so both take as long.
    const hash = await hashPassword(password);
    const existing = userByEmail().get(email);
    if (existing) {
      // A verified account hears that someone tried. An unverified one gets a
      // link of this sign-up's own, carrying the password typed with it and
      // opened only with that password: the inbox's owner confirms the
      // password they chose, never one a stranger typed first.
      //
      // Either way this sign-up's password is kept on a link of its own, as a
      // new address's is, so signing in with it answers "confirm your email
      // first" here too: answered "do not match" for a taken address and
      // "confirm" for a free one, a sign-up then a sign-in said which
      // addresses had accounts. The link of an address already in use is
      // never mailed, so it can never be opened.
      const link = issueToken(existing.id, 'verify', { hash, name });
      if (existing.email_verified_at || !existing.password_hash) {
        if (mayMail('already', email)) sendMail('already', email, { link: `${config.baseUrl}/login` }, config);
      } else if (mayMail('verify', email)) {
        sendMail('verify', email, { link: linkTo('verify', link) }, config);
      }
      logEvent(req, 'register_existing', existing.id);
    } else {
      const now = nowISO();
      let id;
      try {
        id = prepare(
          'INSERT INTO users (name, email, password_hash, password_changed_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(name, email, hash, now, now, now).lastInsertRowid;
      } catch (err) {
        // The other copy, or a double click, made it a moment ago.
        if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') return res.status(202).json({ ok: true, message: SENT });
        throw err;
      }
      if (mayMail('verify', email)) sendMail('verify', email, { link: linkTo('verify', issueToken(id, 'verify', { hash, name })) }, config);
      logEvent(req, 'register', id);
    }
    res.status(202).json({ ok: true, message: SENT });
  }),
);

authRouter.post(
  '/auth/verify',
  route(async (req, res) => {
    limit('token:ip', clientOf(req));
    // A link opened twice - on the phone, then on the computer - is the
    // common case, and told only to sign up again, its reader did so and got
    // "you already have an account" for an address they had just confirmed.
    const EXPIRED = 'This link has expired or was already used. If you confirmed your email with it, sign in; if not, sign up again for a new one.';
    const row = openToken(req.body?.token, ['verify']);
    if (!row) return res.status(400).json({ error: EXPIRED });
    // The link confirms the password of the sign-up that sent it, and only to
    // whoever knows it, so a link from a stranger's sign-up with this address
    // is no use to the inbox's owner or to the stranger. Checked before the
    // token is spent: a mistyped password does not cost the link.
    if (row.pending_hash) {
      const password = req.body?.password;
      if (typeof password !== 'string' || !password) throw bad('Enter the password you chose when you signed up.', 'password');
      if (!(await verifyPassword(password, row.pending_hash))) {
        logEvent(req, 'verify_failed', row.user_id);
        throw bad('That is not the password chosen with this sign-up.', 'password');
      }
    }
    const used = useToken(req.body?.token, ['verify']);
    if (!used) return res.status(400).json({ error: EXPIRED });
    const now = nowISO();
    const u = db.transaction(() => {
      if (row.pending_hash) {
        prepare(
          'UPDATE users SET password_hash = ?, name = COALESCE(?, name), password_changed_at = ?, email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ?',
        ).run(row.pending_hash, row.pending_name, now, now, now, used.userId);
        // Every other sign-up's link for this address, any other link, and any
        // session, ends.
        voidLinks(used.userId, now);
        revokeSessions(used.userId);
      } else {
        prepare('UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ?').run(now, now, used.userId);
      }
      return userById().get(used.userId);
    }).immediate();
    logEvent(req, 'verify', used.userId);
    // The password was just typed, so this is a sign-in too.
    if (row.pending_hash && u && !u.disabled_at && startSession(req, res, u.id, false)) {
      return res.json({ ok: true, user: publicUser(u) });
    }
    res.json({ ok: true });
  }),
);

authRouter.post(
  '/auth/resend',
  route(async (req, res) => {
    if (needMail(res, 'no new link can be sent. Ask its owner to confirm your account.')) return;
    limit('mail:ip', clientOf(req));
    const email = normalEmail(req.body?.email);
    if (!email) throw bad('Enter a valid email address.', 'email');
    // A new link carries a password like a sign-up's, so it asks for one.
    const password = req.body?.password;
    if (typeof password !== 'string' || !password) throw bad('Enter the password you chose when you signed up.', 'password');
    const hash = await hashPassword(password);
    const u = userByEmail().get(email);
    if (u && !u.email_verified_at && u.password_hash && !u.disabled_at && !passwordError(password, email) && mayMail('verify', email)) {
      sendMail('verify', email, { link: linkTo('verify', issueToken(u.id, 'verify', { hash, name: u.name })) }, config);
    }
    res.status(202).json({ ok: true, message: SENT });
  }),
);

const SIGNIN_FAILED = 'That email and password do not match an account.';

const newestSignup = () =>
  prepare(`
    SELECT pending_hash FROM auth_tokens
     WHERE user_id = ? AND kind = 'verify' AND used_at IS NULL AND expires_at > ? AND pending_hash IS NOT NULL
     ORDER BY id DESC LIMIT 1
  `);

authRouter.post(
  '/auth/signin',
  route(async (req, res) => {
    limit('signin:ip', clientOf(req));
    const email = normalEmail(req.body?.email);
    const password = req.body?.password;
    if (!email || typeof password !== 'string' || !password) {
      return res.status(400).json({ error: 'Enter your email and password.' });
    }
    // Per address and IP: per address alone, eight wrong tries from anywhere
    // kept the owner out for as long as someone kept sending them.
    limit('signin:email', `${email}|${clientOf(req)}`);
    const u = userByEmail().get(email);
    const ok = await verifyPassword(password, u?.password_hash ?? null);
    // A sign-up waiting for its link answers "confirm your email first",
    // whether its address was free or not (see /auth/register): so the
    // password is also compared with the newest sign-up's, and every answer
    // but a right password for a confirmed account takes two comparisons.
    let waiting = ok && !u.email_verified_at;
    if (!ok || waiting) {
      const pending = !ok && u ? newestSignup().get(u.id, nowISO()) : null;
      if ((await verifyPassword(password, pending?.pending_hash ?? null)) && pending) waiting = true;
    }
    if (!u || (!ok && !waiting)) {
      logEvent(req, 'signin_failed', u?.id ?? null);
      console.warn(`auth: failed sign-in from ${req.ip}`);
      return res.status(401).json({ error: SIGNIN_FAILED });
    }
    // Only now, with the password right, does the answer say more.
    if (ok && u.disabled_at) return res.status(403).json({ error: 'This account is switched off. Ask the ledger\'s owner.' });
    if (waiting) {
      return res.status(403).json({ error: 'Confirm your email first: use the link we sent you.', unverified: true });
    }
    if (!startSession(req, res, u.id, Boolean(req.body?.remember), u.password_hash)) {
      logEvent(req, 'signin_failed', u.id);
      return res.status(401).json({ error: SIGNIN_FAILED });
    }
    forgetTries('signin:email', `${email}|${clientOf(req)}`);
    giveBack('signin:ip', clientOf(req));
    logEvent(req, 'signin', u.id, 'password');
    res.json({ user: publicUser(u) });
  }),
);

authRouter.post('/auth/signout', (req, res) => {
  const row = sessionOf(req);
  // As the gate does: a tab drawn for one account, clicking Log out in the
  // second before another tab's sign-in reloaded it, signed the other account
  // out. Refused, the page reloads as whoever is signed in now.
  const drawnFor = req.get('X-Account');
  if (row && drawnFor && drawnFor !== String(row.id)) {
    return res.status(401).json({ error: 'Another account signed in on this browser.', auth: true, switched: true });
  }
  if (row) {
    prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowISO(), row.session_id);
    logEvent(req, 'signout', row.id);
  }
  clearSessionCookie(res);
  res.status(204).end();
});

authRouter.post(
  '/auth/forgot',
  route(async (req, res) => {
    if (needMail(res, 'no reset link can be sent. Ask its owner for a link to choose a new password.')) return;
    limit('mail:ip', clientOf(req));
    const email = normalEmail(req.body?.email);
    if (!email) throw bad('Enter a valid email address.', 'email');
    const u = userByEmail().get(email);
    if (u && !u.disabled_at && mayMail('reset', email)) {
      sendMail('reset', email, { link: linkTo('reset', issueToken(u.id, 'reset')) }, config);
      logEvent(req, 'reset_asked', u.id);
    }
    res.status(202).json({ ok: true, message: SENT });
  }),
);

/**
 * Choosing a password from a link: a reset, or the first password of an
 * account made by a script (`setup`). Either way the reader proved they hold
 * the inbox or the server, so the address counts as confirmed, and every
 * session the account had ends - whoever had the old password is out.
 */
authRouter.post(
  '/auth/reset',
  route(async (req, res) => {
    limit('token:ip', clientOf(req));
    const password = req.body?.password;
    if (typeof password !== 'string') throw bad('Choose a new password.', 'password');
    if (password !== req.body?.confirm) throw bad('The two passwords are not the same.', 'confirm');
    // Judged before the token is spent, so a typo does not cost the link. The
    // address is not known yet, so "not your email" is checked again below.
    const shape = passwordError(password, null);
    if (shape) throw bad(shape, 'password');
    const tokenHash = typeof req.body?.token === 'string' ? hashToken(req.body.token) : null;
    const pending = tokenHash && prepare('SELECT u.email FROM auth_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ? AND t.used_at IS NULL').get(tokenHash);
    if (pending && passwordError(password, pending.email)) throw bad(passwordError(password, pending.email), 'password');
    const hash = await hashPassword(password);
    const used = useToken(req.body?.token, ['reset', 'setup']);
    if (!used) return res.status(400).json({ error: 'This link has expired or was already used. Ask for a new one.' });
    const now = nowISO();
    let passkeysRemoved = 0;
    let chatsRemoved = 0;
    let replaced = false;
    const u = db.transaction(() => {
      replaced = Boolean(userById().get(used.userId)?.password_hash);
      prepare(
        'UPDATE users SET password_hash = ?, password_changed_at = ?, email_verified_at = COALESCE(email_verified_at, ?), updated_at = ? WHERE id = ?',
      ).run(hash, now, now, now, used.userId);
      voidLinks(used.userId, now);
      revokeSessions(used.userId);
      // A passkey is a way in too: one added by whoever had the password
      // signed straight back in after the reset that was meant to shut them
      // out, and counted as recent proof there.
      passkeysRemoved = prepare('DELETE FROM passkeys WHERE user_id = ?').run(used.userId).changes;
      // So are linked Telegram chats: one linked by whoever had the password
      // went on answering /holding and taking the alerts after the reset, and
      // a code they made before it still linked a chat after.
      chatsRemoved = prepare('DELETE FROM telegram_links WHERE user_id = ?').run(used.userId).changes;
      prepare('DELETE FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL').run(used.userId);
      return userById().get(used.userId);
    }).immediate();
    // A setup link that replaced a password is a change of it too, and its
    // owner hears of it: a first password, chosen by the account's owner, is not.
    if (used.kind === 'reset' || replaced) sendMail('passwordChanged', u.email, { when: when(), passkeysRemoved, chatsRemoved }, config);
    logEvent(req, used.kind === 'reset' ? 'reset_done' : 'setup_done', used.userId);
    res.json({ ok: true });
  }),
);

/* -------------------------------------------------- the signed-in reader */

authRouter.use('/me', requireUser);

authRouter.get('/me', (req, res) => {
  const u = userById().get(req.user.id);
  res.json({ ...publicUser(u), createdAt: u.created_at, recentAuth: recentlyAuthed(req) });
});

authRouter.patch('/me', (req, res) => {
  const name = cleanName(req.body?.name);
  if (!name) throw bad(`Enter your name, up to ${NAME_MAX} characters.`, 'name');
  prepare('UPDATE users SET name = ?, updated_at = ? WHERE id = ?').run(name, nowISO(), req.user.id);
  res.json(publicUser(userById().get(req.user.id)));
});

/** Proves it is still you, with the password; a passkey can too (passkeys.js). */
authRouter.post(
  '/me/reauth',
  route(async (req, res) => {
    limit('reauth:user', req.user.id);
    const u = userById().get(req.user.id);
    if (!(await verifyPassword(req.body?.password, u.password_hash))) {
      logEvent(req, 'reauth_failed', u.id);
      return res.status(401).json({ error: 'That is not your password.', field: 'password' });
    }
    refreshSession(req, res);
    // A proof that worked starts the count again: four in a morning, by
    // password or passkey, locked the password change for a quarter hour.
    forgetTries('reauth:user', u.id);
    logEvent(req, 'reauth', u.id, 'password');
    res.json({ ok: true });
  }),
);

authRouter.post(
  '/me/password',
  route(async (req, res) => {
    limit('reauth:user', req.user.id);
    const u = userById().get(req.user.id);
    if (!(await verifyPassword(req.body?.current, u.password_hash))) {
      logEvent(req, 'password_change_failed', u.id);
      throw bad('That is not your current password.', 'current');
    }
    // The right current password is proof it is them, as a reauth is: the
    // count starts again. Counted and never given back, a few new passwords
    // refused as too short or not matching locked Confirm it is you, and the
    // password change itself, for a quarter hour.
    forgetTries('reauth:user', u.id);
    const password = req.body?.password;
    const why = passwordError(password, u.email);
    if (why) throw bad(why, 'password');
    if (password !== req.body?.confirm) throw bad('The two passwords are not the same.', 'confirm');
    if (await verifyPassword(password, u.password_hash)) throw bad('That is your current password. Choose a new one.', 'password');
    const hash = await hashPassword(password);
    const now = nowISO();
    db.transaction(() => {
      // Signed out while the hashes ran: not this session's change to make.
      if (!stillSignedIn(req)) throw signedOut();
      prepare('UPDATE users SET password_hash = ?, password_changed_at = ?, updated_at = ? WHERE id = ?').run(hash, now, now, u.id);
      revokeSessions(u.id, req.sessionId);
      // A link code not used yet is someone's way to add a chat; it goes too.
      prepare('DELETE FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL').run(u.id);
      // A reset or setup link made before the change must not undo it.
      voidLinks(u.id, now);
    }).immediate();
    refreshSession(req, res);
    sendMail('passwordChanged', u.email, { when: when() }, config);
    logEvent(req, 'password_changed', u.id);
    res.json({ ok: true });
  }),
);

/** A short description of a browser from its user agent, for the Sessions list. */
export function deviceOf(ua) {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /curl|node/i.test(ua)
            ? 'Script'
            : 'Browser';
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Linux/.test(ua)
            ? 'Linux'
            : null;
  return os ? `${browser} on ${os}` : browser;
}

authRouter.get('/me/sessions', (req, res) => {
  const rows = prepare(`
    SELECT id, remember, created_at, last_seen_at, expires_at, ip, user_agent
      FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?
     ORDER BY last_seen_at DESC
  `).all(req.user.id, nowISO());
  res.json(
    rows.map((s) => ({
      id: s.id,
      current: s.id === req.sessionId,
      device: deviceOf(s.user_agent),
      ip: s.ip,
      remember: Boolean(s.remember),
      createdAt: s.created_at,
      lastSeenAt: s.last_seen_at,
      expiresAt: s.expires_at,
    })),
  );
});

authRouter.delete('/me/sessions/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id)) return res.status(404).json({ error: 'No such session.' });
  const n = prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL').run(nowISO(), id, req.user.id).changes;
  if (!n) return res.status(404).json({ error: 'No such session.' });
  // A link code asked for there could still link a chat for ten minutes, as
  // after signing all the others out (below); there is one per account, so
  // it goes whichever device asked for it.
  prepare('DELETE FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL').run(req.user.id);
  if (id === req.sessionId) clearSessionCookie(res);
  logEvent(req, 'session_revoked', req.user.id);
  res.status(204).end();
});

authRouter.delete('/me/sessions', (req, res) => {
  const n = revokeSessions(req.user.id, req.sessionId);
  // As with a password change: a code asked for on a device now signed out
  // could otherwise still link a chat.
  prepare('DELETE FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL').run(req.user.id);
  logEvent(req, 'sessions_revoked', req.user.id, String(n));
  res.json({ revoked: n });
});

/* ----------------------------------------------------------- tidying up */

/**
 * Drops what can never be used again: sessions and tokens past their end,
 * spent challenges, audit lines older than 180 days, and sign-ups never
 * confirmed, a week old and with no link left to open. Hourly, unref'd, so
 * it never keeps the process alive.
 */
export function sweepAuth() {
  const now = nowISO();
  const longAgo = new Date(Date.now() - 180 * DAY).toISOString();
  const weekAgo = new Date(Date.now() - 7 * DAY).toISOString();
  try {
    db.transaction(() => {
      prepare('DELETE FROM sessions WHERE expires_at < ? OR revoked_at < ?').run(weekAgo, weekAgo);
      prepare('DELETE FROM auth_tokens WHERE expires_at < ?').run(weekAgo);
      prepare('DELETE FROM webauthn_challenges WHERE expires_at < ?').run(now);
      prepare('DELETE FROM telegram_link_codes WHERE expires_at < ?').run(now);
      prepare('DELETE FROM auth_events WHERE at < ?').run(longAgo);
      // A sign-up never confirmed, once no link of it can be opened any more.
      // Kept, every address anyone typed into the sign-up form stayed in the
      // ledger for good, with the name typed beside it and a password hash -
      // ten an hour from each address, and `account.mjs list` listing them
      // all. Only one with a password of its own: an account a script made
      // (`account.mjs create`, the claim) has none until its setup link is
      // used, and is the owner's to keep. Nor one that holds rows - a claim
      // can give them to an account not confirmed yet - nor one switched off.
      prepare(`
        DELETE FROM users
         WHERE email_verified_at IS NULL AND password_hash IS NOT NULL AND disabled_at IS NULL
           AND created_at < @weekAgo
           AND NOT EXISTS (SELECT 1 FROM auth_tokens t WHERE t.user_id = users.id AND t.used_at IS NULL AND t.expires_at > @now)
           AND NOT EXISTS (SELECT 1 FROM trades WHERE user_id = users.id)
           AND NOT EXISTS (SELECT 1 FROM wallets WHERE user_id = users.id)
      `).run({ weekAgo, now });
    }).immediate();
  } catch (err) {
    console.error('Could not tidy expired sessions:', err.message);
  }
}

let sweeper = null;
export function startAuthSweeper() {
  sweepAuth();
  sweeper = setInterval(sweepAuth, HOUR);
  sweeper.unref();
}
export function stopAuthSweeper() {
  if (sweeper) clearInterval(sweeper);
  sweeper = null;
}

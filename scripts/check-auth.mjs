#!/usr/bin/env node
/**
 * Checks for accounts: signing up and in, sessions, passwords, passkeys, the
 * scripts that make and claim accounts, and that one account never reaches
 * another's rows. `npm run check` runs it after scripts/check-server.mjs.
 *
 * As there, nothing touches the network or data/myaave.db: the server runs as
 * a child on a free port against a database in a temporary directory, mails
 * are written to a folder (ETHROUNDTRIP_MAIL_DIR) and read back from it, and
 * passkeys come from a software authenticator (scripts/webauthn-soft.mjs).
 * The server reads the client's address from X-Forwarded-For (it trusts
 * loopback, as behind nginx), so each check that counts tries comes from an
 * address of its own and no check spends another's allowance.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import nodemailer from 'nodemailer';
import { softPasskey } from './webauthn-soft.mjs';
import { smtpOptions } from '../mail.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ethroundtrip-auth-'));
const say = (s) => process.stdout.write(`${s}\n`);
const warn = (s) => process.stderr.write(`${s}\n`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    warn(`FAIL ${name}\n  ${String(err.stack || err.message).split('\n').slice(0, 6).join('\n  ')}`);
    process.exitCode = 1;
  }
}

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// Nothing from the developer's own setup may leak in (see check-server.mjs).
const isolated = {
  ...Object.fromEntries(Object.keys(process.env).filter((k) => k.startsWith('MYAAVE_') || k.startsWith('ETHROUNDTRIP_')).map((k) => [k, ''])),
  ETHROUNDTRIP_FX_OFFLINE: '1',
  ETHROUNDTRIP_ETH_OFFLINE: '1',
  ETHROUNDTRIP_BOT_OFF: '1',
  ETHROUNDTRIP_ETH_PRICE: '3000',
  ETHROUNDTRIP_ALERT_POLL_MS: '3600000',
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',
  TELEGRAM_OWNER_ID: '',
  GMAIL_USER: '',
  GMAIL_APP_PASSWORD: '',
  APP_BASE_URL: '',
  ETHERSCAN_API_KEY: '',
  HELIUS_API_KEY: '',
  SOLANA_RPC_URL: '',
  BASE_RPC_URL: '',
  OPTIMISM_RPC_URL: 'http://127.0.0.1:9/rpc',
  ETHROUNDTRIP_TELEGRAM_URL: 'http://127.0.0.1:9',
};

const mailDir = path.join(tmp, 'mail');
const dbFile = path.join(tmp, 'auth.db');
const openConfig = path.join(tmp, 'open.env');
// A bot token, so Settings > Telegram works; its calls go to a closed port.
fs.writeFileSync(openConfig, 'REGISTRATION_ENABLED=true\nTELEGRAM_BOT_TOKEN=123456:FAKE\n');
const closedConfig = path.join(tmp, 'closed.env');
fs.writeFileSync(closedConfig, '# sign-up left as it starts: closed\n');

async function startServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, ...isolated, PORT: String(port), ...env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const base = `http://localhost:${port}`;
  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await fetch(`${base}/api/version`)).ok) return { child, base, port, err: () => err };
    } catch {
      /* not listening yet */
    }
    await wait(100);
  }
  child.kill();
  throw new Error(`The server did not start:\n${err}`);
}

const env = { ETHROUNDTRIP_DB: dbFile, ETHROUNDTRIP_CONFIG: openConfig, ETHROUNDTRIP_MAIL_DIR: mailDir };
const srv = await startServer(env);
const BASE = srv.base;
const ORIGIN = BASE;
const db = new Database(dbFile);
db.pragma('busy_timeout = 5000');

/**
 * A browser: its own cookie, from its own address. `call` answers status,
 * body and the raw Set-Cookie, and keeps the cookie as a browser would.
 */
let ipSeq = 0;
function browser(ip = `10.0.0.${++ipSeq}`) {
  const b = { ip, cookie: '' };
  b.call = async (method, url, body, headers = {}) => {
    const res = await fetch(BASE + url, {
      method,
      redirect: 'manual',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': b.ip,
        ...(b.cookie ? { Cookie: b.cookie } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const pair = setCookie.split(';')[0];
      b.cookie = /=$/.test(pair) || /Max-Age=0/i.test(setCookie) ? '' : pair;
    }
    const text = await res.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, data, setCookie, location: res.headers.get('location'), account: res.headers.get('x-account') };
  };
  return b;
}

/** The mails written so far to `to`, of `kind`, oldest first. */
function mailsTo(to, kind) {
  if (!fs.existsSync(mailDir)) return [];
  return fs
    .readdirSync(mailDir)
    .sort()
    .map((f) => JSON.parse(fs.readFileSync(path.join(mailDir, f), 'utf8')))
    .filter((m) => m.to === to && (!kind || m.kind === kind));
}

/** Waits for the `n`th mail of `kind` to `to` (mails go out in the background). */
async function mailN(to, kind, n) {
  for (let i = 0; i < 40; i += 1) {
    const all = mailsTo(to, kind);
    if (all.length >= n) return all[n - 1];
    await wait(50);
  }
  throw new Error(`No mail number ${n} of kind ${kind} to ${to}; there are ${mailsTo(to).map((m) => m.kind).join(', ') || 'none'}`);
}

const tokenIn = (link) => link.split(/#(?:verify|reset|setup)=/)[1];
const PW = 'correct horse battery';

/** Signs `email` up and confirms it; answers the confirmed browser. */
async function account(email, name = email.split('@')[0]) {
  const b = browser();
  const r = await b.call('POST', '/api/auth/register', { name, email, password: PW, confirm: PW });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  const mail = await mailN(email, 'verify', mailsTo(email, 'verify').length || 1);
  const v = await b.call('POST', '/api/auth/verify', { token: tokenIn(mail.link), password: PW });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.ok(b.cookie, 'confirming signs the reader in');
  return b;
}

await check('the Online Docs are open to a reader with no account', async () => {
  for (const url of ['/docs', '/docs/', '/docs/docs.js']) {
    assert.equal((await fetch(BASE + url, { redirect: 'manual' })).status, 200, url);
  }
  assert.match(await (await fetch(`${BASE}/docs`)).text(), /How to use ETH Roundtrip/);
});

/* -------------------------------------------------------------- the gate */

await check('every API route but the version and sign-in answers 401 without a session', async () => {
  const b = browser();
  for (const url of ['/api/trades', '/api/wallets', '/api/alerts', '/api/summary', '/api/stage-txs', '/api/me', '/api/me/passkeys', '/api/me/telegram']) {
    const r = await b.call('GET', url);
    assert.equal(r.status, 401, url);
    assert.equal(r.data.auth, true, `${url} says it wants a sign-in, so the page goes to /login`);
  }
  assert.equal((await b.call('GET', '/api/version')).status, 200);
  const page = await b.call('GET', '/app');
  assert.equal(page.status, 302);
  assert.match(page.location, /^\/login/);
});

await check("the ledger's page goes to sign-in however its path is spelt, and /api/version/ answers as /api/version", async () => {
  // Sent as written: fetch would tidy /./ away before it left.
  const raw = (p) =>
    new Promise((resolve, reject) => {
      http.get({ host: 'localhost', port: srv.port, path: p }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject);
    });
  for (const p of ['/index.html', '/%69ndex.html', '/./index.html', '/public/../index.html', '//index.html']) {
    assert.equal(await raw(p), 302, `${p} served the page with no session`);
  }
  assert.equal(await raw('/api/version/'), 200);
  assert.equal(await raw('/api/trades/'), 401);
});

await check('a request another site sends with the cookie is refused', async () => {
  const a = await account('gate@example.com');
  const r = await a.call('POST', '/api/wallets', { name: 'x', address: '0x00000000000000000000000000000000000000a1', network: 'ethereum' }, {
    Origin: 'https://evil.example',
  });
  assert.equal(r.status, 403);
  const s = await a.call('DELETE', '/api/alerts', undefined, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(s.status, 403);
});

/* -------------------------------------------------------------- sign-up */

await check('sign-up is closed unless REGISTRATION_ENABLED says so', async () => {
  const closed = await startServer({ ...env, ETHROUNDTRIP_DB: path.join(tmp, 'closed.db'), ETHROUNDTRIP_CONFIG: closedConfig });
  try {
    const res = await fetch(`${closed.base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'N', email: 'closed@example.com', password: PW, confirm: PW }),
    });
    assert.equal(res.status, 403);
    assert.equal((await (await fetch(`${closed.base}/api/auth/state`)).json()).registration, false);
  } finally {
    closed.child.kill();
  }
});

await check('an account signs in only once its email is confirmed, and the link works once', async () => {
  const email = 'ann@example.com';
  const b = browser();
  assert.equal((await b.call('POST', '/api/auth/register', { name: 'Ann', email, password: PW, confirm: PW })).status, 202);
  const early = await b.call('POST', '/api/auth/signin', { email, password: PW });
  assert.equal(early.status, 403);
  assert.equal(early.data.unverified, true);
  assert.ok(!b.cookie, 'no session before the email is confirmed');
  const { link } = await mailN(email, 'verify', 1);
  assert.ok(link.includes('/login#verify='), 'the token travels in the fragment, which never reaches a log');
  const token = tokenIn(link);
  // A wrong password does not spend the link.
  assert.equal((await b.call('POST', '/api/auth/verify', { token, password: 'not the one at all' })).status, 400);
  const ok = await b.call('POST', '/api/auth/verify', { token, password: PW });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.user.email, email);
  assert.equal((await b.call('GET', '/api/me')).data.email, email);
  assert.equal((await browser().call('POST', '/api/auth/verify', { token, password: PW })).status, 400, 'a link opens once');
});

await check("a stranger's sign-up with someone's address never sets their password", async () => {
  // Registered first by an attacker with their own password; the owner signs
  // up after them. Each link opens only with its own sign-up's password.
  const email = 'victim@example.com';
  const attacker = browser();
  const owner = browser();
  await attacker.call('POST', '/api/auth/register', { name: 'Eve', email, password: 'attacker password 1', confirm: 'attacker password 1' });
  await owner.call('POST', '/api/auth/register', { name: 'Vic', email, password: PW, confirm: PW });
  const first = await mailN(email, 'verify', 1);
  const second = await mailN(email, 'verify', 2);
  // The owner opens the link the attacker's sign-up sent: their password does not fit it.
  assert.equal((await owner.call('POST', '/api/auth/verify', { token: tokenIn(first.link), password: PW })).status, 400);
  assert.equal((await owner.call('POST', '/api/auth/verify', { token: tokenIn(second.link), password: PW })).status, 200);
  // The attacker's link is void now, and their password opens nothing.
  assert.equal((await attacker.call('POST', '/api/auth/verify', { token: tokenIn(first.link), password: 'attacker password 1' })).status, 400);
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: 'attacker password 1' })).status, 401);
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: PW })).status, 200);
});

await check('signing up with an address that has an account answers the same, and mails its owner instead', async () => {
  const email = 'ann@example.com';
  const before = mailsTo(email, 'verify').length;
  const r = await browser().call('POST', '/api/auth/register', { name: 'Ann', email, password: 'other password 2', confirm: 'other password 2' });
  const fresh = await browser().call('POST', '/api/auth/register', { name: 'New', email: 'fresh@example.com', password: PW, confirm: PW });
  assert.equal(r.status, fresh.status);
  assert.deepEqual(r.data, fresh.data);
  await mailN(email, 'already', 1);
  assert.equal(mailsTo(email, 'verify').length, before, 'no link that could change the password');
});

/* -------------------------------------------------------------- sign-in */

await check('signing in with a sign-up\'s password answers the same whether its address was free or taken', async () => {
  // A sign-up, then a sign-in with its password, read "do not match" for an
  // address with an account and "confirm your email first" for a free one.
  const S = 'probing password 77';
  await browser().call('POST', '/api/auth/register', { name: 'Probe', email: 'ann@example.com', password: S, confirm: S });
  await browser().call('POST', '/api/auth/register', { name: 'Probe', email: 'free-probe@example.com', password: S, confirm: S });
  const taken = await browser().call('POST', '/api/auth/signin', { email: 'ann@example.com', password: S });
  const free = await browser().call('POST', '/api/auth/signin', { email: 'free-probe@example.com', password: S });
  assert.equal(free.status, 403);
  assert.equal(taken.status, free.status);
  assert.deepEqual(taken.data, free.data);
  // The owner's own password still signs in, and the sign-up's never does.
  assert.equal((await browser().call('POST', '/api/auth/signin', { email: 'ann@example.com', password: PW })).status, 200);
});


await check('a failed sign-in reads the same for a known and an unknown address', async () => {
  const known = await browser().call('POST', '/api/auth/signin', { email: 'ann@example.com', password: 'wrong password 9' });
  const unknown = await browser().call('POST', '/api/auth/signin', { email: 'nobody@example.com', password: 'wrong password 9' });
  assert.equal(known.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(known.data, unknown.data);
});

await check('the session cookie is HttpOnly and SameSite=Lax; Remember me alone makes it last', async () => {
  const short = browser();
  const s = await short.call('POST', '/api/auth/signin', { email: 'ann@example.com', password: PW });
  assert.equal(s.status, 200);
  assert.match(s.setCookie, /^ert_sid=[\w-]{20,};/);
  assert.match(s.setCookie, /HttpOnly/);
  assert.match(s.setCookie, /SameSite=Lax/);
  assert.match(s.setCookie, /Path=\//);
  assert.doesNotMatch(s.setCookie, /Max-Age/, 'without Remember me the browser drops it on closing');
  const long = await browser().call('POST', '/api/auth/signin', { email: 'ann@example.com', password: PW, remember: true });
  assert.match(long.setCookie, /Max-Age=2592000/);
});

await check('a remembered session that slides is sent its cookie again, so the browser keeps it as long', async () => {
  const b = browser();
  await b.call('POST', '/api/auth/signin', { email: 'ann@example.com', password: PW, remember: true });
  const token = b.cookie.split('=')[1];
  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update(token).digest('hex');
  const row = db.prepare('SELECT id FROM sessions WHERE token_hash = ?').get(hash);
  assert.ok(row, 'the session is stored by the hash of its token, never the token');
  const old = new Date(Date.now() - 20 * 24 * 3600 * 1000).toISOString();
  const soon = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();
  db.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?').run(old, soon, row.id);
  const r = await b.call('GET', '/api/me');
  assert.equal(r.status, 200);
  assert.match(r.setCookie ?? '', /Max-Age=259\d{4}/, 'the cookie is renewed for 30 days from now');
  const ends = db.prepare('SELECT expires_at FROM sessions WHERE id = ?').get(row.id).expires_at;
  assert.ok(Date.parse(ends) > Date.now() + 29 * 24 * 3600 * 1000);
});

await check('wrong passwords are limited per address and IP, and never keep the owner out from elsewhere', async () => {
  const email = 'ann@example.com';
  const pest = browser();
  for (let i = 0; i < 8; i += 1) assert.equal((await pest.call('POST', '/api/auth/signin', { email, password: `guess number ${i}` })).status, 401);
  assert.equal((await pest.call('POST', '/api/auth/signin', { email, password: PW })).status, 429, 'the ninth try from there waits, right or wrong');
  // Eight more from eight other addresses: the owner, from their own, is let in.
  for (let i = 0; i < 9; i += 1) await browser().call('POST', '/api/auth/signin', { email, password: `elsewhere ${i}` });
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: PW })).status, 200);
});

await check('an IPv6 /64 is one address to the limits, however many of its addresses it tries from', async () => {
  // One VPS has a /64 and may send from any address in it; counted per
  // address, a guess from a new one each time was never limited.
  const email = 'ann@example.com';
  const from = (i) => browser(`2001:db8:77:1::${(i + 1).toString(16)}`);
  for (let i = 0; i < 8; i += 1) assert.equal((await from(i).call('POST', '/api/auth/signin', { email, password: `v6 guess ${i}` })).status, 401);
  assert.equal((await from(8).call('POST', '/api/auth/signin', { email, password: 'v6 guess 8' })).status, 429, 'the ninth, from a ninth address of the /64');
  // Another /64, and an IPv4 address, are not held back by it.
  assert.equal((await browser('2001:db8:77:2::1').call('POST', '/api/auth/signin', { email, password: PW })).status, 200);
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: PW })).status, 200);
});

await check('an expired session is refused', async () => {
  const b = browser();
  await b.call('POST', '/api/auth/signin', { email: 'ann@example.com', password: PW });
  const before = db.prepare('SELECT MAX(id) AS id FROM sessions').get().id;
  db.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), before);
  assert.equal((await b.call('GET', '/api/me')).status, 401);
});

await check('a page drawn for one account cannot write as another that signed in on the same browser since', async () => {
  // One browser, two tabs: the first was drawn for Ann, then Bea signed in
  // in the second, which replaced the cookie both tabs send.
  const tab = browser();
  const ann = (await tab.call('POST', '/api/auth/signin', { email: 'ann@example.com', password: PW })).data.user;
  await account('bea@example.com', 'Bea');
  await tab.call('POST', '/api/auth/signin', { email: 'bea@example.com', password: PW });
  const r = await tab.call('PATCH', '/api/me', { name: 'Ann' }, { 'X-Account': String(ann.id) });
  assert.equal(r.status, 401);
  assert.equal(r.data.switched, true, 'the page reloads as whoever is signed in now');
  assert.equal((await tab.call('GET', '/api/me')).data.name, 'Bea', "Bea's account was not renamed from Ann's page");
  const t = await tab.call('POST', '/api/trades', { borrow_date: '2026-09-01', borrow_amount: '1000', borrow_currency: 'USDC', borrow_apr: '4', platform: 'aave', side: 'long' }, { 'X-Account': String(ann.id) });
  assert.equal(t.status, 401);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM trades t JOIN users u ON u.id = t.user_id WHERE u.email = 'bea@example.com'").get().n, 0);
});

await check('Log out from a page drawn for one account leaves alone another that signed in since', async () => {
  // The stale tab's Log out, in the second before another tab's sign-in
  // reloaded it, signed that other account out.
  const tab = browser();
  const ann = (await tab.call('POST', '/api/auth/signin', { email: 'ann@example.com', password: PW })).data.user;
  await tab.call('POST', '/api/auth/signin', { email: 'bea@example.com', password: PW });
  const bea = (await tab.call('GET', '/api/me')).data;
  const r = await tab.call('POST', '/api/auth/signout', {}, { 'X-Account': String(ann.id) });
  assert.equal(r.status, 401);
  assert.equal(r.data.switched, true, 'the page reloads as whoever is signed in now');
  assert.equal((await tab.call('GET', '/api/me')).status, 200, "Bea is still signed in");
  assert.equal((await tab.call('POST', '/api/auth/signout', {}, { 'X-Account': String(bea.id) })).status, 204, 'her own page signs her out');
  assert.equal((await tab.call('GET', '/api/me')).status, 401);
});

await check('every gated answer names its account, so a page whose /api/me failed can name it from then on', async () => {
  const tab = browser();
  const ann = (await tab.call('POST', '/api/auth/signin', { email: 'ann@example.com', password: PW })).data.user;
  for (const url of ['/api/trades', '/api/wallets', '/api/me']) assert.equal((await tab.call('GET', url)).account, String(ann.id), url);
  assert.equal((await browser().call('GET', '/api/trades')).account, null, 'no session, no account');
  assert.equal((await tab.call('GET', '/api/trades', undefined, { 'X-Account': '999999' })).account, null, 'nor on a refusal');
});

/* ------------------------------------------------------------- sessions */

await check('sessions are listed with this one marked, and signing the others out ends them', async () => {
  const one = browser();
  const two = browser();
  await one.call('POST', '/api/auth/signin', { email: 'fresh-s@example.com', password: PW });
  const acct = await account('sess@example.com');
  await one.call('POST', '/api/auth/signin', { email: 'sess@example.com', password: PW });
  await two.call('POST', '/api/auth/signin', { email: 'sess@example.com', password: PW });
  const list = (await one.call('GET', '/api/me/sessions')).data;
  assert.equal(list.length, 3);
  assert.equal(list.filter((s) => s.current).length, 1);
  assert.equal((await one.call('DELETE', '/api/me/sessions')).data.revoked, 2);
  assert.equal((await two.call('GET', '/api/me')).status, 401);
  assert.equal((await acct.call('GET', '/api/me')).status, 401);
  assert.equal((await one.call('GET', '/api/me')).status, 200);
  // Another account's session id is no session of this one.
  const otherId = db.prepare("SELECT s.id FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = 'ann@example.com' AND s.revoked_at IS NULL").get().id;
  assert.equal((await one.call('DELETE', `/api/me/sessions/${otherId}`)).status, 404);
  assert.equal(db.prepare('SELECT revoked_at FROM sessions WHERE id = ?').get(otherId).revoked_at, null);
  // Signing out ends the session on the server, not only the cookie.
  const cookie = one.cookie;
  assert.equal((await one.call('POST', '/api/auth/signout', {})).status, 204);
  assert.equal((await fetch(`${BASE}/api/me`, { headers: { Cookie: cookie } })).status, 401);
});

await check('a sign-in checking the old password while a reset lands opens no session', async () => {
  // The sign-in read the account, then spent most of a second on the
  // password; the reset ended every session meanwhile, and the sign-in then
  // opened one with the password just replaced.
  const email = 'race-reset@example.com';
  await account(email);
  await browser().call('POST', '/api/auth/forgot', { email });
  const { link } = await mailN(email, 'reset', 1);
  const NEW = 'replaced while signing in';
  const late = browser();
  const reset = browser().call('POST', '/api/auth/reset', { token: tokenIn(link), password: NEW, confirm: NEW });
  await wait(30);
  const signin = late.call('POST', '/api/auth/signin', { email, password: PW });
  assert.equal((await reset).status, 200);
  await signin;
  assert.equal((await late.call('GET', '/api/me')).status, 401, 'the old password opened a session after the reset');
});

await check('a request that slides a remembered session never sets its cookie back over a newer one', async () => {
  // A slower request slid the session and sent the token it came with; a
  // proof given meanwhile had replaced it, so the browser was left with a
  // dead cookie and signed out on its next click.
  const email = 'recookie@example.com';
  await account(email);
  const b = browser();
  await b.call('POST', '/api/auth/signin', { email, password: PW, remember: true });
  db.prepare("UPDATE sessions SET last_seen_at = '2026-01-01T00:00:00.000Z' WHERE user_id = (SELECT id FROM users WHERE email = ?)").run(email);
  // Two comparisons (the current password, then the new one against it): slower than the proof.
  const slow = b.call('POST', '/api/me/password', { current: PW, password: PW, confirm: PW });
  await wait(30);
  const proof = b.call('POST', '/api/me/reauth', { password: PW });
  assert.equal((await proof).status, 200);
  assert.equal((await slow).status, 400);
  assert.equal((await b.call('GET', '/api/me')).status, 200, 'signed out by the slower answer');
});

await check('signing one device out voids a link code not used yet', async () => {
  const email = 'onecode@example.com';
  const owner = await account(email);
  const other = browser();
  await other.call('POST', '/api/auth/signin', { email, password: PW });
  assert.equal((await other.call('POST', '/api/me/telegram/code', {})).status, 200);
  const id = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  const theirs = (await owner.call('GET', '/api/me/sessions')).data.find((s) => !s.current);
  assert.equal((await owner.call('DELETE', `/api/me/sessions/${theirs.id}`)).status, 204);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL').get(id).n, 0);
});

/* ------------------------------------------------------------ passwords */

await check('a password change needs the current one, ends the other sessions and mails the owner', async () => {
  const email = 'pw@example.com';
  const here = await account(email);
  const there = browser();
  await there.call('POST', '/api/auth/signin', { email, password: PW });
  const NEW = 'a brand new passphrase';
  assert.equal((await here.call('POST', '/api/me/password', { current: 'not it at all', password: NEW, confirm: NEW })).status, 400);
  assert.equal((await here.call('POST', '/api/me/password', { current: PW, password: NEW, confirm: NEW })).status, 200);
  assert.equal((await here.call('GET', '/api/me')).status, 200, 'this session stays');
  assert.equal((await there.call('GET', '/api/me')).status, 401, 'every other one ends');
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: PW })).status, 401);
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: NEW })).status, 200);
  await mailN(email, 'passwordChanged', 1);
});

await check('forgot password answers the same for any address; a reset link works once and ends every session', async () => {
  const email = 'reset@example.com';
  const signedIn = await account(email);
  const known = await browser().call('POST', '/api/auth/forgot', { email });
  const unknown = await browser().call('POST', '/api/auth/forgot', { email: 'ghost@example.com' });
  assert.equal(known.status, 202);
  assert.deepEqual(known.data, unknown.data);
  const { link } = await mailN(email, 'reset', 1);
  await wait(100);
  assert.equal(mailsTo('ghost@example.com').length, 0);
  const NEW = 'reset to this phrase';
  const token = tokenIn(link);
  assert.equal((await browser().call('POST', '/api/auth/reset', { token, password: NEW, confirm: NEW })).status, 200);
  assert.equal((await browser().call('POST', '/api/auth/reset', { token, password: NEW, confirm: NEW })).status, 400);
  assert.equal((await signedIn.call('GET', '/api/me')).status, 401, 'whoever had the old password is out');
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: NEW })).status, 200);
});

await check('mails to one address are capped, and the answer never says so', async () => {
  const email = 'cap@example.com';
  await account(email);
  const replies = [];
  for (let i = 0; i < 6; i += 1) replies.push(await browser().call('POST', '/api/auth/forgot', { email }));
  assert.ok(replies.every((r) => r.status === 202 && r.data.message === replies[0].data.message));
  await wait(200);
  assert.equal(mailsTo(email, 'reset').length, 3);
});

await check('a password reset unlinks the Telegram chats and voids unused link codes', async () => {
  // Whoever had the password linked their own chat, made it take the alerts,
  // and kept reading /holding there after the reset meant to shut them out.
  const email = 'chats@example.com';
  await account(email);
  const id = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  const now = new Date().toISOString();
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, title, kind, alerts, created_at) VALUES (?, '999', 'Intruder', 'private', 1, ?)").run(id, now);
  db.prepare("INSERT INTO telegram_link_codes (code_hash, user_id, expires_at) VALUES ('pending-code', ?, ?)").run(id, new Date(Date.now() + 600_000).toISOString());
  await browser().call('POST', '/api/auth/forgot', { email });
  const { link } = await mailN(email, 'reset', 1);
  const NEW = 'nobody else has this';
  assert.equal((await browser().call('POST', '/api/auth/reset', { token: tokenIn(link), password: NEW, confirm: NEW })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_links WHERE user_id = ?').get(id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL').get(id).n, 0);
  assert.match((await mailN(email, 'passwordChanged', 1)).text, /Telegram chat was unlinked/);
});

await check('a link code, and the choice of alerts chat, need recent proof', async () => {
  const email = 'code@example.com';
  const b = await account(email);
  db.prepare("UPDATE sessions SET reauth_at = '2026-01-01T00:00:00.000Z' WHERE user_id = (SELECT id FROM users WHERE email = ?)").run(email);
  const code = await b.call('POST', '/api/me/telegram/code', {});
  assert.equal(code.status, 403);
  assert.equal(code.data.reauth, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM telegram_link_codes WHERE user_id = (SELECT id FROM users WHERE email = ?)').get(email).n, 0);
  assert.equal((await b.call('PUT', '/api/me/telegram/1/alerts', {})).status, 403);
  await b.call('POST', '/api/me/reauth', { password: PW });
  assert.equal((await b.call('POST', '/api/me/telegram/code', {})).status, 200);
});

await check('a test message refused for want of a chat does not hold back the first one after linking', async () => {
  const email = 'firsttest@example.com';
  const b = await account(email);
  const refused = await b.call('POST', '/api/alerts/test', {});
  assert.equal(refused.data.ok, false);
  assert.doesNotMatch(refused.data.error, /few seconds/);
  const id = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, title, kind, alerts, created_at) VALUES (?, '4242', 'Mine', 'private', 1, ?)").run(id, new Date().toISOString());
  const sent = await b.call('POST', '/api/alerts/test', {});
  assert.doesNotMatch(String(sent.data.error ?? ''), /few seconds/, 'the refused test started the wait');
});

await check('a release from before 4.0.0 cannot start on a ledger 4.0.0 has opened', async () => {
  // It started, served every account's trades with no sign-in and sent every
  // account's alerts to TELEGRAM_CHAT_ID. Its first wallet statement now fails.
  assert.throws(() => db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_name ON wallets (name COLLATE NOCASE)'), /already a table named idx_wallets_name/);
  // A release from before wallets never asks for that name: 2.2.0 started on
  // this ledger. Every release since 0.0.1 makes this index as it starts.
  assert.throws(() => db.exec('CREATE INDEX IF NOT EXISTS idx_trades_borrow_date ON trades (borrow_date)'), /already a table named idx_trades_borrow_date/);
});

/* ---------------------------------------------------------------- scripts */

const script = (name, args, extra = {}) =>
  spawnSync(process.execPath, [`scripts/${name}`, ...args], {
    cwd: root,
    env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: dbFile, ETHROUNDTRIP_CONFIG: openConfig, APP_BASE_URL: BASE, ...extra },
    encoding: 'utf8',
  });

await check("a switched-off account's alerts chat taken by another passes its alerts to its next chat", async () => {
  // Left with no alerts chat, the account switched back on waited for alerts
  // that were never sent, while Settings listed a linked chat.
  const off = await account('took@example.com');
  const offId = db.prepare("SELECT id FROM users WHERE email = 'took@example.com'").get().id;
  const takerId = db.prepare("SELECT id FROM users WHERE email = 'ann@example.com'").get().id;
  const now = new Date().toISOString();
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, title, kind, alerts, created_at) VALUES (?, '777', 'Main', 'private', 1, ?)").run(offId, now);
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, title, kind, alerts, created_at) VALUES (?, '-778', 'Group', 'group', 0, ?)").run(offId, now);
  assert.equal(script('account.mjs', ['disable', '--email', 'took@example.com']).status, 0);
  const took = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const t = await import('./tglinks.js'); const { code } = t.newLinkCode(${takerId});
       console.log(JSON.stringify(t.useLinkCode(code, { id: 777, type: 'private', first_name: 'Ann' })));`,
    ],
    { cwd: root, env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: dbFile, ETHROUNDTRIP_CONFIG: openConfig }, encoding: 'utf8' },
  );
  assert.equal(took.status, 0, took.stderr);
  assert.equal(JSON.parse(took.stdout.trim().split('\n').pop()).ok, true);
  assert.equal(db.prepare("SELECT user_id FROM telegram_links WHERE chat_id = '777'").get().user_id, takerId);
  assert.equal(db.prepare("SELECT alerts FROM telegram_links WHERE chat_id = '-778'").get().alerts, 1);
  assert.ok(off);
});

await check('a switched-off account gets no session, however it signed in, and none comes back with enable', async () => {
  // A passkey sign-in checks the account, then the signature; a disable
  // landing in between left a session that enable brought back to life.
  const email = 'off-race@example.com';
  await account(email);
  assert.equal(script('account.mjs', ['disable', '--email', email]).status, 0);
  const id = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  const opened = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { startSession } = await import('./auth.js');
       console.log(JSON.stringify(startSession({ headers: {}, ip: '10.9.9.9' }, { append() {} }, ${id}, false)));`,
    ],
    { cwd: root, env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: dbFile, ETHROUNDTRIP_CONFIG: openConfig }, encoding: 'utf8' },
  );
  assert.equal(opened.status, 0, opened.stderr);
  assert.equal(opened.stdout.trim().split('\n').pop(), 'false');
  assert.equal(script('account.mjs', ['enable', '--email', email]).status, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL').get(id).n, 0);
});

await check('account.mjs makes an account whose one-time link chooses its password and confirms it', async () => {
  const made = script('account.mjs', ['create', '--email', 'Made@Example.com', '--name', 'Made by hand']);
  assert.equal(made.status, 0, made.stderr);
  const token = tokenIn(made.stdout.trim().split('\n').pop());
  assert.equal((await browser().call('POST', '/api/auth/signin', { email: 'made@example.com', password: PW })).status, 401, 'no password yet');
  // A newer link voids the older one.
  const again = script('account.mjs', ['setup-link', '--email', 'made@example.com']);
  const newer = tokenIn(again.stdout.trim().split('\n').pop());
  assert.equal((await browser().call('POST', '/api/auth/reset', { token, password: PW, confirm: PW })).status, 400);
  assert.equal((await browser().call('POST', '/api/auth/reset', { token: newer, password: PW, confirm: PW })).status, 200);
  assert.equal((await browser().call('POST', '/api/auth/reset', { token: newer, password: PW, confirm: PW })).status, 400);
  assert.equal((await browser().call('POST', '/api/auth/signin', { email: 'made@example.com', password: PW })).status, 200);
});

await check('account.mjs disable signs an account out everywhere and keeps it out; enable lets it back', async () => {
  const b = await account('off@example.com');
  const off = script('account.mjs', ['disable', '--email', 'off@example.com']);
  assert.equal(off.status, 0, off.stderr);
  assert.equal((await b.call('GET', '/api/me')).status, 401);
  assert.equal((await browser().call('POST', '/api/auth/signin', { email: 'off@example.com', password: PW })).status, 403);
  // A link printed before the switch-off is void: it set a password while
  // the account was off, and that password opened it once it was on again.
  const link = script('account.mjs', ['setup-link', '--email', 'off@example.com']);
  assert.equal(link.status, 1, 'no link for an account that is off');
  assert.equal(script('account.mjs', ['enable', '--email', 'off@example.com']).status, 0);
  const early = tokenIn(script('account.mjs', ['setup-link', '--email', 'off@example.com']).stdout.trim().split('\n').pop());
  assert.equal(script('account.mjs', ['disable', '--email', 'off@example.com']).status, 0);
  assert.equal((await browser().call('POST', '/api/auth/reset', { token: early, password: 'set while off', confirm: 'set while off' })).status, 400);
  assert.equal(script('account.mjs', ['enable', '--email', 'off@example.com']).status, 0);
  assert.equal((await browser().call('POST', '/api/auth/signin', { email: 'off@example.com', password: 'set while off' })).status, 401);
  assert.equal((await browser().call('POST', '/api/auth/signin', { email: 'off@example.com', password: PW })).status, 200);
});

await check('a setup link printed before a password change or a reset cannot undo it, and one that replaces a password is mailed', async () => {
  const email = 'leftlink@example.com';
  const owner = await account(email);
  const linkOf = () => tokenIn(script('account.mjs', ['setup-link', '--email', email]).stdout.trim().split('\n').pop());
  const take = (token, password) => browser().call('POST', '/api/auth/reset', { token, password, confirm: password });
  // Printed, then the owner changes the password from Settings: the link held
  // a way to set it again, and signed the owner out with a password of its own.
  const printed = linkOf();
  const NEW = 'changed in settings now';
  assert.equal((await owner.call('POST', '/api/me/password', { current: PW, password: NEW, confirm: NEW })).status, 200);
  assert.equal((await take(printed, 'whoever kept the link')).status, 400, 'void after a password change');
  assert.equal((await owner.call('GET', '/api/me')).status, 200);
  // Printed, then a reset by mail: the same.
  const before = linkOf();
  await browser().call('POST', '/api/auth/forgot', { email });
  const { link } = await mailN(email, 'reset', 1);
  const RESET = 'reset by mail instead';
  assert.equal((await take(tokenIn(link), RESET)).status, 200);
  assert.equal((await take(before, 'whoever kept the link')).status, 400, 'void after a reset');
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: RESET })).status, 200);
  // A setup link used on an account that had a password is a change its owner hears of.
  const changes = mailsTo(email, 'passwordChanged').length;
  assert.equal((await take(linkOf(), 'set by a setup link')).status, 200);
  await mailN(email, 'passwordChanged', changes + 1);
});

/* ---------------------------------------------------------------- passkeys */

await check('a passkey is added only with recent proof, signs in with no email, and cannot be replayed or used elsewhere', async () => {
  const email = 'keys@example.com';
  const b = await account(email);
  const key = softPasskey({ origin: ORIGIN, rpId: 'localhost' });
  // Not recent: the options come (the device is asked once, straight after
  // the click), and saving what it answered asks the reader to prove it is
  // them; the same answer is then sent again, with no second prompt.
  db.prepare("UPDATE sessions SET reauth_at = '2026-01-01T00:00:00.000Z' WHERE user_id = (SELECT id FROM users WHERE email = ?)").run(email);
  const options = await b.call('POST', '/api/me/passkeys/options', {});
  assert.equal(options.status, 200);
  const made = key.register(options.data);
  const stale = await b.call('POST', '/api/me/passkeys', { response: made, name: 'Soft key' });
  assert.equal(stale.status, 403);
  assert.equal(stale.data.reauth, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = (SELECT id FROM users WHERE email = ?)').get(email).n, 0);
  assert.equal((await b.call('POST', '/api/me/reauth', { password: 'not my password' })).status, 401);
  assert.equal((await b.call('POST', '/api/me/reauth', { password: PW })).status, 200);
  const added = await b.call('POST', '/api/me/passkeys', { response: made, name: 'Soft key' });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.equal(added.data.length, 1);
  await mailN(email, 'passkeyAdded', 1);
  // Its challenge is spent: the same registration again is refused.
  const again = await b.call('POST', '/api/me/passkeys', { response: key.register(options.data) });
  assert.ok(again.status >= 400 && again.status < 500, `answered ${again.status}`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = (SELECT id FROM users WHERE email = ?)').get(email).n, 1);

  const other = browser();
  const o = await other.call('POST', '/api/auth/passkey/options', {});
  const assertion = key.assert(o.data);
  const signin = await other.call('POST', '/api/auth/passkey/verify', { response: assertion, remember: true });
  assert.equal(signin.status, 200, JSON.stringify(signin.data));
  assert.equal((await other.call('GET', '/api/me')).data.email, email);
  assert.equal((await other.call('GET', '/api/me')).data.recentAuth, true, 'a passkey sign-in counts as proof');
  // Replayed, from another origin, with the counter gone back, without user verification.
  assert.equal((await browser().call('POST', '/api/auth/passkey/verify', { response: assertion })).status, 401);
  const evil = browser();
  let p = await evil.call('POST', '/api/auth/passkey/options', {});
  assert.equal((await evil.call('POST', '/api/auth/passkey/verify', { response: key.assert(p.data, { origin: 'https://evil.example' }) })).status, 401);
  p = await evil.call('POST', '/api/auth/passkey/options', {});
  assert.equal((await evil.call('POST', '/api/auth/passkey/verify', { response: key.assert(p.data, { counter: 1 }) })).status, 401);
  p = await evil.call('POST', '/api/auth/passkey/options', {});
  assert.equal((await evil.call('POST', '/api/auth/passkey/verify', { response: key.assert(p.data, { flags: 0x01 }) })).status, 401);
  assert.ok(!evil.cookie);
});

await check('proving it is you by passkey again and again never locks the password change', async () => {
  // Each proof by passkey cost two of the eight tries and none was given
  // back: the fifth in a quarter hour was refused, and the password change with it.
  const email = 'often@example.com';
  const b = await account(email);
  const key = softPasskey({ origin: ORIGIN, rpId: 'localhost' });
  const o = await b.call('POST', '/api/me/passkeys/options', {});
  assert.equal((await b.call('POST', '/api/me/passkeys', { response: key.register(o.data) })).status, 201);
  for (let i = 0; i < 6; i += 1) {
    const p = await b.call('POST', '/api/me/reauth/passkey/options', {});
    assert.equal(p.status, 200, `proof ${i + 1}`);
    assert.equal((await b.call('POST', '/api/me/reauth/passkey', { response: key.assert(p.data) })).status, 200, `proof ${i + 1}`);
  }
  assert.equal((await b.call('POST', '/api/me/reauth', { password: PW })).status, 200);
});

await check('a password reset removes the passkeys, so whoever had the old password has no way back in', async () => {
  const email = 'stolen@example.com';
  const intruder = await account(email);
  const key = softPasskey({ origin: ORIGIN, rpId: 'localhost' });
  const o = await intruder.call('POST', '/api/me/passkeys/options', {});
  assert.equal((await intruder.call('POST', '/api/me/passkeys', { response: key.register(o.data) })).status, 201);
  await browser().call('POST', '/api/auth/forgot', { email });
  const { link } = await mailN(email, 'reset', 1);
  const NEW = 'only the owner knows';
  assert.equal((await browser().call('POST', '/api/auth/reset', { token: tokenIn(link), password: NEW, confirm: NEW })).status, 200);
  const again = browser();
  const p = await again.call('POST', '/api/auth/passkey/options', {});
  assert.equal((await again.call('POST', '/api/auth/passkey/verify', { response: key.assert(p.data) })).status, 401);
  assert.match((await mailN(email, 'passwordChanged', 1)).text, /passkey was removed/);
});

await check('two assertions verified at once never take the counter back', async () => {
  const email = 'race@example.com';
  const b = await account(email);
  const key = softPasskey({ origin: ORIGIN, rpId: 'localhost' });
  const o = await b.call('POST', '/api/me/passkeys/options', {});
  assert.equal((await b.call('POST', '/api/me/passkeys', { response: key.register(o.data) })).status, 201);
  const x = browser();
  const y = browser();
  const [ox, oy] = [await x.call('POST', '/api/auth/passkey/options', {}), await y.call('POST', '/api/auth/passkey/options', {})];
  await Promise.all([
    x.call('POST', '/api/auth/passkey/verify', { response: key.assert(ox.data, { counter: 100 }) }),
    y.call('POST', '/api/auth/passkey/verify', { response: key.assert(oy.data, { counter: 50 }) }),
  ]);
  const stored = db.prepare('SELECT counter FROM passkeys WHERE user_id = (SELECT id FROM users WHERE email = ?)').get(email).counter;
  assert.equal(stored, 100);
});

await check('a refused passkey sign-in moves nothing and is logged; failed proofs are logged too', async () => {
  const email = 'keyoff@example.com';
  const b = await account(email);
  const key = softPasskey({ origin: ORIGIN, rpId: 'localhost' });
  const options = await b.call('POST', '/api/me/passkeys/options', {});
  assert.equal((await b.call('POST', '/api/me/passkeys', { response: key.register(options.data) })).status, 201);
  const id = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  db.prepare("UPDATE users SET disabled_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(id);
  const other = browser();
  const o = await other.call('POST', '/api/auth/passkey/options', {});
  assert.equal((await other.call('POST', '/api/auth/passkey/verify', { response: key.assert(o.data) })).status, 403);
  const row = db.prepare('SELECT counter, last_used_at FROM passkeys WHERE user_id = ?').get(id);
  assert.equal(row.last_used_at, null, 'Settings showed a use that never signed in');
  assert.equal(row.counter, 0);
  db.prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').run(id);
  const failed = () => db.prepare("SELECT COUNT(*) AS n FROM auth_events WHERE kind = 'signin_failed' AND detail = 'passkey'").get().n;
  const before = failed();
  const p = await other.call('POST', '/api/auth/passkey/options', {});
  assert.equal((await other.call('POST', '/api/auth/passkey/verify', { response: key.assert(p.data, { origin: 'https://evil.example' }) })).status, 401);
  assert.equal(failed(), before + 1, 'a failed passkey sign-in is logged as a wrong password is');
  const r = await b.call('POST', '/api/me/reauth/passkey/options', {});
  // b was signed out by the switch-off; sign in again to prove.
  if (r.status === 401) await b.call('POST', '/api/auth/signin', { email, password: PW });
  const ro = await b.call('POST', '/api/me/reauth/passkey/options', {});
  assert.equal((await b.call('POST', '/api/me/reauth/passkey', { response: key.assert(ro.data, { flags: 0x01 }) })).status, 401);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auth_events WHERE kind = 'reauth_failed' AND detail = 'passkey' AND user_id = ?").get(id).n, 1);
});

await check('a passkey name keeps no invisible characters and is cut on whole characters; unknown transports are dropped', async () => {
  const email = 'keyname@example.com';
  const b = await account(email);
  const key = softPasskey({ origin: ORIGIN, rpId: 'localhost' });
  const options = await b.call('POST', '/api/me/passkeys/options', {});
  const made = key.register(options.data);
  made.response.transports = ['internal', 'x-made-up', 'usb'];
  const added = await b.call('POST', '/api/me/passkeys', { response: made, name: '\u200b\u200e' });
  assert.equal(added.status, 201, JSON.stringify(added.data));
  assert.doesNotMatch(added.data[0].name, /[\u200b\u200e]/, 'a blank-looking name falls back to the device');
  assert.notEqual(added.data[0].name.trim(), '');
  const stored = db.prepare('SELECT id, transports FROM passkeys WHERE user_id = (SELECT id FROM users WHERE email = ?)').get(email);
  assert.deepEqual(JSON.parse(stored.transports), ['internal', 'usb']);
  // Bidi overrides go; 59 letters and a family emoji keep the emoji whole.
  const long = `${'a'.repeat(59)}\u{1F468}\u200D\u{1F469}\u200D\u{1F467}tail`;
  const renamed = await b.call('PATCH', `/api/me/passkeys/${stored.id}`, { name: `\u202Eevil${long}` });
  assert.equal(renamed.status, 200);
  const name = renamed.data[0].name;
  assert.doesNotMatch(name, /[\u202E\u200B\u200E]/);
  assert.ok(!/\u200D$/.test(name) && !/[\uD800-\uDBFF]$/.test(name), `cut mid-character: ${JSON.stringify(name.slice(-4))}`);
});

await check("passkey sign-ins from an address never hold back a signed-in reader's add there", async () => {
  const ip = '10.9.9.9';
  for (let i = 0; i < 31; i += 1) await browser(ip).call('POST', '/api/auth/passkey/options', {});
  const b = browser(ip);
  const email = 'sameip@example.com';
  await b.call('POST', '/api/auth/register', { name: 'Same', email, password: PW, confirm: PW });
  const mail = await mailN(email, 'verify', 1);
  assert.equal((await b.call('POST', '/api/auth/verify', { token: tokenIn(mail.link), password: PW })).status, 200);
  assert.equal((await b.call('POST', '/api/me/passkeys/options', {})).status, 200, 'the add was held back by strangers\' sign-ins');
});

await check('Settings can tell a link code is spent or void; codes are capped per hour', async () => {
  const email = 'codes@example.com';
  const b = await account(email);
  const first = await b.call('POST', '/api/me/telegram/code', {});
  assert.equal(first.status, 200);
  assert.equal((await b.call('GET', '/api/me/telegram')).data.codeOpen, true);
  db.prepare("UPDATE telegram_link_codes SET used_at = '2026-01-01' WHERE user_id = (SELECT id FROM users WHERE email = ?)").run(email);
  assert.equal((await b.call('GET', '/api/me/telegram')).data.codeOpen, false, 'a code spent with no new chat');
  // Ten tries an hour: the first was one.
  const tries = [];
  for (let i = 0; i < 10; i += 1) tries.push((await b.call('POST', '/api/me/telegram/code', {})).status);
  assert.equal(tries.at(-1), 429, `no cap on codes: ${tries.join(' ')}`);
});

await check("one account cannot see, rename or remove another's passkey", async () => {
  const a = browser();
  await a.call('POST', '/api/auth/signin', { email: 'keys@example.com', password: PW });
  const id = (await a.call('GET', '/api/me/passkeys')).data[0].id;
  const b = await account('nokeys@example.com');
  assert.deepEqual((await b.call('GET', '/api/me/passkeys')).data, []);
  assert.equal((await b.call('PATCH', `/api/me/passkeys/${id}`, { name: 'mine now' })).status, 404);
  assert.equal((await b.call('DELETE', `/api/me/passkeys/${id}`)).status, 404);
  assert.equal(db.prepare('SELECT name FROM passkeys WHERE id = ?').get(id).name, 'Soft key');
  // Removing it needs proof too, and then it signs in no more.
  db.prepare("UPDATE sessions SET reauth_at = '2026-01-01T00:00:00.000Z'").run();
  assert.equal((await a.call('DELETE', `/api/me/passkeys/${id}`)).status, 403);
  await a.call('POST', '/api/me/reauth', { password: PW });
  assert.equal((await a.call('DELETE', `/api/me/passkeys/${id}`)).status, 200);
  await mailN('keys@example.com', 'passkeyRemoved', 1);
});

/* --------------------------------------------------- one account, one ledger */

const WALLET = '0x00000000000000000000000000000000000000a1';
const HASH = `0x${'ab'.repeat(32)}`;
const trade = {
  borrow_date: '2026-09-01',
  borrow_amount: '30000',
  borrow_currency: 'USDC',
  borrow_apr: '4',
  platform: 'aave',
  side: 'long',
};
const purchase = { asset: 'eth', buy_date: '2026-09-01', buy_amount: '30000', buy_eth: '10', buy_gas_usd: '3' };

async function ledgerOf(b) {
  const w = await b.call('POST', '/api/wallets', { name: 'Main', address: WALLET, network: 'ethereum' });
  assert.equal(w.status, 201, JSON.stringify(w.data));
  const t = await b.call('POST', '/api/trades', { ...trade, wallet_id: w.data.id });
  assert.equal(t.status, 201, JSON.stringify(t.data));
  const held = await b.call('PATCH', `/api/trades/${t.data.id}`, purchase);
  assert.equal(held.status, 200, JSON.stringify(held.data));
  const alert = await b.call('PUT', `/api/trades/${t.data.id}/alert`, { goal_price: '3500', market: 'ETH' });
  assert.equal(alert.status, 200, JSON.stringify(alert.data));
  const pasted = await b.call('PUT', `/api/trades/${t.data.id}/tx/buy`, { hash: HASH });
  assert.equal(pasted.status, 200, JSON.stringify(pasted.data));
  return { wallet: w.data.id, trade: t.data.id, alert: alert.data.id ?? alert.data.alert?.id };
}

await check("every route answers 404 for another account's rows, and lists show only one's own", async () => {
  const a = await account('alice@example.com');
  const b = await account('bob@example.com');
  // The same wallet, name and hash on both: unique per account, not across the ledger.
  const A = await ledgerOf(a);
  const B = await ledgerOf(b);
  assert.notEqual(A.trade, B.trade);
  const aAlert = db.prepare("SELECT id FROM alerts WHERE trade_id = ? AND status = 'armed'").get(A.trade).id;

  const own = (await b.call('GET', '/api/trades?derived=0')).data;
  assert.deepEqual(own.map((t) => t.id), [B.trade]);
  assert.deepEqual((await b.call('GET', '/api/wallets')).data.wallets.map((w) => w.id), [B.wallet]);
  assert.ok((await b.call('GET', '/api/alerts/log')).data.alerts.every((r) => r.trade_id !== A.trade));
  // Keyed by trade: one's own trade alone, though both hold the same hash.
  assert.deepEqual(Object.keys((await b.call('GET', '/api/stage-txs')).data), [String(B.trade)]);

  const refused = [
    ['GET', `/api/trades/${A.trade}/alert/preview?goal_price=3500`],
    ['PATCH', `/api/trades/${A.trade}`, { borrow_apr: '5' }],
    ['DELETE', `/api/trades/${A.trade}`],
    ['PUT', `/api/trades/${A.trade}/alert`, { goal_price: '3600', market: 'ETH' }],
    ['DELETE', `/api/alerts/${aAlert}`],
    ['PUT', `/api/trades/${A.trade}/tx/buy`, { hash: HASH }],
    ['DELETE', `/api/trades/${A.trade}/tx/buy`],
    ['POST', `/api/trades/${A.trade}/tx/buy/find`, {}],
    ['GET', `/api/trades/${A.trade}/tx/buy/check`],
    ['PATCH', `/api/wallets/${A.wallet}`, { name: 'Taken' }],
    ['DELETE', `/api/wallets/${A.wallet}`],
  ];
  for (const [method, url, body] of refused) {
    const r = await b.call(method, url, body);
    assert.equal(r.status, 404, `${method} ${url} answered ${r.status} ${JSON.stringify(r.data)}`);
  }
  // A trade of one's own cannot name another account's wallet.
  const borrowed = await b.call('PATCH', `/api/trades/${B.trade}`, { wallet_id: A.wallet });
  assert.equal(borrowed.status, 400);
  // Delete all alerts deletes one's own alone.
  await b.call('DELETE', '/api/alerts');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM alerts WHERE trade_id = ? AND status = 'armed'").get(A.trade).n, 1);
  // A's rows are as they were.
  const mine = (await a.call('GET', '/api/trades?derived=0')).data;
  assert.equal(mine.length, 1);
  assert.equal(String(mine[0].borrow_apr), '4');
  assert.equal(mine[0].wallet_id, A.wallet);
});

/* ------------------------------------------------------------- the claim */

await check('claim-legacy gives the ownerless rows to one account, a dry run writes nothing, and a rerun is a no-op', async () => {
  const legacy = path.join(tmp, 'legacy.db');
  const cfg = path.join(tmp, 'legacy.env');
  fs.writeFileSync(cfg, 'TELEGRAM_BOT_TOKEN=1:x\nTELEGRAM_CHAT_ID=-100\nTELEGRAM_OWNER_ID=77\n');
  // A ledger with the schema up to date but rows from before accounts: the
  // owner triggers are dropped to put them in, and db.js makes them again.
  const made = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./db.js')"], {
    cwd: root,
    env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: legacy, ETHROUNDTRIP_CONFIG: cfg },
    encoding: 'utf8',
  });
  assert.equal(made.status, 0, made.stderr);
  const l = new Database(legacy);
  for (const t of l.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) l.exec(`DROP TRIGGER ${t.name}`);
  const now = new Date().toISOString();
  const other = l.prepare("INSERT INTO users (name, email, created_at, updated_at) VALUES ('Other', 'other@example.com', ?, ?)").run(now, now).lastInsertRowid;
  const wallet = l.prepare("INSERT INTO wallets (name, address, network, created_at, updated_at) VALUES ('Old', ?, 'ethereum', ?, ?)").run(WALLET, now, now).lastInsertRowid;
  const insertTrade = l.prepare(
    "INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, platform, wallet_id, user_id, created_at, updated_at) VALUES ('2026-01-05', 1000, 'USDC', 4, 'aave', ?, ?, ?, ?)",
  );
  insertTrade.run(wallet, null, now, now);
  insertTrade.run(wallet, null, now, now);
  const others = insertTrade.run(null, other, now, now).lastInsertRowid;
  l.prepare("UPDATE bot_state SET watch = 1, watch_chat = '77' WHERE id = 1").run();
  if (!l.prepare('SELECT 1 FROM bot_state WHERE id = 1').get()) {
    l.prepare("INSERT INTO bot_state (id, watch, watch_chat, updated_at) VALUES (1, 1, '77', ?)").run(now);
  }
  l.close();

  const run = (...args) => script('claim-legacy.mjs', ['--email', 'owner@example.com', '--name', 'Owner', ...args], { ETHROUNDTRIP_DB: legacy, ETHROUNDTRIP_CONFIG: cfg });
  const dry = run();
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /2 trades, 1 wallet/);
  assert.match(dry.stdout, /Dry run/);
  const look = new Database(legacy, { readonly: true });
  assert.equal(look.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1, 'the dry run made no account');
  assert.equal(look.prepare('SELECT COUNT(*) AS n FROM trades WHERE user_id IS NULL').get().n, 2);

  const applied = run('--apply');
  assert.equal(applied.status, 0, applied.stderr);
  const owner = look.prepare("SELECT * FROM users WHERE email = 'owner@example.com'").get();
  assert.ok(owner && owner.password_hash === null && owner.email_verified_at === null, 'made with no password, to be opened by a setup link');
  assert.equal(look.prepare('SELECT COUNT(*) AS n FROM trades WHERE user_id = ?').get(owner.id).n, 2);
  assert.equal(look.prepare('SELECT user_id FROM trades WHERE id = ?').get(others).user_id, other, "another account's trade stays its own");
  assert.equal(look.prepare('SELECT user_id FROM wallets WHERE id = ?').get(wallet).user_id, owner.id);
  const links = look.prepare('SELECT chat_id, alerts FROM telegram_links WHERE user_id = ? ORDER BY chat_id').all(owner.id);
  assert.deepEqual(links.map((x) => [x.chat_id, x.alerts]), [['-100', 1], ['77', 0]]);
  assert.equal(look.prepare("SELECT title FROM telegram_links WHERE chat_id = '-100'").get().title, 'Telegram group', 'not config.js\'s "your chat"');
  assert.equal(look.prepare('SELECT COUNT(*) AS n FROM telegram_watch').get().n, 1, '/watch carried across');
  assert.equal(look.prepare('SELECT watch FROM bot_state WHERE id = 1').get().watch, 0, 'and the old switch off, so nothing reports twice');

  // The owner unlinks the group; a rerun, which claims nothing, must not
  // link it again for its members to ask for the owner's positions.
  const rw = new Database(legacy);
  rw.prepare("DELETE FROM telegram_links WHERE chat_id = '-100'").run();
  rw.close();
  const rerun = run('--apply');
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.match(rerun.stdout, /0 trades, 0 wallets/);
  assert.deepEqual(look.prepare('SELECT chat_id FROM telegram_links').all().map((x) => x.chat_id), ['77']);

  // Another address on the ledger now claimed has nothing to take: it made
  // that account and linked config.env's chats to it.
  const stranger = script('claim-legacy.mjs', ['--email', 'stranger@example.com', '--apply'], { ETHROUNDTRIP_DB: legacy, ETHROUNDTRIP_CONFIG: cfg });
  assert.notEqual(stranger.status, 0);
  assert.match(stranger.stdout + stranger.stderr, /nothing for stranger@example.com to claim/);
  assert.equal(look.prepare("SELECT COUNT(*) AS n FROM users WHERE email = 'stranger@example.com'").get().n, 0);
  assert.deepEqual(look.prepare('SELECT chat_id FROM telegram_links').all().map((x) => x.chat_id), ['77']);
  look.close();

  // And from now on a row with no owner cannot be written.
  const w = new Database(legacy);
  assert.throws(
    () => w.prepare("INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, created_at, updated_at) VALUES ('2026-01-05', 1, 'USDC', 4, ?, ?)").run(now, now),
    /needs an owner/,
  );
  assert.throws(() => w.prepare('UPDATE trades SET user_id = ? WHERE id = ?').run(owner.id, others), /cannot change/);
  w.close();
});

await check('a dry run, or a list, leaves a ledger from before 4.0.0 as it was', async () => {
  // Opening it upgrades it, after which the version still serving it can no
  // longer save a wallet or a trade - so a preview runs on a copy.
  const old = path.join(tmp, 'v3.db');
  const v3 = new Database(old);
  v3.exec(`CREATE TABLE wallets (
    id INTEGER PRIMARY KEY AUTOINCREMENT, network TEXT NOT NULL DEFAULT 'ethereum', address TEXT NOT NULL,
    name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (network, address))`);
  v3.prepare("INSERT INTO wallets (address, name, created_at, updated_at) VALUES (?, 'Old', 'x', 'x')").run(WALLET);
  v3.close();
  const before = fs.readFileSync(old);
  const extra = { ETHROUNDTRIP_DB: old, ETHROUNDTRIP_CONFIG: closedConfig };
  const dry = script('claim-legacy.mjs', ['--email', 'owner@example.com'], extra);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /1 wallet/);
  const list = script('account.mjs', ['list'], extra);
  assert.match(list.stdout, /1 wallet with no owner/);
  // The two older scripts' dry runs too: they opened db.js on the ledger
  // itself, and the release serving it then failed every save "needs an owner".
  for (const name of ['set-side.mjs', 'set-platform.mjs']) {
    const r = script(name, [], extra);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /ran on a copy/, name);
  }
  assert.ok(fs.readFileSync(old).equals(before), 'the file is byte for byte as it was');
  assert.ok(!fs.existsSync(`${old}-wal`) || fs.statSync(`${old}-wal`).size === 0);
});

await check("the wallets rebuild never hands a deleted wallet's id out again, and a missing wallet is refused as missing", async () => {
  const old = path.join(tmp, 'v3-seq.db');
  const v3 = new Database(old);
  v3.exec(`CREATE TABLE wallets (
    id INTEGER PRIMARY KEY AUTOINCREMENT, network TEXT NOT NULL DEFAULT 'ethereum', address TEXT NOT NULL,
    name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (network, address))`);
  const add = v3.prepare("INSERT INTO wallets (address, name, created_at, updated_at) VALUES (?, ?, 'x', 'x')");
  add.run(WALLET, 'Kept');
  add.run('0x00000000000000000000000000000000000000a2', 'Deleted');
  v3.prepare('DELETE FROM wallets WHERE id = 2').run();
  v3.close();
  const opened = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./db.js')"], {
    cwd: root,
    env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: old, ETHROUNDTRIP_CONFIG: closedConfig },
    encoding: 'utf8',
  });
  assert.equal(opened.status, 0, opened.stderr);
  const l = new Database(old);
  l.pragma('foreign_keys = ON');
  const now = new Date().toISOString();
  const user = l.prepare("INSERT INTO users (name, email, created_at, updated_at) VALUES ('Seq', 'seq@example.com', ?, ?)").run(now, now).lastInsertRowid;
  const id = l.prepare("INSERT INTO wallets (user_id, address, name, created_at, updated_at) VALUES (?, ?, 'New', ?, ?)").run(user, '0x00000000000000000000000000000000000000a3', now, now).lastInsertRowid;
  assert.equal(id, 3, 'the id of the wallet deleted before 4.0.0 is not reused');
  const trade = l.prepare("INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, platform, user_id, created_at, updated_at) VALUES ('2026-01-05', 1000, 'USDC', 4, 'aave', ?, ?, ?)").run(user, now, now).lastInsertRowid;
  assert.throws(() => l.prepare('UPDATE trades SET wallet_id = 999 WHERE id = ?').run(trade), /FOREIGN KEY/);
  l.close();
});

await check('the scripts refuse a config they cannot read, a flag given twice, and read an address as the server does', async () => {
  // An unreadable config.env read as one naming no chat: the claim went on
  // and linked nothing.
  const locked = path.join(tmp, 'locked.env');
  fs.writeFileSync(locked, 'TELEGRAM_CHAT_ID=-100\n');
  fs.chmodSync(locked, 0o000);
  const claim = script('claim-legacy.mjs', ['--email', 'owner@example.com'], { ETHROUNDTRIP_CONFIG: locked });
  fs.chmodSync(locked, 0o600);
  assert.equal(claim.status, 1, claim.stdout);
  assert.match(claim.stderr, /cannot read it|could not be read/);
  assert.equal(script('claim-legacy.mjs', ['-h']).status, 0, '-h is help, as for the audit');
  // Given twice, the last one won.
  const twice = script('account.mjs', ['setup-link', '--email', 'ann@example.com', '--email', 'made@example.com']);
  assert.equal(twice.status, 1);
  assert.match(twice.stderr, /given twice/);
  // The audit finds an address typed decomposed, as the other scripts do,
  // and reads --user= as they do.
  assert.equal(script('account.mjs', ['create', '--email', 'jos\u00e9@example.com', '--name', 'Jose']).status, 0);
  const audit = script('audit-hashes.mjs', ['--user', 'JOSE\u0301@example.com']);
  assert.equal(audit.status, 0, audit.stderr);
  assert.match(audit.stdout, /jos\u00e9@example\.com only/);
  assert.match(script('audit-hashes.mjs', ['--user=']).stderr, /--user needs/);
  // A claimed or made account waiting for its link is not a stranger's sign-up.
  const list = script('account.mjs', ['list']).stdout;
  assert.match(list, /jos\u00e9@example\.com \(Jose\) - waiting for its setup link/);
  // Without APP_BASE_URL the link's address is said to be a guess.
  const guess = script('account.mjs', ['setup-link', '--email', 'jos\u00e9@example.com'], { APP_BASE_URL: '' });
  assert.match(guess.stderr, /APP_BASE_URL is not set/);
});

await check('a claim refused on a wallet clash names the wallet and does not say rows were given', async () => {
  const legacy = path.join(tmp, 'clash.db');
  const made = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./db.js')"], {
    cwd: root,
    env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: legacy, ETHROUNDTRIP_CONFIG: closedConfig },
    encoding: 'utf8',
  });
  assert.equal(made.status, 0, made.stderr);
  const l = new Database(legacy);
  for (const t of l.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) l.exec(`DROP TRIGGER ${t.name}`);
  const now = new Date().toISOString();
  const u = l.prepare("INSERT INTO users (name, email, created_at, updated_at) VALUES ('Owner', 'clash@example.com', ?, ?)").run(now, now).lastInsertRowid;
  l.prepare("INSERT INTO wallets (user_id, name, address, network, created_at, updated_at) VALUES (?, 'Main', ?, 'ethereum', ?, ?)").run(u, WALLET, now, now);
  l.prepare("INSERT INTO wallets (user_id, name, address, network, created_at, updated_at) VALUES (NULL, 'Old main', ?, 'ethereum', ?, ?)").run(WALLET, now, now);
  l.close();
  const r = script('claim-legacy.mjs', ['--email', 'clash@example.com', '--apply'], { ETHROUNDTRIP_DB: legacy, ETHROUNDTRIP_CONFIG: closedConfig });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /"Old main"/);
  assert.doesNotMatch(r.stderr, /Rows given to it/);
});

/* ---------------------------------------------------- multi-user edges */

await check('a password change from a device signed out while it hashed changes nothing', async () => {
  // The intruder knows the password and starts a change; the owner signs
  // that device out meanwhile. The change landed anyway, signed the owner
  // out everywhere, and only its maker knew the new password.
  const email = 'race-change@example.com';
  const owner = await account(email);
  const intruder = browser();
  await intruder.call('POST', '/api/auth/signin', { email, password: PW });
  const theirs = (await owner.call('GET', '/api/me/sessions')).data.find((s) => !s.current);
  const NEW = 'the intruders choice';
  const change = intruder.call('POST', '/api/me/password', { current: PW, password: NEW, confirm: NEW });
  await wait(30);
  assert.equal((await owner.call('DELETE', `/api/me/sessions/${theirs.id}`)).status, 204);
  const r = await change;
  assert.equal(r.status, 401);
  assert.equal(r.data.auth, true, 'the page goes to sign in');
  assert.equal((await owner.call('GET', '/api/me')).status, 200, 'the owner is still signed in');
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: NEW })).status, 401);
  assert.equal((await browser().call('POST', '/api/auth/signin', { email, password: PW })).status, 200);
});

await check("account.mjs disable and revoke-sessions void the account's Telegram link code", async () => {
  // Refused while the account was off, a code made before `disable` linked a
  // chat again once `enable` came inside its ten minutes; and one made on a
  // device the script signed out stayed good, as Settings' sign-out no longer
  // leaves it.
  const email = 'offcode@example.com';
  const b = await account(email);
  const id = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  const open = () => db.prepare('SELECT COUNT(*) AS n FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL').get(id).n;
  assert.equal((await b.call('POST', '/api/me/telegram/code', {})).status, 200);
  assert.equal(script('account.mjs', ['disable', '--email', email]).status, 0);
  assert.equal(script('account.mjs', ['enable', '--email', email]).status, 0);
  assert.equal(open(), 0, 'disable voids it');
  const c = browser();
  await c.call('POST', '/api/auth/signin', { email, password: PW });
  await wait(3100); // past the gap between two codes of one account
  assert.equal((await c.call('POST', '/api/me/telegram/code', {})).status, 200);
  assert.equal(open(), 1);
  assert.equal(script('account.mjs', ['revoke-sessions', '--email', email]).status, 0);
  assert.equal(open(), 0, 'revoke-sessions voids it');
});

await check('a name keeps no invisible or bidi characters, and a blank-looking one is refused', async () => {
  const b = browser();
  const r = await b.call('POST', '/api/auth/register', { name: '​​', email: 'zw@example.com', password: PW, confirm: PW });
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'name');
  const named = await account('bidi@example.com');
  const p = await named.call('PATCH', '/api/me', { name: 'Ann‮moc.elpmaxe\u0085' });
  assert.equal(p.status, 200);
  assert.equal(p.data.name, 'Annmoc.elpmaxe', JSON.stringify(p.data.name));
});

await check("a page's own timers do not keep its session alive", async () => {
  // A ledger left open on a screen polled the prices every five minutes, and
  // each poll slid the session: it never reached its 12 idle hours.
  const email = 'idle@example.com';
  const b = await account(email);
  const id = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  const soon = new Date(Date.now() + 60_000).toISOString();
  const stale = () => db.prepare("UPDATE sessions SET last_seen_at = '2026-01-01T00:00:00.000Z', expires_at = ? WHERE user_id = ?").run(soon, id);
  const ends = () => db.prepare('SELECT expires_at FROM sessions WHERE user_id = ? AND revoked_at IS NULL').get(id).expires_at;
  stale();
  assert.equal((await b.call('GET', '/api/prices', undefined, { 'X-Background': '1' })).status, 200);
  assert.equal(ends(), soon, 'a background poll does not slide the session');
  assert.equal((await b.call('GET', '/api/me')).status, 200);
  assert.ok(Date.parse(ends()) > Date.now() + 3_600_000, "the reader's own request does");
});

await check('sign-ins that work never fill the limit of the address they come from', async () => {
  // Thirty people in one office (one address to nginx) signing in in a
  // quarter hour locked every account there out, right password or not.
  const email = 'office@example.com';
  await account(email);
  const ip = '10.200.0.1';
  for (let i = 0; i < 31; i += 1) assert.equal((await browser(ip).call('POST', '/api/auth/signin', { email, password: PW })).status, 200, `sign-in ${i + 1}`);
  assert.equal((await browser(ip).call('POST', '/api/auth/signin', { email: 'ann@example.com', password: PW })).status, 200);
  // Wrong ones still count.
  for (let i = 0; i < 30; i += 1) await browser(ip).call('POST', '/api/auth/signin', { email: `nobody${i}@example.com`, password: 'a wrong guess' });
  assert.equal((await browser(ip).call('POST', '/api/auth/signin', { email, password: PW })).status, 429);
});

await check('a sign-up never confirmed is forgotten once its links are long gone; a made, claimed or waiting one is kept', async () => {
  // Kept for good, every address typed into the sign-up form stayed in the
  // ledger with its name and a password hash.
  const signUp = async (email) => {
    const r = await browser().call('POST', '/api/auth/register', { name: 'Someone', email, password: PW, confirm: PW });
    assert.equal(r.status, 202);
    return db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  };
  const longAgo = '2026-01-01T00:00:00.000Z';
  const age = (id) => db.prepare('UPDATE users SET created_at = ? WHERE id = ?').run(longAgo, id);
  const stale = await signUp('stale@example.com');
  age(stale);
  db.prepare('UPDATE auth_tokens SET expires_at = ? WHERE user_id = ?').run('2026-01-02T00:00:00.000Z', stale);
  // Signed up again since: its new link is still good.
  const waiting = await signUp('waiting@example.com');
  age(waiting);
  // Made by a script, waiting for its setup link: no password of its own.
  assert.equal(script('account.mjs', ['create', '--email', 'made-long-ago@example.com', '--name', 'Made']).status, 0);
  const made = db.prepare("SELECT id FROM users WHERE email = 'made-long-ago@example.com'").get().id;
  age(made);
  db.prepare('UPDATE auth_tokens SET expires_at = ? WHERE user_id = ?').run('2026-01-02T00:00:00.000Z', made);
  // Given rows by a claim before anyone confirmed it.
  const holder = await signUp('holder@example.com');
  age(holder);
  db.prepare('UPDATE auth_tokens SET expires_at = ? WHERE user_id = ?').run('2026-01-02T00:00:00.000Z', holder);
  db.prepare("INSERT INTO wallets (user_id, network, address, name, created_at, updated_at) VALUES (?, 'ethereum', ?, 'Held', ?, ?)").run(holder, WALLET, longAgo, longAgo);
  // The sweep runs as a server starts, and hourly after.
  const swept = await startServer(env);
  swept.child.kill();
  await new Promise((r) => swept.child.once('exit', r));
  const there = (id) => Boolean(db.prepare('SELECT 1 FROM users WHERE id = ?').get(id));
  assert.equal(there(stale), false, 'the stale sign-up is gone');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_tokens WHERE user_id = ?').get(stale).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM auth_events WHERE user_id = ?').get(stale).n, 0);
  assert.ok(there(waiting), 'one with a link still good is kept');
  assert.ok(there(made), 'one a script made is kept');
  assert.ok(there(holder), 'one holding rows is kept');
  // Its address can be signed up again, as any free one.
  assert.equal((await browser().call('POST', '/api/auth/register', { name: 'Again', email: 'stale@example.com', password: PW, confirm: PW })).status, 202);
  assert.ok(db.prepare("SELECT 1 FROM users WHERE email = 'stale@example.com'").get());
});

/* ------------------------------------------------------------ Gmail's SMTP */

await check('mail goes to Gmail on port 587 with STARTTLS required and the certificate verified', async () => {
  // Port 465 timed out from the VPS, so no mail left production. Every key is
  // pinned: a `tls` override would stop verifying the certificate, and
  // `ignoreTLS` or a missing `requireTLS` would allow plain text.
  assert.deepEqual(smtpOptions({ user: 'sender@example.com', password: 'app-password' }), {
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: 'sender@example.com', pass: 'app-password' },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  });
});

await check('a server that does not take STARTTLS never sees the password or the mail', async () => {
  // A server, or someone in between, that leaves STARTTLS out of its EHLO and
  // refuses it when asked. Without requireTLS nodemailer logs in in plain text.
  const heard = [];
  const server = net.createServer((sock) => {
    sock.setEncoding('utf8');
    sock.write('220 mock.example ESMTP\r\n');
    let buf = '';
    sock.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\r\n')) >= 0; ) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        heard.push(line);
        const verb = line.split(' ')[0].toUpperCase();
        if (verb === 'EHLO') sock.write('250-mock.example\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n');
        else if (verb === 'STARTTLS') sock.write('502 5.5.1 Not here\r\n');
        else if (verb === 'QUIT') sock.end('221 Bye\r\n');
        else sock.write('250 OK\r\n');
      }
    });
    sock.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const password = 'plain-text-would-leak-this';
  const mailer = nodemailer.createTransport({
    ...smtpOptions({ user: 'sender@example.com', password }),
    host: '127.0.0.1',
    port: server.address().port,
  });
  try {
    const err = await mailer
      .sendMail({ from: 'sender@example.com', to: 'reader@example.com', subject: 'Hi', text: 'Hi' })
      .then(() => null, (e) => e);
    assert.ok(err, 'the send must fail');
    assert.equal(err.code, 'ETLS', err.message);
    assert.ok(heard.some((l) => /^STARTTLS$/i.test(l)), `asked for STARTTLS: ${JSON.stringify(heard)}`);
    const said = heard.join('\n');
    assert.doesNotMatch(said, /^(AUTH|MAIL FROM|RCPT TO|DATA)\b/im, said);
    for (const secret of [password, Buffer.from(password).toString('base64')]) assert.ok(!said.includes(secret), 'the password went out');
    assert.ok(!said.includes(Buffer.from(`\u0000sender@example.com\u0000${password}`).toString('base64')), 'AUTH PLAIN went out');
  } finally {
    mailer.close();
    await new Promise((r) => server.close(r));
  }
});

/* --------------------------------------------- Settings and sign-in hunt */

await check('a server that can send no email says so, rather than promise a link that never comes', async () => {
  // No GMAIL_* (isolated blanks them) and no mail folder: Forgot password and
  // sign-up answered "an email is on its way" all the same.
  const dark = await startServer({ ETHROUNDTRIP_DB: path.join(tmp, 'nomail.db'), ETHROUNDTRIP_CONFIG: openConfig, ETHROUNDTRIP_MAIL_DIR: '' });
  const post = (url, body) =>
    fetch(`${dark.base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({
      status: r.status,
      data: await r.json(),
    }));
  try {
    const signup = await post('/api/auth/register', { name: 'Nomail', email: 'nomail@example.com', password: PW, confirm: PW });
    assert.equal(signup.status, 503, JSON.stringify(signup.data));
    assert.match(signup.data.error, /cannot send email/);
    const forgotKnown = await post('/api/auth/forgot', { email: 'nomail@example.com' });
    const forgotOther = await post('/api/auth/forgot', { email: 'someone-else@example.com' });
    assert.equal(forgotKnown.status, 503);
    assert.deepEqual(forgotKnown, forgotOther, 'the same answer for every address');
    assert.equal((await post('/api/auth/resend', { email: 'nomail@example.com', password: PW })).status, 503);
    const nomail = new Database(path.join(tmp, 'nomail.db'), { readonly: true });
    try {
      assert.equal(nomail.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0, 'no account its link could never confirm');
    } finally {
      nomail.close();
    }
  } finally {
    dark.child.kill();
  }
});

/* ----------------------------------------------------------- leftovers */

await check('new passwords refused after the right current one leave Confirm it is you open', async () => {
  // A password change counted against Confirm it is you's eight tries and
  // never gave one back: eight new passwords refused as too short, typed
  // under the right current password, locked it for a quarter hour.
  const b = await account('tries@example.com');
  for (let i = 0; i < 9; i += 1) {
    const r = await b.call('POST', '/api/me/password', { current: PW, password: 'short', confirm: 'short' });
    assert.equal(r.status, 400, `try ${i + 1}: ${JSON.stringify(r.data)}`);
  }
  assert.equal((await b.call('POST', '/api/me/reauth', { password: PW })).status, 200);
  // A wrong current password still counts.
  for (let i = 0; i < 8; i += 1) await b.call('POST', '/api/me/password', { current: 'not my password', password: 'short', confirm: 'short' });
  assert.equal((await b.call('POST', '/api/me/reauth', { password: PW })).status, 429);
});

await check('two copies removing the last two passkeys at once leave one: the last way in stays', async () => {
  // Each looked, then deleted, outside one transaction: each counted the
  // other's still there, and an account with no password lost both.
  const email = 'lastkey@example.com';
  const b = await account(email);
  const id = db.prepare('SELECT id FROM users WHERE email = ?').get(email).id;
  for (const name of ['One', 'Two']) {
    const key = softPasskey({ origin: ORIGIN, rpId: 'localhost' });
    const options = await b.call('POST', '/api/me/passkeys/options', {});
    const added = await b.call('POST', '/api/me/passkeys', { response: key.register(options.data), name });
    assert.equal(added.status, 201, JSON.stringify(added.data));
  }
  // An account with no password (made by a script, never given one).
  db.prepare('UPDATE users SET password_hash = NULL WHERE id = ?').run(id);
  const [first, second] = db.prepare('SELECT id FROM passkeys WHERE user_id = ? ORDER BY id').all(id).map((r) => r.id);
  const other = await startServer(env);
  try {
    // Held, so both copies have looked before either can delete.
    db.exec('BEGIN IMMEDIATE');
    const del = (base, key) =>
      fetch(`${base}/api/me/passkeys/${key}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Cookie: b.cookie, 'X-Forwarded-For': b.ip },
      }).then((r) => r.status);
    const both = Promise.all([del(BASE, first), del(other.base, second)]);
    await wait(800);
    db.exec('COMMIT');
    const statuses = (await both).sort();
    assert.deepEqual(statuses, [200, 409]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').get(id).n, 1);
  } finally {
    if (db.inTransaction) db.exec('ROLLBACK');
    other.child.kill();
  }
});

await check('account.mjs create racing a sign-up for the same address says so in a sentence', async () => {
  // It looked the address up, found none, and its insert then met the
  // sign-up's row: SQLite's UNIQUE stack trace. A trigger plays the sign-up,
  // landing its row just before the script's own insert.
  const email = 'race-create@example.com';
  db.exec(`CREATE TRIGGER race_create BEFORE INSERT ON users WHEN NEW.email = '${email}' AND NEW.name = 'Second'
           BEGIN INSERT INTO users (name, email, created_at, updated_at) VALUES ('First', NEW.email, NEW.created_at, NEW.updated_at); END`);
  try {
    const r = script('account.mjs', ['create', '--email', email, '--name', 'Second']);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /already has an account, made just now/);
    assert.doesNotMatch(r.stdout + r.stderr, /SqliteError|at Database|\.js:\d+/);
  } finally {
    db.exec('DROP TRIGGER IF EXISTS race_create');
  }
});

/* ------------------------------------------------------------------ the end */

db.close();
srv.child.kill();
await new Promise((r) => srv.child.once('exit', r));
if (process.exitCode) warn(srv.err().split('\n').slice(-15).join('\n'));
fs.rmSync(tmp, { recursive: true, force: true });

if (process.exitCode) warn(`\n${passed} passed, some failed.`);
else say(`ok - ${passed} account checks`);
process.exit(process.exitCode ?? 0);

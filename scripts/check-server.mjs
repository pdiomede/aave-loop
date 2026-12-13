#!/usr/bin/env node
/**
 * Checks for the server, the alert sweep and the bot's reports. `npm run check`
 * runs them after scripts/check-calc.mjs.
 *
 * The arithmetic has its own checks. These cover what only shows when the
 * pieces run: the rules the API enforces on a write, the message an alert
 * sends, and what the sweep does with each way a send can fail. Every one was
 * a bug found by hand and fixed in 1.5.0, and nothing else would notice it
 * coming back.
 *
 * Nothing here touches the network or data/myaave.db. The server runs as a
 * child process on a free port against a database in a temporary directory,
 * and Telegram and the price service are a mock on loopback. Expected values
 * are written out from the inputs, as in check-calc.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ethroundtrip-check-'));

// Written straight to the streams: the sweep below runs in this process, and
// its own log lines are silenced so a passing run prints one line.
const say = (s) => process.stdout.write(`${s}\n`);
const warn = (s) => process.stderr.write(`${s}\n`);

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    warn(`FAIL ${name}\n  ${String(err.message).split('\n').join('\n  ')}`);
    process.exitCode = 1;
  }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* -------------------------------------------------------------------- mocks */

// Telegram and CoinGecko in one loopback server. `mock.tg` is a queue of
// answers to sendMessage, [status, description]; empty means 200.
// `updates` is what the next getUpdates hands the bot; `sentTo` the chat
// each sent message went to, beside its text in `sent`.
const mock = { price: 3000, btc: 90000, wbtc: 89900, sol: 150, psol: 165, asked: 0, tg: [], sent: [], sentTo: [], updates: [], fx: { rate: 1.1 } };
mock.history = { ethereum: 3330.5, bitcoin: 93500, 'wrapped-bitcoin': 93400, solana: 124.2 };
mock.historyCalls = 0;
mock.historyDates = [];
mock.historyTimes = [];
mock.historyStatus = {};
// Coins whose history answers 200 with no market data, as CoinGecko answers
// for a day before a coin existed.
mock.historyBare = new Set();
// Etherscan's V2 API: a block per twelve seconds, the transfers in `rows`,
// or `error` as its refusal. `calls` counts every request, `keys` every key.
mock.es = { calls: 0, keys: new Set(), rows: [], error: null };
// While set, a promise every Etherscan request waits on, counted in `held`:
// a search held there is one in flight, for what happens meanwhile.
mock.es.gate = null;
mock.es.held = 0;
// A Solana node: `txs` is every transaction it knows, `{ sig, wallet,
// blockTime, err, tx }`; `status` answers every call with that HTTP status.
// A transaction whose `tx.version` is a number above the caller's
// `maxSupportedTransactionVersion` is refused as a real node refuses it;
// `maxVersions` is every value asked with.
mock.sol_rpc = { calls: 0, keys: new Set(), byMethod: {}, txs: [], status: 0, error: null, maxVersions: new Set() };
// A chain's node (JSON-RPC), for chainnode.js: block n is two seconds after
// RPC_T0 plus 2n, `logs` are its Transfer events, and a getLogs over more
// than `max` blocks is refused the way mainnet.optimism.io refuses one.
const RPC_T0 = Date.parse('2025-01-01T00:00:00Z') / 1000;
// `sw`: from that block on, five blocks a second sharing each whole-second
// timestamp, as Base's 0.2 s blocks do after its 2 s ones.
mock.rpc = { calls: 0, byMethod: {}, logs: [], max: 10000, sw: Infinity };
const rpcTs = (n) => (n < mock.rpc.sw ? RPC_T0 + 2 * n : RPC_T0 + 2 * mock.rpc.sw + Math.floor((n - mock.rpc.sw) / 5));
const rpcLatest = () => {
  const now = Date.now() / 1000;
  const swAt = RPC_T0 + 2 * mock.rpc.sw;
  return now < swAt ? Math.floor((now - RPC_T0) / 2) : mock.rpc.sw + Math.floor((now - swAt) * 5);
};
const mockServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/rpc')) {
      mock.rpc.calls += 1;
      const { method, params, id } = JSON.parse(body || '{}');
      mock.rpc.byMethod[method] = (mock.rpc.byMethod[method] ?? 0) + 1;
      const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      const latest = rpcLatest();
      const h = (n) => `0x${n.toString(16)}`;
      if (method === 'eth_blockNumber') return reply(h(latest));
      if (method === 'eth_getBlockByNumber') {
        const n = Number(BigInt(params[0]));
        return reply(n > latest ? null : { number: params[0], timestamp: h(rpcTs(n)) });
      }
      if (method === 'eth_getLogs') {
        const f = params[0];
        const [a, b] = [Number(BigInt(f.fromBlock)), Number(BigInt(f.toBlock))];
        if (b - a + 1 > mock.rpc.max) {
          return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32614, message: `eth_getLogs is limited to a ${mock.rpc.max} range` } }));
        }
        const want = (f.address ?? []).map((x) => x.toLowerCase());
        const t = f.topics ?? [];
        return reply(
          mock.rpc.logs.filter((l) => {
            const n = Number(BigInt(l.blockNumber));
            return n >= a && n <= b && want.includes(l.address) && (!t[1] || t[1] === l.topics[1]) && (!t[2] || t[2] === l.topics[2]);
          }),
        );
      }
      return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no such method' } }));
    }
    if (req.url.startsWith('/solana')) {
      const m = mock.sol_rpc;
      m.calls += 1;
      m.keys.add(new URL(req.url, 'http://mock').searchParams.get('api-key'));
      const { method, params, id } = JSON.parse(body || '{}');
      m.byMethod[method] = (m.byMethod[method] ?? 0) + 1;
      if (m.status) {
        res.statusCode = m.status;
        return res.end('{"error":"refused"}');
      }
      if (m.error) return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: m.error } }));
      const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      if (method === 'getSignaturesForAddress') {
        const [address, opts] = params;
        let list = m.txs
          .filter((x) => x.wallet === address)
          .sort((x, y) => y.blockTime - x.blockTime)
          .map((x) => ({ signature: x.sig, blockTime: x.blockTime, err: x.err ?? null }));
        if (opts?.before) list = list.slice(list.findIndex((x) => x.signature === opts.before) + 1);
        return reply(list.slice(0, opts?.limit ?? 1000));
      }
      if (method === 'getTransaction') {
        const max = params[1]?.maxSupportedTransactionVersion;
        m.maxVersions.add(max);
        if (max !== undefined && !Number.isInteger(max)) {
          return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: invalid type: string, expected u8.' } }));
        }
        const tx = m.txs.find((x) => x.sig === params[0])?.tx ?? null;
        const v = typeof tx?.version === 'number' ? tx.version : null;
        if (v !== null && (max === undefined || v > max)) {
          const message =
            `Transaction version (${v}) is not supported by the requesting client. Please try the request again ` +
            `with the following configuration parameter: "maxSupportedTransactionVersion": ${v}`;
          return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32015, message } }));
        }
        return reply(tx);
      }
      return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'no such method' } }));
    }
    if (req.url.startsWith('/etherscan')) {
      if (mock.es.gate) {
        mock.es.held += 1;
        await mock.es.gate;
      }
      const q = new URL(req.url, 'http://mock').searchParams;
      mock.es.calls += 1;
      mock.es.keys.add(q.get('apikey'));
      mock.es.chains?.push(q.get('chainid'));
      if (mock.es.error) return res.end(JSON.stringify({ status: '0', message: 'NOTOK', result: mock.es.error }));
      // The proxy module answers as JSON-RPC: a receipt from `receipts`, a
      // block's time as its number times twelve, as getblocknobytime's here.
      if (q.get('module') === 'proxy') {
        if (q.get('action') === 'eth_getTransactionReceipt') {
          return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: mock.es.receipts?.[q.get('txhash')] ?? null }));
        }
        const n = Number(BigInt(q.get('tag')));
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { number: q.get('tag'), timestamp: `0x${(n * 12).toString(16)}` } }));
      }
      if (q.get('module') === 'block') {
        return res.end(JSON.stringify({ status: '1', message: 'OK', result: String(Math.floor(Number(q.get('timestamp')) / 12)) }));
      }
      const rows = mock.es.rows;
      return res.end(
        JSON.stringify(rows.length ? { status: '1', message: 'OK', result: rows } : { status: '0', message: 'No transactions found', result: [] }),
      );
    }
    // A past day's price: each coin's close at the price in `mock.history`
    // (by CoinGecko id), the date asked for kept in `mock.historyDates`; a coin
    // with no entry answers 404, as an id CoinGecko does not know does.
    if (req.url.startsWith('/coins/') && req.url.includes('/history?')) {
      const id = req.url.split('/')[2];
      mock.historyCalls += 1;
      mock.historyDates.push(new URL(req.url, MOCK).searchParams.get('date'));
      mock.historyTimes.push(Date.now());
      if (mock.historyStatus[id]) {
        res.statusCode = mock.historyStatus[id];
        return res.end('{"error":"stand-in"}');
      }
      if (mock.historyBare.has(id)) return res.end(JSON.stringify({ id, symbol: id, name: id }));
      const usd = mock.history[id];
      if (usd == null) {
        res.statusCode = 404;
        return res.end('{"error":"coin not found"}');
      }
      return res.end(JSON.stringify({ id, market_data: { current_price: { usd } } }));
    }
    if (req.url.startsWith('/coins/markets')) {
      mock.asked += 1;
      // A captive portal's page, not CoinGecko's answer.
      if (mock.marketsHtml) {
        res.setHeader('Content-Type', 'text/html');
        return res.end('<html><body>Sign in to the hotel Wi-Fi</body></html>');
      }
      // Every coin, whatever was asked, as CoinGecko answers a list of ids;
      // a null `btc`, `wbtc`, `sol` or `psol` leaves that coin out of the answer.
      const coins = [{ id: 'ethereum', current_price: mock.price }];
      if (mock.btc !== null) coins.push({ id: 'bitcoin', current_price: mock.btc });
      if (mock.wbtc !== null) coins.push({ id: 'wrapped-bitcoin', current_price: mock.wbtc });
      if (mock.sol !== null) coins.push({ id: 'solana', current_price: mock.sol });
      if (mock.psol !== null) coins.push({ id: 'phantom-staked-sol', current_price: mock.psol });
      return res.end(JSON.stringify(coins));
    }
    if (req.url.includes('/getUpdates')) {
      return res.end(JSON.stringify({ ok: true, result: mock.updates.splice(0) }));
    }
    if (req.url.includes('/getMe')) return res.end('{"ok":true,"result":{"username":"TestBot"}}');
    if (req.url.includes('/sendMessage')) {
      // Run once while this send is in flight: what the user does meanwhile.
      if (mock.tgDuring) {
        const during = mock.tgDuring;
        mock.tgDuring = null;
        during();
      }
      const [status = 200, description = '', parameters = null] = mock.tg.shift() ?? [];
      // [200, 'html']: a captive portal's page, not Telegram's answer.
      if (status === 200 && description === 'html') {
        res.setHeader('Content-Type', 'text/html');
        return res.end('<html><body>Sign in to the network</body></html>');
      }
      if (status === 200) {
        mock.sent.push(JSON.parse(body).text);
        mock.sentTo.push(String(JSON.parse(body).chat_id ?? ''));
        return res.end('{"ok":true,"result":{}}');
      }
      res.statusCode = status;
      return res.end(JSON.stringify({ ok: false, error_code: status, description, ...(parameters ? { parameters } : {}) }));
    }
    // The rate service (Frankfurter), for the exchange-rate checks. A day is
    // answered with the business day on or before it, as the ECB does; `fx`
    // bends that: `stale` dates every one-day answer on that day, `rangeEnd`
    // stops a range there, `holiday` is a weekday with no rate of its own and
    // `html` answers with a portal's page.
    const fxAsk = req.url.match(/^\/(\d{4}-\d{2}-\d{2})(?:\.\.(\d{4}-\d{2}-\d{2}))?\?/);
    if (fxAsk) {
      if (mock.fx.status) {
        res.statusCode = mock.fx.status;
        return res.end('{}');
      }
      if (mock.fx.html) {
        res.setHeader('Content-Type', 'text/html');
        return res.end('<html><body>Sign in to the network</body></html>');
      }
      const published = (iso) => {
        const wd = new Date(`${iso}T00:00:00Z`).getUTCDay();
        return wd !== 0 && wd !== 6 && iso !== mock.fx.holiday;
      };
      const back = (iso) => new Date(Date.parse(`${iso}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
      if (!fxAsk[2]) {
        let d = fxAsk[1];
        while (!published(d)) d = back(d);
        const date = mock.fx.stale ?? d;
        return res.end(JSON.stringify({ base: 'EUR', date, rates: { USD: mock.fx.rate } }));
      }
      const rates = {};
      for (let d = fxAsk[2]; d >= fxAsk[1]; d = back(d)) {
        if (published(d) && (!mock.fx.rangeEnd || d <= mock.fx.rangeEnd)) rates[d] = { USD: mock.fx.rate };
      }
      return res.end(JSON.stringify({ base: 'EUR', rates }));
    }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => mockServer.listen(0, '127.0.0.1', r));
const MOCK = `http://127.0.0.1:${mockServer.address().port}`;

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

// Nothing from the developer's own setup may leak in: no real token, no fixed
// price, no other config file.
const isolated = {
  // The old MYAAVE_* names are still read when a new one is unset (env.js), so
  // any the developer's shell exports are blanked here, or they would leak in.
  ...Object.fromEntries(Object.keys(process.env).filter((k) => k.startsWith('MYAAVE_')).map((k) => [k, ''])),
  ETHROUNDTRIP_CONFIG: path.join(tmp, 'none.env'),
  // No fixed price unless a check sets one: an exported one decided which
  // market a goal was watched against.
  ETHROUNDTRIP_ETH_PRICE: '',
  ETHROUNDTRIP_BTC_PRICE: '',
  ETHROUNDTRIP_WBTC_PRICE: '',
  ETHROUNDTRIP_SOL_PRICE: '',
  ETHROUNDTRIP_PSOL_PRICE: '',
  ETHROUNDTRIP_TELEGRAM_URL: MOCK,
  ETHROUNDTRIP_ETH_URL: MOCK,
  ETHROUNDTRIP_FX_OFFLINE: '1',
  ETHROUNDTRIP_BOT_OFF: '1',
  TELEGRAM_BOT_TOKEN: '',
  TELEGRAM_CHAT_ID: '',
  TELEGRAM_OWNER_ID: '',
  ETHERSCAN_API_KEY: '',
  ETHROUNDTRIP_ETHERSCAN_URL: `${MOCK}/etherscan`,
  // Never a real node: Optimism defaults to its public one when unset.
  OPTIMISM_RPC_URL: `${MOCK}/rpc`,
  BASE_RPC_URL: '',
  // Never a real Solana node either.
  HELIUS_API_KEY: '',
  SOLANA_RPC_URL: '',
  ETHROUNDTRIP_SOLANA_URL: `${MOCK}/solana`,
  // Accounts (4.0.0): no sign-up, no real mail and no other address unless a
  // check sets them. An APP_BASE_URL on https from the shell would make the
  // cookie Secure and rename it, and no request here would carry it back.
  REGISTRATION_ENABLED: '',
  APP_BASE_URL: '',
  WEBAUTHN_ORIGIN: '',
  WEBAUTHN_RP_ID: '',
  GMAIL_USER: '',
  GMAIL_APP_PASSWORD: '',
  ETHROUNDTRIP_MAIL_DIR: '',
  ETHROUNDTRIP_SESSION_IDLE_MS: '',
  ETHROUNDTRIP_SESSION_REMEMBER_MS: '',
};
const ES_KEY = 'test-etherscan-key-5f2c';
const SOL_KEY = 'test-helius-key-9d1e';

/* ----------------------------------------------------------------- the API */

// Since 4.0.0 every /api route but the version and sign-in answers 401 without
// a session, so the suite signs up an account as a reader would: sign-up is
// switched on in a config file of its own (REGISTRATION_ENABLED is
// config.js's key, read from that file), and the mail it sends is written to
// a folder rather than sent.
const ACCOUNTS_ENV = path.join(tmp, 'accounts.env');
fs.writeFileSync(ACCOUNTS_ENV, 'REGISTRATION_ENABLED=true\n');
const MAIL_DIR = path.join(tmp, 'mail');

const port = await freePort();
const server = spawn(process.execPath, ['server.js'], {
  cwd: root,
  env: {
    ...process.env,
    ...isolated,
    ETHROUNDTRIP_CONFIG: ACCOUNTS_ENV,
    ETHROUNDTRIP_MAIL_DIR: MAIL_DIR,
    PORT: String(port),
    ETHROUNDTRIP_DB: path.join(tmp, 'api.db'),
    ETHROUNDTRIP_ETH_OFFLINE: '1',
    ETHROUNDTRIP_ETH_PRICE: '3000',
    ETHROUNDTRIP_BTC_PRICE: '90000',
    ETHROUNDTRIP_WBTC_PRICE: '89000',
    ETHROUNDTRIP_ALERT_POLL_MS: '3600000',
    ETHERSCAN_API_KEY: ES_KEY,
    HELIUS_API_KEY: SOL_KEY,
  },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let serverErr = '';
server.stderr.on('data', (d) => (serverErr += d));

const BASE = `http://localhost:${port}`;
// The session cookie every call sends unless it names another (`as`): the
// suite's own account, signed up below. `as: null` sends none.
let session = null;
async function api(method, url, body, { json = true, as = session, base = BASE } = {}) {
  const headers = json ? { 'Content-Type': 'application/json' } : {};
  if (as) headers.Cookie = as;
  const res = await fetch(base + url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: res.status, type: res.headers.get('content-type') || '', data, cookie: sessionCookieOf(res) };
}

// `ert_sid=<token>` from a reply's Set-Cookie, or null. On http the cookie has
// no __Host- prefix (auth.js's cookieName).
function sessionCookieOf(res) {
  for (const line of res.headers.getSetCookie?.() ?? []) {
    const m = line.match(/^(ert_sid=[\w-]+);/);
    if (m) return m[1];
  }
  return null;
}

/**
 * Signs up `email` on the server at `base` the way a reader does: register,
 * then the confirmation link from the mail (written to `mailDir` in the
 * background, so waited for), opened with the password, which signs in.
 * Answers `{ cookie, user }`.
 */
const PASSWORD = 'correct horse battery';
async function signUp(email, { base = BASE, mailDir = MAIL_DIR, name = 'Check' } = {}) {
  const r = await api('POST', '/api/auth/register', { name, email, password: PASSWORD, confirm: PASSWORD }, { as: null, base });
  assert.equal(r.status, 202, JSON.stringify(r.data));
  let link = null;
  for (let i = 0; i < 100 && !link; i += 1) {
    for (const f of fs.existsSync(mailDir) ? fs.readdirSync(mailDir) : []) {
      const m = JSON.parse(fs.readFileSync(path.join(mailDir, f), 'utf8'));
      if (m.kind === 'verify' && m.to === email) link = m.link;
    }
    if (!link) await wait(50);
  }
  assert.ok(link, `no confirmation mail for ${email}`);
  const v = await api('POST', '/api/auth/verify', { token: link.split('#verify=')[1], password: PASSWORD }, { as: null, base });
  assert.equal(v.status, 200, JSON.stringify(v.data));
  assert.ok(v.cookie, 'confirming signs in');
  return { cookie: v.cookie, user: v.data.user };
}

/**
 * An account and a session written straight into a ledger file, for the
 * servers and child processes a check starts on a database of its own, where
 * signing up through the API would only repeat what the main server proves.
 * A session stores the SHA-256 of its token (auth.js), so the cookie carries
 * the token and the row its hash. Answers `{ userId, cookie }`.
 */
function seedAccount(file, email = 'seed@example.com') {
  const d = new Database(file);
  try {
    const now = new Date().toISOString();
    const userId = d
      .prepare('INSERT INTO users (name, email, email_verified_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run('Seed', email, now, now, now).lastInsertRowid;
    const token = `check-${crypto.randomBytes(24).toString('base64url')}`;
    const later = new Date(Date.now() + 3600_000).toISOString();
    d.prepare('INSERT INTO sessions (user_id, token_hash, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(userId, crypto.createHash('sha256').update(token).digest('hex'), now, now, later);
    return { userId: Number(userId), cookie: `ert_sid=${token}` };
  } finally {
    d.close();
  }
}

for (let i = 0; i < 50; i += 1) {
  try {
    if ((await fetch(`${BASE}/api/version`)).ok) break;
  } catch {
    /* not listening yet */
  }
  await wait(100);
}

// The suite's account. Every trade and wallet the checks below make is its.
const me = await signUp('owner@example.com');
session = me.cookie;
const ME = me.user.id;

const { todayISO } = await import('../lib/calc.js');
const { fmtDate } = await import('../format.js');
const today = todayISO();
const borrow = (over = {}) => ({
  borrow_date: '2026-09-01',
  borrow_amount: '30000',
  borrow_currency: 'USDC',
  borrow_apr: '4',
  platform: 'aave',
  side: 'long',
  ...over,
});
const buy = { asset: 'eth', buy_date: '2026-09-01', buy_amount: '30000', buy_eth: '10', buy_gas_usd: '3' };

await check("Telegram's percentages are grouped in the thousands, signed as printed", async () => {
  const { pct1, pct2, signedPct2 } = await import('../format.js');
  // An annualized return of a short winning trade runs into the thousands, and
  // printed 4321.87% beside a grouped +$186.40.
  assert.equal(pct2(4321.874), '4,321.87%');
  assert.equal(signedPct2(4321.874), '+4,321.87%');
  // The sign from the digits as printed: -0.049999999999999996 stands for
  // -0.05 and prints 0.1, and the minus was dropped as if it printed 0.0.
  assert.equal(pct1(-0.049999999999999996), '-0.1%');
  assert.equal(signedPct2(-1234.5), '-1,234.50%');
  assert.equal(pct1(-1234.56), '-1,234.6%');
  assert.equal(pct1(12.34), '+12.3%');
  assert.equal(signedPct2(-0.004), '0.00%');
});

await check('a write without a JSON content type is refused', async () => {
  const r = await api('POST', '/api/trades', borrow(), { json: false });
  assert.equal(r.status, 415);
});

const t1 = (await api('POST', '/api/trades', borrow())).data;

await check('a borrow with no gas fee is saved, its fee not recorded', async () => {
  assert.equal(typeof t1.id, 'number');
  assert.equal(t1.borrow_gas_usd, null);
  assert.deepEqual(t1.derived.feesMissing, ['borrow']);
});

await check('the ledger is read without its derived figures when the page asks (?derived=0), with them otherwise', async () => {
  const bare = await api('GET', '/api/trades?derived=0');
  assert.equal(bare.status, 200);
  const row = bare.data.find((t) => t.id === t1.id);
  assert.equal(row.borrow_amount, 30000);
  assert.equal('derived' in row, false);
  const full = (await api('GET', '/api/trades')).data.find((t) => t.id === t1.id);
  assert.equal(full.derived.status, 'OPEN');
});

await check('a goal refused on a trade with no open position says so in its side\'s words', async () => {
  const long = await api('PUT', `/api/trades/${t1.id}/alert`, { goal_price: 3000 });
  assert.equal(long.status, 400);
  assert.equal(long.data.error, 'A price alert only applies while the ETH is held.');
  // A short never holds its asset: its position is open from its sale to its buy-back.
  const short = (await api('POST', '/api/trades', borrow({ side: 'short', asset: 'eth', borrow_amount: '10' }))).data;
  const r = await api('PUT', `/api/trades/${short.id}/alert`, { goal_price: 3000 });
  assert.equal(r.status, 400);
  assert.equal(r.data.error, 'A price alert only applies while the short is open: sold, and not yet rebought.');
  await api('DELETE', `/api/trades/${short.id}`);
});

await check('a short\'s asset changed after its sale is refused on the asset, not on a quantity off its card', async () => {
  const short = (await api('POST', '/api/trades', borrow({ side: 'short', asset: 'cbbtc', borrow_amount: '1' }))).data;
  await api('PATCH', `/api/trades/${short.id}`, { sell_date: '2026-09-02', sell_eth: '1', borrow_currency: 'USDT', sell_amount: '86730', sell_gas_usd: '1' });
  const r = await api('PATCH', `/api/trades/${short.id}`, { asset: 'eth' });
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'asset');
  assert.equal(r.data.error, 'The sale recorded works out at 86,730 USDT per ETH, not a price ETH trades at.');
  assert.equal((await api('PATCH', `/api/trades/${short.id}`, { asset: 'wbtc' })).status, 200);
  await api('DELETE', `/api/trades/${short.id}`);
});

await check('a new trade must say where it was run, Aave, Ether.fi or Morpho, by id in any case', async () => {
  const { platform, ...none } = borrow();
  const missing = await api('POST', '/api/trades', none);
  assert.equal(missing.status, 400);
  assert.equal(missing.data.field, 'platform');
  const other = await api('POST', '/api/trades', borrow({ platform: 'uniswap' }));
  assert.equal(other.status, 400);
  assert.equal(other.data.field, 'platform');
  assert.equal(t1.platform, 'aave');
  const upper = await api('POST', '/api/trades', borrow({ platform: ' ETHERFI ' }));
  assert.equal(upper.status, 201);
  assert.equal(upper.data.platform, 'etherfi');
  await api('DELETE', `/api/trades/${upper.data.id}`);
  const morpho = await api('POST', '/api/trades', borrow({ platform: 'Morpho' }));
  assert.equal(morpho.status, 201);
  assert.equal(morpho.data.platform, 'morpho');
  await api('DELETE', `/api/trades/${morpho.data.id}`);
});

await check('the request that commits a trade to an asset must name it: a short\'s loan, a long\'s first purchase', async () => {
  // The column's default is ETH, so a SOL purchase of 100 at $150 sent with
  // no asset saved as ETH, inside ETH's price range.
  const sol = { buy_date: '2026-09-01', buy_amount: '15000', buy_eth: '100', buy_gas_usd: '1' };
  const short = await api('POST', '/api/trades', borrow({ side: 'short', borrow_amount: '10', borrow_apr: '2' }));
  assert.deepEqual([short.status, short.data.field, short.data.error], [400, 'asset', 'Pick an asset.']);
  const bought = await api('POST', '/api/trades', borrow(sol));
  assert.deepEqual([bought.status, bought.data.field], [400, 'asset']);
  const t = (await api('POST', '/api/trades', borrow())).data;
  const first = await api('PATCH', `/api/trades/${t.id}`, sol);
  assert.deepEqual([first.status, first.data.field], [400, 'asset']);
  const toShort = await api('PATCH', `/api/trades/${t.id}`, { side: 'short', borrow_amount: '10' });
  assert.deepEqual([toShort.status, toShort.data.field], [400, 'asset']);
  // Named, it saves; once recorded, an edit need not repeat it.
  const named = await api('PATCH', `/api/trades/${t.id}`, { ...sol, asset: 'sol', platform: 'jupiter' });
  assert.equal(named.status, 200, JSON.stringify(named.data));
  assert.equal(named.data.asset, 'sol');
  const edit = await api('PATCH', `/api/trades/${t.id}`, { buy_amount: '15100' });
  assert.equal(edit.status, 200, JSON.stringify(edit.data));
  assert.equal(edit.data.asset, 'sol');
  // A long's loan alone names nothing yet, and needs none.
  assert.equal((await api('POST', '/api/trades', borrow())).status, 201);
});

await check('a new trade must say whether it was opened long or short, by id in any case', async () => {
  const { side, ...none } = borrow();
  const missing = await api('POST', '/api/trades', none);
  assert.equal(missing.status, 400);
  assert.equal(missing.data.field, 'side');
  const other = await api('POST', '/api/trades', borrow({ side: 'sideways' }));
  assert.equal(other.status, 400);
  assert.equal(other.data.field, 'side');
  assert.equal(other.data.error, 'Pick long or short.');
  const upper = await api('POST', '/api/trades', borrow({ side: ' SHORT ', asset: 'eth' }));
  assert.equal(upper.status, 201);
  assert.equal(upper.data.side, 'short');
  // Changed, but never cleared.
  const cleared = await api('PATCH', `/api/trades/${upper.data.id}`, { side: '' });
  assert.equal(cleared.status, 400);
  assert.equal(cleared.data.field, 'side');
  // A side changes what the loan is in, so the amount comes with it.
  const bare = await api('PATCH', `/api/trades/${upper.data.id}`, { side: 'long' });
  assert.equal(bare.status, 400);
  assert.equal(bare.data.field, 'borrow_amount');
  const moved = await api('PATCH', `/api/trades/${upper.data.id}`, { side: 'long', borrow_amount: '30000' });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.side, 'long');
  await api('DELETE', `/api/trades/${upper.data.id}`);
});

await check('a short borrows its asset, sells it, buys it back and repays it, in that order', async () => {
  // 10 ETH borrowed at 2%, sold for 34,500 USDC.
  const tiny = await api('POST', '/api/trades', borrow({ side: 'short', asset: 'eth', borrow_amount: '0.00001', borrow_apr: '2' }));
  assert.equal(tiny.status, 400);
  assert.equal(tiny.data.field, 'borrow_amount');
  const made = await api('POST', '/api/trades', borrow({ side: 'short', asset: 'eth', borrow_amount: '10', borrow_apr: '2' }));
  assert.equal(made.status, 201);
  const id = made.data.id;
  assert.equal(made.data.derived.status, 'OPEN');
  assert.equal(made.data.derived.borrowUsd, null, 'no dollar size until the sale');
  const early = await api('PATCH', `/api/trades/${id}`, { ...buy, buy_eth: '10.0164' });
  assert.equal(early.status, 400);
  assert.equal(early.data.error, 'Record the ETH sale before the buy-back.');
  const over = await api('PATCH', `/api/trades/${id}`, { sell_date: '2026-09-01', sell_amount: '34500', sell_eth: '10.5', sell_gas_usd: '5' });
  assert.equal(over.status, 400);
  assert.equal(over.data.field, 'sell_eth');
  const sold = await api('PATCH', `/api/trades/${id}`, { sell_date: '2026-09-01', sell_amount: '34500', sell_eth: '10', sell_gas_usd: '5' });
  assert.equal(sold.status, 200);
  assert.equal(sold.data.derived.status, 'HOLDING');
  assert.equal(sold.data.derived.borrowUsd, 34500);
  const flip = await api('PATCH', `/api/trades/${id}`, { side: 'long', borrow_amount: '30000' });
  assert.equal(flip.status, 400);
  assert.equal(flip.data.field, 'side');
  const back = await api('PATCH', `/api/trades/${id}`, { buy_date: '2026-10-01', buy_amount: '30000', buy_eth: '10.0164', buy_gas_usd: '4' });
  assert.equal(back.status, 200);
  assert.equal(back.data.derived.status, 'SOLD');
  const short = await api('PATCH', `/api/trades/${id}`, { repay_date: '2026-10-01', repay_amount: '9.9' });
  assert.equal(short.status, 400);
  assert.equal(short.data.field, 'repay_amount');
  const repaid = await api('PATCH', `/api/trades/${id}`, { repay_date: '2026-10-01', repay_amount: '10.0164', repay_gas_usd: '0' });
  assert.equal(repaid.status, 200);
  assert.equal(repaid.data.repay_amount, 10.0164, 'a quantity, not rounded to the cent');
  // 34,500 less 30,000 less $9 of fees.
  assert.equal(repaid.data.derived.netGainUsd, 4491);
  await api('DELETE', `/api/trades/${id}`);
});

await check('a short is borrowed with no coin, and its sale names the coin it was sold for', async () => {
  const { borrow_currency, ...noCoin } = borrow({ side: 'short', asset: 'sol', borrow_amount: '10' });
  const made = await api('POST', '/api/trades', noCoin);
  assert.equal(made.status, 201);
  // A long still has to name its coin.
  const { borrow_currency: c2, ...longNoCoin } = borrow();
  const refused = await api('POST', '/api/trades', longNoCoin);
  assert.equal(refused.status, 400);
  assert.equal(refused.data.field, 'borrow_currency');
  const sold = await api('PATCH', `/api/trades/${made.data.id}`, {
    borrow_currency: 'USDT', sell_date: '2026-09-01', sell_amount: '1400', sell_eth: '10', sell_gas_usd: '1',
  });
  assert.equal(sold.status, 200);
  assert.equal(sold.data.borrow_currency, 'USDT');
  assert.equal(sold.data.derived.borrowUsd, 1400);
  await api('DELETE', `/api/trades/${made.data.id}`);
});

await check('a short with nothing sold yet can turn long, its amount sent again', async () => {
  const made = (await api('POST', '/api/trades', borrow({ side: 'short', asset: 'sol', borrow_amount: '50' }))).data;
  const r = await api('PATCH', `/api/trades/${made.id}`, { side: 'long', borrow_amount: '7500' });
  assert.equal(r.status, 200);
  assert.equal(r.data.derived.borrowUsd, 7500);
  await api('DELETE', `/api/trades/${made.id}`);
});

await check('/api/year-end answers only a year that is over, nulls offline whatever is fixed, and the year-end rate', async () => {
  const current = new Date().getFullYear();
  const last = current - 1;
  for (const year of [String(current), String(current + 1), 'abc', '2014', '']) {
    const r = await api('GET', `/api/year-end?year=${year}`);
    assert.equal(r.status, 400, year);
    assert.equal(r.data.field, 'year');
  }
  // The year-end rate from the cache, as the rate service is off here.
  const file = new Database(path.join(tmp, 'api.db'));
  file.prepare("INSERT OR REPLACE INTO fx_rates (base, quote, date, rate, rate_date, source, fetched_at) VALUES ('EUR', 'USD', ?, 1.04, ?, 'ecb', ?)")
    .run(`${last}-12-31`, `${last}-12-31`, new Date().toISOString());
  file.close();
  const before = mock.historyCalls;
  const r = await api('GET', `/api/year-end?year=${last}`);
  assert.equal(r.status, 200);
  assert.equal(r.data.day, `${last}-12-31`);
  // This server is offline: every close is unknown, not guessed. ETH, BTC and
  // WBTC are fixed here, but that is today's price, not 31 Dec's.
  assert.deepEqual(r.data.prices, { ETH: null, BTC: null, WBTC: null, SOL: null, PSOL: null });
  assert.match(r.data.problems.ETH, /switched off/);
  assert.equal(r.data.fx.EURC, 1.04);
  assert.equal(mock.historyCalls, before, 'offline asks nothing');
});

await check('closingPrices: 31 Dec from CoinGecko\'s 1 Jan history, kept for good, a coin it lacks null and not asked again at once', async () => {
  const file = path.join(tmp, 'close.db');
  const run = (code, extra = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        const { closingPrices } = await import('./prices.js');
        ${code}
      `], { cwd: root, env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file, ETHROUNDTRIP_CLOSE_SPACING_MS: '1000', ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (err += c));
      child.on('close', (status) => (status === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : reject(new Error(err))));
    });
  const before = mock.historyCalls;
  const r = await run(`
    const a = await closingPrices('2025-12-31');
    const b = await closingPrices('2025-12-31');
    console.log(JSON.stringify({ a, b }));
  `);
  assert.deepEqual(r.a.prices, { ETH: 3330.5, BTC: 93500, WBTC: 93400, SOL: 124.2, PSOL: null });
  assert.match(r.a.problems.PSOL, /404/);
  assert.deepEqual(r.b.prices, r.a.prices);
  assert.equal(mock.historyCalls - before, 5, 'five on the first call, none on the second');
  assert.ok(mock.historyDates.slice(-5).every((d) => d === '01-01-2026'), mock.historyDates.slice(-5).join());
  // A new process reads the four from the table without asking, and asks for the missing one.
  mock.history.ethereum = 1;
  const again = await run(`console.log(JSON.stringify(await closingPrices('2025-12-31')));`);
  assert.equal(again.prices.ETH, 3330.5, 'a closed day is kept, not fetched again');
  assert.equal(mock.historyCalls - before, 6);
  mock.history.ethereum = 3330.5;
  // Spaced, not a burst: the five went out within 14 ms, against a limit of a
  // handful a minute.
  const times = mock.historyTimes.slice(-6, -1);
  for (let i = 1; i < times.length; i += 1) assert.ok(times[i] - times[i - 1] >= 950, `${times[i] - times[i - 1]} ms apart`);
  // A 429 on one coin's history leaves the live prices awake, and the rest
  // of that day is not asked for while it lasts.
  mock.historyStatus.ethereum = 429;
  const limited = await run(`
    const { priceStatus } = await import('./prices.js');
    const r = await closingPrices('2024-12-31');
    console.log(JSON.stringify({ r, sleeping: priceStatus().sleeping, error: priceStatus().lastError }));
  `);
  delete mock.historyStatus.ethereum;
  assert.equal(limited.r.prices.ETH, null);
  assert.match(limited.r.problems.ETH, /rate limiting/);
  assert.match(limited.r.problems.BTC, /rate limiting/);
  assert.equal(limited.sleeping, false, 'the ticker and the alert sweep are not put to sleep');
  assert.equal(limited.error, null);
  // A fixed price is today's: a past 31 Dec is still looked up.
  const fixed = await run(`console.log(JSON.stringify(await closingPrices('2023-12-31')));`, { ETHROUNDTRIP_ETH_PRICE: '1234' });
  assert.equal(fixed.prices.ETH, 3330.5);
});

await check('a close is asked for once it exists: not before its snapshot, a no in its first hours again soon, a coin with no history that day not for a day', async () => {
  const file = path.join(tmp, 'close-when.db');
  // The clock (`fake`) and the monotonic one (`later` ahead) both faked.
  const run = (code) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        const realNow = Date.now.bind(Date);
        let fake = null;
        Date.now = () => fake ?? realNow();
        const realMono = performance.now.bind(performance);
        let later = 0;
        performance.now = () => realMono() + later;
        const { closingPrices } = await import('./prices.js');
        ${code}
      `], { cwd: root, env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file, ETHROUNDTRIP_CLOSE_SPACING_MS: '1000' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (err += c));
      child.on('close', (status) => (status === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : reject(new Error(err))));
    });
  // 23:30 UTC on 31 Dec is 1 Jan in Rome, but the snapshot that is the close
  // comes at 00:00 UTC: asked then, its refusal was remembered for a day.
  let before = mock.historyCalls;
  const early = await run(`fake = Date.parse('2026-12-31T23:30:00Z'); console.log(JSON.stringify(await closingPrices('2026-12-31')));`);
  assert.equal(mock.historyCalls - before, 0, 'nothing asked before the snapshot');
  assert.equal(early.prices.ETH, null);
  assert.match(early.problems.ETH, /not out yet/);
  // Half an hour after it, PSOL's no (a 404 here) may only be early: asked
  // again ten minutes on, not a day.
  before = mock.historyCalls;
  const soon = await run(`
    fake = Date.parse('2027-01-01T00:30:00Z');
    const a = await closingPrices('2026-12-31');
    later = 11 * 60_000;
    const b = await closingPrices('2026-12-31');
    console.log(JSON.stringify({ a, b }));
  `);
  assert.equal(soon.a.prices.ETH, 3330.5);
  assert.equal(soon.a.prices.PSOL, null);
  assert.equal(mock.historyCalls - before, 6, 'five, then PSOL again');
  // Long after it, a 200 with no market data is a definite no, like a 4xx:
  // it was asked about again every ten minutes.
  mock.historyBare.add('phantom-staked-sol');
  before = mock.historyCalls;
  const settled = await run(`
    fake = Date.parse('2027-01-02T12:00:00Z');
    const a = await closingPrices('2026-12-31');
    later = 11 * 60_000;
    const b = await closingPrices('2026-12-31');
    console.log(JSON.stringify({ a, b }));
  `);
  mock.historyBare.delete('phantom-staked-sol');
  assert.equal(settled.a.prices.PSOL, null);
  assert.equal(settled.a.problems.PSOL, 'The price service has no PSOL price for 2026-12-31.');
  assert.equal(settled.b.problems.PSOL, settled.a.problems.PSOL);
  assert.equal(mock.historyCalls - before, 1, 'PSOL once, not again ten minutes on');
});

await check('a price service answering with a web page is reported in words, not with the page', async () => {
  mock.marketsHtml = true;
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', `
      const prices = await import('./prices.js');
      const got = await prices.marketPrices();
      console.log(JSON.stringify({ got, error: prices.priceStatus().lastError }));
    `], { cwd: root, env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: path.join(tmp, 'portal.db') }, stdio: ['ignore', 'pipe', 'pipe'] });
    let o = '';
    let e = '';
    child.stdout.on('data', (c) => (o += c));
    child.stderr.on('data', (c) => (e += c));
    child.on('close', (status) => (status === 0 ? resolve(JSON.parse(o.trim().split('\n').at(-1))) : reject(new Error(e))));
  }).finally(() => {
    mock.marketsHtml = false;
  });
  assert.equal(out.error, 'The price service did not answer with prices.');
  assert.equal(out.got.ETH?.price ?? null, null);
});

await check('a platform can be changed but not cleared, and a trade without one still edits', async () => {
  const cleared = await api('PATCH', `/api/trades/${t1.id}`, { platform: '' });
  assert.equal(cleared.status, 400);
  assert.equal(cleared.data.field, 'platform');
  const moved = await api('PATCH', `/api/trades/${t1.id}`, { platform: 'etherfi' });
  assert.equal(moved.status, 200);
  assert.equal(moved.data.platform, 'etherfi');
  assert.equal((await api('PATCH', `/api/trades/${t1.id}`, { platform: 'aave' })).data.platform, 'aave');

  // A trade from before the field existed, written straight to the file.
  const db = new Database(path.join(tmp, 'api.db'));
  const now = new Date().toISOString();
  const old = db.prepare(`INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr,
    user_id, created_at, updated_at) VALUES ('2026-08-01', 1000, 'USDC', 4, ?, ?, ?)`).run(ME, now, now).lastInsertRowid;
  db.close();
  const edited = await api('PATCH', `/api/trades/${old}`, { borrow_apr: '5' });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.platform, null);
  await api('DELETE', `/api/trades/${old}`);
});

await check('a purchase must say what its swap cost, and 0 is a cost', async () => {
  const { buy_gas_usd, ...noFee } = buy;
  const refused = await api('PATCH', `/api/trades/${t1.id}`, noFee);
  assert.equal(refused.status, 400);
  assert.equal(refused.data.field, 'buy_gas_usd');
  const zero = await api('PATCH', `/api/trades/${t1.id}`, { ...buy, buy_gas_usd: '0' });
  assert.equal(zero.status, 200);
});

await check('a Jupiter or Kamino trade saves its swaps with no cost: Solana records no gas', async () => {
  const sol = (
    await api('POST', '/api/trades', {
      borrow_date: '2026-09-01', borrow_amount: '15000', borrow_currency: 'USDC', borrow_apr: '6', platform: 'jupiter', side: 'long',
    })
  ).data;
  const bought = await api('PATCH', `/api/trades/${sol.id}`, { buy_date: '2026-09-01', buy_amount: '15000', buy_eth: '100', asset: 'sol' });
  assert.equal(bought.status, 200, JSON.stringify(bought.data));
  const sold = await api('PATCH', `/api/trades/${sol.id}`, { sell_date: '2026-09-05', sell_amount: '15600', sell_eth: '100' });
  assert.equal(sold.status, 200, JSON.stringify(sold.data));
  const repaid = await api('PATCH', `/api/trades/${sol.id}`, { repay_date: '2026-09-05', repay_amount: '15010' });
  // 15,600 - 15,000 - 10 of interest, no fee taken off and none missing.
  assert.deepEqual([repaid.data.derived.netGainUsd, repaid.data.derived.feesUsd, repaid.data.derived.feesMissing], [590, null, []]);
  // Moved to Kamino, still none; to Aave, its swaps want their cost again.
  assert.equal((await api('PATCH', `/api/trades/${sol.id}`, { platform: 'kamino', buy_amount: '15000' })).status, 200);
  const aave = await api('PATCH', `/api/trades/${sol.id}`, { platform: 'aave' });
  assert.equal(aave.status, 200);
  assert.deepEqual(aave.data.derived.feesMissing, ['borrow', 'buy', 'sell', 'repay']);
  const again = await api('PATCH', `/api/trades/${sol.id}`, { buy_amount: '15000' });
  assert.deepEqual([again.status, again.data.field], [400, 'buy_gas_usd']);
  await api('DELETE', `/api/trades/${sol.id}`);
});

await check('ETH cannot be switched to or from SOL or PSOL once a quantity is recorded; SOL and PSOL, cbBTC and WBTC can', async () => {
  const t = (await api('POST', '/api/trades', borrow({ borrow_amount: '10000', platform: 'jupiter' }))).data;
  // A first purchase picks its asset, whatever the column held.
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { buy_date: '2026-09-01', buy_amount: '10000', buy_eth: '66.6667', asset: 'sol' })).status, 200);
  // SOL at $150 is inside ETH's range: kept as ETH, it was valued at ETH's price.
  const r = await api('PATCH', `/api/trades/${t.id}`, { asset: 'eth' });
  assert.deepEqual([r.status, r.data.field], [400, 'asset']);
  assert.match(r.data.error, /^SOL and ETH trade at overlapping prices/);
  assert.equal((await api('GET', '/api/trades?derived=0')).data.find((x) => x.id === t.id).asset, 'sol');
  // PSOL is staked SOL: a PSOL purchase left on the SOL Kamino starts on could only be deleted.
  const psol = await api('PATCH', `/api/trades/${t.id}`, { asset: 'psol' });
  assert.equal(psol.status, 200, JSON.stringify(psol.data));
  assert.equal(psol.data.asset, 'psol');
  const back = await api('PATCH', `/api/trades/${t.id}`, { asset: 'eth' });
  assert.deepEqual([back.status, back.data.field], [400, 'asset']);
  assert.match(back.data.error, /^PSOL and ETH trade at overlapping prices/);
  await api('DELETE', `/api/trades/${t.id}`);
  const b = (await api('POST', '/api/trades', borrow({ borrow_amount: '9700' }))).data;
  await api('PATCH', `/api/trades/${b.id}`, { buy_date: '2026-09-01', buy_amount: '9700', buy_eth: '0.1', buy_gas_usd: '1', asset: 'cbbtc' });
  assert.equal((await api('PATCH', `/api/trades/${b.id}`, { asset: 'wbtc' })).status, 200);
  await api('DELETE', `/api/trades/${b.id}`);
});

await check("a cbBTC quantity left after switching to ETH is refused, not kept as ETH at $97,000", async () => {
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: '2026-09-01', borrow_amount: '9700', borrow_currency: 'USDC', borrow_apr: '4', platform: 'aave', side: 'long',
      buy_date: '2026-09-01', buy_amount: '9700', buy_eth: '0.1', buy_gas_usd: '1', asset: 'cbbtc',
    })
  ).data;
  const r = await api('PATCH', `/api/trades/${t.id}`, { asset: 'eth' });
  assert.deepEqual([r.status, r.data.field], [400, 'buy_eth'], JSON.stringify(r.data));
  assert.match(r.data.error, /97,000 USDC per ETH/);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('an ETH price outside $1 to $1,000,000 is refused', async () => {
  // 30,000 for 80,773 ETH is $0.37 an ETH: 8.0773 typed without its point.
  const r = await api('PATCH', `/api/trades/${t1.id}`, { ...buy, buy_eth: '80773' });
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'buy_eth');
});

await check('a sale may run 10% over the purchase for Aave interest, not past it', async () => {
  const sale = { sell_date: '2026-09-20', sell_amount: '33000', sell_gas_usd: '4' };
  const over = await api('PATCH', `/api/trades/${t1.id}`, { ...sale, sell_eth: '11.5' });
  assert.equal(over.status, 400);
  assert.equal(over.data.field, 'sell_eth');
  const interest = await api('PATCH', `/api/trades/${t1.id}`, { ...sale, sell_eth: '10.03' });
  assert.equal(interest.status, 200);
  assert.equal(interest.data.derived.status, 'SOLD');
});

await check('a repayment below the principal is refused', async () => {
  const r = await api('PATCH', `/api/trades/${t1.id}`, { repay_date: '2026-09-20', repay_amount: '29000' });
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'repay_amount');
});

await check('the repayment errors quote the loan as the card prints it', async () => {
  // A loan typed as 10,000.005 prints as 10,000.01, and the errors used to say
  // "10,000.005", a figure shown nowhere else.
  const t = (await api('POST', '/api/trades', borrow({ borrow_amount: '10000.005' }))).data;
  await api('PATCH', `/api/trades/${t.id}`, { ...buy, buy_amount: '10000', buy_eth: '4' });
  await api('PATCH', `/api/trades/${t.id}`, { sell_date: '2026-09-20', sell_amount: '11000', sell_eth: '4', sell_gas_usd: '1' });
  const under = await api('PATCH', `/api/trades/${t.id}`, { repay_date: '2026-09-20', repay_amount: '10000' });
  assert.equal(under.data.error, 'A repayment cannot be less than the 10,000.01 borrowed.');
  const over = await api('PATCH', `/api/trades/${t.id}`, { repay_date: '2026-09-20', repay_amount: '30000' });
  assert.equal(over.data.error, 'That is a long way above the 10,000.01 borrowed. Check the figure.');
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a save over a field changed elsewhere since the form opened is refused, not written over', async () => {
  const t = (await api('POST', '/api/trades', borrow())).data;
  await api('PATCH', `/api/trades/${t.id}`, buy);
  const sale = { sell_date: '2026-09-20', sell_amount: '33000', sell_eth: '10', sell_gas_usd: '4' };
  const opened = (await api('PATCH', `/api/trades/${t.id}`, sale)).data;
  // The Sold card opens here, on the sale as saved.
  const base = { sell_date: opened.sell_date, sell_amount: opened.sell_amount, sell_eth: opened.sell_eth, sell_gas_usd: opened.sell_gas_usd };
  // Elsewhere, the sale is corrected to 33,500; and the purchase's fee, which
  // the Sold card does not write, changes too.
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { sell_amount: '33500' })).status, 200);
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { ...buy, buy_gas_usd: '5' })).status, 200);
  // The open card saves its fee: refused, because the amount it would write
  // back - 33,000, as it opened - is not what is there now.
  const stale = await api('PATCH', `/api/trades/${t.id}`, { ...sale, sell_gas_usd: '6', base });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.field, 'sell_amount');
  assert.equal(stale.data.error,
    'Amount received was changed elsewhere after this form was opened: it is now 33,500.00 USDC. Your figures are still here; save again to replace it.');
  assert.equal(stale.data.current.sell_amount, 33500, 'the row as it is now comes back');
  const kept = (await api('GET', '/api/trades')).data.find((x) => x.id === t.id);
  assert.equal(kept.sell_amount, 33500, 'nothing was written over');
  assert.equal(kept.sell_gas_usd, 4);
  // Saved again on the row as it now is: a knowing replacement, and accepted.
  const fresh = { ...base, sell_amount: 33500 };
  const again = await api('PATCH', `/api/trades/${t.id}`, { ...sale, sell_amount: '33500', sell_gas_usd: '6', base: fresh });
  assert.equal(again.status, 200);
  assert.equal(again.data.sell_gas_usd, 6);
  // A change to another stage's field is no conflict for this one, and a save
  // that sends no base - an older page - is not checked at all.
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { ...buy, buy_gas_usd: '7' })).status, 200);
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { sell_gas_usd: '8', base: { sell_gas_usd: 6 } })).status, 200);
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { sell_amount: '34000' })).status, 200);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a conflict names what the field is now as its card prints it', async () => {
  // Raw, it read "it is now 2026-09-02", "10.5", "etherfi" and "5" beside
  // cards printing 2 Sep 2026, 10.5000 ETH, Ether.fi and $5.00.
  const t = (await api('POST', '/api/trades', borrow())).data;
  await api('PATCH', `/api/trades/${t.id}`, buy);
  const now = async (key, elsewhere, was) => {
    assert.equal((await api('PATCH', `/api/trades/${t.id}`, { [key]: elsewhere })).status, 200, key);
    const r = await api('PATCH', `/api/trades/${t.id}`, { [key]: String(was), base: { [key]: was } });
    assert.equal(r.status, 409, key);
    assert.equal(r.data.field, key);
    return r.data.error.match(/it is now (.*)\. Your figures/)[1];
  };
  assert.equal(await now('buy_date', '2026-09-02', '2026-09-01'), '2 Sep 2026');
  assert.equal(await now('buy_eth', '10.5', 10), '10.5000 ETH');
  assert.equal(await now('buy_amount', '30100.5', 30000), '30,100.50 USDC');
  assert.equal(await now('buy_gas_usd', '5', 3), '$5.00');
  assert.equal(await now('borrow_apr', '4.5', 4), '4.50%');
  assert.equal(await now('platform', 'etherfi', 'aave'), 'Ether.fi');
  await api('DELETE', `/api/trades/${t.id}`);
  // A short's loan is a quantity of its asset, not the coin's cents.
  const s = (await api('POST', '/api/trades', borrow({ side: 'short', asset: 'cbbtc', borrow_amount: '1' }))).data;
  assert.equal((await api('PATCH', `/api/trades/${s.id}`, { borrow_amount: '1.25' })).status, 200);
  const r = await api('PATCH', `/api/trades/${s.id}`, { borrow_amount: '1', base: { borrow_amount: 1 } });
  assert.match(r.data.error, /^cbBTC borrowed was changed elsewhere after this form was opened: it is now 1\.25000000 cbBTC\./);
  await api('DELETE', `/api/trades/${s.id}`);
});

await check('a refused field is named as the form names it, on a long and on a short', async () => {
  // The server had names of its own: a short's Rebought fields were refused
  // as "ETH purchased" and "Purchase date", a long's Amount spent as
  // "Purchase amount", the gas as "Repayment gas fee".
  const t = (await api('POST', '/api/trades', borrow())).data;
  const spent = await api('PATCH', `/api/trades/${t.id}`, { ...buy, buy_amount: 'lots' });
  assert.equal(spent.data.error, 'Amount spent must be a number.');
  const gas = await api('PATCH', `/api/trades/${t.id}`, { repay_gas_usd: 'x' });
  assert.equal(gas.data.error, 'Gas fee must be a number.');
  await api('DELETE', `/api/trades/${t.id}`);
  const s = (await api('POST', '/api/trades', borrow({ side: 'short', asset: 'cbbtc', borrow_amount: '1' }))).data;
  const rebought = await api('PATCH', `/api/trades/${s.id}`, { buy_date: '2026-09-03', buy_amount: '90000', buy_eth: 'one' });
  assert.equal(rebought.data.error, 'cbBTC rebought must be a number.');
  const when = await api('PATCH', `/api/trades/${s.id}`, { buy_date: 'soon' });
  assert.match(when.data.error, /^Rebought date /);
  await api('DELETE', `/api/trades/${s.id}`);
});

await check('an exchange rate in a request is refused', async () => {
  const r = await api('PATCH', `/api/trades/${t1.id}`, { buy_fx: '2' });
  assert.equal(r.status, 400);
});

await check('a figure past a trillion is refused, so no total turns null', async () => {
  // 1e307 in cents is Infinity, which JSON writes as null: one such fee made
  // every total in /api/summary null.
  const r = await api('POST', '/api/trades', { ...borrow(), ...buy, buy_gas_usd: 1e307 });
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'buy_gas_usd');
  assert.equal((await api('POST', '/api/trades', borrow({ borrow_amount: '2000000000000' }))).status, 400);
});

await check('an amount that prints as 0.00 is refused', async () => {
  // Saved, this was a holding trade bought at $0.00 an ETH.
  const r = await api('POST', '/api/trades', {
    ...borrow({ borrow_amount: '0.004' }),
    asset: 'eth',
    buy_date: '2026-09-01',
    buy_amount: '0.004',
    buy_eth: '0.000002',
    buy_gas_usd: '0',
  });
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'borrow_amount');
  const one = await api('POST', '/api/trades', borrow({ borrow_amount: '0.01' }));
  assert.equal(one.status, 201);
  await api('DELETE', `/api/trades/${one.data.id}`);
});

await check('notes are cut at 2000 characters, never inside one', async () => {
  const r = await api('PATCH', `/api/trades/${t1.id}`, { notes: `a${'\u{1F600}'.repeat(2000)}` });
  assert.equal(r.status, 200);
  const chars = Array.from(r.data.notes);
  assert.equal(chars.length, 2000);
  assert.equal(chars.at(-1), '\u{1F600}');
  // A flag is two code points that read as one character: cut by code point,
  // 1999 letters and a flag kept only its first half, a stray letter.
  const flag = await api('PATCH', `/api/trades/${t1.id}`, { notes: `${'a'.repeat(1999)}\u{1F1EE}\u{1F1F9}x` });
  assert.ok(flag.data.notes.endsWith('\u{1F1EE}\u{1F1F9}'), JSON.stringify(flag.data.notes.slice(-4)));
  await api('PATCH', `/api/trades/${t1.id}`, { notes: '' });
});

await check('a quantity that prints as 0.0000 is refused, in its asset\'s places', async () => {
  // 0.00004 ETH for 0.12 USDC saved, and read "Bought 0.0000 ETH".
  const r = await api('POST', '/api/trades', {
    ...borrow(), asset: 'eth', buy_date: '2026-09-01', buy_amount: '0.12', buy_eth: '0.00004', buy_gas_usd: '0',
  });
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'buy_eth');
  assert.match(r.data.error, /at least 0\.0001/);
  // One satoshi is a quantity of cbBTC.
  const sat = await api('POST', '/api/trades', {
    ...borrow(), asset: 'cbbtc', buy_date: '2026-09-01', buy_amount: '0.01', buy_eth: '0.00000001', buy_gas_usd: '0',
  });
  assert.equal(sat.status, 201);
  await api('DELETE', `/api/trades/${sat.data.id}`);
});

await check('a config.env that cannot be read is named without its path', async () => {
  // Under a regular file, so reading it fails with ENOTDIR. The reason is
  // served to the page, so the absolute path (a home folder, a user name)
  // must stay in the log.
  const file = path.join(tmp, 'not-a-folder');
  fs.writeFileSync(file, '');
  const out = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', "const { telegramConfig } = await import('./config.js'); console.log(telegramConfig().reason)"],
    { cwd: root, env: { ...process.env, ...isolated, ETHROUNDTRIP_CONFIG: path.join(file, 'config.env') }, stdio: ['ignore', 'pipe', 'ignore'] },
  ).toString();
  assert.match(out, /config\.env could not be read \(ENOTDIR\)/);
  assert.ok(!out.includes(tmp), out);
});

await check('the settings read ETHROUNDTRIP_*, and the old MYAAVE_* names when a new one is unset', async () => {
  const read = (env) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ['--input-type=module', '-e', "const e = await import('./env.js'); console.log(JSON.stringify({ db: e.setting('DB') ?? null, name: e.settingName('DB'), note: e.oldSettingsNote() }))"],
        { cwd: root, env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: '', ...env }, stdio: ['ignore', 'pipe', 'ignore'] },
      ).toString(),
    );
  // An install configured before the rename: only the old name.
  const old = read({ MYAAVE_DB: '/srv/ledger.db' });
  assert.equal(old.db, '/srv/ledger.db');
  assert.equal(old.name, 'MYAAVE_DB');
  assert.match(old.note, /MYAAVE_DB -> ETHROUNDTRIP_DB/);
  // Both: the new name wins. Neither: unset, and nothing to say.
  const both = read({ MYAAVE_DB: '/srv/old.db', ETHROUNDTRIP_DB: '/srv/new.db' });
  assert.equal(both.db, '/srv/new.db');
  // The old one is not read then, and the note says so rather than calling it
  // "still read" - a line left behind mid-rename looked as if it counted.
  assert.match(both.note, /Ignored, as the new name is set: MYAAVE_DB \(ETHROUNDTRIP_DB is used\)/);
  assert.doesNotMatch(both.note, /still read/);
  const none = read({});
  assert.equal(none.db, null);
  assert.equal(none.note, null);
  // Through the app: a config file named by the old setting is the one read.
  // Since 4.0.0 the token is all the bot needs, so the file holds only a chat
  // id and the reason names the file as missing the token; read from any other
  // file, it would name that one.
  const file = path.join(tmp, 'old-name.env');
  fs.writeFileSync(file, 'TELEGRAM_CHAT_ID=-100\n');
  const reason = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', "const { telegramConfig } = await import('./config.js'); console.log(telegramConfig().reason)"],
    { cwd: root, env: { ...process.env, ...isolated, ETHROUNDTRIP_CONFIG: '', MYAAVE_CONFIG: file }, stdio: ['ignore', 'pipe', 'ignore'] },
  ).toString().trim();
  assert.equal(reason, 'old-name.env has no Telegram bot token yet, so the ledger cannot send an alert.');
});

await check('the alert window is told the config file by its own name', async () => {
  // Its "will be sent once ... is filled in" said config.env whatever file
  // ETHROUNDTRIP_CONFIG named. The name only, never the path. This server's
  // file is the one that switches sign-up on.
  const r = await api('GET', '/api/alerts');
  assert.equal(r.data.config.file, 'accounts.env');
});

await check('a config file that cannot be read is said so even with one value exported, and named as it is', async () => {
  const reasonFor = (env) =>
    execFileSync(
      process.execPath,
      ['--input-type=module', '-e', "const { telegramConfig } = await import('./config.js'); console.log(telegramConfig().reason)"],
      { cwd: root, env: { ...process.env, ...isolated, ...env }, stdio: ['ignore', 'pipe', 'ignore'] },
    ).toString().trim();
  // Unreadable, with a value exported: this read "TELEGRAM_CHAT_ID is
  // missing from config.env" though the file held it. Since 4.0.0 the token is
  // the one value the bot needs - exported, nothing is missing and there is no
  // reason to give - so the value exported here is the chat id, which no
  // longer configures anything and must not hide the file's problem.
  const locked = path.join(tmp, 'locked.env');
  fs.writeFileSync(locked, 'TELEGRAM_BOT_TOKEN=123456:FAKE\n');
  fs.chmodSync(locked, 0o000);
  try {
    assert.match(reasonFor({ ETHROUNDTRIP_CONFIG: locked, TELEGRAM_CHAT_ID: '-100' }), /locked\.env exists but this process cannot read it/);
    assert.equal(reasonFor({ ETHROUNDTRIP_CONFIG: locked, TELEGRAM_BOT_TOKEN: '123456:FAKE' }), 'null');
  } finally {
    fs.chmodSync(locked, 0o600);
  }
  // Named as ETHROUNDTRIP_CONFIG names it, not "config.env".
  const other = path.join(tmp, 'alerts.env');
  fs.writeFileSync(other, 'TELEGRAM_CHAT_ID=-100\n');
  assert.equal(reasonFor({ ETHROUNDTRIP_CONFIG: other }), 'alerts.env has no Telegram bot token yet, so the ledger cannot send an alert.');
});

await check('amounts typed with a decimal comma read as written', async () => {
  const r = await api('POST', '/api/trades', borrow({ borrow_amount: '32.000,00', borrow_gas_usd: '3,20' }));
  assert.equal(r.status, 201);
  assert.equal(r.data.borrow_amount, 32000);
  assert.equal(r.data.borrow_gas_usd, 3.2);
  assert.equal((await api('POST', '/api/trades', borrow({ borrow_amount: '1e5' }))).status, 400);
});

// 10,000 USDC borrowed today and spent on 4 ETH, $1 + $3 of fees: an open
// position to set goals on.
const t2 = (await api('POST', '/api/trades', borrow({ borrow_date: today, borrow_amount: '10000', borrow_gas_usd: '1' }))).data;
await api('PATCH', `/api/trades/${t2.id}`, { asset: 'eth', buy_date: today, buy_amount: '10000', buy_eth: '4', buy_gas_usd: '3' });

await check('an alert goal under $1 is refused, and its preview is empty', async () => {
  const r = await api('PUT', `/api/trades/${t2.id}/alert`, { goal_price: '0.5' });
  assert.equal(r.status, 400);
  assert.equal((await api('GET', `/api/trades/${t2.id}/alert/preview?goal=0.5`)).data.text, null);
  // Nor one outside its market's own range: "3.500" on an ETH trade was saved
  // as a $3.50 goal that waited for good.
  assert.equal((await api('PUT', `/api/trades/${t2.id}/alert`, { goal_price: '3.5' })).status, 400);
  assert.equal((await api('GET', `/api/trades/${t2.id}/alert/preview?goal=3.5`)).data.text, null);
});

await check('the alert preview reads as the Telegram message will', async () => {
  // At $2,550: 4 ETH worth $10,200, less the $10,000 spent and $4 of fees,
  // no interest on a loan opened today: +$196, +1.96% of the $10,000 spent.
  const r = await api('GET', `/api/trades/${t2.id}/alert/preview?goal=2550`);
  assert.equal(
    r.data.text,
    [
      'ETH reached your $2,550.00 goal',
      '',
      `Trade #${t2.id}: borrowed 10,000.00 USDC on ${fmtDate(today)}`,
      'Bought: 4.0000 ETH',
      'Spent: 10,000.00 USDC',
      'Purchase price: $2,500.00',
      '',
      'Worth now: $10,200.00',
      'Gain (%): +1.96%',
      'Gain ($): +$196.00 after $0.00 interest and $4.00 fees',
    ].join('\n'),
  );
});

await check('a goal typed as a gain is saved as the price that reaches it', async () => {
  // t2's estimate is c2(4p) - 10,000 - $4 of fees, no interest yet; ETH at
  // $3,000 puts it at +1,996. +$2,500 needs 4p >= 12,504: $3,126.00, a rise.
  const usd = await api('GET', `/api/trades/${t2.id}/alert/preview?kind=gain_usd&value=2500&market=ETH`);
  assert.equal(usd.data.goal, 3126);
  assert.match(usd.data.text, /^ETH reached your \$3,126\.00 goal/);
  assert.match(usd.data.text, /Gain \(\$\): \+\$2,500\.00 after/, 'the message reads the gain asked for');
  // +30% of the $10,000 spent is +$3,000: 4p >= 13,004, $3,251.00.
  const pct = await api('PUT', `/api/trades/${t2.id}/alert`, { kind: 'gain_pct', value: '30', market: 'ETH' });
  assert.equal(pct.status, 200);
  assert.equal(pct.data.goalPrice, 3251);
  assert.equal(pct.data.direction, 'above');
  // Break-even, below today's gain, waits for a fall: 4p <= 10,004, $2,501.00.
  const even = await api('PUT', `/api/trades/${t2.id}/alert`, { kind: 'gain_usd', value: '0', market: 'ETH' });
  assert.equal(even.status, 200);
  assert.equal(even.data.goalPrice, 2501);
  assert.equal(even.data.direction, 'below');
  // A price goal still goes as `goal_price`, and as `goal` to the preview.
  assert.equal((await api('GET', `/api/trades/${t2.id}/alert/preview?goal=2550`)).data.goal, 2550);
  assert.equal((await api('DELETE', `/api/alerts/${even.data.id}`)).status, 204);
});

await check('a gain goal no price can reach is refused in its own words, on its own field', async () => {
  // +5,000% is +$500,000: ETH at $127,501.00, past ETH's whole range.
  const far = await api('PUT', `/api/trades/${t2.id}/alert`, { kind: 'gain_pct', value: '5000', market: 'ETH' });
  assert.equal(far.status, 400);
  assert.equal(far.data.field, 'gain_pct');
  assert.equal(far.data.error, 'A +5,000% gain would need ETH at $127,501.00, not a price it trades at.');
  // The preview says the same, and shows no message.
  const preview = await api('GET', `/api/trades/${t2.id}/alert/preview?kind=gain_pct&value=5000`);
  assert.equal(preview.data.text, null);
  assert.equal(preview.data.reason, far.data.error);
  // A loss of the whole position needs a price below nothing.
  const gone = await api('PUT', `/api/trades/${t2.id}/alert`, { kind: 'gain_usd', value: '-20000' });
  assert.equal(gone.status, 400);
  assert.equal(gone.data.error, 'No ETH price brings this trade a -$20,000.00 gain.');
  const all = await api('PUT', `/api/trades/${t2.id}/alert`, { kind: 'gain_pct', value: '-100' });
  assert.equal(all.status, 400);
  assert.equal(all.data.field, 'gain_pct');
  assert.equal((await api('PUT', `/api/trades/${t2.id}/alert`, { kind: 'gain', value: '5' })).status, 400);
  // A half-typed figure previews nothing and says nothing.
  assert.deepEqual((await api('GET', `/api/trades/${t2.id}/alert/preview?kind=gain_usd&value=`)).data, { text: null, goal: null, reason: null });
});

await check('a gain goal on a trade whose gain cannot be worked out says so', async () => {
  // EURC with the rates offline: no rate for today, nor for the purchase. It
  // was told no ETH price brought it +10%, as if the goal were the trouble;
  // and with only today's missing it was worked out on the purchase's rate,
  // a whole currency move off what the send marks it at.
  const e = (await api('POST', '/api/trades', borrow({ borrow_date: today, borrow_currency: 'EURC', borrow_amount: '10000' }))).data;
  await api('PATCH', `/api/trades/${e.id}`, { asset: 'eth', buy_date: today, buy_amount: '10000', buy_eth: '4', buy_gas_usd: '3' });
  const r = await api('PUT', `/api/trades/${e.id}/alert`, { kind: 'gain_pct', value: '10', market: 'ETH' });
  assert.equal(r.status, 400);
  assert.equal(r.data.error, "Today's EURC rate is not in yet, so a gain cannot be turned into a price: set the goal as a price instead.");
  const preview = await api('GET', `/api/trades/${e.id}/alert/preview?kind=gain_usd&value=500`);
  assert.equal(preview.data.reason, r.data.error);
  // A price goal still works on it.
  const p = await api('PUT', `/api/trades/${e.id}/alert`, { goal_price: '3500', market: 'ETH' });
  assert.equal(p.status, 200);
  assert.equal((await api('DELETE', `/api/trades/${e.id}`)).status, 204);
});

await check('DELETE /api/alerts/ with a trailing slash deletes nothing', async () => {
  assert.equal((await api('PUT', `/api/trades/${t2.id}/alert`, { goal_price: '4000' })).status, 200);
  assert.equal((await api('DELETE', '/api/alerts/')).status, 404);
  assert.equal((await api('GET', '/api/alerts/log')).data.alerts.length, 1);
});

await check('a PATCH to a trade that does not exist is 404, even with a body that would be refused', async () => {
  const gone = (await api('POST', '/api/trades', borrow())).data.id;
  await api('DELETE', `/api/trades/${gone}`);
  // Judged first, the bad amount answered 400 naming a field to fix.
  const r = await api('PATCH', `/api/trades/${gone}`, { borrow_amount: 'lots' });
  assert.deepEqual([r.status, r.data.error], [404, 'Trade not found.']);
  assert.equal((await api('PATCH', `/api/trades/${gone}`, { notes: 'x' })).status, 404);
});

await check('an id that is not plain digits reaches no row', async () => {
  const alertId = (await api('GET', '/api/alerts/log')).data.alerts[0].id;
  for (const id of [`0x${t2.id.toString(16)}`, `${t2.id}e0`, `${t2.id}.0`]) {
    assert.equal((await api('PATCH', `/api/trades/${id}`, { notes: 'x' })).status, 404, id);
    assert.equal((await api('PUT', `/api/trades/${id}/alert`, { goal_price: '4000' })).status, 404, id);
    assert.equal((await api('GET', `/api/trades/${id}/alert/preview?goal=4000`)).status, 404, id);
    assert.equal((await api('DELETE', `/api/trades/${id}`)).status, 404, id);
  }
  assert.equal((await api('DELETE', `/api/alerts/${alertId}.0`)).status, 404);
  assert.equal((await api('GET', '/api/alerts/log')).data.alerts.length, 1);
  assert.ok((await api('GET', '/api/trades')).data.some((t) => t.id === t2.id && t.notes == null));
});

await check('the alert preview is empty on a trade holding no ETH, as its save is refused', async () => {
  assert.equal((await api('PUT', `/api/trades/${t1.id}/alert`, { goal_price: '4000' })).status, 400);
  assert.equal((await api('GET', `/api/trades/${t1.id}/alert/preview?goal=4000`)).data.text, null);
});

await check('an unknown /API path answers JSON, in any case', async () => {
  const r = await api('GET', '/API/nope');
  assert.equal(r.status, 404);
  assert.match(r.type, /json/);
});

await check('deleting a trade takes its alerts with it', async () => {
  assert.equal((await api('DELETE', `/api/trades/${t2.id}`)).status, 204);
  assert.equal((await api('GET', '/api/alerts/log')).data.alerts.length, 0);
});

await check('a goal is judged again inside its write: a trade deleted or sold while it waited gets none', async () => {
  // The other copy of the app holds the write lock while the save is on its
  // way, and deletes the trade (or records its sale) before letting go. The
  // save had judged the trade before waiting for the lock: the delete was
  // answered 409 "That wallet was deleted", and the sale left an armed goal.
  const held = async () => {
    const t = (await api('POST', '/api/trades', borrow({ borrow_date: today }))).data;
    await api('PATCH', `/api/trades/${t.id}`, { asset: 'eth', buy_date: today, buy_amount: '30000', buy_eth: '10', buy_gas_usd: '3' });
    return t;
  };
  const meanwhile = async (t, sql) => {
    const other = new Database(path.join(tmp, 'api.db'));
    other.pragma('foreign_keys = ON');
    other.exec('BEGIN IMMEDIATE');
    const pending = api('PUT', `/api/trades/${t.id}/alert`, { goal_price: '3500', market: 'ETH' });
    await wait(300);
    other.prepare(sql).run(today, t.id);
    other.exec('COMMIT');
    other.close();
    return pending;
  };
  const gone = await held();
  const deleted = await meanwhile(gone, 'DELETE FROM trades WHERE ? IS NOT NULL AND id = ?');
  assert.equal(deleted.status, 404, JSON.stringify(deleted.data));
  assert.equal(deleted.data.error, 'Trade not found.');
  const sold = await held();
  const r = await meanwhile(sold, "UPDATE trades SET sell_date = ?, sell_amount = 31000, sell_eth = 10, sell_gas_usd = 3 WHERE id = ?");
  assert.equal(r.status, 400, JSON.stringify(r.data));
  assert.equal(r.data.field, 'goal_price');
  assert.equal((await api('GET', '/api/alerts/log')).data.alerts.filter((a) => a.tradeId === sold.id).length, 0, 'no goal saved on it');
  await api('DELETE', `/api/trades/${sold.id}`);
});

await check('Delete all deletes only up to the newest alert the page showed', async () => {
  // Two holding trades, a goal on each; the page saw only the first.
  const held = async () => {
    const t = (await api('POST', '/api/trades', borrow({ borrow_date: today }))).data;
    await api('PATCH', `/api/trades/${t.id}`, { asset: 'eth', buy_date: today, buy_amount: '30000', buy_eth: '10', buy_gas_usd: '3' });
    return t;
  };
  const [a, b] = [await held(), await held()];
  const first = (await api('PUT', `/api/trades/${a.id}/alert`, { goal_price: '3500' })).data;
  await api('PUT', `/api/trades/${b.id}/alert`, { goal_price: '3600' });
  const firstId = first.id ?? first.alert?.id;
  assert.equal((await api('DELETE', '/api/alerts?through=abc')).status, 400);
  assert.equal((await api('DELETE', '/api/alerts?through=007')).status, 400);
  const r = await api('DELETE', `/api/alerts?through=${firstId}`);
  assert.equal(r.data.deleted, 1, 'only the one shown');
  const left = (await api('GET', '/api/alerts/log')).data.alerts;
  assert.deepEqual(left.map((x) => x.tradeId), [b.id], 'the goal set since is still there');
  assert.equal((await api('DELETE', '/api/alerts')).data.deleted, 1, 'no bound: everything');
  for (const t of [a, b]) await api('DELETE', `/api/trades/${t.id}`);
});

await check('/api/prices gives ETH, BTC and WBTC, a quote each', async () => {
  const r = await api('GET', '/api/prices');
  assert.equal(r.data.prices.ETH.price, 3000);
  assert.equal(r.data.prices.BTC.price, 90000);
  assert.equal(r.data.prices.WBTC.price, 89000);
  assert.ok(r.data.pollMs >= 30_000);
  assert.equal((await api('GET', '/api/alerts')).data.prices.BTC.price, 90000);
});

// A server of its own on the mock price service, with the windows a check
// sets: the one above has every price fixed and an hour between sweeps.
async function pricesServer(env) {
  const p = await freePort();
  const file = path.join(tmp, `prices-${p}.db`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, ...isolated, PORT: String(p), ETHROUNDTRIP_DB: file, ETHROUNDTRIP_ETH_OFFLINE: '', ...env },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  for (let i = 0; i < 50; i += 1) {
    try {
      if ((await fetch(`http://localhost:${p}/api/version`)).ok) break;
    } catch {
      /* not listening yet */
    }
    await wait(100);
  }
  // Up, so its ledger has its tables: /api/prices is behind the sign-in too.
  const { cookie } = seedAccount(file);
  return {
    get: async () => (await fetch(`http://localhost:${p}/api/prices`, { headers: { Cookie: cookie } })).json(),
    stop: () => new Promise((r) => (child.once('exit', r), child.kill('SIGTERM'))),
  };
}

await check('/api/prices asks again at each poll, not every other one', async () => {
  // The page polls every `pollMs`. A quote fetched on one poll is the poll less
  // the service's answer time old at the next, and was served from the cache
  // while no older than the whole poll: the ticker moved every other poll.
  const s = await pricesServer({ ETHROUNDTRIP_ETH_POLL_MS: '2000' });
  try {
    const first = await s.get();
    assert.equal(first.pollMs, 2000);
    const asked = mock.asked;
    await wait(1900);
    const next = await s.get();
    assert.equal(mock.asked, asked + 1, 'asked again at the next poll');
    assert.notEqual(next.prices.ETH.fetchedAt, first.prices.ETH.fetchedAt);
  } finally {
    await s.stop();
  }
});

await check('/api/prices asks again rather than serve a quote it calls stale', async () => {
  // A sweep every second makes two seconds fresh, under the ticker's five
  // minutes: the endpoint served the quote it marked stale for the rest of
  // them. It sends the window too, for the page to judge a quote's age by.
  const s = await pricesServer({ ETHROUNDTRIP_ALERT_POLL_MS: '1000' });
  try {
    const first = await s.get();
    assert.equal(first.freshMs, 2000);
    assert.equal(first.prices.ETH.stale, false);
    await wait(2100);
    const next = await s.get();
    assert.equal(next.prices.ETH.stale, false, 'a fresh quote, not the cached one marked stale');
    assert.ok(next.prices.ETH.ageMs < 2000);
  } finally {
    await s.stop();
  }
});

await check("/api/fx/status says nothing of when another account's rate was looked up", async () => {
  // It sent the shared service's lastTriedAt, to the millisecond, and it moved
  // when another account saved a euro trade: one account could time another's.
  const p = await freePort();
  const file = path.join(tmp, `fx-status-${p}.db`);
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, ...isolated, PORT: String(p), ETHROUNDTRIP_DB: file, ETHROUNDTRIP_FX_OFFLINE: '0', ETHROUNDTRIP_FX_URL: MOCK },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  try {
    for (let i = 0; i < 50; i += 1) {
      try {
        if ((await fetch(`http://localhost:${p}/api/version`)).ok) break;
      } catch {
        /* not listening yet */
      }
      await wait(100);
    }
    const mine = seedAccount(file, 'fx-mine@example.com').cookie;
    const theirs = seedAccount(file, 'fx-theirs@example.com').cookie;
    const status = async () => (await api('GET', '/api/fx/status', undefined, { as: theirs, base: `http://localhost:${p}` })).data;
    mock.fx = { rate: 1.1 };
    const before = await status();
    await wait(20);
    const saved = await api('POST', '/api/trades', borrow({ borrow_currency: 'EURC', borrow_date: '2026-03-09' }), { as: mine, base: `http://localhost:${p}` });
    assert.equal(saved.status, 201, JSON.stringify(saved.data));
    assert.ok(saved.data.borrow_fx > 0, 'its rate was looked up');
    const after = await status();
    assert.equal('lastTriedAt' in after, false);
    assert.deepEqual(after, before, 'their status as it was');
  } finally {
    await new Promise((r) => (child.once('exit', r), child.kill('SIGTERM')));
  }
});

await check('an alert window drawn for ETH cannot save its goal once the trade is cbBTC', async () => {
  // Opened while the trade held ETH, saved after its asset changed elsewhere:
  // the $3,500 typed as an ETH goal was stored as a BTC one and fired at once.
  const t = (await api('POST', '/api/trades', { ...borrow(), ...buy })).data;
  await api('PATCH', `/api/trades/${t.id}`, { asset: 'cbbtc', buy_eth: '0.3' });
  const stale = await api('PUT', `/api/trades/${t.id}/alert`, { goal_price: '3500', market: 'ETH' });
  assert.equal(stale.status, 400);
  assert.equal(stale.data.field, 'goal_price');
  const preview = await api('GET', `/api/trades/${t.id}/alert/preview?goal=3500&market=ETH`);
  assert.equal(preview.data.text, null);
  const fresh = await api('PUT', `/api/trades/${t.id}/alert`, { goal_price: '120000', market: 'BTC' });
  assert.equal(fresh.status, 200);
  assert.equal(fresh.data.market, 'BTC');
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('editing a purchase does not re-check an old sale when the asset stays', async () => {
  // The Bought form always sends its asset, so a fee edit re-checked a sale
  // saved before the price check existed, and refused with its error.
  const t = (await api('POST', '/api/trades', { ...borrow(), ...buy })).data;
  const db = new Database(path.join(tmp, 'api.db'));
  db.prepare("UPDATE trades SET sell_date = '2026-09-10', sell_amount = 5, sell_eth = 10, sell_gas_usd = 1 WHERE id = ?").run(t.id);
  db.close();
  const fee = await api('PATCH', `/api/trades/${t.id}`, { ...buy, asset: 'eth', buy_gas_usd: '6' });
  assert.equal(fee.status, 200);
  // A change of asset still re-checks both. The purchase goes first, and since
  // each asset has its own range, 10 ETH for 30,000 is $3,000 a cbBTC: refused.
  const moved = await api('PATCH', `/api/trades/${t.id}`, { asset: 'cbbtc' });
  assert.equal(moved.status, 400);
  assert.equal(moved.data.field, 'buy_eth');
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a change of asset on a sale with no fee asks for one only if the sale changes, on its own card', async () => {
  // The Bought card sends the sale's quantity again with a change of asset;
  // on a sale from before fees were asked for, it was refused for a fee that
  // card does not show.
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: '2026-11-01', borrow_amount: '10000' }))).data;
  const bought = { buy_date: '2026-11-02', buy_amount: '9700', buy_eth: '0.1', buy_gas_usd: '2' };
  await api('PATCH', `/api/trades/${t.id}`, { ...bought, asset: 'cbbtc' });
  const db = new Database(path.join(tmp, 'api.db'));
  db.prepare("UPDATE trades SET sell_date = '2026-11-03', sell_amount = 9800, sell_eth = 0.1, sell_gas_usd = NULL WHERE id = ?").run(t.id);
  db.close();
  const same = await api('PATCH', `/api/trades/${t.id}`, { ...bought, asset: 'wbtc', sell_eth: '0.1' });
  assert.equal(same.status, 200, JSON.stringify(same.data));
  const other = await api('PATCH', `/api/trades/${t.id}`, { ...bought, asset: 'cbbtc', sell_eth: '0.099' });
  assert.equal(other.status, 400);
  assert.deepEqual([other.data.field, other.data.error], ['sell_gas_usd', 'Costs & Fees (swap) is required. Record it on the Sold card first.']);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a purchase is held to its own asset\'s price range', async () => {
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: today, borrow_amount: '10000' }))).data;
  const bought = { buy_date: today, buy_amount: '10000', buy_gas_usd: '1' };
  // An ETH quantity on a WBTC purchase: $3,448 a WBTC.
  const left = await api('PATCH', `/api/trades/${t.id}`, { asset: 'wbtc', ...bought, buy_eth: '2.9' });
  assert.equal(left.status, 400);
  assert.equal(left.data.field, 'buy_eth');
  assert.equal(left.data.error, 'That is 3,448 USDC per WBTC. Check the amount and the WBTC.');
  // The same figure is an ETH purchase, and switching it to WBTC is refused.
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { asset: 'eth', ...bought, buy_eth: '2.9' })).status, 200);
  const moved = await api('PATCH', `/api/trades/${t.id}`, { asset: 'wbtc' });
  assert.equal(moved.status, 400);
  assert.equal(moved.data.field, 'buy_eth');
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a trade can buy WBTC, valued and alerted at WBTC\'s own price, not BTC\'s', async () => {
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: today, borrow_amount: '10000' }))).data;
  const bought = { buy_date: today, buy_amount: '10000', buy_gas_usd: '1' };
  const bad = await api('PATCH', `/api/trades/${t.id}`, { asset: 'wbtc', ...bought, buy_eth: 'x' });
  assert.equal(bad.data.error, 'WBTC purchased must be a number.');
  const r = await api('PATCH', `/api/trades/${t.id}`, { asset: 'WBTC', ...bought, buy_eth: '0.10000001' });
  assert.equal(r.status, 200);
  assert.equal(r.data.asset, 'wbtc');
  assert.equal(r.data.buy_eth, 0.10000001, 'all 8 places kept');
  // Set against WBTC at the fixed 89,000, not BTC at 90,000.
  const a = (await api('PUT', `/api/trades/${t.id}/alert`, { goal_price: '95000' })).data;
  assert.equal(a.market, 'WBTC');
  assert.equal(a.basisPrice, 89000);
  const text = (await api('GET', `/api/trades/${t.id}/alert/preview?goal=95000`)).data.text;
  assert.match(text, /^WBTC reached your \$95,000\.00 goal\n/);
  assert.match(text, /\nBought: 0\.10000001 WBTC\n/);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a trade can buy cbBTC, and its errors and its alert speak cbBTC and BTC', async () => {
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: today, borrow_amount: '10000' }))).data;
  assert.equal(t.asset, 'eth', 'a new trade starts on ETH');
  const bought = { buy_date: today, buy_amount: '10000', buy_gas_usd: '1' };
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { asset: 'doge' })).data.error, 'Pick an asset.');
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { asset: '' })).data.error, 'Pick an asset.');
  const bad = await api('PATCH', `/api/trades/${t.id}`, { asset: 'cbbtc', ...bought, buy_eth: 'x' });
  assert.equal(bad.data.error, 'cbBTC purchased must be a number.');
  const slip = await api('PATCH', `/api/trades/${t.id}`, { asset: 'cbbtc', ...bought, buy_eth: '0.001' });
  assert.equal(slip.data.error, 'That is 10,000,000 USDC per cbBTC. Check the amount and the cbBTC.');
  const r = await api('PATCH', `/api/trades/${t.id}`, { asset: 'cbbtc', ...bought, buy_eth: '0.1' });
  assert.equal(r.status, 200);
  assert.equal(r.data.asset, 'cbbtc');
  assert.equal(r.data.derived.buyPriceUsd, 100000, '10,000 for 0.1');

  // Set against BTC at the fixed 90,000, not ETH at 3,000: a rise.
  const a = (await api('PUT', `/api/trades/${t.id}/alert`, { goal_price: '95000' })).data;
  assert.equal(a.direction, 'above');
  assert.equal(a.basisPrice, 90000);
  assert.equal(a.market, 'BTC');
  // At $95,000: 0.1 worth $9,500, less the 10,000 spent and $1 of fees, no
  // interest on a loan opened today.
  const text = (await api('GET', `/api/trades/${t.id}/alert/preview?goal=95000`)).data.text;
  assert.match(text, /^BTC reached your \$95,000\.00 goal\n/);
  assert.match(text, /\nBought: 0\.10000000 cbBTC\n/);
  assert.match(text, /\nWorth now: \$9,500\.00\n/);
  assert.match(text, /Gain \(\$\): -\$501\.00 after \$0\.00 interest and \$1\.00 fees$/);

  // A change of asset ends the goal, which was a BTC price, and not as "not sent".
  // With an ETH's quantity: 0.1 left as ETH is $100,000 an ETH, refused.
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { asset: 'eth', buy_eth: '3' })).status, 200);
  const log = (await api('GET', '/api/alerts/log')).data.alerts.find((x) => x.id === a.id);
  assert.equal(log.status, 'closed');
  assert.equal(log.lastError, null);
  assert.equal(log.market, 'BTC', 'still says what it was set in');
  // The same asset sent again is no change, and leaves a new goal armed.
  const again = (await api('PUT', `/api/trades/${t.id}/alert`, { goal_price: '120000' })).data;
  await api('PATCH', `/api/trades/${t.id}`, { asset: 'eth', buy_gas_usd: '2' });
  assert.equal((await api('GET', '/api/alerts')).data.alerts[t.id]?.id, again.id);
  await api('DELETE', `/api/trades/${t.id}`);
});

/* ------------------------------------------------------------------ wallets */

const VITALIK = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const OTHER = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
// A Solana address, base58 with capitals that matter.
const SOL_WALLET = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';

await check('an address typed in lowercase is saved checksummed, with its name, and listed', async () => {
  const r = await api('POST', '/api/wallets', { name: '  Ledger \n main ', address: VITALIK.toLowerCase() });
  assert.equal(r.status, 201);
  assert.equal(r.data.address, VITALIK);
  assert.equal(r.data.name, 'Ledger main');
  assert.equal(r.data.network, 'ethereum');
  const list = (await api('GET', '/api/wallets')).data.wallets;
  assert.deepEqual(list.map((w) => [w.name, w.address]), [['Ledger main', VITALIK]]);
});

await check('an address whose capitals do not match its checksum is refused, naming the field', async () => {
  const r = await api('POST', '/api/wallets', { name: 'Typo', address: `${VITALIK.slice(0, -1)}D` });
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'address');
  assert.match(r.data.error, /checksum/);
  assert.equal((await api('GET', '/api/wallets')).data.wallets.length, 1);
});

await check('the same address twice is refused in either case, and so is a name in another case', async () => {
  for (const address of [VITALIK, VITALIK.toLowerCase(), `0x${VITALIK.slice(2).toUpperCase()}`]) {
    const r = await api('POST', '/api/wallets', { name: 'Again', address });
    assert.equal(r.status, 400, address);
    assert.equal(r.data.field, 'address');
    assert.match(r.data.error, /already saved on Ethereum, as "Ledger main"/);
  }
  const named = await api('POST', '/api/wallets', { name: 'LEDGER MAIN', address: OTHER });
  assert.equal(named.status, 400);
  assert.equal(named.data.field, 'name');
  assert.equal((await api('GET', '/api/wallets')).data.wallets.length, 1);
});

await check('a wallet needs a name, an address and one of the five chains', async () => {
  const blank = await api('POST', '/api/wallets', { name: ' ', address: OTHER });
  assert.equal(blank.status, 400);
  assert.equal(blank.data.field, 'name');
  const noAddress = await api('POST', '/api/wallets', { name: 'Hot' });
  assert.equal(noAddress.data.field, 'address');
  for (const network of ['polygon', '', 8453]) {
    const r = await api('POST', '/api/wallets', { name: 'Hot', address: OTHER, network });
    assert.equal(r.status, 400, String(network));
    assert.equal(r.data.field, 'network');
    assert.match(r.data.error, /Ethereum, Base, Arbitrum, Optimism, Solana/);
  }
  // Solana's address is base58 and kept as typed: a 0x one is refused there,
  // and its capitals are never folded.
  const evmOnSolana = await api('POST', '/api/wallets', { name: 'Phantom', address: OTHER, network: 'solana' });
  assert.deepEqual([evmOnSolana.status, evmOnSolana.data.field], [400, 'address']);
  assert.match(evmOnSolana.data.error, /A Solana address is base58/);
  const sol = await api('POST', '/api/wallets', { name: 'Phantom', address: ` ${SOL_WALLET} `, network: 'Solana' });
  assert.deepEqual([sol.status, sol.data.network, sol.data.address], [201, 'solana', SOL_WALLET]);
  assert.equal((await api('DELETE', `/api/wallets/${sol.data.id}`)).status, 204);
  // The same address on another chain is another wallet; twice on one is not.
  const onBase = await api('POST', '/api/wallets', { name: 'Hot on Base', address: OTHER, network: 'Base' });
  assert.deepEqual([onBase.status, onBase.data.network], [201, 'base']);
  const again = await api('POST', '/api/wallets', { name: 'Hot again', address: OTHER.toLowerCase(), network: 'base' });
  assert.match(again.data.error, /already saved on Base, as "Hot on Base"/);
  assert.equal((await api('DELETE', `/api/wallets/${onBase.data.id}`)).status, 204);
  const zero = await api('POST', '/api/wallets', { name: 'Hot', address: `0x${'0'.repeat(40)}` });
  assert.match(zero.data.error, /zero address/);
  assert.equal((await api('POST', '/api/wallets', { name: 'Hot', address: OTHER, network: 'Ethereum' })).status, 201);
  assert.deepEqual((await api('GET', '/api/wallets')).data.wallets.map((w) => w.name), ['Hot', 'Ledger main']);
});

await check('a wallet can be renamed, not over a rename made elsewhere, nor to a name in use', async () => {
  const [hot, ledger] = (await api('GET', '/api/wallets')).data.wallets;
  const r = await api('PATCH', `/api/wallets/${hot.id}`, { name: 'Rabby hot', base: { name: 'Hot' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.name, 'Rabby hot');
  assert.equal(r.data.address, OTHER);
  // A second tab that pressed Rename while it was still "Hot".
  const stale = await api('PATCH', `/api/wallets/${hot.id}`, { name: 'Phone', base: { name: 'Hot' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.data.field, 'name');
  assert.equal(stale.data.current.name, 'Rabby hot');
  assert.equal(stale.data.current.derived, undefined, 'a wallet, not a trade');
  const taken = await api('PATCH', `/api/wallets/${hot.id}`, { name: 'ledger MAIN' });
  assert.equal(taken.status, 400);
  assert.equal(taken.data.field, 'name');
  // Its own name in another case is no clash.
  assert.equal((await api('PATCH', `/api/wallets/${ledger.id}`, { name: 'Ledger Main' })).data.name, 'Ledger Main');
});

await check('a wallet\'s address cannot be changed in place', async () => {
  const [hot] = (await api('GET', '/api/wallets')).data.wallets.filter((w) => w.address === OTHER);
  for (const body of [{ name: 'X', address: VITALIK }, { name: 'X', network: 'ethereum' }]) {
    const r = await api('PATCH', `/api/wallets/${hot.id}`, body);
    assert.equal(r.status, 400);
    assert.match(r.data.error, /delete it and add it again/);
  }
  const after = (await api('GET', '/api/wallets')).data.wallets.find((w) => w.id === hot.id);
  assert.deepEqual([after.name, after.address], ['Rabby hot', OTHER]);
});

await check('a wallet is deleted once, and an id that is not plain digits reaches none', async () => {
  const [w] = (await api('GET', '/api/wallets')).data.wallets;
  for (const id of [`0x${w.id.toString(16)}`, `${w.id}.0`, `${w.id}e0`]) {
    assert.equal((await api('DELETE', `/api/wallets/${id}`)).status, 404, id);
    assert.equal((await api('PATCH', `/api/wallets/${id}`, { name: 'Y' })).status, 404, id);
  }
  assert.equal((await api('DELETE', '/api/wallets/')).status, 404);
  assert.equal((await api('DELETE', `/api/wallets/${w.id}`)).status, 204);
  assert.equal((await api('DELETE', `/api/wallets/${w.id}`)).status, 404);
  assert.equal((await api('PATCH', `/api/wallets/${w.id}`, { name: 'Gone' })).status, 404);
  assert.equal((await api('GET', '/api/wallets')).data.wallets.length, 1);
});

await check('a trade names a saved wallet, or none, and nothing else', async () => {
  const [w] = (await api('GET', '/api/wallets')).data.wallets;
  const linked = await api('POST', '/api/trades', borrow({ wallet_id: String(w.id) }));
  assert.equal(linked.status, 201);
  assert.equal(linked.data.wallet_id, w.id);
  // Absent and blank are both "no wallet".
  assert.equal((await api('POST', '/api/trades', borrow())).data.wallet_id, null);
  assert.equal((await api('POST', '/api/trades', borrow({ wallet_id: '' }))).data.wallet_id, null);
  for (const wallet_id of [w.id + 1000, 'abc', '1.5', `${w.id}abc`, 1.5, true, 0, -1, [w.id]]) {
    const r = await api('POST', '/api/trades', borrow({ wallet_id }));
    assert.equal(r.status, 400, JSON.stringify(wallet_id));
    assert.equal(r.data.field, 'wallet_id');
  }
  // Unlinked by a blank, as the editor's "No wallet" sends it.
  const off = await api('PATCH', `/api/trades/${linked.data.id}`, { wallet_id: '' });
  assert.equal(off.data.wallet_id, null);
  await api('DELETE', `/api/trades/${linked.data.id}`);
});

await check('a wallet changed elsewhere is named in the conflict, not numbered', async () => {
  const [w] = (await api('GET', '/api/wallets')).data.wallets;
  const t = (await api('POST', '/api/trades', borrow({ wallet_id: w.id }))).data;
  // The editor opened while the trade named no wallet.
  const r = await api('PATCH', `/api/trades/${t.id}`, { wallet_id: '', base: { wallet_id: null } });
  assert.equal(r.status, 409);
  assert.equal(r.data.field, 'wallet_id');
  assert.match(r.data.error, new RegExp(`^Wallet was changed elsewhere .*it is now "${w.name}"`));
  assert.equal(r.data.current.wallet_id, w.id);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a wallet a trade names cannot be deleted until the trade names none', async () => {
  const [w] = (await api('GET', '/api/wallets')).data.wallets;
  const t = (await api('POST', '/api/trades', borrow({ wallet_id: w.id }))).data;
  const refused = await api('DELETE', `/api/wallets/${w.id}`);
  assert.equal(refused.status, 409);
  assert.match(refused.data.error, new RegExp(`is linked to 1 trade \\(#${t.id}\\)`));
  assert.ok((await api('GET', '/api/wallets')).data.wallets.some((x) => x.id === w.id));
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { wallet_id: null })).data.wallet_id, null);
  assert.equal((await api('DELETE', `/api/wallets/${w.id}`)).status, 204);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check("another account's trades, alerts and wallets answer 404, its wallet cannot be named, its address can be saved", async () => {
  // Since 4.0.0 every route reads and writes the signed-in account's own rows,
  // and ids are shared by every account: one off by one reached a stranger's.
  const theirs = (await signUp('second@example.com', { name: 'Second' })).cookie;
  const as = { as: theirs };
  const t = (await api('POST', '/api/trades', { ...borrow({ borrow_date: today }), ...buy, buy_date: today })).data;
  const w = (await api('POST', '/api/wallets', { name: 'Mine', address: OTHER.toLowerCase(), network: 'arbitrum' })).data;
  assert.equal((await api('GET', '/api/trades', undefined, as)).data.length, 0, 'none of mine listed');
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { notes: 'x' }, as)).status, 404);
  assert.equal((await api('PUT', `/api/trades/${t.id}/alert`, { goal_price: '4000' }, as)).status, 404);
  assert.equal((await api('DELETE', `/api/trades/${t.id}`, undefined, as)).status, 404);
  assert.equal((await api('GET', '/api/wallets', undefined, as)).data.wallets.length, 0);
  assert.equal((await api('PATCH', `/api/wallets/${w.id}`, { name: 'Taken' }, as)).status, 404);
  assert.equal((await api('DELETE', `/api/wallets/${w.id}`, undefined, as)).status, 404);
  const named = await api('POST', '/api/trades', borrow({ wallet_id: w.id }), as);
  assert.deepEqual([named.status, named.data.field], [400, 'wallet_id']);
  // An address is unique per account: refused, it told a stranger who had it.
  const same = await api('POST', '/api/wallets', { name: 'Mine', address: OTHER, network: 'arbitrum' }, as);
  assert.equal(same.status, 201, JSON.stringify(same.data));
  // Mine as they were.
  const mine = (await api('GET', '/api/trades')).data.find((x) => x.id === t.id);
  assert.equal(mine.notes, null);
  assert.equal((await api('PUT', `/api/trades/${t.id}/alert`, { goal_price: '4000' })).status, 200);
  await api('DELETE', `/api/trades/${t.id}`);
  assert.equal((await api('DELETE', `/api/wallets/${w.id}`)).status, 204);
  // And without a session, nothing at all.
  assert.equal((await api('GET', '/api/trades', undefined, { as: null })).status, 401);
});

/* ------------------------------------------------------------ etherscan */

const EURC_C = '0x1abaea1f7c830bd89acc67ec4af516284b1bc33c';
const WETH_C = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const POOL = '0x00000000000000000000000000000000000000aa';
const ROUTER = '0x00000000000000000000000000000000000000bb';
const hashOf = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const xfer = (n, at, contract, from, to, amount, dec = 6, symbol = 'EURC') => ({
  hash: hashOf(n),
  timeStamp: String(Date.parse(at) / 1000),
  contractAddress: contract,
  from,
  to,
  value: BigInt(Math.round(amount * 10 ** dec)).toString(),
  tokenDecimal: String(dec),
  tokenSymbol: symbol,
});

// Two loops the same evening, as on the wallet this was written against:
// each borrowed 30,000 EURC and swapped 30,000 EURC for WETH, so only the WETH
// that came back tells the purchases apart, and only the purchase tells the
// loans apart. A fake "EURC" and a transfer the wrong way round sit between.
function twoLoops(w, day, next) {
  return [
    xfer(1, `${day}T21:51:35Z`, EURC_C, POOL, w, 30000),
    xfer(2, `${day}T21:52:59Z`, EURC_C, w, ROUTER, 30000),
    xfer(2, `${day}T21:52:59Z`, WETH_C, ROUTER, w, 12.659052369569256, 18, 'WETH'),
    xfer(3, `${day}T21:59:23Z`, EURC_C, POOL, w, 30000),
    xfer(4, `${day}T22:01:11Z`, EURC_C, w, ROUTER, 30000),
    xfer(4, `${day}T22:01:11Z`, WETH_C, ROUTER, w, 12.649134118126478, 18, 'WETH'),
    xfer(5, `${day}T22:02:00Z`, '0x000000000000000000000000000000000000dead', w, ROUTER, 30000, 6, 'EURC'),
    xfer(6, `${day}T22:03:00Z`, EURC_C, ROUTER, w, 30000),
    xfer(7, `${next}T13:02:47Z`, EURC_C, ROUTER, w, 31634.3),
    xfer(8, `${next}T13:04:59Z`, EURC_C, w, POOL, 30003),
    xfer(9, `${next}T13:07:59Z`, WETH_C, w, ROUTER, 12.649186487695733, 18, 'WETH'),
    xfer(9, `${next}T13:07:59Z`, EURC_C, ROUTER, w, 30127.919211),
    xfer(10, `${next}T13:10:59Z`, EURC_C, w, POOL, 30001.094107),
  ];
}
const loop = (wallet_id, day, next, over = {}) =>
  borrow({
    borrow_date: day, borrow_amount: '30000', borrow_currency: 'EURC', wallet_id,
    asset: 'eth', buy_date: day, buy_amount: '30000', buy_eth: '12.6491', buy_gas_usd: '1',
    sell_date: next, sell_amount: '30127.92', sell_eth: '12.6491', sell_gas_usd: '1',
    repay_date: next, repay_amount: '30001.09',
    ...over,
  });
const find = (id, stage) => api('POST', `/api/trades/${id}/tx/${stage}/find`, {});
const scanWallet = (await api('POST', '/api/wallets', { name: 'Scan', address: '0xde709f2102306220921060314715629080e2fb77' })).data;
const SCAN = scanWallet.address.toLowerCase();

await check('each stage is found by its coin\'s contract, direction, amount and asset, and kept', async () => {
  const [day, next] = ['2026-10-02', '2026-10-03'];
  mock.es.rows = twoLoops(SCAN, day, next);
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next))).data;
  const want = { borrow: hashOf(3), buy: hashOf(4), sell: hashOf(9), repay: hashOf(10) };
  for (const [stage, hash] of Object.entries(want)) {
    const r = await find(t.id, stage);
    assert.equal(r.status, 200, stage);
    assert.equal(r.data.found, true, `${stage}: ${r.data.reason}`);
    assert.equal(r.data.hash, hash, stage);
    assert.equal(r.data.source, 'search');
  }
  // Kept: asked again, Etherscan is not.
  const before = mock.es.calls;
  assert.equal((await find(t.id, 'buy')).data.hash, want.buy);
  assert.equal(mock.es.calls, before);
  assert.deepEqual(
    Object.fromEntries(Object.entries((await api('GET', '/api/stage-txs')).data[t.id]).map(([k, v]) => [k, v.hash])),
    want,
  );
  assert.ok(mock.es.keys.has(ES_KEY));
  // The other loop of that evening: the purchase already linked is not offered
  // again, and its own WETH settles it anyway.
  const other = (await api('POST', '/api/trades', loop(scanWallet.id, day, next, { buy_eth: '12.6591', sell_eth: '12.6591' }))).data;
  assert.equal((await find(other.id, 'buy')).data.hash, hashOf(2));
  assert.equal((await find(other.id, 'borrow')).data.hash, hashOf(1));
  // Deleting a trade takes its hashes.
  await api('DELETE', `/api/trades/${other.id}`);
  assert.equal((await api('GET', '/api/stage-txs')).data[other.id], undefined);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a short is bought back in full, never ten times what it owes', async () => {
  const t = (
    await api('POST', '/api/trades', borrow({
      side: 'short', asset: 'eth', borrow_date: '2026-09-01', borrow_amount: '10', borrow_currency: 'USDC', borrow_apr: '2',
      sell_date: '2026-09-01', sell_amount: '34500', sell_eth: '10', sell_gas_usd: '1',
    }))
  ).data;
  // 100.164 for 30,049.20 is ETH at $300, inside ETH's range: it closed the
  // trade $31,491 up where buying back 10.0164 for it is $4,444.80.
  const slip = await api('PATCH', `/api/trades/${t.id}`, { buy_date: '2026-10-01', buy_amount: '30049.2', buy_eth: '100.164', buy_gas_usd: '1' });
  assert.equal(slip.status, 400);
  assert.equal(slip.data.field, 'buy_eth');
  assert.match(slip.data.error, /more than 10% above the 10\.0164 ETH owed/);
  const under = await api('PATCH', `/api/trades/${t.id}`, { buy_date: '2026-10-01', buy_amount: '30049.2', buy_eth: '9', buy_gas_usd: '1' });
  assert.equal(under.status, 400);
  assert.match(under.data.error, /more than 10% below the 10\.0000 ETH sold/);
  const ok = await api('PATCH', `/api/trades/${t.id}`, { buy_date: '2026-10-01', buy_amount: '30049.2', buy_eth: '10.0164', buy_gas_usd: '1' });
  assert.equal(ok.status, 200);
  // The bound is what was owed, not a cap on the loan: a larger loan edited
  // in afterwards still covers the buy-back.
  const cut = await api('PATCH', `/api/trades/${t.id}`, { borrow_amount: '12' });
  assert.equal(cut.status, 200, 'a larger loan still covers the buy-back');
  await api('DELETE', `/api/trades/${t.id}`);
});

await check("a short's loan and repayment are found by its asset: WETH in, the last before the sale; WETH out, the first after the rebuy", async () => {
  const [day, next] = ['2026-10-12', '2026-10-13'];
  const w = SCAN;
  // An earlier 10 WETH loan that day (another loop's), then this short's: 10
  // WETH borrowed, sold for 34,500 EURC; next day 10.0164 WETH rebought for
  // 30,000 EURC and repaid, after an unrelated 10.0164 WETH sent out earlier.
  mock.es.rows = [
    xfer(201, `${day}T08:00:00Z`, WETH_C, POOL, w, 10, 18, 'WETH'),
    xfer(202, `${day}T09:00:00Z`, WETH_C, POOL, w, 10, 18, 'WETH'),
    xfer(203, `${day}T09:05:00Z`, WETH_C, w, ROUTER, 10, 18, 'WETH'),
    xfer(203, `${day}T09:05:00Z`, EURC_C, ROUTER, w, 34500),
    xfer(204, `${next}T07:00:00Z`, WETH_C, w, OTHER.toLowerCase(), 10.0164, 18, 'WETH'),
    xfer(205, `${next}T10:00:00Z`, EURC_C, w, ROUTER, 30000),
    xfer(205, `${next}T10:00:00Z`, WETH_C, ROUTER, w, 10.0164, 18, 'WETH'),
    xfer(206, `${next}T10:10:00Z`, WETH_C, w, POOL, 10.0164, 18, 'WETH'),
  ];
  const t = (
    await api('POST', '/api/trades', borrow({
      side: 'short', asset: 'eth', borrow_date: day, borrow_amount: '10', borrow_currency: 'EURC', borrow_apr: '2', wallet_id: scanWallet.id,
      sell_date: day, sell_amount: '34500', sell_eth: '10', sell_gas_usd: '1',
      buy_date: next, buy_amount: '30000', buy_eth: '10.0164', buy_gas_usd: '1',
      repay_date: next, repay_amount: '10.0164',
    }))
  ).data;
  const want = { borrow: hashOf(202), sell: hashOf(203), buy: hashOf(205), repay: hashOf(206) };
  for (const [stage, hash] of Object.entries(want)) {
    const r = await find(t.id, stage);
    assert.equal(r.data.found, true, `${stage}: ${r.data.reason}`);
    assert.equal(r.data.hash, hash, stage);
  }
  // A short's loan that cannot be found says so in the asset's words.
  mock.es.rows = [];
  const lone = (await api('POST', '/api/trades', borrow({
    side: 'short', asset: 'eth', borrow_date: day, borrow_amount: '3', borrow_apr: '2', wallet_id: scanWallet.id,
  }))).data;
  const none = await find(lone.id, 'borrow');
  assert.equal(none.data.found, false);
  assert.match(none.data.reason, /^No ETH transfer of about 3\.0000 into Scan .*Native ETH moves no token/);
  for (const x of [t, lone]) await api('DELETE', `/api/trades/${x.id}`);
});

await check("a short's loan is never another trade's purchase made in another coin", async () => {
  const day = '2026-10-20';
  const w = SCAN;
  // A long on the wallet bought 10 WETH for 34,000 USDC that day, its hash not
  // stored yet. The short borrowed 10 ETH in EURC with no plain transfer to
  // find (taken as native ETH): the purchase is not its loan.
  const USDC_C = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
  mock.es.rows = [
    xfer(301, `${day}T09:00:00Z`, USDC_C, w, ROUTER, 34000, 6, 'USDC'),
    xfer(301, `${day}T09:00:00Z`, WETH_C, ROUTER, w, 10, 18, 'WETH'),
  ];
  const long = (await api('POST', '/api/trades', borrow({
    borrow_date: day, borrow_amount: '34000', borrow_currency: 'USDC', wallet_id: scanWallet.id,
    asset: 'eth', buy_date: day, buy_amount: '34000', buy_eth: '10', buy_gas_usd: '1',
  }))).data;
  const short = (await api('POST', '/api/trades', borrow({
    side: 'short', asset: 'eth', borrow_date: day, borrow_amount: '10', borrow_currency: 'EURC', borrow_apr: '2', wallet_id: scanWallet.id,
  }))).data;
  const r = await find(short.id, 'borrow');
  assert.equal(r.data.found, false, `found ${r.data.hash}`);
  // The long still finds its purchase.
  assert.equal((await find(long.id, 'buy')).data.hash, hashOf(301));
  for (const x of [long, short]) await api('DELETE', `/api/trades/${x.id}`);
});

await check('recording Long on a trade that had no side keeps the hashes found for it', async () => {
  const [day, next] = ['2026-10-22', '2026-10-23'];
  mock.es.rows = twoLoops(SCAN, day, next);
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next))).data;
  assert.equal((await find(t.id, 'borrow')).data.found, true);
  // A trade from before the side was asked for has none; set-side.mjs, or
  // the Borrowed editor, then records Long. Nothing it was found from changed.
  const file = new Database(path.join(tmp, 'api.db'));
  file.prepare('UPDATE trades SET side = NULL WHERE id = ?').run(t.id);
  file.close();
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { side: 'long' })).status, 200);
  assert.ok((await api('GET', '/api/stage-txs')).data[t.id]?.borrow, 'the loan found is kept');
  await api('DELETE', `/api/trades/${t.id}`);
});

await check("the audit cannot see a short's ETH loan taken as native ETH, and says so rather than WRONG", async () => {
  const { auditStage } = await import('../etherscan.js');
  const t = { side: 'short', asset: 'eth', borrow_date: '2026-10-12', borrow_amount: 10, borrow_currency: 'EURC' };
  const wallet = { name: 'Scan', address: SCAN, network: 'ethereum' };
  const at = Date.parse('2026-10-12T09:00:00Z');
  const native = auditStage(t, 'borrow', wallet, { ok: true, at, transfers: [] });
  assert.equal(native.verdict, 'check', native.notes.join('; '));
  assert.match(native.notes.join('; '), /native ETH/);
  // A WETH loan of the right size is OK; one of the wrong size WRONG.
  const weth = (n) => ({ ok: true, at, transfers: [xfer(1, '2026-10-12T09:00:00Z', WETH_C, POOL, SCAN, n, 18, 'WETH')] });
  assert.equal(auditStage(t, 'borrow', wallet, weth(10)).verdict, 'ok');
  assert.equal(auditStage(t, 'borrow', wallet, weth(7)).verdict, 'wrong');
});

await check("a trade's own purchase is never found as its repayment", async () => {
  // Repaid with collateral: no transfer out for the repayment at all, while
  // the purchase moved 30,000 EURC out the day before, within 0.05% of the
  // 30,000.50 repaid. Only other trades' hashes were left out, and the
  // repayment was stored as the purchase's hash.
  const [day, next] = ['2026-08-20', '2026-08-21'];
  mock.es.rows = [
    xfer(31, `${day}T09:00:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(32, `${day}T09:05:00Z`, EURC_C, SCAN, ROUTER, 30000),
    xfer(32, `${day}T09:05:00Z`, WETH_C, ROUTER, SCAN, 12.6491, 18, 'WETH'),
    xfer(33, `${next}T10:00:00Z`, WETH_C, SCAN, ROUTER, 12.6491, 18, 'WETH'),
    xfer(33, `${next}T10:00:00Z`, EURC_C, ROUTER, SCAN, 30127.92),
  ];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next, { repay_amount: '30000.5' }))).data;
  assert.equal((await find(t.id, 'buy')).data.hash, hashOf(32));
  const r = await find(t.id, 'repay');
  assert.equal(r.data.found, false, `repayment stored as ${r.data.hash}`);
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id].repay, undefined);
  // Pasted, one transaction may still be two stages: its reader vouched for it.
  assert.equal((await api('PUT', `/api/trades/${t.id}/tx/repay`, { hash: hashOf(32) })).status, 200);
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id].buy?.hash, hashOf(32), 'the found purchase stays');
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a repayment searched before its purchase, or before another loop\'s, never takes that purchase', async () => {
  // Repaid with collateral, so no plain repayment transfer. The 2.2.2 rule
  // held only once the purchase was stored: searched first, the repayment
  // took the purchase (coin out, WETH in), and the purchase was never found.
  const [day, next] = ['2026-08-24', '2026-08-25'];
  mock.es.rows = [
    xfer(51, `${day}T09:00:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(52, `${day}T09:05:00Z`, EURC_C, SCAN, ROUTER, 30000),
    xfer(52, `${day}T09:05:00Z`, WETH_C, ROUTER, SCAN, 12.6491, 18, 'WETH'),
  ];
  const a = (await api('POST', '/api/trades', loop(scanWallet.id, day, next, { repay_amount: '30000.5' }))).data;
  const r = await find(a.id, 'repay');
  assert.equal(r.data.found, false, `repayment stored as ${r.data.hash}`);
  assert.equal((await find(a.id, 'buy')).data.hash, hashOf(52));
  await api('DELETE', `/api/trades/${a.id}`);
  // Another loop's purchase, not searched yet, the day this one is repaid.
  const [d2, n2] = ['2026-08-27', '2026-08-28'];
  mock.es.rows = [
    xfer(53, `${n2}T18:00:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(54, `${n2}T18:05:00Z`, EURC_C, SCAN, ROUTER, 30000),
    xfer(54, `${n2}T18:05:00Z`, WETH_C, ROUTER, SCAN, 12.7, 18, 'WETH'),
  ];
  const first = (await api('POST', '/api/trades', loop(scanWallet.id, d2, n2, { repay_amount: '30000.5' }))).data;
  const second = (await api('POST', '/api/trades', borrow({
    borrow_date: n2, borrow_amount: '30000', borrow_currency: 'EURC', wallet_id: scanWallet.id,
    asset: 'eth', buy_date: n2, buy_amount: '30000', buy_eth: '12.7', buy_gas_usd: '1',
  }))).data;
  const theirs = await find(first.id, 'repay');
  assert.equal(theirs.data.found, false, `another loop's purchase stored as this repayment: ${theirs.data.hash}`);
  assert.equal((await find(second.id, 'buy')).data.hash, hashOf(54));
  await api('DELETE', `/api/trades/${first.id}`);
  await api('DELETE', `/api/trades/${second.id}`);
});

await check('a purchase paid out in native ETH is not taken for the repayment searched before it', async () => {
  // No WETH moves in it, so it read as a plain transfer of the coin: repaid
  // with collateral, the repayment searched first stored the purchase, which
  // was then never found.
  const [day, next] = ['2026-06-08', '2026-06-09'];
  mock.es.rows = [
    xfer(401, `${day}T09:00:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(402, `${day}T09:05:00Z`, EURC_C, SCAN, ROUTER, 30000),
  ];
  const a = (await api('POST', '/api/trades', loop(scanWallet.id, day, next, { repay_amount: '30000.5' }))).data;
  const r = await find(a.id, 'repay');
  assert.equal(r.data.found, false, `repayment stored as ${r.data.hash}`);
  // Said as what it is, not as "no transfer fits".
  assert.match(r.data.reason, /that fits this repayment, 0x00000000…000192, is a purchase or sale recorded on this wallet, not a repayment\./);
  assert.equal((await find(a.id, 'buy')).data.hash, hashOf(402));
  // Stored as the repayment by an older search, then pasted as the purchase:
  // the repayment goes, or the one transaction stood as both.
  const db = new Database(path.join(tmp, 'api.db'));
  db.prepare('DELETE FROM stage_tx WHERE trade_id = ?').run(a.id);
  db.prepare("INSERT INTO stage_tx (trade_id, stage, hash, source, found_at) VALUES (?, 'repay', ?, 'search', ?)").run(a.id, hashOf(402), new Date().toISOString());
  db.close();
  assert.equal((await api('PUT', `/api/trades/${a.id}/tx/buy`, { hash: hashOf(402) })).status, 200);
  assert.deepEqual(Object.keys((await api('GET', '/api/stage-txs')).data[a.id]), ['buy']);
  await api('DELETE', `/api/trades/${a.id}`);
  // A repayment of its own beside it, a cent apart from nothing: still found.
  const [d2, n2] = ['2026-06-11', '2026-06-12'];
  mock.es.rows = [
    xfer(403, `${d2}T09:00:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(404, `${d2}T09:05:00Z`, EURC_C, SCAN, ROUTER, 30000),
    xfer(405, `${n2}T10:05:00Z`, EURC_C, SCAN, POOL, 30000.5),
  ];
  const b = (await api('POST', '/api/trades', loop(scanWallet.id, d2, n2, { repay_amount: '30000.5' }))).data;
  assert.equal((await find(b.id, 'repay')).data.hash, hashOf(405));
  await api('DELETE', `/api/trades/${b.id}`);
});

await check('a swap paid in several transfers is found, and not swapped for the repayment', async () => {
  // A split route: 18,000 and 12,000 EURC out for 12.6491 WETH, the sale's
  // proceeds back in two transfers. Read leg by leg nothing fitted, and the
  // purchase took the next day's repayment.
  const [day, next] = ['2026-08-30', '2026-08-31'];
  mock.es.rows = [
    xfer(61, `${day}T09:00:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(62, `${day}T09:05:00Z`, EURC_C, SCAN, ROUTER, 18000),
    xfer(62, `${day}T09:05:00Z`, EURC_C, SCAN, POOL, 12000),
    xfer(62, `${day}T09:05:00Z`, WETH_C, ROUTER, SCAN, 7.6, 18, 'WETH'),
    xfer(62, `${day}T09:05:00Z`, WETH_C, POOL, SCAN, 5.0491, 18, 'WETH'),
    xfer(63, `${next}T10:00:00Z`, WETH_C, SCAN, ROUTER, 12.6491, 18, 'WETH'),
    xfer(63, `${next}T10:00:00Z`, EURC_C, ROUTER, SCAN, 20000),
    xfer(63, `${next}T10:00:00Z`, EURC_C, POOL, SCAN, 10127.92),
    xfer(64, `${next}T10:05:00Z`, EURC_C, SCAN, POOL, 30001.09),
  ];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next))).data;
  assert.equal((await find(t.id, 'buy')).data.hash, hashOf(62));
  assert.equal((await find(t.id, 'sell')).data.hash, hashOf(63));
  assert.equal((await find(t.id, 'repay')).data.hash, hashOf(64));
  assert.equal((await find(t.id, 'borrow')).data.hash, hashOf(61));
  // And the audit reads it as the search does: "it moves 18,000.00 EURC" was WRONG.
  const { auditStage } = await import('../etherscan.js');
  const tx = { ok: true, at: Date.parse(`${day}T09:05:00Z`), transfers: mock.es.rows.filter((x) => x.hash === hashOf(62)) };
  assert.deepEqual(auditStage(t, 'buy', scanWallet, tx), { verdict: 'ok', notes: [], issues: [] });
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a token named like the coin, or a transfer the wrong way, is not the stage', async () => {
  const day = '2026-09-10';
  mock.es.rows = [
    xfer(21, `${day}T10:00:00Z`, '0x000000000000000000000000000000000000dead', SCAN, ROUTER, 30000, 6, 'EURC'),
    xfer(22, `${day}T10:01:00Z`, EURC_C, ROUTER, SCAN, 30000),
    xfer(23, `${day}T10:02:00Z`, EURC_C, SCAN, ROUTER, 31500),
  ];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, day))).data;
  const r = await find(t.id, 'buy');
  assert.equal(r.status, 200);
  assert.equal(r.data.found, false);
  assert.equal(r.data.kind, undefined, 'not found is no failure');
  assert.match(r.data.reason, /No EURC transfer of about 30,000\.00 out of Scan between 9 Sep 2026 and 11 Sep 2026/);
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id], undefined);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('Forget forgets only the hash it was shown, not one pasted since', async () => {
  // Tab A shows hash 41; tab B forgets it and pastes 42; tab A's Forget, for
  // 41, took 42 with it, unseen.
  const day = '2026-09-16';
  mock.es.rows = [];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, day))).data;
  await api('PUT', `/api/trades/${t.id}/tx/buy`, { hash: hashOf(41) });
  await api('DELETE', `/api/trades/${t.id}/tx/buy?hash=${hashOf(41)}`);
  await api('PUT', `/api/trades/${t.id}/tx/buy`, { hash: hashOf(42) });
  const stale = await api('DELETE', `/api/trades/${t.id}/tx/buy?hash=${hashOf(41)}`);
  assert.equal(stale.status, 409);
  assert.equal(stale.data.current.hash, hashOf(42));
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id].buy.hash, hashOf(42));
  assert.equal((await api('DELETE', `/api/trades/${t.id}/tx/buy?hash=${hashOf(42)}`)).status, 204);
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id], undefined);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a trade with no wallet, or a stage not recorded, is not searched', async () => {
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: '2026-09-12' }))).data;
  const r = await find(t.id, 'borrow');
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'wallet_id');
  await api('PATCH', `/api/trades/${t.id}`, { wallet_id: scanWallet.id });
  assert.equal((await find(t.id, 'buy')).status, 400);
  assert.equal((await find(t.id, 'swap')).status, 404);
  assert.equal((await find(999999, 'buy')).status, 404);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a hash is pasted lowercase, refused when malformed or another trade\'s, and forgotten', async () => {
  const day = '2026-09-14';
  mock.es.rows = [];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, day))).data;
  const u = (await api('POST', '/api/trades', loop(scanWallet.id, day, day))).data;
  for (const hash of ['0x123', `0x${'g'.repeat(64)}`, 42, '']) {
    const r = await api('PUT', `/api/trades/${t.id}/tx/repay`, { hash });
    assert.equal(r.status, 400, JSON.stringify(hash));
  }
  const pasted = await api('PUT', `/api/trades/${t.id}/tx/repay`, { hash: ` 0x${'AB'.repeat(32)} ` });
  assert.equal(pasted.status, 200);
  assert.deepEqual([pasted.data.hash, pasted.data.source], [`0x${'ab'.repeat(32)}`, 'manual']);
  // Found or pasted, a stored hash is answered without a search.
  const before = mock.es.calls;
  assert.equal((await find(t.id, 'repay')).data.hash, `0x${'ab'.repeat(32)}`);
  assert.equal(mock.es.calls, before);
  const taken = await api('PUT', `/api/trades/${u.id}/tx/repay`, { hash: `0x${'ab'.repeat(32)}` });
  assert.equal(taken.status, 400);
  assert.match(taken.data.error, new RegExp(`repayment of trade #${t.id}`));
  assert.equal((await api('DELETE', `/api/trades/${t.id}/tx/repay`)).status, 204);
  assert.equal((await api('DELETE', `/api/trades/${t.id}/tx/repay`)).status, 404);
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/trades/${u.id}`);
});

await check('a paste is checked again inside its write, against the trade as it is then', async () => {
  // The other copy of the app holds the lock while the paste is on its way,
  // and unlinks the trade's wallet before letting go. The paste, read before
  // the wait, kept its hash on a trade with no wallet.
  const day = '2026-09-15';
  mock.es.rows = [];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, day))).data;
  const other = new Database(path.join(tmp, 'api.db'));
  other.exec('BEGIN IMMEDIATE');
  const pending = api('PUT', `/api/trades/${t.id}/tx/buy`, { hash: hashOf(91) });
  await wait(300);
  other.prepare('UPDATE trades SET wallet_id = NULL WHERE id = ?').run(t.id);
  other.exec('COMMIT');
  other.close();
  const r = await pending;
  assert.equal(r.status, 400);
  assert.equal(r.data.field, 'wallet_id');
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id], undefined);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('an edit clears the hashes found from what it changed, and keeps pasted ones', async () => {
  const [day, next] = ['2026-09-20', '2026-09-21'];
  mock.es.rows = twoLoops(SCAN, day, next);
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next))).data;
  for (const stage of ['borrow', 'buy', 'sell']) assert.equal((await find(t.id, stage)).data.found, true, stage);
  await api('PUT', `/api/trades/${t.id}/tx/repay`, { hash: hashOf(10) });
  // The same figure again changes nothing.
  await api('PATCH', `/api/trades/${t.id}`, { buy_amount: '30000' });
  assert.deepEqual(Object.keys((await api('GET', '/api/stage-txs')).data[t.id]).sort(), ['borrow', 'buy', 'repay', 'sell']);
  // The purchase's hash goes, and the loan's, found by way of the purchase.
  await api('PATCH', `/api/trades/${t.id}`, { buy_amount: '29990' });
  assert.deepEqual(Object.keys((await api('GET', '/api/stage-txs')).data[t.id]).sort(), ['repay', 'sell']);
  // Another wallet: every searched hash goes, the pasted one stays.
  const other = (await api('POST', '/api/wallets', { name: 'Scan two', address: '0x52908400098527886E0F7030069857D2E4169EE7' })).data;
  await api('PATCH', `/api/trades/${t.id}`, { wallet_id: other.id });
  assert.deepEqual(Object.keys((await api('GET', '/api/stage-txs')).data[t.id]), ['repay']);
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/wallets/${other.id}`);
});

await check("Etherscan's refusals are said in words, never with the key", async () => {
  const day = '2026-09-24';
  mock.es.rows = [];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, day))).data;
  mock.es.error = 'Invalid API Key (#err2)|Get an API key at etherscan.io';
  const refused = await find(t.id, 'buy');
  assert.equal(refused.data.found, false);
  assert.match(refused.data.reason, /refused the ETHERSCAN_API_KEY/);
  // Tagged, so Get onchain data stops at once rather than waiting it out.
  assert.equal(refused.data.kind, 'setup');
  // The free tier's limit, past the two retries: busy, to be waited out.
  mock.es.error = 'Max calls per sec rate limit reached (3/sec)';
  const started = Date.now();
  const busy = await find(t.id, 'repay');
  assert.deepEqual([busy.data.found, busy.data.kind], [false, 'busy']);
  assert.ok(Date.now() - started >= 2000, 'retried twice before answering');
  mock.es.error = 'Max daily limit reached. 100000 calls per day';
  assert.equal((await find(t.id, 'borrow')).data.kind, 'busy');
  mock.es.error = `Unexpected trouble for ${ES_KEY} on the node`;
  const echoed = await find(t.id, 'sell');
  assert.equal(echoed.data.found, false);
  assert.ok(!JSON.stringify(echoed.data).includes(ES_KEY), echoed.data.reason);
  assert.match(echoed.data.reason, /<key>/);
  mock.es.error = null;
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a purchase pasted while its loan is searched is what the loan is settled against', async () => {
  // The purchase is guessed as #4 by its WETH, so the loan as #3; pasted as
  // #2 meanwhile, the loan is #1, as it is when #2 is pasted first. Stored
  // as #3 beside the pasted #2, it was the other loop's loan.
  const [day, next] = ['2026-07-06', '2026-07-07'];
  mock.es.rows = twoLoops(SCAN, day, next);
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next))).data;
  let release;
  mock.es.gate = new Promise((r) => (release = r));
  mock.es.held = 0;
  const loan = find(t.id, 'borrow');
  for (let i = 0; i < 200 && !mock.es.held; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(mock.es.held, 'the search is in flight');
  assert.equal((await api('PUT', `/api/trades/${t.id}/tx/buy`, { hash: hashOf(2) })).status, 200);
  mock.es.gate = null;
  release();
  const r = await loan;
  assert.equal(r.data.hash, hashOf(1), r.data.reason);
  const stored = (await api('GET', '/api/stage-txs')).data[t.id];
  assert.deepEqual([stored.borrow.hash, stored.buy.hash, stored.buy.source], [hashOf(1), hashOf(2), 'manual']);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a loan is settled against a pasted purchase, and is no surer than a guessed one', async () => {
  // Two loops one evening swapped for native ETH: no WETH leg tells the
  // purchases apart, so the purchase is a guess, and so is the loan it settles.
  const [day, next] = ['2026-08-11', '2026-08-12'];
  mock.es.rows = [
    xfer(41, `${day}T21:51:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(42, `${day}T21:53:00Z`, EURC_C, SCAN, ROUTER, 30000),
    xfer(43, `${day}T21:59:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(44, `${day}T22:01:00Z`, EURC_C, SCAN, ROUTER, 30000),
  ];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next))).data;
  const buy = (await find(t.id, 'buy')).data;
  assert.equal(buy.others, 1);
  const guessed = (await find(t.id, 'borrow')).data;
  assert.equal(guessed.others, 1, 'a loan settled by a guessed purchase is a guess too');
  // Checked on Etherscan, the purchase is #44: pasted, the loan follows it -
  // and the loan found by way of the old purchase is forgotten with it.
  await api('PUT', `/api/trades/${t.id}/tx/buy`, { hash: hashOf(44) });
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id].borrow, undefined);
  const settled = (await find(t.id, 'borrow')).data;
  assert.deepEqual([settled.hash, settled.others], [hashOf(43), 0]);
  // Forgetting the purchase forgets the loan found by way of it, and only that.
  await api('PUT', `/api/trades/${t.id}/tx/repay`, { hash: hashOf(45) });
  assert.equal((await api('DELETE', `/api/trades/${t.id}/tx/buy`)).status, 204);
  assert.deepEqual(Object.keys((await api('GET', '/api/stage-txs')).data[t.id] ?? {}), ['repay']);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('correcting a purchase forgets the loan found by way of it', async () => {
  const [day, next] = ['2026-08-14', '2026-08-15'];
  mock.es.rows = twoLoops(SCAN, day, next);
  // Really the second loop (loan #3, purchase #4), its quantity mistyped as the
  // first loop's: the loan found is the first loop's.
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next, { buy_eth: '12.6591', sell_eth: '12.6591' }))).data;
  assert.equal((await find(t.id, 'borrow')).data.hash, hashOf(1));
  await api('PATCH', `/api/trades/${t.id}`, { buy_eth: '12.6491', sell_eth: '12.6491' });
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id]?.borrow, undefined);
  assert.equal((await find(t.id, 'borrow')).data.hash, hashOf(3));
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('two searches at once never link one transfer to two trades', async () => {
  const day = '2026-08-17';
  mock.es.rows = [
    xfer(31, `${day}T11:00:00Z`, EURC_C, POOL, SCAN, 20000),
    xfer(32, `${day}T15:00:00Z`, EURC_C, POOL, SCAN, 20000),
  ];
  const make = () => api('POST', '/api/trades', borrow({ borrow_date: day, borrow_amount: '20000', borrow_currency: 'EURC', wallet_id: scanWallet.id }));
  const [a, b] = [(await make()).data, (await make()).data];
  const [ra, rb] = await Promise.all([find(a.id, 'borrow'), find(b.id, 'borrow')]);
  assert.equal(ra.data.found && rb.data.found, true);
  assert.deepEqual([ra.data.hash, rb.data.hash].sort(), [hashOf(31), hashOf(32)]);
  await api('DELETE', `/api/trades/${a.id}`);
  await api('DELETE', `/api/trades/${b.id}`);
});

await check('a wallet on Arbitrum is searched on Arbitrum, with Arbitrum\'s contracts', async () => {
  const day = '2026-08-20';
  const ARB_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
  const arb = (await api('POST', '/api/wallets', { name: 'Arb', address: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', network: 'arbitrum' })).data;
  const a = arb.address.toLowerCase();
  mock.es.rows = [
    // Mainnet USDC's contract: no USDC on Arbitrum, however well it fits.
    xfer(71, `${day}T10:00:00Z`, '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', POOL, a, 15000, 6, 'USDC'),
    xfer(72, `${day}T11:00:00Z`, ARB_USDC, POOL, a, 15000, 6, 'USDC'),
  ];
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: day, borrow_amount: '15000', wallet_id: arb.id }))).data;
  mock.es.chains = [];
  const r = await find(t.id, 'borrow');
  assert.deepEqual([r.data.found, r.data.hash], [true, hashOf(72)]);
  assert.ok(mock.es.chains.length && mock.es.chains.every((c) => c === '42161'), mock.es.chains.join());
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/wallets/${arb.id}`);
});

await check('a chain the plan does not cover is said once, then skipped without asking', async () => {
  const day = '2026-08-22';
  const onBase = (await api('POST', '/api/wallets', { name: 'Based', address: '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB', network: 'base' })).data;
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: day, wallet_id: onBase.id }))).data;
  mock.es.error = 'Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage.';
  const r = await find(t.id, 'borrow');
  assert.deepEqual([r.data.found, r.data.kind], [false, 'unsupported']);
  assert.match(r.data.reason, /does not cover Base, and no Base node is set \(BASE_RPC_URL in config\.env\)\. Paste the hash from basescan\.org/);
  const before = mock.es.calls;
  assert.equal((await find(t.id, 'borrow')).data.kind, 'unsupported');
  assert.equal(mock.es.calls, before, 'remembered, not asked again');
  mock.es.error = null;
  // Its hash, pasted, is kept as any other.
  assert.equal((await api('PUT', `/api/trades/${t.id}/tx/borrow`, { hash: hashOf(80) })).status, 200);
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/wallets/${onBase.id}`);
});

await check('an Optimism wallet is searched on its node, in spans the node allows', async () => {
  const day = '2026-07-10';
  const OP_USDC = '0x0b2c639c533813f4aa9d7837caf62653d097ff85';
  const op = (await api('POST', '/api/wallets', { name: 'Opti', address: '0x52908400098527886E0F7030069857D2E4169EE7', network: 'optimism' })).data;
  const topic = (a) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
  const blockOf = (iso) => Math.floor((Date.parse(iso) / 1000 - RPC_T0) / 2);
  const log = (n, iso, contract, from, to, amount, dec) => ({
    address: contract,
    blockNumber: `0x${blockOf(iso).toString(16)}`,
    transactionHash: hashOf(n),
    logIndex: '0x0',
    topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', topic(from), topic(to)],
    data: `0x${BigInt(Math.round(amount * 10 ** dec)).toString(16)}`,
  });
  mock.rpc.logs = [
    // Mainnet's USDC contract cannot be Optimism's USDC.
    log(91, `${day}T09:00:00Z`, '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', POOL, op.address, 12000, 6),
    log(92, `${day}T10:00:00Z`, OP_USDC, POOL, op.address, 12000, 6),
  ];
  // Narrower than the 10,000 blocks asked for: the span is halved until it fits.
  mock.rpc.max = 4000;
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: day, borrow_amount: '12000', wallet_id: op.id }))).data;
  const [esBefore, rpcBefore] = [mock.es.calls, mock.rpc.calls];
  const r = await find(t.id, 'borrow');
  assert.deepEqual([r.data.found, r.data.hash], [true, hashOf(92)], r.data.reason);
  assert.equal(mock.es.calls, esBefore, 'Etherscan is not asked for Optimism');
  assert.ok(mock.rpc.calls > rpcBefore);
  mock.rpc.max = 10000;
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/wallets/${op.id}`);
});

await check("another trade's purchase is never this one's repayment", async () => {
  // B's repayment of 30,001.09 and A's purchase of 30,000 are within 0.05%:
  // a tie on amount, and A's purchase came first after B's sale.
  const [day, next] = ['2026-08-25', '2026-08-26'];
  mock.es.rows = [
    xfer(101, `${day}T10:00:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(102, `${day}T10:05:00Z`, EURC_C, SCAN, ROUTER, 30000),
    xfer(102, `${day}T10:05:00Z`, WETH_C, ROUTER, SCAN, 12.6491, 18, 'WETH'),
    xfer(103, `${next}T13:00:00Z`, WETH_C, SCAN, ROUTER, 12.6491, 18, 'WETH'),
    xfer(103, `${next}T13:00:00Z`, EURC_C, ROUTER, SCAN, 30127.92),
    xfer(104, `${next}T13:10:00Z`, EURC_C, POOL, SCAN, 30000),
    xfer(105, `${next}T13:20:00Z`, EURC_C, SCAN, ROUTER, 30000),
    xfer(105, `${next}T13:20:00Z`, WETH_C, ROUTER, SCAN, 12.5, 18, 'WETH'),
    xfer(106, `${next}T14:00:00Z`, EURC_C, SCAN, POOL, 30001.09),
  ];
  const a = (await api('POST', '/api/trades', borrow({ borrow_date: next, borrow_amount: '30000', borrow_currency: 'EURC', wallet_id: scanWallet.id, asset: 'eth', buy_date: next, buy_amount: '30000', buy_eth: '12.5', buy_gas_usd: '1' }))).data;
  const b = (await api('POST', '/api/trades', loop(scanWallet.id, day, next))).data;
  assert.equal((await find(a.id, 'buy')).data.hash, hashOf(105));
  const repay = (await find(b.id, 'repay')).data;
  assert.deepEqual([repay.hash, repay.others], [hashOf(106), 0]);
  // Nor can it be pasted as this one's repayment.
  const pasted = await api('PUT', `/api/trades/${b.id}/tx/sell`, { hash: hashOf(105) });
  assert.equal(pasted.status, 400);
  assert.match(pasted.data.error, new RegExp(`already the purchase of trade #${a.id}`));
  await api('DELETE', `/api/trades/${a.id}`);
  await api('DELETE', `/api/trades/${b.id}`);
});

await check('a swap from USDC to USDC.e is neither the loan nor the repayment', async () => {
  const day = '2026-08-28';
  const [USDC, USDCE] = ['0xaf88d065e77c8cc2239327c5edb3a432268e5831', '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8'];
  const arb = (await api('POST', '/api/wallets', { name: 'Arb two', address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', network: 'arbitrum' })).data;
  const w = arb.address.toLowerCase();
  mock.es.rows = [
    xfer(111, `${day}T08:00:00Z`, USDCE, POOL, w, 20000, 6, 'USDC.e'),
    // The loan converted to native USDC two minutes on: not the loan.
    xfer(112, `${day}T08:02:00Z`, USDCE, w, ROUTER, 20000, 6, 'USDC.e'),
    xfer(112, `${day}T08:02:00Z`, USDC, ROUTER, w, 20000, 6, 'USDC'),
    xfer(113, `${day}T13:00:00Z`, USDC, ROUTER, w, 20500, 6, 'USDC'),
    // Native USDC swapped back to USDC.e to repay in: not the repayment.
    xfer(114, `${day}T13:30:00Z`, USDC, w, ROUTER, 20001.5, 6, 'USDC'),
    xfer(114, `${day}T13:30:00Z`, USDCE, ROUTER, w, 20001.5, 6, 'USDC.e'),
    xfer(115, `${day}T14:00:00Z`, USDCE, w, POOL, 20001.5, 6, 'USDC.e'),
  ];
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: day, borrow_amount: '20000', wallet_id: arb.id }))).data;
  const loan = (await find(t.id, 'borrow')).data;
  assert.deepEqual([loan.hash, loan.others], [hashOf(111), 0]);
  // The repayment, on a trade recorded through to it.
  const u = (await api('POST', '/api/trades', borrow({
    borrow_date: day, borrow_amount: '20000', wallet_id: arb.id,
    asset: 'eth', buy_date: day, buy_amount: '20000', buy_eth: '6', buy_gas_usd: '1',
    sell_date: day, sell_amount: '20500', sell_eth: '6', sell_gas_usd: '1',
    repay_date: day, repay_amount: '20001.5',
  }))).data;
  await api('DELETE', `/api/trades/${t.id}/tx/borrow`);
  const repay = (await find(u.id, 'repay')).data;
  assert.equal(repay.hash, hashOf(115));
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/trades/${u.id}`);
  await api('DELETE', `/api/wallets/${arb.id}`);
});

await check("a pasted hash goes when the trade's wallet moves to another chain, and needs a wallet", async () => {
  const day = '2026-08-30';
  const arb = (await api('POST', '/api/wallets', { name: 'Arb three', address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', network: 'arbitrum' })).data;
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: day, wallet_id: scanWallet.id }))).data;
  assert.equal((await api('PUT', `/api/trades/${t.id}/tx/borrow`, { hash: hashOf(120) })).status, 200);
  // Another Ethereum wallet: same chain, the pasted hash stays.
  const eth2 = (await api('POST', '/api/wallets', { name: 'Eth two', address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed' })).data;
  await api('PATCH', `/api/trades/${t.id}`, { wallet_id: eth2.id });
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id]?.borrow?.hash, hashOf(120));
  // Arbitrum: an Ethereum transaction is no page on Arbiscan.
  await api('PATCH', `/api/trades/${t.id}`, { wallet_id: arb.id });
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id], undefined);
  // No wallet: no chain to paste on.
  await api('PATCH', `/api/trades/${t.id}`, { wallet_id: null });
  const none = await api('PUT', `/api/trades/${t.id}/tx/borrow`, { hash: hashOf(121) });
  assert.deepEqual([none.status, none.data.field], [400, 'wallet_id']);
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/wallets/${arb.id}`);
  await api('DELETE', `/api/wallets/${eth2.id}`);
});

await check("a Base node's day is read to its last block, in a bounded number of calls", async () => {
  // 2 s blocks for 5 million (into 2025), then 0.2 s ones sharing their
  // seconds, as Base's did.
  mock.rpc.sw = 5_000_000;
  mock.rpc.max = 50_000;
  mock.rpc.byMethod = {};
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const w = '0x525ee071454cf9b6d750720bce8d8697ef82f02f';
  const pad = (a) => `0x${'0'.repeat(24)}${a.slice(2)}`;
  // The five blocks of the day's last second: the transfer is in the last.
  const sec = Date.parse('2026-06-02T23:59:59Z') / 1000;
  const last = mock.rpc.sw + (sec - (RPC_T0 + 2 * mock.rpc.sw)) * 5 + 4;
  mock.rpc.logs = [{
    address: USDC, blockNumber: `0x${last.toString(16)}`, transactionHash: hashOf(130), logIndex: '0x0',
    topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', pad(POOL), pad(w)],
    data: `0x${(15000n * 10n ** 6n).toString(16)}`,
  }];
  const code = `const n = await import('./chainnode.js');
    const day = Date.parse('2026-06-02T00:00:00Z');
    const rows = await n.nodeTransfersBetween('base', '${w}', day, day + 86400000 - 1000, ['${USDC}'], { '${USDC}': 6 });
    const next = await n.nodeTransfersBetween('base', '${w}', day + 86400000, day + 2 * 86400000 - 1000, ['${USDC}'], { '${USDC}': 6 });
    console.log(JSON.stringify({ day: rows.map((r) => r.hash), next: next.map((r) => r.hash) }));`;
  const r = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd: root,
      env: { ...process.env, ...isolated, BASE_RPC_URL: `${MOCK}/rpc` },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (status) => (status === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : reject(new Error(err))));
  });
  assert.deepEqual(r, { day: [hashOf(130)], next: [] });
  // Two days' four boundaries; interpolation alone took 118 calls for two.
  assert.ok(mock.rpc.byMethod.eth_getBlockByNumber <= 60, `${mock.rpc.byMethod.eth_getBlockByNumber} block reads`);
  mock.rpc.sw = Infinity;
  mock.rpc.max = 10000;
});

await check('the hash audit names what cannot be the stage, and --apply forgets only searched ones', async () => {
  const [day, next] = ['2026-09-02', '2026-09-03'];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next))).data;
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const pad = (a) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
  const leg = (contract, from, to, amount, dec = 6) => ({
    address: contract, topics: [T, pad(from), pad(to)], data: `0x${BigInt(Math.round(amount * 10 ** dec)).toString(16)}`,
  });
  const receipt = (iso, logs, status = '0x1') => ({ status, blockNumber: `0x${Math.floor(Date.parse(iso) / 12000).toString(16)}`, logs });
  mock.es.receipts = {
    // A swap within the coin, stored as the loan by an old search.
    [hashOf(141)]: receipt(`${day}T10:00:00Z`, [leg(EURC_C, SCAN, ROUTER, 30000), leg(EURC_C, ROUTER, SCAN, 30000)]),
    // The purchase, pasted: right.
    [hashOf(142)]: receipt(`${day}T10:05:00Z`, [leg(EURC_C, SCAN, ROUTER, 30000), leg(WETH_C, ROUTER, SCAN, 12.6491, 18)]),
    // The repayment, a week off its day.
    [hashOf(144)]: receipt('2026-09-10T10:00:00Z', [leg(EURC_C, SCAN, POOL, 30001.09)]),
  };
  const db = new Database(path.join(tmp, 'api.db'));
  const put = db.prepare('INSERT INTO stage_tx (trade_id, stage, hash, source, found_at) VALUES (?, ?, ?, ?, ?)');
  put.run(t.id, 'borrow', hashOf(141), 'search', new Date().toISOString());
  put.run(t.id, 'buy', hashOf(142), 'manual', new Date().toISOString());
  // The sale's hash is on no chain at all.
  put.run(t.id, 'sell', hashOf(143), 'search', new Date().toISOString());
  put.run(t.id, 'repay', hashOf(144), 'manual', new Date().toISOString());
  db.close();
  const audit = (...args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['scripts/audit-hashes.mjs', ...args], {
        cwd: root,
        env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: path.join(tmp, 'api.db'), ETHERSCAN_API_KEY: ES_KEY },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (c) => (out += c));
      child.stderr.on('data', (c) => (err += c));
      child.on('close', (status) => (status === 0 ? resolve(out) : reject(new Error(err || out))));
    });
  const out = await audit();
  const line = (stage) => out.split('\n').findIndex((l) => l.includes(`#${t.id} ${stage}`));
  const at = (stage) => out.split('\n').slice(line(stage), line(stage) + 3).join('\n');
  assert.match(at('Borrowed'), /^WRONG .*\n.*a swap within EURC, not a loan/);
  assert.match(at('Bought'), /^OK /);
  assert.match(at('Sold'), /^WRONG .*\n.*no such transaction on Ethereum/);
  assert.match(at('Repaid'), /^WRONG .*\n.*dated 10 Sep 2026; the repayment says 3 Sep 2026/);
  assert.match(out, /2 wrong hashes were found by a search: run again with --apply/);
  // A dry run writes nothing.
  assert.deepEqual(Object.keys((await api('GET', '/api/stage-txs')).data[t.id]).sort(), ['borrow', 'buy', 'repay', 'sell']);
  assert.ok(!out.includes(ES_KEY));
  const applied = await audit('--apply');
  assert.match(applied, /Forgot 2 wrong searched hashes\. Pasted ones are only reported\./);
  assert.deepEqual(Object.keys((await api('GET', '/api/stage-txs')).data[t.id]).sort(), ['buy', 'repay']);
  mock.es.receipts = {};
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a loan is found on its own days, not its purchase\'s', async () => {
  // The window reaches out to the purchase five days on, to settle ties; a
  // loan-sized transfer there is not the loan typed on the 4th.
  mock.es.rows = [xfer(151, '2026-09-08T10:00:00Z', EURC_C, POOL, SCAN, 30000)];
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, '2026-09-04', '2026-09-09', {
    buy_date: '2026-09-09', sell_date: '2026-09-10', repay_date: '2026-09-10',
  }))).data;
  const r = (await find(t.id, 'borrow')).data;
  assert.equal(r.found, false, r.hash);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('a stage undone takes its hash, pasted or found', async () => {
  const t = (await api('POST', '/api/trades', borrow({ borrow_date: '2026-09-12', wallet_id: scanWallet.id, ...buy, buy_date: '2026-09-12' }))).data;
  assert.equal((await api('PUT', `/api/trades/${t.id}/tx/buy`, { hash: hashOf(160) })).status, 200);
  const undone = await api('PATCH', `/api/trades/${t.id}`, { buy_date: '', buy_amount: '', buy_eth: '', buy_gas_usd: '' });
  assert.equal(undone.status, 200, JSON.stringify(undone.data));
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id], undefined);
  await api('DELETE', `/api/trades/${t.id}`);
});

await check('the audit keeps a shared hash on the trade it fits, and cannot check a coin a chain lacks', async () => {
  const [day, next] = ['2026-09-15', '2026-09-16'];
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const pad = (a) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
  const leg = (contract, from, to, amount, dec = 6) => ({
    address: contract, topics: [T, pad(from), pad(to)], data: `0x${BigInt(Math.round(amount * 10 ** dec)).toString(16)}`,
  });
  const receipt = (iso, logs) => ({ status: '0x1', blockNumber: `0x${Math.floor(Date.parse(iso) / 12000).toString(16)}`, logs });
  // A's purchase, stored by an old search as B's repayment too.
  mock.es.receipts = {
    [hashOf(171)]: receipt(`${day}T10:05:00Z`, [leg(EURC_C, SCAN, ROUTER, 30000), leg(WETH_C, ROUTER, SCAN, 12.6491, 18)]),
    [hashOf(172)]: receipt(`${day}T11:00:00Z`, [leg(EURC_C, POOL, SCAN, 1000)]),
  };
  const a = (await api('POST', '/api/trades', loop(scanWallet.id, day, next))).data;
  const b = (await api('POST', '/api/trades', loop(scanWallet.id, day, day, { sell_date: day, repay_date: day }))).data;
  const arb = (await api('POST', '/api/wallets', { name: 'Arb audit', address: '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', network: 'arbitrum' })).data;
  const c = (await api('POST', '/api/trades', borrow({ borrow_date: day, borrow_amount: '1000', borrow_currency: 'EURC', wallet_id: arb.id }))).data;
  const db = new Database(path.join(tmp, 'api.db'));
  const put = db.prepare("INSERT INTO stage_tx (trade_id, stage, hash, source, found_at) VALUES (?, ?, ?, 'search', ?)");
  put.run(a.id, 'buy', hashOf(171), new Date().toISOString());
  put.run(b.id, 'repay', hashOf(171), new Date().toISOString());
  db.close();
  // EURC has no contract on Arbitrum here: not searchable - tagged so, the scan
  // counts it as not searched - and pasted, it can only be reported unchecked.
  const unsearchable = (await find(c.id, 'borrow')).data;
  assert.deepEqual([unsearchable.found, unsearchable.kind], [false, 'unsupported']);
  assert.equal((await api('PUT', `/api/trades/${c.id}/tx/borrow`, { hash: hashOf(172) })).status, 200);
  const run = (...args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['scripts/audit-hashes.mjs', ...args], {
        cwd: root,
        env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: path.join(tmp, 'api.db'), ETHERSCAN_API_KEY: ES_KEY },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.on('close', (status) => (status === 0 ? resolve(out) : reject(new Error(out))));
    });
  const out = await run();
  const lines = out.split('\n');
  const block = (id, stage) => {
    const i = lines.findIndex((l) => l.includes(`#${id} ${stage}`));
    return lines.slice(i, i + 3).join('\n');
  };
  assert.match(block(a.id, 'Bought'), /^OK .*\n.*also stored as the repaid stage of trade #\d+, which it does not fit as well/);
  assert.match(block(b.id, 'Repaid'), /^WRONG .*(\n.*)*also stored as the bought stage of trade #\d+, which it fits better/);
  assert.match(block(c.id, 'Borrowed'), /^\? .*\n.*EURC has no known contract on Arbitrum, so it cannot be checked/);
  const applied = await run('--apply');
  assert.match(applied, /Forgot 1 wrong searched hash\./);
  const kept = (await api('GET', '/api/stage-txs')).data;
  assert.equal(kept[a.id]?.buy?.hash, hashOf(171));
  assert.equal(kept[b.id], undefined);
  mock.es.receipts = {};
  for (const t of [a, b, c]) await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/wallets/${arb.id}`);

  // Within one trade too, and a repayment that is a recorded purchase is
  // wrong, not to check: the search rules both out, and the audit said CHECK
  // ("it also moves the asset"), so --apply kept them. D's purchase, found
  // again as D's repayment by an old search; E's repayment is F's purchase,
  // made in native ETH and never stored, which E's hold kept unfindable.
  const [d3, n3] = ['2026-06-14', '2026-06-15'];
  mock.es.receipts = {
    [hashOf(406)]: receipt(`${d3}T10:05:00Z`, [leg(EURC_C, SCAN, ROUTER, 30000), leg(WETH_C, ROUTER, SCAN, 12.6491, 18)]),
    [hashOf(407)]: receipt(`${n3}T09:00:00Z`, [leg(EURC_C, SCAN, ROUTER, 29500)]),
    [hashOf(408)]: receipt(`${d3}T11:00:00Z`, [leg(EURC_C, SCAN, ROUTER, 30000)]),
  };
  const d = (await api('POST', '/api/trades', loop(scanWallet.id, d3, n3, { repay_amount: '30000.5' }))).data;
  const e = (await api('POST', '/api/trades', loop(scanWallet.id, d3, n3, {
    borrow_amount: '29500', buy_amount: '29400', buy_eth: '12.35', repay_amount: '29500.25',
  }))).data;
  const f = (await api('POST', '/api/trades', borrow({
    borrow_date: n3, borrow_amount: '29500', borrow_currency: 'EURC', wallet_id: scanWallet.id,
    asset: 'eth', buy_date: n3, buy_amount: '29500', buy_eth: '12.4', buy_gas_usd: '1',
  }))).data;
  const db2 = new Database(path.join(tmp, 'api.db'));
  const put2 = db2.prepare('INSERT INTO stage_tx (trade_id, stage, hash, source, found_at) VALUES (?, ?, ?, ?, ?)');
  put2.run(d.id, 'buy', hashOf(406), 'search', new Date().toISOString());
  put2.run(d.id, 'repay', hashOf(406), 'search', new Date().toISOString());
  put2.run(e.id, 'repay', hashOf(407), 'search', new Date().toISOString());
  // Two stages a reader pasted as one transaction stand.
  put2.run(f.id, 'borrow', hashOf(408), 'manual', new Date().toISOString());
  put2.run(f.id, 'buy', hashOf(408), 'manual', new Date().toISOString());
  db2.close();
  const out2 = await run();
  const lines2 = out2.split('\n');
  const block2 = (id, stage) => {
    const i = lines2.findIndex((l) => l.includes(`#${id} ${stage}`));
    return lines2.slice(i, i + 3).join('\n');
  };
  assert.match(block2(d.id, 'Bought'), /^OK .*\n.*also stored as the repaid stage of this trade, which it does not fit as well/);
  assert.match(block2(d.id, 'Repaid'), /^WRONG .*\n.*it is the purchase recorded on this trade, not a repayment/);
  assert.match(block2(e.id, 'Repaid'), new RegExp(`^WRONG .*\\n.*it is the purchase recorded on trade #${f.id}, not a repayment`));
  assert.doesNotMatch(block2(f.id, 'Bought'), /also stored as/);
  assert.match(await run('--apply'), /Forgot 2 wrong searched hashes\./);
  const kept2 = (await api('GET', '/api/stage-txs')).data;
  assert.deepEqual(Object.keys(kept2[d.id]), ['buy']);
  assert.equal(kept2[e.id], undefined);
  assert.deepEqual(Object.keys(kept2[f.id]).sort(), ['borrow', 'buy']);
  mock.es.receipts = {};
  for (const t of [d, e, f]) await api('DELETE', `/api/trades/${t.id}`);
});

await check('a stage is checked against its transaction: a match, a typo with the chain\'s figure, a hash it does not know', async () => {
  const [day, next] = ['2026-05-20', '2026-05-21'];
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const pad = (a) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
  const leg = (contract, from, to, amount, dec = 6) => ({
    address: contract, topics: [T, pad(from), pad(to)], data: `0x${BigInt(Math.round(amount * 10 ** dec)).toString(16)}`,
  });
  const receipt = (iso, logs, status = '0x1', gas = {}) => ({ status, blockNumber: `0x${Math.floor(Date.parse(iso) / 12000).toString(16)}`, logs, ...gas });
  // Gas: 200,000 at 10 gwei is 0.002 ETH, sent by the wallet; with a rollup's
  // L1 fee of 0.0005 ETH on top, 0.0025.
  const paid = { from: SCAN, gasUsed: '0x30d40', effectiveGasPrice: '0x2540be400' };
  mock.es.receipts = {
    // The loan as typed, to the cent of a transfer with more places.
    [hashOf(501)]: receipt(`${day}T21:51:35Z`, [leg(EURC_C, POOL, SCAN, 30000.004107)], '0x1', paid),
    // The purchase: 30,012.40 spent and 12.659052 WETH in, typed as 30,021.40
    // and 12.6491 - within the search's 0.05% and 0.5%, so it was found.
    [hashOf(502)]: receipt(`${day}T21:52:59Z`, [leg(EURC_C, SCAN, ROUTER, 30012.4), leg(WETH_C, ROUTER, SCAN, 12.659052369569256, 18)], '0x1',
      { ...paid, l1Fee: '0x1c6bf52634000' }),
    // The repayment, a transfer of 30,001.095: typed 30,001.09, a wallet's
    // truncation, it matches. Sent by a relayer, so its gas was not the wallet's.
    [hashOf(504)]: receipt(`${next}T13:10:59Z`, [leg(EURC_C, SCAN, POOL, 30001.095)], '0x1', { ...paid, from: ROUTER }),
  };
  const t = (await api('POST', '/api/trades', loop(scanWallet.id, day, next, { buy_amount: '30021.4' }))).data;
  const db = new Database(path.join(tmp, 'api.db'));
  const put = db.prepare("INSERT INTO stage_tx (trade_id, stage, hash, source, found_at) VALUES (?, ?, ?, 'search', ?)");
  for (const [stage, n] of [['borrow', 501], ['buy', 502], ['sell', 503], ['repay', 504]]) put.run(t.id, stage, hashOf(n), new Date().toISOString());
  // Rates, so a difference can be valued in dollars (the rate service is offline here).
  db.prepare('UPDATE trades SET borrow_fx = 1.1, buy_fx = 1.1 WHERE id = ?').run(t.id);
  // And ETH's close that day, for the gas: prices are offline here, and a
  // close once fetched is read from the ledger.
  db.prepare("INSERT OR REPLACE INTO market_close (market, day, price, fetched_at) VALUES ('ETH', ?, 3330.5, ?)").run(day, new Date().toISOString());
  db.close();
  const ask = (stage) => api('GET', `/api/trades/${t.id}/tx/${stage}/check`);
  const fig = (r, field) => r.data.figures.find((f) => f.field === field);

  const loan = await ask('borrow');
  assert.equal(loan.status, 200, JSON.stringify(loan.data));
  assert.equal(loan.data.checked, true);
  assert.equal(loan.data.verdict, 'ok');
  assert.deepEqual(loan.data.issues, []);
  assert.deepEqual(fig(loan, 'borrow_amount'), { field: 'borrow_amount', chain: 30000, typed: 30000, unit: 'EURC', dp: 2, differs: false, worthUsd: null, small: false });
  assert.equal(loan.data.at, new Date(Math.floor(Date.parse(`${day}T21:51:35Z`) / 12000) * 12000).toISOString());
  // The gas the wallet paid, at ETH's close that day ($3,330.50): 0.002 ETH is $6.66.
  assert.deepEqual(loan.data.gas, { eth: 0.002, usd: 6.66 });

  const calls = mock.es.calls;
  const purchase = await ask('buy');
  assert.deepEqual(purchase.data.figures.map((f) => [f.field, f.chain, f.typed, f.differs]), [
    ['buy_amount', 30012.4, 30021.4, true],
    ['buy_eth', 12.6591, 12.6491, true],
  ]);
  // Nine euros and a hundredth of an ETH are worth more than a dollar: counted.
  for (const f of purchase.data.figures) assert.ok(f.worthUsd > 1 && f.small === false, JSON.stringify(f));
  // Read once: asked again, the chain is not.
  const read = mock.es.calls;
  assert.equal(read - calls, 2, 'a receipt and its block');
  await ask('buy');
  assert.equal(mock.es.calls, read, 'a transaction already read is not asked for again');

  // The L1 fee counts: 0.0025 ETH is $8.33 (8.32625 to the cent).
  assert.deepEqual(purchase.data.gas, { eth: 0.0025, usd: 8.33 });
  const repaid = await ask('repay');
  assert.equal(fig(repaid, 'repay_amount').differs, false);
  // A relayer's gas is no figure of the wallet's.
  assert.equal(repaid.data.gas, null);

  // Etherscan knows no such sale: said, never a match.
  const sale = await ask('sell');
  assert.deepEqual([sale.data.checked, sale.data.verdict, sale.data.issues], [true, 'wrong', [{ level: 'wrong', note: 'no such transaction on Ethereum' }]]);

  // Use: the chain's amount saved keeps the hash it came from, and the check
  // answers against the trade as it is now. The loan was settled against the
  // purchase's figures, so its searched hash goes, as any edit to them takes it.
  const used = await api('PATCH', `/api/trades/${t.id}`, { buy_amount: '30012.4', base: { buy_amount: 30021.4 } });
  assert.equal(used.status, 200, JSON.stringify(used.data));
  let held = (await api('GET', '/api/stage-txs')).data[t.id];
  assert.equal(held.buy?.hash, hashOf(502), 'the purchase keeps its hash');
  assert.equal(held.borrow, undefined, 'the loan found by way of it goes');
  assert.equal(fig(await ask('buy'), 'buy_amount').differs, false);
  // A figure that is not the chain's still takes it.
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { buy_eth: '12.7' })).status, 200);
  held = (await api('GET', '/api/stage-txs')).data[t.id];
  assert.equal(held.buy, undefined, 'a figure other than the chain\'s drops the hash');

  // Etherscan not answering: not checked, with its kind, and asked again next time.
  await api('PUT', `/api/trades/${t.id}/tx/borrow`, { hash: hashOf(505) });
  mock.es.error = 'Something went wrong upstream';
  const down = await ask('borrow');
  mock.es.error = null;
  assert.deepEqual([down.data.checked, down.data.kind, down.data.figures], [false, 'busy', undefined]);
  assert.match(down.data.reason, /Etherscan answered: Something went wrong upstream/);
  assert.ok(!JSON.stringify(down.data).includes(ES_KEY));
  mock.es.receipts[hashOf(505)] = receipt(`${day}T21:51:35Z`, [leg(EURC_C, POOL, SCAN, 3000)]);
  const after = await ask('borrow');
  assert.deepEqual([after.data.checked, fig(after, 'borrow_amount').chain, fig(after, 'borrow_amount').differs], [true, 3000, true]);
  // An amount more than 1% off is still a figure to put right, not only a note.
  assert.deepEqual(after.data.issues, []);
  const rate = () => {
    const d = new Database(path.join(tmp, 'api.db'));
    const v = d.prepare('SELECT borrow_fx FROM trades WHERE id = ?').get(t.id).borrow_fx;
    d.close();
    return v;
  };
  const fx = rate();
  assert.ok(fx > 0, 'the euro loan has its rate');
  assert.deepEqual([fig(after, 'borrow_amount').worthUsd, fig(after, 'borrow_amount').small], [Math.round(27000 * fx * 100) / 100, false]);
  // Thirty cents of euro typed off is under a dollar: small, still offered, not counted.
  await api('PUT', `/api/trades/${t.id}/tx/borrow`, { hash: hashOf(506) });
  mock.es.receipts[hashOf(506)] = receipt(`${day}T21:51:35Z`, [leg(EURC_C, POOL, SCAN, 29999.7)]);
  const near = fig(await ask('borrow'), 'borrow_amount');
  assert.deepEqual([near.differs, near.worthUsd, near.small], [true, Math.round(0.3 * fx * 100) / 100, true]);
  // With no rate it cannot be valued, so it is not called small.
  const d = new Database(path.join(tmp, 'api.db'));
  d.prepare('UPDATE trades SET borrow_fx = NULL WHERE id = ?').run(t.id);
  d.close();
  const unvalued = fig(await ask('borrow'), 'borrow_amount');
  assert.deepEqual([unvalued.differs, unvalued.worthUsd, unvalued.small], [true, null, false]);
  // A stage with no hash has nothing to check.
  assert.equal((await ask('buy')).status, 404);
  mock.es.receipts = {};
  await api('DELETE', `/api/trades/${t.id}`);
});

await check("another account's reads of the same wallet are never served from mine: its search and check ask for themselves", async () => {
  // Two accounts can save one address. Kept for every account, a search or a
  // check of what the other had read answered in 2 ms with no call made,
  // where one never made took the calls: word that someone else holds that
  // wallet and checked that transaction. And their searched hash outlived an
  // edit to the chain's figure on the strength of a check only I had made.
  const [day] = ['2026-04-14'];
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const pad = (a) => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
  const leg = (contract, from, to, amount, dec = 6) => ({
    address: contract, topics: [T, pad(from), pad(to)], data: `0x${BigInt(Math.round(amount * 10 ** dec)).toString(16)}`,
  });
  const at = `${day}T10:00:00Z`;
  mock.es.rows = [xfer(601, at, EURC_C, POOL, SCAN, 30010)];
  mock.es.receipts = {
    [hashOf(601)]: { status: '0x1', blockNumber: `0x${Math.floor(Date.parse(at) / 12000).toString(16)}`, logs: [leg(EURC_C, POOL, SCAN, 30010)] },
  };
  const theirs = { as: (await signUp('chain-reader@example.com', { name: 'Reader' })).cookie };
  const theirWallet = (await api('POST', '/api/wallets', { name: 'Same', address: SCAN }, theirs)).data;
  const loan = borrow({ borrow_date: day, borrow_currency: 'EURC' });
  const t = (await api('POST', '/api/trades', { ...loan, wallet_id: scanWallet.id })).data;
  const u = (await api('POST', '/api/trades', { ...loan, wallet_id: theirWallet.id }, theirs)).data;

  assert.equal((await find(t.id, 'borrow')).data.hash, hashOf(601));
  let before = mock.es.calls;
  const found = await api('POST', `/api/trades/${u.id}/tx/borrow/find`, {}, theirs);
  assert.equal(found.data.hash, hashOf(601), JSON.stringify(found.data));
  assert.ok(mock.es.calls > before, 'their search read the wallet itself, not my read of it');

  // I check the hash; they bring their loan to the chain's figure without
  // having checked it: unread by them, so the edit drops their hash, as any
  // edit does (and mine, read, keeps mine).
  assert.equal((await api('GET', `/api/trades/${t.id}/tx/borrow/check`)).data.checked, true);
  const edit = await api('PATCH', `/api/trades/${u.id}`, { borrow_amount: '30010', base: { borrow_amount: 30000 } }, theirs);
  assert.equal(edit.status, 200, JSON.stringify(edit.data));
  assert.equal((await api('GET', '/api/stage-txs', undefined, theirs)).data[u.id]?.borrow, undefined, 'not kept on my read');
  assert.equal((await api('PATCH', `/api/trades/${t.id}`, { borrow_amount: '30010', base: { borrow_amount: 30000 } })).status, 200);
  assert.equal((await api('GET', '/api/stage-txs')).data[t.id]?.borrow?.hash, hashOf(601), 'mine, read, is kept');

  // Their check of the same transaction asks Etherscan, as one nobody made does.
  assert.equal((await api('PUT', `/api/trades/${u.id}/tx/borrow`, { hash: hashOf(601) }, theirs)).status, 200);
  before = mock.es.calls;
  const checked = await api('GET', `/api/trades/${u.id}/tx/borrow/check`, undefined, theirs);
  assert.equal(checked.data.checked, true, JSON.stringify(checked.data));
  assert.ok(mock.es.calls > before, 'their check read the transaction itself');

  mock.es.rows = [];
  mock.es.receipts = {};
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/trades/${u.id}`, undefined, theirs);
  await api('DELETE', `/api/wallets/${theirWallet.id}`, undefined, theirs);
});

// Base58, for Solana signatures and mints in the checks below.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58(bytes) {
  let n = BigInt(`0x${Buffer.from(bytes).toString('hex') || '0'}`);
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = `1${out}`;
  }
  return out;
}
// A signature of 64 bytes, its capitals as a node writes them.
const solSig = (n) => b58(Buffer.alloc(64, n + 7).map((v, i) => (v * (i + 3)) % 251 || 1));
const SOL_USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const SOL_FAKE_USDC = b58(Buffer.alloc(32, 9));
/**
 * A transaction as `getTransaction` answers it (jsonParsed): `tokens` maps a
 * mint to [before, after] raw amounts held by `wallet` (and its places, 6
 * unless a third is given), `lamports` its SOL
 * before and after; the wallet signed and paid the 5,000-lamport fee.
 */
function solTx({ n, at, wallet = SOL_WALLET, tokens = {}, lamports = [5e9, 5e9 - 5000], err = null, version = 0 }) {
  const bal = (i) =>
    Object.entries(tokens).map(([mint, amounts]) => ({
      accountIndex: 1,
      mint,
      owner: wallet,
      uiTokenAmount: { amount: String(amounts[i]), decimals: amounts[2] ?? 6 },
    }));
  const sig = solSig(n);
  return {
    sig,
    wallet,
    blockTime: Math.floor(Date.parse(at) / 1000),
    err,
    tx: {
      blockTime: Math.floor(Date.parse(at) / 1000),
      version,
      meta: { err, fee: 5000, preBalances: [lamports[0]], postBalances: [lamports[1]], preTokenBalances: bal(0), postTokenBalances: bal(1) },
      transaction: {
        signatures: [sig],
        message: {
          accountKeys: [{ pubkey: wallet, signer: true, writable: true, source: 'transaction' }],
          // A v1 carries its budget in the message, no lookup tables.
          ...(version === 1 ? { transactionConfig: { computeUnitLimit: 200000, heapSize: null, loadedAccountsDataSizeLimit: null, priorityFee: 1000 } } : {}),
        },
      },
    },
  };
}
const usdc = (v) => Math.round(v * 1e6);
const lam = (v) => Math.round(v * 1e9);

await check('a Solana loop is found by its mints and its SOL, and each signature keeps its case', async () => {
  const [day, next] = ['2026-06-20', '2026-06-21'];
  const wallet = (await api('POST', '/api/wallets', { name: 'Phantom', address: SOL_WALLET, network: 'solana' })).data;
  // The loan; a look-alike "USDC" sent to the wallet (address poisoning); the
  // purchase - 20,000 USDC out, 133.33 SOL in - and another loop's purchase of
  // the same 20,000 that brought 130 SOL; the sale; a failed repayment, then
  // the one that went through.
  mock.sol_rpc.txs = [
    solTx({ n: 1, at: `${day}T10:00:00Z`, tokens: { [SOL_USDC]: [0, usdc(20000)] } }),
    solTx({ n: 2, at: `${day}T10:01:00Z`, tokens: { [SOL_FAKE_USDC]: [0, usdc(20000)] } }),
    solTx({ n: 3, at: `${day}T10:05:00Z`, tokens: { [SOL_USDC]: [usdc(20000), 0] }, lamports: [lam(1), lam(1 + 133.3333) - 5000] }),
    solTx({ n: 4, at: `${day}T10:10:00Z`, tokens: { [SOL_USDC]: [usdc(20000), 0] }, lamports: [lam(1), lam(131) - 5000] }),
    solTx({ n: 5, at: `${next}T09:00:00Z`, tokens: { [SOL_USDC]: [0, usdc(21000)] }, lamports: [lam(134.3333), lam(1) - 5000] }),
    solTx({ n: 6, at: `${next}T09:04:00Z`, tokens: { [SOL_USDC]: [usdc(21000), usdc(995)] }, err: { InstructionError: [0, 'Custom'] } }),
    solTx({ n: 7, at: `${next}T09:05:00Z`, tokens: { [SOL_USDC]: [usdc(21000), usdc(995)] } }),
  ];
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: day, borrow_amount: '20000', borrow_currency: 'USDC', borrow_apr: '6', platform: 'jupiter', side: 'long', wallet_id: wallet.id,
      buy_date: day, buy_amount: '20000', buy_eth: '133.3333', buy_gas_usd: '0.01', asset: 'sol',
      sell_date: next, sell_amount: '21000', sell_eth: '133.3333', sell_gas_usd: '0.01',
      repay_date: next, repay_amount: '20005',
    })
  ).data;
  assert.equal(t.asset, 'sol');
  const want = { borrow: solSig(1), buy: solSig(3), sell: solSig(5), repay: solSig(7) };
  for (const [stage, sig] of Object.entries(want)) {
    const r = await find(t.id, stage);
    assert.equal(r.data.found, true, `${stage}: ${r.data.reason}`);
    assert.equal(r.data.hash, sig, `${stage}, exactly as the node wrote it`);
    assert.notEqual(sig, sig.toLowerCase());
  }
  assert.ok(mock.sol_rpc.keys.has(SOL_KEY));
  // A signature pasted keeps its capitals; an Ethereum hash is no Solana one.
  const evm = await api('PUT', `/api/trades/${t.id}/tx/buy`, { hash: hashOf(3) });
  assert.deepEqual([evm.status, evm.data.field], [400, 'hash']);
  assert.match(evm.data.error, /Solana transaction signature/);
  const pasted = await api('PUT', `/api/trades/${t.id}/tx/buy`, { hash: ` ${solSig(4)} ` });
  assert.deepEqual([pasted.status, pasted.data.hash], [200, solSig(4)]);
  // And Solscan is where it is opened: the page builds the link from this.
  const { NETWORK_META } = await import('../lib/address.js');
  assert.equal(NETWORK_META.solana.txExplorer, 'https://solscan.io/tx/');
  await api('DELETE', `/api/trades/${t.id}`);
  assert.equal((await api('DELETE', `/api/wallets/${wallet.id}`)).status, 204);
});

await check("a Solana short's loan and repayment are found by its SOL, native lamports included", async () => {
  const [day, next] = ['2026-06-26', '2026-06-27'];
  const wallet = (await api('POST', '/api/wallets', { name: 'Phantom', address: SOL_WALLET, network: 'solana' })).data;
  // 10 SOL borrowed (lamports in), sold for 1,400 USDC, 10.0003 SOL rebought
  // for 1,300 USDC the next day, and repaid.
  mock.sol_rpc.txs = [
    solTx({ n: 31, at: `${day}T10:00:00Z`, lamports: [lam(1), lam(11) - 5000] }),
    solTx({ n: 32, at: `${day}T10:05:00Z`, tokens: { [SOL_USDC]: [0, usdc(1400)] }, lamports: [lam(11), lam(1) - 5000] }),
    solTx({ n: 33, at: `${next}T09:00:00Z`, tokens: { [SOL_USDC]: [usdc(1400), usdc(100)] }, lamports: [lam(1), lam(11.0003) - 5000] }),
    solTx({ n: 34, at: `${next}T09:05:00Z`, lamports: [lam(11.0003), lam(1) - 5000] }),
  ];
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: day, borrow_amount: '10', borrow_apr: '1', platform: 'kamino', side: 'short', asset: 'sol', wallet_id: wallet.id,
      borrow_currency: 'USDC', sell_date: day, sell_amount: '1400', sell_eth: '10',
      buy_date: next, buy_amount: '1300', buy_eth: '10.0003', repay_date: next, repay_amount: '10.0003',
    })
  ).data;
  const want = { borrow: solSig(31), sell: solSig(32), buy: solSig(33), repay: solSig(34) };
  for (const [stage, sig] of Object.entries(want)) {
    const r = await find(t.id, stage);
    assert.equal(r.data.found, true, `${stage}: ${r.data.reason}`);
    assert.equal(r.data.hash, sig, stage);
  }
  await api('DELETE', `/api/trades/${t.id}`);
  assert.equal((await api('DELETE', `/api/wallets/${wallet.id}`)).status, 204);
});

await check("wrapped SOL is SOL: a purchase through wSOL reads as the SOL it bought", async () => {
  const day = '2026-07-02';
  const WSOL = 'So11111111111111111111111111111111111111112';
  const wallet = (await api('POST', '/api/wallets', { name: 'Phantom', address: SOL_WALLET, network: 'solana' })).data;
  // Two purchases of 15,000 USDC the same morning. Jupiter closed the wSOL
  // account of the first, which held 5 wSOL already: 5 wSOL out, 105 SOL in,
  // for the 100 SOL bought. Read apart, it was 105 against 100 typed and lost
  // to the other loop's 103.
  mock.sol_rpc.txs = [
    solTx({ n: 61, at: `${day}T10:00:00Z`, tokens: { [SOL_USDC]: [usdc(15000), 0], [WSOL]: [lam(5), 0, 9] }, lamports: [lam(1), lam(106) - 5000] }),
    solTx({ n: 62, at: `${day}T10:30:00Z`, tokens: { [SOL_USDC]: [usdc(15000), 0] }, lamports: [lam(1), lam(104) - 5000] }),
  ];
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: day, borrow_amount: '15000', borrow_currency: 'USDC', borrow_apr: '6', platform: 'jupiter', side: 'long', wallet_id: wallet.id,
      buy_date: day, buy_amount: '15000', buy_eth: '100', asset: 'sol',
    })
  ).data;
  const r = await find(t.id, 'buy');
  assert.equal(r.data.found, true, r.data.reason);
  assert.equal(r.data.hash, solSig(61));
  // Wrapping alone moves no SOL in or out, and wSOL is never a row of its own.
  const { rowsOf } = await import('../solana.js');
  const wrap = solTx({ n: 63, at: `${day}T11:00:00Z`, tokens: { [WSOL]: [0, lam(20), 9] }, lamports: [lam(30), lam(10) - 5000] });
  assert.deepEqual(rowsOf(wrap.tx, wrap.sig, SOL_WALLET), []);
  const kept = solTx({ n: 64, at: `${day}T11:00:00Z`, tokens: { [WSOL]: [lam(1), lam(21), 9] } });
  assert.deepEqual(
    rowsOf(kept.tx, kept.sig, SOL_WALLET).map((x) => [x.contractAddress, x.to, x.value]),
    [['native:sol', SOL_WALLET, String(lam(20))]],
  );
  await api('DELETE', `/api/trades/${t.id}`);
  assert.equal((await api('DELETE', `/api/wallets/${wallet.id}`)).status, 204);
});

await check("cbBTC bought on Solana is a purchase, never taken for the repayment", async () => {
  const [day, next] = ['2026-07-06', '2026-07-07'];
  const CBBTC = 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij';
  const wallet = (await api('POST', '/api/wallets', { name: 'Phantom', address: SOL_WALLET, network: 'solana' })).data;
  // The loan, the purchase (10,000 USDC out, 0.1 cbBTC in) and the sale;
  // the repayment is not on chain yet. With no cbBTC mint known on Solana
  // the purchase was no swap to the repayment search, which stored it.
  mock.sol_rpc.txs = [
    solTx({ n: 71, at: `${day}T10:00:00Z`, tokens: { [SOL_USDC]: [0, usdc(10000)] } }),
    solTx({ n: 72, at: `${day}T10:05:00Z`, tokens: { [SOL_USDC]: [usdc(10000), 0], [CBBTC]: [0, 1e7, 8] } }),
    solTx({ n: 73, at: `${next}T09:00:00Z`, tokens: { [SOL_USDC]: [0, usdc(10500)], [CBBTC]: [1e7, 0, 8] } }),
  ];
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: day, borrow_amount: '10000', borrow_currency: 'USDC', borrow_apr: '6', platform: 'jupiter', side: 'long', wallet_id: wallet.id,
      buy_date: day, buy_amount: '10000', buy_eth: '0.1', asset: 'cbbtc',
      sell_date: next, sell_amount: '10500', sell_eth: '0.1', repay_date: next, repay_amount: '10003',
    })
  ).data;
  const repay = (await find(t.id, 'repay')).data;
  assert.equal(repay.found, false, repay.hash);
  for (const [stage, sig] of Object.entries({ borrow: solSig(71), buy: solSig(72), sell: solSig(73) })) {
    const r = await find(t.id, stage);
    assert.equal(r.data.found, true, `${stage}: ${r.data.reason}`);
    assert.equal(r.data.hash, sig, stage);
  }
  await api('DELETE', `/api/trades/${t.id}`);
  assert.equal((await api('DELETE', `/api/wallets/${wallet.id}`)).status, 204);
});

await check("the rent of a Kamino position opened with the loan is no SOL moved", async () => {
  const [day, next] = ['2026-07-09', '2026-07-10'];
  const wallet = (await api('POST', '/api/wallets', { name: 'Phantom', address: SOL_WALLET, network: 'solana' })).data;
  // Accounts the wallet opens in a transaction (createAccount, from the
  // wallet), each funded with `lamports` and holding `post` at the end.
  const opening = (sol, accounts) => {
    const inner = accounts.map((a) => {
      const key = b58(Buffer.alloc(32, a.n));
      sol.tx.transaction.message.accountKeys.push({ pubkey: key, signer: false, writable: true, source: 'transaction' });
      sol.tx.meta.preBalances.push(0);
      sol.tx.meta.postBalances.push(a.post ?? a.lamports);
      return {
        program: 'system',
        programId: '11111111111111111111111111111111',
        parsed: { type: 'createAccount', info: { source: SOL_WALLET, newAccount: key, lamports: a.lamports, space: a.space, owner: 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD' } },
      };
    });
    sol.tx.meta.innerInstructions = [{ index: 0, instructions: inner }];
    return sol;
  };
  // A 1 SOL short whose loan opened its Kamino obligation (3,336 bytes) and
  // user record (1,024): 0.03212736 SOL of rent, so 0.968 SOL arrived, 3%
  // short of the loan and not found. Then the sale, the rebuy, the repayment.
  const rent = (128 + 3336) * 6960 + (128 + 1024) * 6960;
  mock.sol_rpc.txs = [
    opening(solTx({ n: 81, at: `${day}T10:00:00Z`, lamports: [lam(1), lam(2) - rent - 5000] }), [
      { n: 91, space: 3336, lamports: (128 + 3336) * 6960 },
      { n: 92, space: 1024, lamports: (128 + 1024) * 6960 },
    ]),
    solTx({ n: 82, at: `${day}T10:05:00Z`, tokens: { [SOL_USDC]: [0, usdc(140)] }, lamports: [lam(1.968), lam(0.968) - 5000] }),
    solTx({ n: 83, at: `${next}T09:00:00Z`, tokens: { [SOL_USDC]: [usdc(140), usdc(10)] }, lamports: [lam(0.968), lam(1.9681) - 5000] }),
    solTx({ n: 84, at: `${next}T09:05:00Z`, lamports: [lam(1.9681), lam(0.968) - 5000] }),
  ];
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: day, borrow_amount: '1', borrow_apr: '1', platform: 'kamino', side: 'short', asset: 'sol', wallet_id: wallet.id,
      borrow_currency: 'USDC', sell_date: day, sell_amount: '140', sell_eth: '1',
      buy_date: next, buy_amount: '130', buy_eth: '1.0001', repay_date: next, repay_amount: '1.0001',
    })
  ).data;
  for (const [stage, sig] of Object.entries({ borrow: solSig(81), sell: solSig(82), buy: solSig(83), repay: solSig(84) })) {
    const r = await find(t.id, stage);
    assert.equal(r.data.found, true, `${stage}: ${r.data.reason}`);
    assert.equal(r.data.hash, sig, stage);
  }
  const { rowsOf } = await import('../solana.js');
  const sol = (x) => rowsOf(x.tx, x.sig, SOL_WALLET).filter((r) => r.contractAddress === 'native:sol').map((r) => [r.to === SOL_WALLET ? 'in' : 'out', r.value]);
  // An account opened and closed in the same transaction gave its rent back.
  const temp = opening(solTx({ n: 85, at: `${day}T11:00:00Z`, lamports: [lam(10), lam(5) - 5000] }), [{ n: 93, space: 165, lamports: 2039280, post: 0 }]);
  assert.deepEqual(sol(temp), [['out', String(lam(5))]]);
  // An account funded beyond its rent (a stake account) holds SOL the wallet
  // really moved: only the rent its 200 bytes need is put back.
  const stake = opening(solTx({ n: 86, at: `${day}T11:00:00Z`, lamports: [lam(10), lam(5) - 5000] }), [{ n: 94, space: 200, lamports: lam(5) }]);
  assert.deepEqual(sol(stake), [['out', String(lam(5) - 328 * 6960)]]);
  await api('DELETE', `/api/trades/${t.id}`);
  assert.equal((await api('DELETE', `/api/wallets/${wallet.id}`)).status, 204);
});

await check('a Solana transaction of version 1 is read and matched like any other', async () => {
  const [day, next] = ['2026-09-20', '2026-09-21'];
  const wallet = (await api('POST', '/api/wallets', { name: 'Phantom', address: SOL_WALLET, network: 'solana' })).data;
  // The purchase and the sale went out as v1 transactions, as wallets have
  // sent them since 15 Sep 2026; asked for with version 0 the node refused
  // them, and every search of those days failed.
  mock.sol_rpc.txs = [
    solTx({ n: 41, at: `${day}T10:00:00Z`, tokens: { [SOL_USDC]: [0, usdc(5000)] } }),
    solTx({ n: 42, at: `${day}T10:05:00Z`, tokens: { [SOL_USDC]: [usdc(5000), 0] }, lamports: [lam(1), lam(41) - 5000], version: 1 }),
    solTx({ n: 43, at: `${next}T09:00:00Z`, tokens: { [SOL_USDC]: [0, usdc(5200)] }, lamports: [lam(41), lam(1) - 5000], version: 1 }),
    solTx({ n: 44, at: `${next}T09:05:00Z`, tokens: { [SOL_USDC]: [usdc(5200), usdc(195)] } }),
  ];
  mock.sol_rpc.maxVersions.clear();
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: day, borrow_amount: '5000', borrow_currency: 'USDC', borrow_apr: '6', platform: 'kamino', side: 'long', wallet_id: wallet.id,
      buy_date: day, buy_amount: '5000', buy_eth: '40', asset: 'sol',
      sell_date: next, sell_amount: '5200', sell_eth: '40', repay_date: next, repay_amount: '5005',
    })
  ).data;
  const want = { borrow: solSig(41), buy: solSig(42), sell: solSig(43), repay: solSig(44) };
  for (const [stage, sig] of Object.entries(want)) {
    const r = await find(t.id, stage);
    assert.equal(r.data.found, true, `${stage}: ${r.data.reason}`);
    assert.equal(r.data.hash, sig, stage);
  }
  // Asked as the integer 1: the string "1" is refused on every call.
  assert.deepEqual([...mock.sol_rpc.maxVersions], [1]);
  await api('DELETE', `/api/trades/${t.id}`);
  assert.equal((await api('DELETE', `/api/wallets/${wallet.id}`)).status, 204);
});

await check('a Solana transaction too new to read is skipped and said, and the rest still match', async () => {
  const [day, next] = ['2026-09-24', '2026-09-25'];
  const wallet = (await api('POST', '/api/wallets', { name: 'Phantom', address: SOL_WALLET, network: 'solana' })).data;
  // The purchase is of a version past what is read. It used to fail the
  // whole search of those days - every stage "busy", and Get onchain data
  // closed Solana for the scan - though only that one could not be read.
  mock.sol_rpc.txs = [
    solTx({ n: 51, at: `${day}T10:00:00Z`, tokens: { [SOL_USDC]: [0, usdc(5000)] } }),
    solTx({ n: 52, at: `${day}T10:05:00Z`, tokens: { [SOL_USDC]: [usdc(5000), 0] }, lamports: [lam(1), lam(41) - 5000], version: 2 }),
    solTx({ n: 53, at: `${next}T09:00:00Z`, tokens: { [SOL_USDC]: [0, usdc(5200)] }, lamports: [lam(41), lam(1) - 5000], version: 1 }),
    solTx({ n: 54, at: `${next}T09:05:00Z`, tokens: { [SOL_USDC]: [usdc(5200), usdc(195)] } }),
  ];
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: day, borrow_amount: '5000', borrow_currency: 'USDC', borrow_apr: '6', platform: 'jupiter', side: 'long', wallet_id: wallet.id,
      buy_date: day, buy_amount: '5000', buy_eth: '40', asset: 'sol',
      sell_date: next, sell_amount: '5200', sell_eth: '40', repay_date: next, repay_amount: '5005',
    })
  ).data;
  for (const [stage, sig] of Object.entries({ borrow: solSig(51), sell: solSig(53), repay: solSig(54) })) {
    const r = await find(t.id, stage);
    assert.equal(r.data.found, true, `${stage}: ${r.data.reason}`);
    assert.equal(r.data.hash, sig, stage);
  }
  // Not found, and no kind: a stage searched, not a node to wait out.
  const buy = (await find(t.id, 'buy')).data;
  assert.equal(buy.found, false);
  assert.equal(buy.kind, undefined, buy.reason);
  assert.match(buy.reason, /One transaction in those days could not be read \(Solana transaction version 2, newer than this app reads\); it may be this purchase\. Paste its hash instead\.$/);
  await api('DELETE', `/api/trades/${t.id}`);
  assert.equal((await api('DELETE', `/api/wallets/${wallet.id}`)).status, 204);
});

await check("Solana's node refusing the key, or a rate limit, is said in words, never with the key", async () => {
  const day = '2026-06-24';
  const wallet = (await api('POST', '/api/wallets', { name: 'Phantom', address: SOL_WALLET, network: 'solana' })).data;
  mock.sol_rpc.txs = [];
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: day, borrow_amount: '20000', borrow_currency: 'USDC', borrow_apr: '6', platform: 'kamino', side: 'long', wallet_id: wallet.id,
    })
  ).data;
  mock.sol_rpc.status = 401;
  const refused = (await find(t.id, 'borrow')).data;
  assert.deepEqual([refused.found, refused.kind], [false, 'setup']);
  assert.match(refused.reason, /refused the HELIUS_API_KEY/);
  mock.sol_rpc.status = 429;
  const limited = (await find(t.id, 'borrow')).data;
  assert.deepEqual([limited.found, limited.kind], [false, 'busy']);
  mock.sol_rpc.status = 0;
  mock.sol_rpc.error = `Something went wrong for api-key=${SOL_KEY}`;
  const said = (await find(t.id, 'borrow')).data;
  assert.equal(said.kind, 'busy');
  assert.ok(!JSON.stringify(said).includes(SOL_KEY), said.reason);
  mock.sol_rpc.error = null;
  // A wallet with more history since that day than is read: final, not busy,
  // which held Get onchain data 40 s and then stopped it.
  const now = Math.floor(Date.now() / 1000);
  mock.sol_rpc.txs = Array.from({ length: 20001 }, (_, i) => ({ sig: `s${i}`, wallet: SOL_WALLET, blockTime: now - i, tx: null }));
  const far = (await find(t.id, 'borrow')).data;
  assert.equal(far.found, false);
  assert.equal(far.kind, undefined, far.reason);
  assert.match(far.reason, /too far back to read/);
  mock.sol_rpc.txs = [];
  // DAI has no Solana mint here: not searched, rather than not found.
  await api('PATCH', `/api/trades/${t.id}`, { borrow_currency: 'DAI' });
  assert.equal((await find(t.id, 'borrow')).data.kind, 'unsupported');
  const nothing = (await find(t.id, 'borrow')).data;
  assert.match(nothing.reason, /DAI has no known contract on Solana/);
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/wallets/${wallet.id}`);
});

await check('the audit reads a Solana signature from its node and judges it as a search would', async () => {
  const [day, next] = ['2026-06-27', '2026-06-28'];
  const wallet = (await api('POST', '/api/wallets', { name: 'Phantom', address: SOL_WALLET, network: 'solana' })).data;
  mock.sol_rpc.txs = [
    solTx({ n: 11, at: `${day}T10:00:00Z`, tokens: { [SOL_USDC]: [0, usdc(15000)] } }),
    solTx({ n: 12, at: `${day}T10:05:00Z`, tokens: { [SOL_USDC]: [usdc(15000), 0] }, lamports: [lam(1), lam(101) - 5000] }),
  ];
  const t = (
    await api('POST', '/api/trades', {
      borrow_date: day, borrow_amount: '15000', borrow_currency: 'USDC', borrow_apr: '6', platform: 'jupiter', side: 'long', wallet_id: wallet.id,
      buy_date: day, buy_amount: '15000', buy_eth: '100', buy_gas_usd: '0.01', asset: 'sol',
    })
  ).data;
  // The purchase pasted as the loan: it moves USDC out, not in.
  assert.equal((await api('PUT', `/api/trades/${t.id}/tx/borrow`, { hash: solSig(12) })).status, 200);
  // A found signature the node knows nothing of: one keeping no history that
  // far back answers so for a real transaction, which WRONG had --apply forget.
  const db = new Database(path.join(tmp, 'api.db'));
  db.prepare("INSERT INTO stage_tx (trade_id, stage, hash, source, found_at) VALUES (?, 'buy', ?, 'search', ?)").run(t.id, solSig(13), new Date().toISOString());
  db.close();
  const out = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/audit-hashes.mjs'], {
      cwd: root,
      env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: path.join(tmp, 'api.db'), HELIUS_API_KEY: SOL_KEY },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let o = '';
    let e = '';
    child.stdout.on('data', (c) => (o += c));
    child.stderr.on('data', (c) => (e += c));
    child.on('close', (status) => (status === 0 ? resolve(o) : reject(new Error(e || o))));
  });
  const lines = out.split('\n');
  const i = lines.findIndex((l) => l.includes(`#${t.id} Borrowed`));
  assert.ok(i >= 0, out);
  assert.match(lines.slice(i, i + 3).join('\n'), /^WRONG .*\n.*it moves no USDC into Phantom on Solana/);
  const j = lines.findIndex((l) => l.includes(`#${t.id} Bought`));
  assert.match(lines.slice(j, j + 2).join('\n'), /^CHECK .*\n.*the Solana node knows no such transaction/);
  await api('DELETE', `/api/trades/${t.id}`);
  await api('DELETE', `/api/wallets/${wallet.id}`);
});

await check('with no ETHERSCAN_API_KEY a search says so and asks nothing', async () => {
  const before = mock.es.calls;
  // In a child of its own: `isolated` blanks the key, as an install without
  // one in config.env has none.
  const code = `const e = await import('./etherscan.js');
    const t = { borrow_currency: 'EURC', asset: 'eth', buy_date: '2026-09-02', buy_amount: 100, buy_eth: 0.04 };
    console.log(JSON.stringify(await e.findStageTx(t, 'buy', { name: 'X', address: '${SCAN}' })));`;
  const r = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd: root,
      env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: path.join(tmp, 'etherscan.db') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (status) => (status === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : reject(new Error(err))));
  });
  assert.equal(r.found, false);
  assert.match(r.reason, /No ETHERSCAN_API_KEY in none\.env/);
  assert.equal(r.kind, 'setup');
  assert.equal(mock.es.calls, before);
});

server.kill('SIGTERM');
await new Promise((r) => server.once('exit', r));
if (process.exitCode && serverErr) warn(`server stderr:\n${serverErr}`);

/* ---------------------------------------------------------- the alert sweep */

// In this process, so each sweep can be driven by hand. Set before the first
// import of db.js, which opens the file it names.
// TELEGRAM_CHAT_ID is set, as an install from before 4.0.0 still has it, and
// nothing may go there: an alert goes to its trade's owner's linked chat.
Object.assign(process.env, isolated, {
  ETHROUNDTRIP_DB: path.join(tmp, 'alerts.db'),
  TELEGRAM_BOT_TOKEN: '1:test',
  TELEGRAM_CHAT_ID: '-1',
  ETHROUNDTRIP_ALERT_POLL_MS: '1000',
});
delete process.env.ETHROUNDTRIP_ETH_OFFLINE;
delete process.env.ETHROUNDTRIP_ETH_PRICE;
console.log = () => {};
console.error = () => {};
console.warn = () => {};

const { db, prepare, closeDb } = await import('../db.js');
const { saveAlert, runAlertSweep, getAlertById } = await import('../alerts.js');

// Since 4.0.0 a trade has an owner (db.js's triggers refuse one without), and
// its alerts go to the owner's alerts chat (tglinks.js). Every trade written
// here is OWNER's, whose linked chat is ALERT_CHAT.
const ALERT_CHAT = '-1001';
const addUser = (email) => {
  const now = new Date().toISOString();
  return Number(
    prepare('INSERT INTO users (name, email, email_verified_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(email.split('@')[0], email, now, now, now).lastInsertRowid,
  );
};
const linkChat = (userId, chatId, alerts = 1) =>
  prepare('INSERT INTO telegram_links (user_id, chat_id, title, kind, alerts, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, String(chatId), `Chat ${chatId}`, 'group', alerts, new Date().toISOString()).lastInsertRowid;
const OWNER = addUser('alerts@example.com');
linkChat(OWNER, ALERT_CHAT);

// A HOLDING trade bought at $2,500 an ETH, borrowed today.
const holding = (owner = OWNER) => {
  const now = new Date().toISOString();
  const id = prepare(`
    INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, borrow_gas_usd,
                        buy_date, buy_amount, buy_eth, buy_gas_usd, user_id, created_at, updated_at)
    VALUES (@d, 10000, 'USDC', 4, 1, @d, 10000, 4, 3, @owner, @now, @now)
  `).run({ d: today, now, owner }).lastInsertRowid;
  return prepare('SELECT * FROM trades WHERE id = ?').get(id);
};
const attemptsOf = (id) => prepare('SELECT attempts FROM alerts WHERE id = ?').get(id).attempts;

// The sweep takes a price up to a poll interval old, so a new one needs that
// long to be asked for.
const priceAt = async (p) => {
  mock.price = p;
  await wait(1100);
};

await check("a link code's t.me links come with their QR codes, as modules the page draws", async () => {
  const { linkQr } = await import('../tglinks.js');
  const url = 'https://t.me/TestBot?startgroup=omT_u1WHHnD9a8aHMCZ8TA';
  const qr = linkQr(url);
  // A QR code's side is 4 per version plus 17, and a module per cell.
  assert.equal((qr.size - 17) % 4, 0);
  assert.equal(qr.bits.length, qr.size * qr.size);
  assert.match(qr.bits, /^[01]+$/);
  // A finder pattern in three corners: a dark 7x7 ring, a light one inside,
  // a dark 3x3 core; the fourth corner has none.
  const at = (x, y) => qr.bits[y * qr.size + x];
  const finder = (x0, y0) => {
    for (let y = 0; y < 7; y += 1) {
      for (let x = 0; x < 7; x += 1) {
        const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        if (at(x0 + x, y0 + y) !== (ring === 2 ? '0' : '1')) return false;
      }
    }
    return true;
  };
  const far = qr.size - 7;
  assert.ok(finder(0, 0) && finder(far, 0) && finder(0, far));
  assert.ok(!finder(far, far));
  assert.notEqual(linkQr(url.replace('startgroup', 'start')).bits, qr.bits);
  assert.equal(linkQr(null), null);
});

await check('the caches kept for the life of the process are capped, the oldest dropped first', async () => {
  // Etherscan's blocks and a node's days and block times, and the bot's
  // per-chat notes, grew by an entry per search or chat for as long as the
  // server ran; each goes through bounded.js now.
  const { keep, note } = await import('../bounded.js');
  const m = new Map();
  for (let i = 0; i < 10; i += 1) keep(m, `k${i}`, i, 3);
  assert.deepEqual([...m.keys()], ['k7', 'k8', 'k9']);
  keep(m, 'k8', 80, 3);
  assert.deepEqual([...m.entries()], [['k7', 7], ['k8', 80], ['k9', 9]], 'a key already there takes no room');
  const set = new Set();
  for (let i = 0; i < 10; i += 1) note(set, i, 4);
  assert.deepEqual([...set], [6, 7, 8, 9]);
  // And no cache writes around it.
  const src = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  for (const [file, names] of [
    ['etherscan.js', ['blocks', 'nodeDays', 'TX_CACHE']],
    ['chainnode.js', ['blockTimes']],
    ['bot.js', ['linkTries', 'state.seenForeign', 'state.toldHow']],
  ]) {
    for (const name of names) {
      assert.doesNotMatch(src(file), new RegExp(`\\b${name.replace('.', '\\.')}\\.(set|add)\\(`), `${file}: ${name} is written past its cap`);
    }
  }
});

await check("a switched-off account's armed goals are left out of the sweep, and nothing is priced for them", async () => {
  // Its alerts wait unsent (it has no alerts chat while off), yet every sweep
  // judged them and asked the price service for their markets.
  const off = addUser('off-sweep@example.com');
  linkChat(off, '-1009');
  const alert = saveAlert(holding(off), 1000, 2600); // far below: never reached here
  const on = (await runAlertSweep()).checked;
  prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(new Date().toISOString(), off);
  const without = (await runAlertSweep()).checked;
  assert.equal(without, on - 1, 'one goal fewer looked at');
  assert.equal(getAlertById(alert.id).status, 'armed', 'still waiting for the account to be switched on');
  prepare('UPDATE users SET disabled_at = NULL WHERE id = ?').run(off);
  assert.equal((await runAlertSweep()).checked, on, 'and looked at again once it is');
  prepare('DELETE FROM alerts WHERE id = ?').run(alert.id);
});

await check('a send that fails is retried, even after ETH has moved back past the goal', async () => {
  const alert = saveAlert(holding(), 2550, 2600); // below: waits for a fall
  assert.equal(alert.direction, 'below');
  await priceAt(2540);
  mock.tg.push([500, 'Internal Server Error']);
  await runAlertSweep();
  let a = getAlertById(alert.id);
  assert.equal(a.status, 'armed');
  assert.equal(attemptsOf(alert.id), 1);
  assert.equal(a.firedPrice, 2540);
  await priceAt(2600);
  mock.sent.length = 0;
  mock.sentTo.length = 0;
  await runAlertSweep();
  a = getAlertById(alert.id);
  assert.equal(a.status, 'fired');
  assert.equal(a.firedPrice, 2540, 'the price that triggered it is kept');
  assert.equal(mock.sent.length, 1);
  assert.match(mock.sent[0], /^ETH reached your \$2,550\.00 goal - now \$2,600\.00\n/);
  // To the owner's alerts chat, never TELEGRAM_CHAT_ID: with several accounts
  // on one bot, that chat is nobody's in particular.
  assert.deepEqual(mock.sentTo, [ALERT_CHAT]);
});

await check('a goal of an account with no linked chat waits armed, its tries uncounted, and goes once one is linked', async () => {
  // Before 4.0.0 every alert went to TELEGRAM_CHAT_ID; an account that has
  // linked no chat has nowhere to send, and a default would be someone else's.
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  const loner = addUser('unlinked@example.com');
  const alert = saveAlert(holding(loner), 2550, 2600);
  await priceAt(2540);
  mock.sent.length = 0;
  mock.sentTo.length = 0;
  await runAlertSweep();
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'armed');
  assert.equal(attemptsOf(alert.id), 0, 'not counted towards the three tries');
  assert.equal(mock.sent.length, 0, 'nothing sent, to TELEGRAM_CHAT_ID least of all');
  linkChat(loner, '-1002');
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'fired');
  assert.deepEqual(mock.sentTo, ['-1002']);
});

await check('three failed sends give up, and nothing more is sent', async () => {
  const alert = saveAlert(holding(), 2550, 2600);
  await priceAt(2540);
  mock.tg.push([500, 'x'], [502, 'x'], [503, 'x']);
  for (let i = 0; i < 3; i += 1) await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'failed');
  assert.equal(attemptsOf(alert.id), 3);
  mock.sent.length = 0;
  await runAlertSweep();
  assert.equal(mock.sent.length, 0);
});

await check('a rate limit is retried, not taken as a refusal', async () => {
  // 429 is the one failure certain to pass on its own (see telegram.js).
  const alert = saveAlert(holding(), 2550, 2600);
  await priceAt(2540);
  mock.tg.push([429, 'Too Many Requests: retry after 5']);
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'armed');
  assert.equal(attemptsOf(alert.id), 1);
  // Delivered on the next sweep, so it does not linger into the checks below.
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'fired');
});

await check('a Telegram setup error keeps the alert waiting, and it goes once fixed', async () => {
  const alert = saveAlert(holding(), 2550, 2600);
  await priceAt(2540);
  mock.tg.push([401, 'Unauthorized']);
  await runAlertSweep();
  let a = getAlertById(alert.id);
  assert.equal(a.status, 'armed');
  assert.equal(a.lastError, 'Unauthorized');
  assert.equal(attemptsOf(alert.id), 0, 'not counted towards the three tries');
  mock.tg.push([403, 'Forbidden: bot was kicked from the group chat']);
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'armed');
  // A token pasted with its "bot" prefix: Telegram answers 404.
  mock.tg.push([404, 'Not Found']);
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'armed');
  // In the group, but its admins have not let it post; or a channel it is
  // not an admin of. The last two used the goal up as a refusal of the text.
  for (const said of [
    'Bad Request: not enough rights to send text messages to the chat',
    'Bad Request: have no rights to send a message',
    'Bad Request: need administrator rights in the channel chat',
  ]) {
    mock.tg.push([400, said]);
    await runAlertSweep();
    assert.equal(getAlertById(alert.id).status, 'armed', said);
  }
  assert.equal(attemptsOf(alert.id), 0);
  await priceAt(2600);
  mock.sent.length = 0;
  await runAlertSweep();
  a = getAlertById(alert.id);
  assert.equal(a.status, 'fired');
  assert.equal(a.lastError, null);
  assert.equal(mock.sent.length, 1);
});

await check('a goal replaced while its send is in flight ends failed, as one replaced after', async () => {
  const t = holding();
  const first = saveAlert(t, 2550, 2600);
  await priceAt(2540);
  let second = null;
  // The bell saved a new goal while the message was on its way; then it failed.
  mock.tgDuring = () => {
    second = saveAlert(t, 2300, 2540);
  };
  mock.tg.push([502, 'Bad Gateway']);
  await runAlertSweep();
  const old = getAlertById(first.id);
  assert.equal(old.status, 'failed', 'was fired, for a message that never went');
  assert.equal(old.lastError, 'Bad Gateway. Replaced by a new goal before it was sent.');
  assert.equal(getAlertById(second.id).status, 'armed');
  mock.tg.length = 0;
});

await check('a send\'s result the ledger refused is written at the next check, not left as FIRED', async () => {
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  const alert = saveAlert(holding(), 2550, 2600);
  await priceAt(2540);
  // The other copy of the app holds the lock past the busy timeout while
  // Telegram fails the send: the result could not be written, and the claim
  // left a message that never went reading as sent, never tried again.
  const other = new Database(process.env.ETHROUNDTRIP_DB);
  db.pragma('busy_timeout = 50');
  mock.tgDuring = () => other.exec('BEGIN IMMEDIATE');
  mock.tg.push([502, 'Bad Gateway']);
  try {
    await runAlertSweep();
  } finally {
    if (other.inTransaction) other.exec('ROLLBACK');
    other.close();
    db.pragma('busy_timeout = 5000');
  }
  mock.sent.length = 0;
  await runAlertSweep();
  // Written first - back to armed, its try counted - then sent, as a goal
  // already reached is owed its message.
  assert.equal(mock.sent.length, 1);
  assert.equal(attemptsOf(alert.id), 1);
  assert.equal(getAlertById(alert.id).status, 'fired');
});

await check('a refusal of the message itself is final', async () => {
  const alert = saveAlert(holding(), 2550, 2600);
  await priceAt(2540);
  mock.tg.push([400, 'Bad Request: message is too long']);
  await runAlertSweep();
  const a = getAlertById(alert.id);
  assert.equal(a.status, 'fired');
  assert.match(a.lastError, /too long/);
  mock.sent.length = 0;
  await runAlertSweep();
  assert.equal(mock.sent.length, 0);
});

await check('a short\'s alert fires on a fall, its lines adding up, and closes on the buy-back', async () => {
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  // 4 ETH borrowed and sold today for 10,000 USDC ($2,500 each), $1 + $3 of fees.
  const now = new Date().toISOString();
  const id = prepare(`
    INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, borrow_gas_usd, side, asset,
                        sell_date, sell_amount, sell_eth, sell_gas_usd, user_id, created_at, updated_at)
    VALUES (@d, 4, 'USDC', 2, 1, 'short', 'eth', @d, 10000, 4, 3, @owner, @now, @now)
  `).run({ d: today, now, owner: OWNER }).lastInsertRowid;
  const trade = prepare('SELECT * FROM trades WHERE id = ?').get(id);
  const alert = saveAlert(trade, 2400, 2450); // below the price: waits for a fall
  assert.equal(alert.direction, 'below');
  mock.sent.length = 0;
  await priceAt(2390);
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'fired');
  assert.equal(mock.sent.length, 1);
  // Owed 4.0000 ETH today (no interest yet): 9,560.00 to buy back at 2,390,
  // so 10,000.00 less 9,560.00 less $4.00 of fees is +$436.00.
  assert.match(mock.sent[0], /Trade #\d+: short, borrowed 4\.0000 ETH/);
  assert.match(mock.sent[0], /\nBuy back now: \$9,560\.00\n/);
  assert.match(mock.sent[0], /Gain \(\$\): \+\$436\.00 after \$9,560\.00 to buy back and \$4\.00 fees/);
  // Armed again, then the buy-back ends it.
  const again = saveAlert(prepare('SELECT * FROM trades WHERE id = ?').get(id), 2300, 2390);
  prepare(`UPDATE trades SET buy_date = @d, buy_amount = 9200, buy_eth = 4, buy_gas_usd = 3 WHERE id = @id`).run({ d: today, id });
  await runAlertSweep();
  assert.equal(getAlertById(again.id).status, 'closed');
});

await check('an alert waiting on its send closes when the trade sells', async () => {
  const trade = holding();
  const alert = saveAlert(trade, 2550, 2600);
  await priceAt(2540);
  mock.tg.push([401, 'Unauthorized']);
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'armed');
  prepare(`UPDATE trades SET sell_date = @d, sell_amount = 10400, sell_eth = 4, sell_gas_usd = 1 WHERE id = @id`).run({
    d: today,
    id: trade.id,
  });
  mock.sent.length = 0;
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'closed');
  assert.equal(mock.sent.length, 0);
});

await check('an answer with no BTC in it does not hold ETH back', async () => {
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  const alert = saveAlert(holding(), 2550, 2600); // below: waits for a fall
  mock.btc = null;
  await priceAt(2600);
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'armed');
  // The next ETH price is asked for as usual. Put to sleep for a minute over
  // the missing coin, the sweep went on judging the goal at 2,600.
  mock.sent.length = 0;
  await priceAt(2540);
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'fired');
  assert.match(mock.sent[0] ?? '', /^ETH reached your \$2,550\.00 goal - now \$2,540\.00\n/);
  mock.btc = 90000;
});

await check('a coin left out of the answer is not asked for again by every caller', async () => {
  const { marketPrices } = await import('../prices.js');
  mock.btc = null;
  // Past the window, so both coins are due when the first caller asks.
  await wait(1100);
  mock.asked = 0;
  // Five callers in a row that accept a second-old price.
  for (let i = 0; i < 5; i += 1) await marketPrices({ maxAgeMs: 1000 });
  mock.btc = 90000;
  assert.equal(mock.asked, 1, 'one request, then the absence counts as asked');
});

await check('a cbBTC goal is watched against BTC, not ETH', async () => {
  // Only this goal armed, so nothing else answers the prices below.
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  const now = new Date().toISOString();
  const id = prepare(`
    INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, borrow_gas_usd,
                        buy_date, buy_amount, buy_eth, buy_gas_usd, asset, user_id, created_at, updated_at)
    VALUES (@d, 10000, 'USDC', 4, 1, @d, 10000, 0.1, 3, 'cbbtc', @owner, @now, @now)
  `).run({ d: today, now, owner: OWNER }).lastInsertRowid;
  const alert = saveAlert(prepare('SELECT * FROM trades WHERE id = ?').get(id), 95000, 90000);
  assert.equal(alert.direction, 'above');
  assert.equal(alert.market, 'BTC');

  // ETH far past the goal moves nothing.
  mock.btc = 90000;
  await priceAt(99000);
  mock.sent.length = 0;
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'armed');
  assert.equal(mock.sent.length, 0);

  mock.btc = 96000;
  await priceAt(3000);
  await runAlertSweep();
  const a = getAlertById(alert.id);
  assert.equal(a.status, 'fired');
  assert.equal(a.firedPrice, 96000);
  assert.equal(mock.sent.length, 1);
  // Its lines add up to its Gain: 0.1 x 96,000 is $9,600, less the 10,000
  // spent and $4 of fees, no interest today: -$404.00, -4.04% of 10,000.
  assert.match(mock.sent[0], /^BTC reached your \$95,000\.00 goal - now \$96,000\.00\n/);
  assert.match(mock.sent[0], /\nBought: 0\.10000000 cbBTC\n/);
  assert.match(mock.sent[0], /\nWorth now: \$9,600\.00\nGain \(%\): -4\.04%\n/);
  assert.match(mock.sent[0], /Gain \(\$\): -\$404\.00 after \$0\.00 interest and \$4\.00 fees$/);
  prepare('DELETE FROM trades WHERE id = ?').run(id);
});

await check('a WBTC goal is watched against WBTC, not BTC', async () => {
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  const now = new Date().toISOString();
  const id = prepare(`
    INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, borrow_gas_usd,
                        buy_date, buy_amount, buy_eth, buy_gas_usd, asset, user_id, created_at, updated_at)
    VALUES (@d, 10000, 'USDC', 4, 1, @d, 10000, 0.1, 3, 'wbtc', @owner, @now, @now)
  `).run({ d: today, now, owner: OWNER }).lastInsertRowid;
  const alert = saveAlert(prepare('SELECT * FROM trades WHERE id = ?').get(id), 95000, 90000);
  assert.equal(alert.market, 'WBTC');

  // BTC past the goal moves nothing while WBTC is under it.
  mock.btc = 96000;
  mock.wbtc = 90000;
  await priceAt(3000);
  mock.sent.length = 0;
  await runAlertSweep();
  assert.equal(getAlertById(alert.id).status, 'armed');
  assert.equal(mock.sent.length, 0);

  mock.wbtc = 95500;
  await priceAt(3000);
  await runAlertSweep();
  const a = getAlertById(alert.id);
  assert.equal(a.status, 'fired');
  assert.equal(a.firedPrice, 95500);
  // 0.1 x 95,500 is $9,550, less the 10,000 spent and $4 of fees: -$454.00.
  assert.match(mock.sent[0], /^WBTC reached your \$95,000\.00 goal - now \$95,500\.00\n/);
  assert.match(mock.sent[0], /\nBought: 0\.10000000 WBTC\n/);
  assert.match(mock.sent[0], /Gain \(\$\): -\$454\.00 after \$0\.00 interest and \$4\.00 fees$/);
  prepare('DELETE FROM trades WHERE id = ?').run(id);
  mock.btc = 90000;
  mock.wbtc = 89900;
});

await check('a price of unknown age is not fresh', async () => {
  const { freshPrice } = await import('../alerts.js');
  // `ageOf` answers Infinity for a fetch time ahead of the clock.
  assert.equal(freshPrice({ price: 2400, ageMs: Infinity }), null);
  assert.equal(freshPrice({ price: 2400, ageMs: 0 }), 2400);
});

await check('a goal left armed in the other market from its trade is closed', async () => {
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  const t = holding();
  const a = saveAlert(t, 2550, 2600);
  // The trade turned cbBTC while the goal was out being sent, and the failed
  // send put it back to armed: an ETH goal on a BTC position.
  prepare("UPDATE trades SET asset = 'cbbtc' WHERE id = ?").run(t.id);
  await runAlertSweep();
  assert.equal(getAlertById(a.id).status, 'closed');
  prepare('DELETE FROM trades WHERE id = ?').run(t.id);
});

await check('a 200 that is not Telegram\'s answer is retried, not taken as a refusal', async () => {
  const { sendTelegramMessage } = await import('../telegram.js');
  mock.tg.push([200, 'html']);
  const r = await sendTelegramMessage('x', { chatId: ALERT_CHAT });
  assert.equal(r.ok, false);
  assert.equal(r.retryable, true);
});

await check('an owed alert resent with no fresh price is written at the price its goal was reached at', async () => {
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  const a = saveAlert(holding(), 2550, 2600);
  // Reached at 2,540 by an earlier sweep, its send failed; now the service
  // answers nothing usable for ETH, and the last ETH price grows old.
  prepare('UPDATE alerts SET fired_at = ?, fired_price = 2540 WHERE id = ?').run(new Date().toISOString(), a.id);
  mock.price = null;
  await wait(2100);
  mock.sent.length = 0;
  await runAlertSweep();
  mock.price = 3000;
  assert.equal(getAlertById(a.id).status, 'fired');
  assert.match(mock.sent[0] ?? '', /^ETH reached your \$2,550\.00 goal at \$2,540\.00\n/);
  // 4 ETH at 2,540 is $10,160.00; never "now", at a price that is not.
  assert.match(mock.sent[0], /\nWorth then: \$10,160\.00\n/);
  assert.doesNotMatch(mock.sent[0], /now/);
});

await check("an owed alert resent with no fresh price takes a euro loan's rate on the day its goal was reached", async () => {
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  // 10,000 EURC borrowed and spent at 1.10 for 4 ETH ten days ago; the goal
  // reached at 2,540 five days ago, at 1.10 that day; today the euro is 1.25.
  const day = (n) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);
  const now = new Date().toISOString();
  const id = prepare(`
    INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, borrow_fx, borrow_fx_date, borrow_gas_usd,
                        buy_date, buy_amount, buy_eth, buy_fx, buy_fx_date, buy_gas_usd, user_id, created_at, updated_at)
    VALUES (@d, 10000, 'EURC', 0, 1.1, @d, 0, @d, 10000, 4, 1.1, @d, 0, @owner, @now, @now)
  `).run({ d: day(10), now, owner: OWNER }).lastInsertRowid;
  const kept = prepare("SELECT * FROM fx_rates WHERE base = 'EUR' AND date IN (?, ?)").all(day(5), today);
  const rate = prepare(
    "INSERT OR REPLACE INTO fx_rates (base, quote, date, rate, rate_date, source, fetched_at) VALUES ('EUR', 'USD', ?, ?, ?, 'ecb', ?)",
  );
  rate.run(day(5), 1.1, day(5), now);
  rate.run(today, 1.25, today, now);
  const a = saveAlert(prepare('SELECT * FROM trades WHERE id = ?').get(id), 2550, 2600);
  prepare('UPDATE alerts SET fired_at = ?, fired_price = 2540 WHERE id = ?').run(`${day(5)}T12:00:00.000Z`, a.id);
  mock.price = null;
  await wait(2100);
  mock.sent.length = 0;
  await runAlertSweep();
  mock.price = 3000;
  const text = mock.sent[0] ?? '';
  assert.equal(getAlertById(a.id).status, 'fired');
  // 4 ETH at 2,540 is $10,160.00, less the $11,000.00 spent at 1.10: -$840.00.
  // At today's 1.25 it read -$2,340.00, "(EURC at 1.2500 today ...)", beside
  // "Worth then".
  assert.match(text, /\nWorth then: \$10,160\.00\n/);
  assert.match(text, /Gain \(\$\): -\$840\.00 after \$0\.00 interest and \$0\.00 fees \(EURC at 1\.1000 on /, text);
  assert.doesNotMatch(text, /today|1\.2500/, text);
  prepare('DELETE FROM alerts WHERE trade_id = ?').run(id);
  prepare('DELETE FROM trades WHERE id = ?').run(id);
  prepare("DELETE FROM fx_rates WHERE base = 'EUR' AND date IN (?, ?)").run(day(5), today);
  for (const r of kept) rate.run(r.date, r.rate, r.rate_date, r.fetched_at);
});

// Last of the sweeps: it leaves the poller stopped.
await check('once shutdown begins, the sweep claims nothing more', async () => {
  const { stopAlertPoller } = await import('../alerts.js');
  prepare(`UPDATE alerts SET status = 'closed' WHERE status = 'armed'`).run();
  const a = saveAlert(holding(), 2550, 2600);
  await priceAt(2540);
  stopAlertPoller();
  mock.sent.length = 0;
  await runAlertSweep();
  assert.equal(getAlertById(a.id).status, 'armed', 'not claimed, so not left FIRED and unsent');
  assert.equal(mock.sent.length, 0);
});

/* ------------------------------------------------------------- bot reports */

const { holdingText, helpText } = await import('../report.js');

await check('/price explains a missing price with its own market\'s problem, never WBTC\'s', async () => {
  const { priceText } = await import('../report.js');
  const { marketPrices } = await import('../prices.js');
  // ETH and SOL answer; BTC and WBTC do not. The reason under the missing BTC
  // used to be every market's problem joined, WBTC's included.
  mock.btc = null;
  mock.wbtc = null;
  const quotes = await marketPrices({ maxAgeMs: 0 });
  const text = priceText({ ETH: quotes.ETH, SOL: quotes.SOL, PSOL: quotes.PSOL });
  assert.match(text, /Could not get the BTC price\.\nThe BTC price did not come back\.$/);
  assert.doesNotMatch(text, /WBTC/);
  mock.btc = 90000;
  mock.wbtc = 89900;
  await marketPrices({ maxAgeMs: 0 });
});

await check('/price and /watch give BTC, ETH, SOL and PSOL in that order, and say which could not be had', async () => {
  const { priceText, watchMessage } = await import('../report.js');
  const text = await watchMessage();
  assert.match(text, /^<b>BTC \$[\d,.]+<\/b>/);
  assert.match(text, /\n\n<b>ETH \$[\d,.]+<\/b>[^]*\n\n<b>SOL \$150\.00<\/b>[^]*\n\n<b>PSOL \$165\.00<\/b>/);
  // WBTC values its trades; it is not followed for itself.
  assert.doesNotMatch(text, /WBTC/);
  const one = priceText({ ETH: { price: 3000, ageMs: 0, change24h: 1.25 }, WBTC: { price: 89900, ageMs: 0 } });
  assert.match(one, /^<b>ETH \$3,000\.00<\/b>\n24h \+1\.3%\n\nCould not get the BTC, SOL or PSOL price\./);
  assert.doesNotMatch(one, /WBTC/);
});

await check('/holding values each asset at its own market and totals them apart', async () => {
  const row = (id, asset, qty) => ({ id, asset, platform: 'aave', borrow_currency: 'USDC', borrow_amount: 10000,
    borrow_apr: 4, borrow_date: today, buy_date: today, buy_amount: 10000, buy_eth: qty, buy_gas_usd: 2 });
  const rows = [row(1, 'eth', 4), row(2, 'cbbtc', 0.1)];
  const text = holdingText(rows, { ETH: 3000, BTC: 96000 }, {});
  // A total line each: 4 ETH at 3,000 is $12,000, 0.1 cbBTC at 96,000 $9,600.
  assert.match(text, /^<b>Holding 2 trades<\/b>\n4\.0000 ETH · \$12,000\.00 at \$3,000\.00\n0\.10000000 cbBTC · \$9,600\.00 at \$96,000\.00\n/);
  // Each row at its own price, less $2 of fees and no interest today:
  // +$1,998.00 and -$402.00, summed as printed.
  assert.match(text, /\nUnrealised \+\$1,596\.00 after interest and fees\n/);
  assert.match(text, /#2  Aave  0\.10000000 cbBTC  paid \$100,000\.00/);
  // No BTC price: the cbBTC row is left out for that, not for a rate.
  assert.match(holdingText(rows, { ETH: 3000 }, {}), /Unrealised \+\$1,998\.00 after interest and fees \(1 without a BTC price is not counted\)/);
  assert.match(holdingText([row(2, 'cbbtc', 0.1)], { ETH: 3000 }, {}), /No BTC price right now, so the gain is not known\./);
  // Listed as a sentence lists them: joined by "or" alone, three read "No ETH
  // or BTC or SOL price", and by commas alone the caveat ran three together.
  const three = [row(1, 'eth', 4), row(2, 'cbbtc', 0.1), row(3, 'sol', 50)];
  assert.match(holdingText(three, {}, {}), /No ETH, BTC or SOL price right now, so the gain is not known\./);
  const eur = { ...row(4, 'eth', 1), borrow_currency: 'EURC' };
  assert.match(holdingText([...three, eur], { ETH: 3000 }, {}),
    /\(1 without an exchange rate, 1 without a BTC price and 1 without a SOL price are not counted\)/);
});

await check('/holding lists an open short by what it owes, never added to what is held', async () => {
  const long = { id: 1, asset: 'eth', platform: 'aave', borrow_currency: 'USDC', borrow_amount: 10000,
    borrow_apr: 4, borrow_date: today, buy_date: today, buy_amount: 10000, buy_eth: 4, buy_gas_usd: 2 };
  const short = { id: 2, side: 'short', asset: 'eth', platform: 'aave', borrow_currency: 'USDC', borrow_amount: 3,
    borrow_apr: 2, borrow_date: today, sell_date: today, sell_amount: 9600, sell_eth: 3, sell_gas_usd: 2 };
  const text = holdingText([long, short], { ETH: 3000 }, {});
  assert.match(text, /^<b>Holding 2 trades<\/b>\n4\.0000 ETH · \$12,000\.00 at \$3,000\.00\nShort 3\.0000 ETH · \$9,000\.00 to buy back at \$3,000\.00\n/);
  // +$1,998.00 on the long, 9,600 less 9,000 less $2 on the short.
  assert.match(text, /\nUnrealised \+\$2,596\.00 after interest and fees\n/);
  assert.match(text, /#2  Aave  -3\.0000 ETH  sold \$3,200\.00/);
});

await check('/holding gives a line per platform, adding up to its Unrealised', async () => {
  const row = (id, platform, asset, qty, amt = 10000) => ({ id, platform, asset, borrow_currency: 'USDC', borrow_amount: amt,
    borrow_apr: 4, borrow_date: today, buy_date: today, buy_amount: amt, buy_eth: qty, buy_gas_usd: 2 });
  // At ETH 3,000 and BTC 96,000, less $2 of fees each and no interest today:
  // #1 +$1,998.00 and #3 +$498.00 on Aave, #2 -$402.00 on Morpho, and #4,
  // 0.5 ETH for 1,500, -$2.00 with no platform recorded. +$2,092.00 in all.
  const text = holdingText(
    [row(1, 'aave', 'eth', 4), row(2, 'morpho', 'cbbtc', 0.1), row(3, 'aave', 'eth', 1, 2500), row(4, null, 'eth', 0.5, 1500)],
    { ETH: 3000, BTC: 96000 },
    {},
  );
  assert.match(text, /\nUnrealised \+\$2,092\.00 after interest and fees\nAave: 2 trades · 5\.0000 ETH · \+\$2,496\.00\nMorpho: 1 trade · 0\.10000000 cbBTC · -\$402\.00\nNot recorded: 1 trade · 0\.5000 ETH · -\$2\.00\n\n<pre>/);
  assert.match(text, /#2  Morpho  0\.10000000 cbBTC/);
  // A platform whose gain is not known says nothing rather than $0.00.
  assert.match(holdingText([row(1, 'aave', 'eth', 4), row(2, 'morpho', 'cbbtc', 0.1)], { ETH: 3000 }, {}), /\nMorpho: 1 trade · 0\.10000000 cbBTC\n/);
  // One platform: its line would repeat the totals, so there is none.
  assert.doesNotMatch(holdingText([row(1, 'aave', 'eth', 4), row(3, 'aave', 'eth', 1, 2500)], { ETH: 3000 }, {}), /Aave: /);
});

await check('a price of unknown age, or an old one under /summary, is said to be so', async () => {
  const { priceText, summaryText } = await import('../report.js');
  const { summarize } = await import('../lib/calc.js');
  const row = { id: 1, asset: 'eth', platform: 'aave', borrow_currency: 'USDC', borrow_amount: 10000, borrow_apr: 4,
    borrow_date: today, buy_date: today, buy_amount: 10000, buy_eth: 4, buy_gas_usd: 2 };
  // Infinity is `ageOf`'s "fetched ahead of the clock": unknown, not fresh.
  assert.match(priceText({ ETH: { price: 3000, ageMs: Infinity } }), /\n<i>Last fetched at an unknown time\.<\/i>/);
  assert.match(holdingText([row], { ETH: 3000 }, {}, { ages: { ETH: Infinity } }), /\n<i>At the price last fetched at an unknown time\.<\/i>/);
  const held = [{ asset: 'eth', ticker: 'ETH', market: 'ETH', total: 4, price: 3000, ageMs: 3 * 3_600_000 }];
  assert.match(summaryText(summarize([]), held), /<\/pre>\n<i>At the price last fetched 3 hours ago\.<\/i>$/);
  assert.doesNotMatch(summaryText(summarize([]), [{ ...held[0], ageMs: 1000 }]), /last fetched/);
});

await check('/holding names both absences when neither row has a gain', async () => {
  const row = (id, asset, qty, over = {}) => ({ id, asset, platform: 'aave', borrow_currency: 'USDC', borrow_amount: 10000,
    borrow_apr: 4, borrow_date: today, buy_date: today, buy_amount: 10000, buy_eth: qty, buy_gas_usd: 2, ...over });
  // A euro ETH row with no rate yet, and a cbBTC row with no BTC price.
  const text = holdingText([row(1, 'eth', 4, { borrow_currency: 'EURC' }), row(2, 'cbbtc', 0.1)], { ETH: 3000 }, {});
  assert.match(text, /\nThe gain is not known: 1 without an exchange rate and 1 without a BTC price\.\n/);
});

await check('/summary says what is held of each asset, valued at its own market', async () => {
  const { summaryText } = await import('../report.js');
  const { summarize } = await import('../lib/calc.js');
  const text = summaryText(summarize([]), [
    { asset: 'eth', ticker: 'ETH', market: 'ETH', total: 4, price: 3000 },
    { asset: 'cbbtc', ticker: 'cbBTC', market: 'BTC', total: 0.1, price: null },
  ]);
  assert.match(text, /\nETH held: +4\.0000 ETH \(\$12,000\.00\)\n/);
  assert.match(text, /\ncbBTC held: +0\.10000000 cbBTC<\/pre>$/);
  assert.doesNotMatch(summaryText(summarize([])), /held:/, 'nothing held, no line');
  // Over every trade, as the page's All tab: the page opens on this year.
  assert.match(summaryText(summarize([])), /^<b>Summary, all time<\/b>\n/);
});

await check('/summary lists what open shorts have to buy back, apart from what is held, and counts the unsold ones', async () => {
  const { summaryText } = await import('../report.js');
  const { summarize } = await import('../lib/calc.js');
  const short = (id) => ({ id, side: 'short', asset: 'eth', platform: 'aave', borrow_currency: 'DAI', borrow_date: today, borrow_amount: 10, borrow_apr: 2 });
  const text = summaryText(
    summarize([short(1), short(2)]),
    [{ asset: 'eth', ticker: 'ETH', market: 'ETH', total: 4, price: 3000 }],
    [{ asset: 'eth', ticker: 'ETH', market: 'ETH', total: 9.5167, price: 3000 }],
  );
  // 9.5167 ETH at $3,000 is $28,550.10. Not "owed": with part of a loan never
  // sold it is less than what is owed, which an alert calls "Owed now".
  assert.match(text, /\nETH to buy back: +9\.5167 ETH \(\$28,550\.10\)<\/pre>$/);
  assert.match(text, /\nETH held: +4\.0000 ETH \(\$12,000\.00\)\n/);
  assert.match(text, /\(2 shorts not sold yet left out\)/);
  assert.match(summaryText(summarize([short(1)])), /\(a short not sold yet left out\)/);
});

await check('/holding gives the euro move of an open short beside a long, since each one\'s sale or purchase', async () => {
  const long = { id: 1, platform: 'aave', borrow_date: today, borrow_amount: 10000, borrow_currency: 'EURC', borrow_apr: 0,
    buy_date: today, buy_amount: 10000, buy_eth: 4, buy_gas_usd: 0, borrow_gas_usd: 0, borrow_fx: 1.05, buy_fx: 1.05 };
  const short = { id: 2, side: 'short', asset: 'eth', platform: 'aave', borrow_date: today, borrow_amount: 10, borrow_currency: 'EURC',
    borrow_apr: 0, borrow_gas_usd: 0, sell_date: today, sell_eth: 10, sell_amount: 30000, sell_gas_usd: 0, sell_fx: 1.08 };
  // The long's 10,000 EURC from 1.05 to 1.17 is -$1,200.00; the short's
  // 30,000 EURC received, from 1.08 to 1.17, is +$2,700.00.
  const text = holdingText([long, short], { ETH: 3000 }, { EURC: 1.17 });
  assert.match(text, /\(\+\$1,500\.00 of it from the move since purchase or sale\)/);
  assert.match(holdingText([short], { ETH: 3000 }, { EURC: 1.17 }), /\(\+\$2,700\.00 of it from the move since sale\)/);
});

await check('/holding leaves out the euro move when a purchase rate is missing', async () => {
  // Two EURC positions of 10,000 on 4 ETH; only the first has its rate.
  const base = { borrow_date: today, borrow_amount: 10000, borrow_currency: 'EURC', borrow_apr: 0,
    buy_date: today, buy_amount: 10000, buy_eth: 4, buy_gas_usd: 0, borrow_gas_usd: 0, borrow_fx: 1.05 };
  const both = holdingText([{ ...base, id: 1, buy_fx: 1.05 }, { ...base, id: 2 }], { ETH: 3000 }, { EURC: 1.17 });
  assert.doesNotMatch(both, /move since purchase/);
  const one = holdingText([{ ...base, id: 1, buy_fx: 1.05 }], { ETH: 3000 }, { EURC: 1.17 });
  // 10,000 EURC from 1.05 to 1.17 is -$1,200.00 on the position.
  assert.match(one, /-\$1,200\.00 of it from the move since purchase/);
});

await check('/holding: the Unrealised total is the sum of the rows as printed', async () => {
  // Three USDT positions, 1,000 on 1 ETH at 4% for 30 days: 3.2877 of
  // interest, so each is up 96.7123 at $1,100 and prints +$96.71. The total
  // is the rows' sum, 3 x 96.71 = 290.13, not the raw 290.137 printed .14.
  const from = new Date(Date.parse(today) - 30 * 86_400_000).toISOString().slice(0, 10);
  const row = (id) => ({ id, borrow_date: from, borrow_amount: 1000, borrow_currency: 'USDT', borrow_apr: 4,
    borrow_gas_usd: 0, buy_date: from, buy_amount: 1000, buy_eth: 1, buy_gas_usd: 0 });
  const text = holdingText([row(1), row(2), row(3)], { ETH: 1100 }, {});
  assert.equal(text.match(/\+\$96\.71/g)?.length, 3);
  assert.match(text, /Unrealised \+\$290\.13 /);
});

await check('/holding names each trade\'s platform, and a dash where none was recorded', async () => {
  const row = (id, platform) => ({ id, platform, borrow_date: today, borrow_amount: 1000, borrow_currency: 'USDT',
    borrow_apr: 0, borrow_gas_usd: 0, buy_date: today, buy_amount: 1000, buy_eth: 1, buy_gas_usd: 0 });
  const lines = holdingText([row(1, 'aave'), row(22, 'etherfi'), row(3, null)], { ETH: 1100 }, {})
    .split('<pre>')[1].split('\n');
  // Padded to the widest name, so the ETH column still lines up.
  assert.match(lines[0], /^#1   Aave      1\.0000 ETH/);
  assert.match(lines[1], /^#22  Ether\.fi  1\.0000 ETH/);
  assert.match(lines[2], /^#3   -         1\.0000 ETH/);
});

await check('/holding names each trade\'s wallet, cut short in the table, and adds a line per wallet', async () => {
  // 1,000 on 1 ETH at 0% each, all at $1,100: +100 apiece, so the wallet
  // lines add up to Unrealised +$300.00.
  const row = (id, wallet_id, wallet_name) => ({ id, platform: 'aave', wallet_id, wallet_name, borrow_date: today,
    borrow_amount: 1000, borrow_currency: 'USDT', borrow_apr: 0, borrow_gas_usd: 0, buy_date: today, buy_amount: 1000,
    buy_eth: 1, buy_gas_usd: 0 });
  const text = holdingText([row(1, 2, 'zeta'), row(2, 1, 'A very long wallet name'), row(3, null, null)], { ETH: 1100 }, {});
  const [head, table] = text.split('<pre>');
  const lines = table.split('\n');
  assert.match(lines[0], /^#1  Aave  zeta          1\.0000 ETH/);
  assert.match(lines[1], /^#2  Aave  A very long…  1\.0000 ETH/);
  assert.match(lines[2], /^#3  Aave  -             1\.0000 ETH/);
  assert.match(head, /Unrealised \+\$300\.00 /);
  // By name, case folded, No wallet last; the full name on its own line.
  assert.match(head, /\nA very long wallet name: 1 trade · 1\.0000 ETH · \+\$100\.00\nzeta: 1 trade · 1\.0000 ETH · \+\$100\.00\nNo wallet: 1 trade · 1\.0000 ETH · \+\$100\.00\n/);
  // No trade naming a wallet: no column, no lines, the table as before.
  const plain = holdingText([row(1, null, null), row(2, null, null)], { ETH: 1100 }, {});
  assert.match(plain.split('<pre>')[1], /^#1  Aave  1\.0000 ETH/);
  assert.doesNotMatch(plain, /No wallet/);
  // A name is escaped: the table and the line go out as HTML.
  assert.match(holdingText([row(1, 4, '<b>'), row(2, null, null)], { ETH: 1100 }, {}), /&lt;b&gt;: 1 trade/);
  // And from the ledger itself, by way of the wallets table.
  const { holdingMessage } = await import('../report.js');
  const now = new Date().toISOString();
  const wallet = prepare(`INSERT INTO wallets (network, address, name, user_id, created_at, updated_at)
    VALUES ('ethereum', '0x00000000000000000000000000000000000000a1', 'Holdwallet', @owner, @now, @now)`).run({ now, owner: OWNER }).lastInsertRowid;
  const id = prepare(`
    INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, buy_date, buy_amount, buy_eth,
                        buy_gas_usd, platform, wallet_id, user_id, created_at, updated_at)
    VALUES (@today, 1000, 'USDC', 0, @today, 1000, 1, 0, 'aave', @wallet, @owner, @now, @now)
  `).run({ today, wallet, now, owner: OWNER }).lastInsertRowid;
  try {
    assert.match(await holdingMessage(OWNER), new RegExp(`#${id} +Aave +Holdwallet +1\\.0000 ETH`));
  } finally {
    prepare('DELETE FROM trades WHERE id = ?').run(id);
    prepare('DELETE FROM wallets WHERE id = ?').run(wallet);
  }
});

await check('/holding keeps within Telegram\'s 4,096 however many wallets: the summary lines give way to the table', async () => {
  // 32 wallets of 40-character names, each holding one trade of each of the
  // five assets: the wallet lines alone came to 4,765 characters, and
  // Telegram refused the reply.
  const qty = { eth: 1, cbbtc: 0.1, wbtc: 0.1, sol: 10, psol: 10 };
  const rows = [];
  for (let w = 1; w <= 32; w++) {
    for (const asset of Object.keys(qty)) {
      rows.push({ id: rows.length + 1, platform: 'aave', wallet_id: w, wallet_name: `Wallet number ${String(w).padStart(3, '0')} with a long name`,
        asset, borrow_date: today, borrow_amount: 1000, borrow_currency: 'USDC', borrow_apr: 5, borrow_gas_usd: 1,
        buy_date: today, buy_amount: 1000, buy_eth: qty[asset], buy_gas_usd: 1 });
    }
  }
  const prices = { ETH: 3000, BTC: 90000, WBTC: 90000, SOL: 150, PSOL: 160 };
  const visible = (html) => html.replace(/<[^>]+>/g, '').replace(/&(?:lt|gt|amp|quot|#\d+);/g, '_').length;
  const text = holdingText(rows, prices, {});
  assert.ok(visible(text) <= 4096, `visible ${visible(text)}`);
  // The table keeps rows, the wallet lines are what gave way.
  assert.match(text.split('<pre>')[1], /^#1 /);
  assert.doesNotMatch(text, /Wallet number 001 with a long name: /);
  // Five wallets leave the table room: their lines stay.
  const few = holdingText(rows.filter((r) => r.wallet_id <= 5), prices, {});
  assert.match(few, /\nWallet number 001 with a long name: 5 trades /);
});

await check('a trade repaid with no full sale is not held: its alert closes and /holding leaves it out', async () => {
  // A row from before the API refused repaid-without-sold. `derive` calls it
  // CLOSED; the SQL used to call it held.
  const { closeUnwatched } = await import('../alerts.js');
  const { holdingMessage } = await import('../report.js');
  const now = new Date().toISOString();
  const id = prepare(`
    INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, buy_date, buy_amount, buy_eth,
                        buy_gas_usd, repay_date, repay_amount, platform, user_id, created_at, updated_at)
    VALUES ('2026-05-01', 30000, 'USDC', 4, '2026-05-01', 30000, 10, 3, '2026-07-01', 30200, 'aave', @owner, @now, @now)
  `).run({ now, owner: OWNER }).lastInsertRowid;
  const alert = prepare(`
    INSERT INTO alerts (trade_id, goal_price, direction, status, created_at, updated_at)
    VALUES (?, 3500, 'up', 'armed', @now, @now)
  `).run(id, { now }).lastInsertRowid;
  closeUnwatched();
  assert.notEqual(prepare('SELECT status FROM alerts WHERE id = ?').get(alert).status, 'armed');
  assert.doesNotMatch(await holdingMessage(OWNER), new RegExp(`#${id}\\b`));
});

await check('/holding says when it is valued at an old price, as /price does', async () => {
  const row = { id: 1, platform: 'aave', borrow_date: today, borrow_amount: 1000, borrow_currency: 'USDT',
    borrow_apr: 0, borrow_gas_usd: 0, buy_date: today, buy_amount: 1000, buy_eth: 1, buy_gas_usd: 0 };
  assert.match(holdingText([row], { ETH: 1100 }, {}, { ages: { ETH: 2 * 3_600_000 } }), /At the price last fetched .+ ago\./);
  assert.doesNotMatch(holdingText([row], { ETH: 1100 }, {}, { ages: { ETH: 1000 } }), /last fetched/);
  // At the age the alert window calls stale (`freshPrice`: two refreshes,
  // ten minutes with the default poll, two seconds with this process's one),
  // not one alert poll: a price between the two was "not recent" in the
  // window and printed as current by /holding. And under a minute it says so,
  // not "0 minutes ago".
  assert.doesNotMatch(holdingText([row], { ETH: 1100 }, {}, { ages: { ETH: 1500 } }), /last fetched/);
  assert.match(holdingText([row], { ETH: 1100 }, {}, { ages: { ETH: 2500 } }), /At the price last fetched less than a minute ago\./);
});

await check('/holding names a missing ETH price as "an ETH price"', async () => {
  const row = { id: 1, platform: 'aave', borrow_date: today, borrow_amount: 1000, borrow_currency: 'USDT',
    borrow_apr: 0, borrow_gas_usd: 0, buy_date: today, buy_amount: 1000, buy_eth: 1, buy_gas_usd: 0 };
  const btc = { ...row, id: 2, asset: 'cbbtc', buy_eth: 0.01, buy_amount: 1000 };
  const text = holdingText([row, btc], { BTC: 100000 }, {});
  assert.match(text, /1 without an ETH price/);
  assert.doesNotMatch(text, /without a ETH/);
});

await check('/help says what /holding lists: trades still holding ETH', async () => {
  // Not "open positions": /summary counts a sold, unrepaid trade as open, and
  // /holding does not list it.
  assert.match(helpText(), /\/holding - trades still holding ETH.*, and open shorts, one line each/);
  assert.match(helpText(), /\/summary - .*held and to buy back/);
  assert.doesNotMatch(helpText(), /open positions/);
});

await check('/help names the watch interval it is given', async () => {
  assert.match(helpText(), /every 20 minutes/);
  assert.match(helpText('90 seconds'), /every 90 seconds/);
});

/* --------------------------------------------------------- set-platform */

/* ------------------------------------------------------- exchange rates */

// fx.js against a database of its own, in a child, with the rate service
// mocked. Spawned, not run with execFileSync: the mock answers from this
// process's event loop, which a synchronous child would block.
let fxDbs = 0;
function fxChild(body) {
  const env = {
    ...process.env,
    ...isolated,
    ETHROUNDTRIP_DB: path.join(tmp, `fx-${(fxDbs += 1)}.db`),
    ETHROUNDTRIP_FX_OFFLINE: '0',
    ETHROUNDTRIP_FX_URL: MOCK,
  };
  // An account, the ledger's only one: a trade needs an owner since 4.0.0
  // (db.js's triggers), and a body's trades name it as (SELECT id FROM users).
  // The refresher fills in every account's rates alike.
  const owner =
    "prepare(\"INSERT INTO users (name, email, email_verified_at, created_at, updated_at) VALUES ('Fx', 'fx@example.com', '2026-01-01', '2026-01-01', '2026-01-01')\").run();";
  const code = `const { db, prepare } = await import('./db.js');\nconst fx = await import('./fx.js');\n${owner}\n${body}\nprocess.exit(0);`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (status) => (status === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : reject(new Error(err || `exit ${status}`))));
  });
}
/**
 * `etherscan.js` itself, in a child of its own with the clock faked (`fake`)
 * and an Optimism node mocked inside it on loopback: what a process that has
 * run for days does with a day it read while that day was still going on.
 */
function searchChild(body) {
  const code = `import http from 'node:http';
const realNow = Date.now.bind(Date);
let fake = null;
Date.now = () => fake ?? realNow();
const T0 = Date.parse('2026-11-01T00:00:00Z') / 1000;
const blockAt = (iso) => Math.floor((Date.parse(iso) / 1000 - T0) / 2);
const logs = [];
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pad = (a) => '0x' + '0'.repeat(24) + a.slice(2).toLowerCase();
const hex = (n) => '0x' + n.toString(16);
const W = '0x1111111111111111111111111111111111111111';
const OTHER = '0x2222222222222222222222222222222222222222';
const USDC = '0x0b2c639c533813f4aa9d7837caf62653d097ff85';
const WETH = '0x4200000000000000000000000000000000000006';
const log = (iso, n, contract, from, to, amount, dec) => logs.push({ address: contract, topics: [TRANSFER, pad(from), pad(to)],
  data: hex(BigInt(Math.round(amount * 1e6)) * 10n ** BigInt(dec - 6)), blockNumber: hex(blockAt(iso)),
  transactionHash: '0x' + n.toString(16).padStart(64, '0'), logIndex: '0x0' });
const node = http.createServer((req, res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => {
  const { method, params, id } = JSON.parse(b);
  const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  const latest = Math.floor((Date.now() / 1000 - T0) / 2);
  if (method === 'eth_blockNumber') return reply(hex(latest));
  if (method === 'eth_getBlockByNumber') { const n = Number(BigInt(params[0])); return reply(n > latest ? null : { timestamp: hex(T0 + 2 * n) }); }
  if (method === 'eth_getLogs') { const f = params[0]; const [a, z] = [Number(BigInt(f.fromBlock)), Number(BigInt(f.toBlock))]; const t = f.topics;
    return reply(logs.filter((l) => { const n = Number(BigInt(l.blockNumber)); return n >= a && n <= z && (!t[1] || t[1] === l.topics[1]) && (!t[2] || t[2] === l.topics[2]); })); }
  reply(null);
}); });
await new Promise((r) => node.listen(0, '127.0.0.1', r));
process.env.OPTIMISM_RPC_URL = 'http://127.0.0.1:' + node.address().port + '/';
const { findStageTx } = await import('./etherscan.js');
const wallet = { name: 'W', address: W, network: 'optimism' };
${body}
node.close();
process.exit(0);`;
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ...isolated, ETHROUNDTRIP_DB: path.join(tmp, `search-${(fxDbs += 1)}.db`) };
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('close', (status) => (status === 0 ? resolve(JSON.parse(out.trim().split('\n').at(-1))) : reject(new Error(err || `exit ${status}`))));
  });
}

await check("a node's day read while it was going on is read again once it has passed", async () => {
  // The loan searched at 10:00 read the day up to 09:59; the sale came at
  // 15:00. Searched the next night, the day counted as settled by the clock
  // then and the half-read day was used for good: no sale found.
  const r = await searchChild(`
    const t = { id: 1, borrow_currency: 'USDC', asset: 'eth', borrow_date: '2026-11-10', borrow_amount: 10000,
      buy_date: '2026-11-10', buy_amount: 10000, buy_eth: 3, sell_date: '2026-11-10', sell_amount: 10500, sell_eth: 3 };
    log('2026-11-10T09:00:00Z', 1, USDC, OTHER, W, 10000, 6);
    fake = Date.parse('2026-11-10T10:00:00Z');
    const loan = await findStageTx(t, 'borrow', wallet);
    log('2026-11-10T15:00:00Z', 2, WETH, W, OTHER, 3, 18);
    log('2026-11-10T15:00:00Z', 2, USDC, OTHER, W, 10500, 6);
    fake = Date.parse('2026-11-11T02:00:00Z');
    const sale = await findStageTx(t, 'sell', wallet);
    console.log(JSON.stringify({ loan, sale }));
  `);
  assert.equal(r.loan.hash, `0x${'1'.padStart(64, '0')}`, JSON.stringify(r.loan));
  assert.equal(r.sale.found, true, r.sale.reason);
  assert.equal(r.sale.hash, `0x${'2'.padStart(64, '0')}`);
});

await check("a node that refuses its key is a setup problem, not a busy one", async () => {
  // Infura answers 401 in plain text: read as "not JSON-RPC", it was busy,
  // and Get onchain data waited 40 s and stopped for every wallet after it.
  const r = await searchChild(`
    const refusing = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.statusCode = 401; res.end('invalid project id\\n'); }); });
    await new Promise((ok) => refusing.listen(0, '127.0.0.1', ok));
    process.env.OPTIMISM_RPC_URL = 'http://127.0.0.1:' + refusing.address().port + '/v3/badkey';
    const t = { id: 1, borrow_currency: 'USDC', asset: 'eth', borrow_date: '2026-10-02', borrow_amount: 10000 };
    const r = await findStageTx(t, 'borrow', wallet);
    refusing.close();
    console.log(JSON.stringify(r));
  `);
  assert.equal(r.kind, 'setup', JSON.stringify(r));
  assert.doesNotMatch(r.reason, /badkey|127\.0\.0\.1/, 'the URL and its key are never said');
});

const isoShift = (iso, days) => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
// A Wednesday two to three weeks back: well past the four days a stand-in is
// marked provisional, and with business days on both sides.
let fxDay = isoShift(today, -14);
while (new Date(`${fxDay}T00:00:00Z`).getUTCDay() !== 3) fxDay = isoShift(fxDay, -1);

await check('a stand-in rate is replaced past four days old, once the real one can be had', async () => {
  // Saved on a euro day before the ECB published, with the day before's rate,
  // and no refresh got through for longer than four days: the stand-in stayed
  // for good, its marker gone, while the real rate was there to be had.
  mock.fx = { rate: 1.1 };
  const r = await fxChild(`
    const now = new Date().toISOString();
    prepare("INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, platform, borrow_fx, borrow_fx_date, fx_source, user_id, created_at, updated_at) VALUES (?, 1000, 'EURC', 4, 'aave', 1.05, ?, 'ecb', (SELECT id FROM users), ?, ?)")
      .run('${fxDay}', '${isoShift(fxDay, -1)}', now, now);
    prepare("INSERT INTO fx_rates (base, quote, date, rate, rate_date, source, fetched_at) VALUES ('EUR', 'USD', ?, 1.05, ?, 'ecb', ?)")
      .run('${fxDay}', '${isoShift(fxDay, -1)}', '${fxDay}T08:00:00.000Z');
    const first = await fx.refreshRatesNow();
    const row = prepare('SELECT borrow_fx, borrow_fx_date FROM trades').get();
    const again = await fx.refreshRatesNow();
    console.log(JSON.stringify({ filled: first?.filled ?? null, row, again }));
  `);
  assert.deepEqual(r.row, { borrow_fx: 1.1, borrow_fx_date: fxDay });
  assert.equal(r.filled, 1);
  // Settled: nothing left to ask about, so the list stays finite.
  assert.equal(r.again, null);
});

await check("the rate service's last problem, which every account reads, names no account's day", async () => {
  // It quoted the day asked about, so /api/fx/status showed one account
  // another's trade date.
  mock.fx = { rate: 1.1, stale: '2031-01-02' };
  const r = await fxChild(`
    await fx.resolveRate('EURC', '2026-03-17');
    console.log(JSON.stringify({ error: fx.fxStatus().lastError }));
  `);
  assert.ok(r.error, 'a problem was recorded');
  assert.doesNotMatch(r.error, /2026-03-17/);
  mock.fx = { rate: 1.1, stale: '2020-01-02' };
  const old = await fxChild(`
    await fx.resolveRate('EURC', '2026-03-17');
    console.log(JSON.stringify({ error: fx.fxStatus().lastError }));
  `);
  assert.ok(old.error);
  assert.doesNotMatch(old.error, /2026-03-17/);
});

await check('a rate cached more than six days before its day is asked about again', async () => {
  // 2.1.7 kept a lagging mirror's answers: a rate from two weeks before the
  // day, cached and stored as final, was served for good after the upgrade.
  mock.fx = { rate: 1.1 };
  const r = await fxChild(`
    const now = new Date().toISOString();
    const old = '${isoShift(fxDay, -13)}';
    prepare("INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, platform, borrow_fx, borrow_fx_date, fx_source, user_id, created_at, updated_at) VALUES (?, 1000, 'EURC', 4, 'aave', 1.05, ?, 'ecb', (SELECT id FROM users), ?, ?)")
      .run('${fxDay}', old, now, now);
    // Fetched ten days after its day, as 2.1.7 would have settled it.
    prepare("INSERT INTO fx_rates (base, quote, date, rate, rate_date, source, fetched_at) VALUES ('EUR', 'USD', ?, 1.05, ?, 'ecb', ?)")
      .run('${fxDay}', old, '${isoShift(fxDay, 10)}T12:00:00.000Z');
    const filled = (await fx.refreshRatesNow())?.filled ?? null;
    const row = prepare('SELECT borrow_fx, borrow_fx_date FROM trades').get();
    console.log(JSON.stringify({ filled, row }));
  `);
  assert.equal(r.filled, 1);
  assert.deepEqual(r.row, { borrow_fx: 1.1, borrow_fx_date: fxDay });
});

await check('a holiday stand-in is asked about once past the window, then settles', async () => {
  mock.fx = { rate: 1.1, holiday: fxDay };
  const r = await fxChild(`
    const now = new Date().toISOString();
    prepare("INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, platform, borrow_fx, borrow_fx_date, fx_source, user_id, created_at, updated_at) VALUES (?, 1000, 'EURC', 4, 'aave', 1.1, ?, 'ecb', (SELECT id FROM users), ?, ?)")
      .run('${fxDay}', '${isoShift(fxDay, -1)}', now, now);
    prepare("INSERT INTO fx_rates (base, quote, date, rate, rate_date, source, fetched_at) VALUES ('EUR', 'USD', ?, 1.1, ?, 'ecb', ?)")
      .run('${fxDay}', '${isoShift(fxDay, -1)}', '${fxDay}T08:00:00.000Z');
    const first = await fx.refreshRatesNow();
    const again = await fx.refreshRatesNow();
    const row = prepare('SELECT borrow_fx_date FROM trades').get();
    console.log(JSON.stringify({ asked: first !== null, again, row }));
  `);
  assert.equal(r.asked, true);
  assert.equal(r.again, null);
  assert.equal(r.row.borrow_fx_date, isoShift(fxDay, -1));
});

await check('a rate from more than six days before its day is no answer', async () => {
  // A mirror that had fallen behind answered a weekday with a rate from two
  // weeks before, and it was stored as final; a range that stopped early
  // carried its last rate over every later day.
  mock.fx = { rate: 1.1, stale: isoShift(fxDay, -13) };
  const one = await fxChild(`
    const hit = await fx.resolveRate('EURC', '${fxDay}');
    console.log(JSON.stringify({ hit, cached: fx.cachedRate('EURC', '${fxDay}'), error: fx.fxStatus().lastError }));
  `);
  assert.equal(one.hit, null);
  assert.equal(one.cached, null);
  assert.match(one.error, /too long before/);

  mock.fx = { rate: 1.1, rangeEnd: isoShift(fxDay, -7) };
  const span = await fxChild(`
    const out = await fx.resolveRange('EURC', '${isoShift(fxDay, -10)}', '${fxDay}');
    console.log(JSON.stringify(Object.fromEntries(out)));
  `);
  assert.equal(span[fxDay], undefined);
  assert.equal(span[isoShift(fxDay, -7)].rateDate, isoShift(fxDay, -7));
  assert.equal(span[isoShift(fxDay, -1)].rateDate, isoShift(fxDay, -7));
});

await check('a span of rates that lands after the ledger closed is still answered, uncached', async () => {
  // A shutdown mid-refresh: the span was asked for, then the ledger closed
  // under it. Caching it threw, and the rates in hand were lost with it.
  mock.fx = { rate: 1.1 };
  const r = await fxChild(`
    const pending = fx.resolveRange('EURC', '${isoShift(fxDay, -3)}', '${fxDay}');
    db.close();
    let days = null;
    let error = null;
    try {
      days = (await pending).size;
    } catch (e) {
      error = e.message;
    }
    console.log(JSON.stringify({ days, error }));
  `);
  assert.equal(r.error, null);
  assert.ok(r.days >= 1);
});

await check('a rate service answering with a web page is reported in words, not with the page', async () => {
  mock.fx = { rate: 1.1, html: true };
  const r = await fxChild(`
    const hit = await fx.resolveRate('EURC', '${fxDay}');
    console.log(JSON.stringify({ hit, error: fx.fxStatus().lastError }));
  `);
  assert.equal(r.hit, null);
  assert.equal(r.error, 'The rate service did not answer with rates.');
  mock.fx = { rate: 1.1 };
});

await check('a rate lookup that failed wakes a minute later on the clock that runs, whatever the wall clock does', async () => {
  // Timed by the wall clock, one 500 followed by the clock stepped back six
  // hours kept every rate asleep six hours and a minute.
  mock.fx = { rate: 1.1, status: 500 };
  const r = await fxChild(`
    const realNow = Date.now.bind(Date);
    const realMono = performance.now.bind(performance);
    const first = await fx.resolveRate('EURC', '${fxDay}');
    const asleep = fx.fxStatus().sleeping;
    Date.now = () => realNow() - 6 * 3_600_000;
    performance.now = () => realMono() + 120_000;
    console.log(JSON.stringify({ first, asleep, after: fx.fxStatus().sleeping }));
  `).finally(() => {
    mock.fx = { rate: 1.1 };
  });
  assert.equal(r.first, null);
  assert.equal(r.asleep, true, 'asleep at once');
  assert.equal(r.after, false, 'awake two minutes on');
});

await check('set-platform refuses a ledger that does not exist, and creates none', async () => {
  // Run without the service's ETHROUNDTRIP_DB, or with a typo in it, it made
  // an empty ledger there and said "Nothing to change.".
  const missing = path.join(tmp, 'nope', 'ledgr.db');
  const runIt = (...args) =>
    execFileSync(process.execPath, ['scripts/set-platform.mjs', ...args], {
      cwd: root,
      env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: missing },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  // --help answers, and opens nothing.
  assert.match(runIt('--help'), /Usage/);
  let failed = null;
  try {
    runIt();
  } catch (err) {
    failed = err;
  }
  assert.ok(failed, 'a dry run on a missing ledger should exit non-zero');
  assert.match(String(failed.stderr), /No database at .*ledgr\.db/);
  assert.equal(fs.existsSync(path.dirname(missing)), false);
});

await check('the old eth_price table is dropped at startup, its ETH price carried to market_price first', async () => {
  // Unread since market_price replaced it, and kept only for an older copy
  // sharing the file; a ledger from before market_price must not lose its
  // last ETH price, with or without the change columns it gained later.
  const boot = (file) =>
    execFileSync(process.execPath, ['--input-type=module', '-e', "const { closeDb } = await import('./db.js'); closeDb();"], {
      cwd: root,
      env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file },
      stdio: 'ignore',
    });
  for (const [name, ddl, row, change24h] of [
    ['bare', '', "(1, 3210.5, '2026-11-01T00:00:00Z')", null],
    ['full', ', change_1h REAL, change_24h REAL, change_7d REAL, change_30d REAL', "(1, 3100, '2026-11-01T00:00:00Z', 0.1, 1.5, -2, 4)", 1.5],
  ]) {
    const file = path.join(tmp, `eth-price-${name}.db`);
    const old = new Database(file);
    old.exec(`CREATE TABLE eth_price (id INTEGER PRIMARY KEY CHECK (id = 1), price REAL NOT NULL, fetched_at TEXT NOT NULL${ddl});
      INSERT INTO eth_price VALUES ${row}`);
    old.close();
    boot(file);
    boot(file);
    const db = new Database(file, { readonly: true });
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'eth_price'").get(), undefined, `${name}: eth_price still there`);
    const eth = db.prepare("SELECT price, change_24h FROM market_price WHERE market = 'ETH'").get();
    db.close();
    assert.deepEqual(eth, { price: name === 'bare' ? 3210.5 : 3100, change_24h: change24h }, name);
  }
});

await check('a new ledger is private: its folder 700, its file 600', async () => {
  // A fresh install made data/ 755 and the ledger 644, readable by any
  // account on the host.
  const file = path.join(tmp, 'fresh', 'data', 'ledger.db');
  execFileSync(process.execPath, ['--input-type=module', '-e', "const { closeDb } = await import('./db.js'); closeDb();"], {
    cwd: root,
    env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file },
    stdio: 'ignore',
  });
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

await check('set-platform: a dry run writes nothing, --apply sets Aave on the rest and keeps a set one', async () => {
  const file = path.join(tmp, 'platform.db');
  const runIt = (...args) =>
    execFileSync(process.execPath, ['scripts/set-platform.mjs', ...args], {
      cwd: root,
      env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  // Made through db.js, as the server makes one, then three trades: two with
  // no platform, one already on Ether.fi. (The script itself opens only a
  // ledger that exists.)
  execFileSync(process.execPath, ['--input-type=module', '-e', "const { closeDb } = await import('./db.js'); closeDb();"], {
    cwd: root,
    env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file },
    stdio: 'ignore',
  });
  const db = new Database(file);
  const now = new Date().toISOString();
  // Since 4.0.0 a trade needs an owner (db.js's triggers).
  const owner = db.prepare("INSERT INTO users (name, email, email_verified_at, created_at, updated_at) VALUES ('P', 'p@example.com', ?, ?, ?)")
    .run(now, now, now).lastInsertRowid;
  const add = db.prepare(`INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr,
    platform, user_id, created_at, updated_at) VALUES ('2026-08-01', 1000, 'USDC', 4, ?, ?, ?, ?)`);
  const [a, b, c] = [null, null, 'etherfi'].map((p) => Number(add.run(p, owner, now, now).lastInsertRowid));
  const platforms = () => db.prepare('SELECT platform FROM trades ORDER BY id').all().map((r) => r.platform);

  assert.match(runIt('--etherfi', String(b)), /Dry run: 2 trades would change/);
  assert.deepEqual(platforms(), [null, null, 'etherfi']);

  assert.throws(() => runIt('--etherfi', '999', '--apply'), /No trade #999/);
  assert.throws(() => runIt('--etherfi', '', '--apply'), /needs a trade id/, 'an empty value is not "none"');
  assert.throws(() => runIt('--etherfi', '007', '--apply'), /not a trade id/);
  assert.deepEqual(platforms(), [null, null, 'etherfi']);

  runIt('--etherfi', String(b), '--apply');
  assert.deepEqual(platforms(), ['aave', 'etherfi', 'etherfi'], `#${a} Aave, #${b} and #${c} Ether.fi`);
  assert.match(runIt('--apply'), /Nothing to change/);
  db.close();
  // A ledger this user cannot write is said in a sentence, as set-side says
  // it, not SQLite's stack trace.
  fs.chmodSync(file, 0o444);
  try {
    assert.throws(() => runIt(), (err) => /Cannot write .*platform\.db as this user/.test(String(err.stderr)) && !/at Database/.test(String(err.stderr)));
  } finally {
    fs.chmodSync(file, 0o600);
  }
});

await check('set-side: a dry run writes nothing, --apply marks every trade without a side Long and keeps a set one', async () => {
  const file = path.join(tmp, 'side.db');
  const runIt = (...args) =>
    execFileSync(process.execPath, ['scripts/set-side.mjs', ...args], {
      cwd: root,
      env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  // A missing ledger is refused, and none is made.
  assert.throws(() => runIt(), /No database at .*side\.db/);
  assert.equal(fs.existsSync(file), false);
  execFileSync(process.execPath, ['--input-type=module', '-e', "const { closeDb } = await import('./db.js'); closeDb();"], {
    cwd: root,
    env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file },
    stdio: 'ignore',
  });
  // Three trades: an open one and a repaid one with no side, and a short.
  const db = new Database(file);
  const now = new Date().toISOString();
  // Since 4.0.0 a trade needs an owner (db.js's triggers).
  const owner = db.prepare("INSERT INTO users (name, email, email_verified_at, created_at, updated_at) VALUES ('S', 's@example.com', ?, ?, ?)")
    .run(now, now, now).lastInsertRowid;
  const add = db.prepare(`INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr,
    platform, side, repay_date, repay_amount, user_id, created_at, updated_at) VALUES ('2026-08-01', 1000, 'USDC', 4, 'aave', ?, ?, ?, ?, ?, ?)`);
  add.run(null, null, null, owner, now, now);
  add.run(null, '2026-08-03', 1000, owner, now, now);
  add.run('short', null, null, owner, now, now);
  const sides = () => db.prepare('SELECT side FROM trades ORDER BY id').all().map((r) => r.side);

  assert.throws(() => runIt('--force'), /Unknown argument/);
  assert.match(runIt(), /Dry run: 2 trades would change/);
  assert.deepEqual(sides(), [null, null, 'short']);
  assert.match(runIt('--apply'), /Marked 2 trades as Long/);
  assert.deepEqual(sides(), ['long', 'long', 'short'], 'open and repaid alike, the short kept');
  assert.match(runIt('--apply'), /Nothing to change/);
  // A side that is neither is refused, not overwritten with Long.
  db.prepare("UPDATE trades SET side = 'Shrot' WHERE id = 3").run();
  assert.throws(() => runIt('--apply'), /#3 has side "Shrot".*Nothing was written/s);
  assert.deepEqual(sides(), ['long', 'long', 'Shrot']);
  db.close();
  // A ledger this user cannot write (the service's, run as someone else) is
  // said in a sentence, not SQLite's stack trace.
  fs.chmodSync(file, 0o444);
  try {
    assert.throws(() => runIt(), (err) => /Cannot write .*side\.db as this user/.test(String(err.stderr)) && !/at Database/.test(String(err.stderr)));
  } finally {
    fs.chmodSync(file, 0o600);
  }
});

await check("set-platform and set-side touch one account's trades: --user, and none of another's", async () => {
  // Run over a ledger of two accounts, they set the other account's
  // unrecorded trades and listed them in a dry run, and an --etherfi id
  // mistyped by one wrote the other's trade.
  const file = path.join(tmp, 'two-owners.db');
  const runIt = (name, ...args) =>
    execFileSync(process.execPath, [`scripts/${name}`, ...args], {
      cwd: root,
      env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  execFileSync(process.execPath, ['--input-type=module', '-e', "const { closeDb } = await import('./db.js'); closeDb();"], {
    cwd: root,
    env: { ...process.env, ...isolated, ETHROUNDTRIP_DB: file },
    stdio: 'ignore',
  });
  const db = new Database(file);
  const now = new Date().toISOString();
  const user = db.prepare('INSERT INTO users (name, email, email_verified_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)');
  const mine = Number(user.run('Mine', 'mine@example.com', now, now, now).lastInsertRowid);
  const theirs = Number(user.run('Theirs', 'theirs@example.com', now, now, now).lastInsertRowid);
  const add = db.prepare(`INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr,
    platform, side, user_id, created_at, updated_at) VALUES ('2026-08-01', ?, 'USDC', 4, NULL, NULL, ?, ?, ?)`);
  const a = Number(add.run(1000, mine, now, now).lastInsertRowid);
  const b = Number(add.run(2222.22, theirs, now, now).lastInsertRowid);
  const row = (id) => db.prepare('SELECT platform, side FROM trades WHERE id = ?').get(id);

  for (const name of ['set-platform.mjs', 'set-side.mjs']) {
    assert.throws(() => runIt(name), /belong to 2 accounts.*--user.*Nothing was written/s, `${name} without --user`);
    assert.throws(() => runIt(name, '--user', 'nobody@example.com'), /No account "nobody@example.com"/);
    const dry = runIt(name, '--user', 'Mine@Example.com');
    assert.match(dry, new RegExp(`#${a}\\b`));
    assert.doesNotMatch(dry, new RegExp(`#${b}\\b`), `${name}'s dry run lists none of theirs`);
  }
  // Their trade's id, named by me, is not mine to write.
  assert.throws(() => runIt('set-platform.mjs', '--user', String(mine), '--etherfi', String(b), '--apply'), new RegExp(`No trade #${b} of that account`));
  runIt('set-platform.mjs', '--user', 'mine@example.com', '--etherfi', String(a), '--apply');
  runIt('set-side.mjs', '--user=mine@example.com', '--apply');
  assert.deepEqual(row(a), { platform: 'etherfi', side: 'long' });
  assert.deepEqual(row(b), { platform: null, side: null }, 'theirs untouched');
  db.close();
});

await check('a new goal keeps a reached, unsent alert in the log as failed, not deleted', async () => {
  const t = holding();
  const first = saveAlert(t, 2400, 2500);
  // Reached and waiting to go out, as a failed send leaves it.
  prepare("UPDATE alerts SET fired_at = @now, fired_price = 2390, last_error = 'Bad Gateway' WHERE id = @id").run({
    id: first.id,
    now: new Date().toISOString(),
  });
  const second = saveAlert(t, 2300, 2390);
  const old = getAlertById(first.id);
  assert.ok(old, 'still in the log');
  assert.equal(old.status, 'failed');
  assert.equal(old.lastError, 'Bad Gateway. Replaced by a new goal before it was sent.');
  assert.equal(getAlertById(second.id).status, 'armed');
  // A goal never reached is simply replaced, as before.
  const third = saveAlert(t, 2200, 2390);
  assert.equal(getAlertById(second.id), null);
  assert.equal(getAlertById(third.id).status, 'armed');
});

/* ------------------------------------------------------- the alert message */

await check('an alert\'s lines add up to its gain, to the cent', async () => {
  // Worth now, less the dollars spent, the interest and the fees, is the Gain
  // printed under them. Built from raw floats it missed by a cent on about a
  // quarter of trades, so thirty days of loan age are tried, not one.
  const { alertMessage } = await import('../alerts.js');
  const dollars = (s) => Number(s.replace(/[$,+]/g, ''));
  for (let age = 1; age <= 30; age += 1) {
    const day = (n) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);
    // Spent unlike the loan, as a real purchase is: with the two equal, the
    // message could omit what was spent and still seem to add up.
    const t = { id: 1, platform: 'aave', borrow_currency: 'USDC', borrow_date: day(age + 1), borrow_amount: 12345.67,
      borrow_apr: 4.37, buy_date: day(age), buy_amount: 9876.54, buy_eth: 3.1234, buy_gas_usd: 1.005 };
    const text = alertMessage(t, { goal_price: 3450 }, 3450);
    const worth = dollars(text.match(/Worth now: (\$[\d,.]+)/)[1]);
    const spent = dollars(text.match(/\nSpent: ([\d,.]+) USDC\n/)[1]);
    const [, gain, interest, fees] = text.match(/Gain \(\$\): ([+-]?\$[\d,.]+) after (\$[\d,.]+) interest and (\$[\d,.]+) fees/);
    const sum = Math.round((worth - spent - dollars(interest) - dollars(fees)) * 100) / 100;
    assert.equal(sum, dollars(gain), `${age} days: ${text.split('\n').slice(-2).join(' | ')}`);
  }
  // A euro trade: Spent in dollars on the purchase day, and the move since.
  const e = { id: 2, platform: 'aave', borrow_currency: 'EURC', borrow_date: '2026-10-01', borrow_amount: 9000.27,
    borrow_apr: 3, borrow_fx: 1.0537, buy_date: '2026-10-01', buy_amount: 9000.27, buy_eth: 3.12345, buy_fx: 1.0537,
    buy_gas_usd: 2 };
  const et = alertMessage(e, { goal_price: 3300 }, 3300, { EURC: 1.1713 });
  const signed = (v) => (v.startsWith('-') ? -1 : 1) * dollars(v.replace(/^-/, ''));
  const spentUsd = dollars(et.match(/\nSpent: 9,000\.27 EURC \((\$[\d,.]+)\)\n/)[1]);
  const [, g, i, f, mv] = et.match(/Gain \(\$\): ([+-]?\$[\d,.]+) after (\$[\d,.]+) interest and (\$[\d,.]+) fees .*: ([+-]?\$[\d,.]+)\)/);
  const w = dollars(et.match(/Worth now: (\$[\d,.]+)/)[1]);
  assert.equal(Math.round((w - spentUsd - dollars(i) - dollars(f) + signed(mv)) * 100) / 100, signed(g), et);
});

await check('an alert sent late is worked out on the day its goal was reached', async () => {
  // A short of 10 ETH at 10% from 30 days ago, its goal reached 20 days ago
  // and sent only now: 10 days of interest is 0.0274 ETH, owed 10.0274 then.
  // Worked out on today, "Owed then" read 10.0822, a month's interest.
  const { alertMessage } = await import('../alerts.js');
  const day = (n) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10);
  const t = { id: 3, side: 'short', asset: 'eth', platform: 'aave', borrow_currency: 'USDC', borrow_date: day(30),
    borrow_amount: 10, borrow_apr: 10, sell_date: day(30), sell_amount: 34500, sell_eth: 10, sell_gas_usd: 0, borrow_gas_usd: 0 };
  const text = alertMessage(t, { goal_price: 3000, fired_at: `${day(20)}T12:00:00` }, 3000, {}, { when: 'then' });
  assert.match(text, /\nOwed then: 10\.0274 ETH \(0\.0274 ETH interest\)\n/);
  assert.match(text, /\nBuy back then: \$30,082\.20\n/);
  // Written now, it is today's.
  assert.match(alertMessage(t, { goal_price: 3000 }, 3000), /\nOwed now: 10\.0822 ETH/);
});

/* --------------------------------------------------------------- the bot */

// The bot answers only linked chats (tglinks.js) and keeps /watch per link
// (`telegram_watch`). Whether a chat is watching, and making a report due now.
const watchingIn = (chat) =>
  Boolean(prepare('SELECT 1 FROM telegram_watch w JOIN telegram_links l ON l.id = w.link_id WHERE l.chat_id = ?').get(String(chat)));
const dueNow = () => prepare('UPDATE telegram_watch SET next_at = ?').run(new Date(Date.now() - 1000).toISOString());

await check('/watch reports go to the chat that asked, and end when that chat is unlinked', async () => {
  // OWNER's alerts chat is ALERT_CHAT (above); 42 is their private chat, linked
  // too. TELEGRAM_CHAT_ID (-1) is no longer anybody's.
  const { unlink } = await import('../tglinks.js');
  const privateLink = linkChat(OWNER, 42, 0);
  const bot = await import('../bot.js');
  const tick = async () => {
    mock.sent.length = 0;
    mock.sentTo.length = 0;
    await bot.runBotTick();
    return mock.sentTo.slice();
  };
  const say = (chat, text, id, ageS = 0) =>
    mock.updates.push({ update_id: id, message: { chat: { id: chat }, text, date: Math.floor(Date.now() / 1000) - ageS } });

  // Something held, so reports go out; `holding()` is the sweep's own trade.
  const held = holding();
  say(42, '/watch', 1);
  assert.deepEqual(await tick(), ['42']);
  assert.match(mock.sent[0], /Watching\. The prices every .+ here until \/unwatch\./);

  dueNow();
  assert.deepEqual(await tick(), ['42'], 'the report goes where /watch was asked, not to the alerts chat');

  // Before 4.0.0 a chat taken out of the config sent its reports on to the
  // group. Now there is no group: the watch was that chat's, and unlinking it
  // ends it, so nothing goes anywhere.
  unlink(OWNER, privateLink);
  dueNow();
  assert.deepEqual(await tick(), [], 'nothing sent once the chat is unlinked');
  assert.equal(watchingIn(42), false);

  // Nothing held: the report is skipped, the watch stays on, and it resumes
  // by itself once a trade holds ETH again.
  say(ALERT_CHAT, '/watch', 2);
  assert.deepEqual(await tick(), [ALERT_CHAT]);
  const stash = prepare('SELECT id FROM trades WHERE repay_date IS NULL').all().map((r) => r.id);
  const shut = prepare('UPDATE trades SET repay_date = borrow_date, repay_amount = borrow_amount WHERE id = ?');
  for (const id of stash) shut.run(id);
  dueNow();
  assert.deepEqual(await tick(), [], 'nothing held, nothing sent');
  assert.equal(watchingIn(ALERT_CHAT), true, 'still watching');
  prepare('UPDATE trades SET repay_date = NULL, repay_amount = NULL WHERE id = ?').run(held.id);
  dueNow();
  assert.deepEqual(await tick(), [ALERT_CHAT], 'held again, sent again');

  // Typed while the app was down for a quarter of an hour: still a stop. An
  // old /unwatch was skipped as stale, and the reports went on.
  say(ALERT_CHAT, '/unwatch', 3, 900);
  await tick();
  dueNow();
  assert.deepEqual(await tick(), [], 'stopped');
  assert.equal(watchingIn(ALERT_CHAT), false);

  // A chat linked to no account is not answered, TELEGRAM_CHAT_ID's included.
  say(-1, '/watch', 4);
  say(-1, '/holding', 5);
  assert.deepEqual(await tick(), []);
  assert.equal(watchingIn(-1), false);
  // But a bare /start there is told how to link it, once, even after other
  // commands: it was answered only as a chat's first message of the run.
  say(-1, '/start', 6);
  assert.deepEqual(await tick(), ['-1'], 'a /start after other commands is told how to link');
  assert.match(mock.sent[0], /not linked to an ETH Roundtrip account/);
  say(-1, '/start', 7);
  assert.deepEqual(await tick(), [], 'once per chat');
});

await check('/holding counts a part-sold trade as holding what it kept, and its move adds up', async () => {
  const { holdingText, holdingMessage } = await import('../report.js');
  // 4 ETH bought, 1 sold, not repaid: the card reads "Still held" 3 ETH.
  const now = new Date().toISOString();
  const id = prepare(`
    INSERT INTO trades (borrow_date, borrow_amount, borrow_currency, borrow_apr, buy_date, buy_amount, buy_eth,
                        buy_gas_usd, sell_date, sell_amount, sell_eth, sell_gas_usd, platform, user_id, created_at, updated_at)
    VALUES (@d, 10000, 'USDC', 4, @d, 10000, 4, 3, @d, 3000, 1, 2, 'aave', @owner, @now, @now)
  `).run({ d: today, now, owner: OWNER }).lastInsertRowid;
  const text = await holdingMessage(OWNER);
  assert.match(text, new RegExp(`#${id}\\s+Aave\\s+3\\.0000 ETH`));

  // Two euro positions whose moves print -$1,207.24 and -$1,207.66: the line
  // under the total names their sum as printed, -$2,414.90.
  const eur = (n, amt) => ({ id: n, borrow_currency: 'EURC', platform: 'aave', borrow_amount: amt, borrow_apr: 4,
    borrow_date: today, buy_date: today, buy_amount: amt, buy_eth: 3, buy_gas_usd: 2, borrow_fx: 1.0505, buy_fx: 1.0505 });
  assert.match(holdingText([eur(1, 10002), eur(2, 10005.5)], { ETH: 3000 }, { EURC: 1.1712 }), /-\$2,414\.90 of it from the move/);
});

await check('/holding heads its rows with their sum as printed, and fits Telegram however long', async () => {
  const { holdingText } = await import('../report.js');
  const row = (id, eth, over = {}) => ({ id, platform: 'aave', borrow_currency: 'USDC', borrow_amount: 5000,
    borrow_apr: 4, borrow_date: today, buy_date: today, buy_amount: 5000, buy_eth: eth, buy_gas_usd: 2, ...over });
  // 1.23455 and 2.23455 print 1.2346 and 2.2346; summed raw they read 3.4691.
  assert.match(holdingText([row(1, 1.23455), row(2, 2.23455)], { ETH: 3000 }, {}), /3\.4692 ETH/);

  // 150 seven-figure euro positions at an hour-old price: every line above the
  // table at its longest. Counted as Telegram counts it, tags out.
  const big = Array.from({ length: 150 }, (_, i) => row(i + 1, 2.5, {
    borrow_currency: 'EURC', borrow_amount: 1234567.89, buy_amount: 1234567.89, borrow_fx: 1.0512, buy_fx: 1.0512 }));
  const text = holdingText(big, { ETH: 2999.99 }, { EURC: 1.1712 }, { ages: { ETH: 3 * 3_600_000 } });
  const visible = text.replace(/<[^>]+>/g, '').replace(/&(?:lt|gt|amp);/g, '_').length;
  assert.ok(visible <= 4096, `${visible} characters`);
  assert.match(text, /and \d+ more<\/pre>$/);
});

await check('/unwatch past the ten-command limit of a batch still stops the reports', async () => {
  const bot = await import('../bot.js');
  const date = Math.floor(Date.now() / 1000);
  const say = (id, text, chat = ALERT_CHAT) => mock.updates.push({ update_id: id, message: { chat: { id: chat }, text, date } });
  say(5000, '/watch');
  await bot.runBotTick();
  assert.equal(watchingIn(ALERT_CHAT), true);
  // Ten commands and then the stop, in one batch: the stop is the eleventh.
  for (let i = 1; i <= 10; i += 1) say(5000 + i, '/price');
  say(5011, '/unwatch');
  // The cap is per chat: shared, one account's ten /price dropped the next
  // command of another account's chat for good.
  const other = addUser('capped@example.com');
  linkChat(other, 77);
  say(5012, '/price', 77);
  mock.sent.length = 0;
  mock.sentTo.length = 0;
  await bot.runBotTick();
  assert.equal(watchingIn(ALERT_CHAT), false);
  assert.ok(mock.sent.some((m) => /^Stopped\./.test(m)));
  assert.ok(mock.sentTo.includes('77'), 'another chat\'s command is answered past this one\'s ten');
});

await check('ETHROUNDTRIP_BOT_POLL_S is clamped to 1-50 seconds; only a blank or a non-number is the default', async () => {
  const { pollSeconds } = await import('../bot.js');
  // 0, and anything rounding to it, fell through to the default of 50, while
  // -5 was clamped to 1.
  assert.equal(pollSeconds('0'), 1);
  assert.equal(pollSeconds('0.4'), 1);
  assert.equal(pollSeconds('-5'), 1);
  assert.equal(pollSeconds('20'), 20);
  assert.equal(pollSeconds('900'), 50);
  assert.equal(pollSeconds(undefined), 50);
  assert.equal(pollSeconds(' '), 50);
  assert.equal(pollSeconds('soon'), 50);
});

await check('an /unwatch that a later /watch replaced does not stop the reports', async () => {
  const bot = await import('../bot.js');
  const now = Math.floor(Date.now() / 1000);
  const say = (id, text, ageS = 0, chat = ALERT_CHAT) =>
    mock.updates.push({ update_id: id, message: { chat: { id: chat }, text, date: now - ageS } });
  const watching = () => watchingIn(ALERT_CHAT);
  const stopped = () => mock.sent.some((m) => /^Stopped\./.test(m));
  say(5100, '/watch');
  await bot.runBotTick();
  assert.equal(watching(), true);

  // Both typed while the app was down: the stop, then /watch again. The old
  // stop was applied and the /watch skipped as stale.
  say(5101, '/unwatch', 3000);
  say(5102, '/watch', 2400);
  mock.sent.length = 0;
  await bot.runBotTick();
  assert.equal(watching(), true, 'the last word was /watch');
  assert.ok(!stopped());

  // Past the cap: ten commands, the stop, then /watch again.
  for (let i = 1; i <= 10; i += 1) say(5102 + i, '/price');
  say(5113, '/unwatch');
  say(5114, '/watch');
  mock.sent.length = 0;
  await bot.runBotTick();
  assert.equal(watching(), true, 'the last word was /watch');
  assert.ok(!stopped());

  // A stop that is the last word still stops, however old.
  say(5115, '/watch', 3000);
  say(5116, '/unwatch', 2400);
  mock.sent.length = 0;
  await bot.runBotTick();
  assert.equal(watching(), false);
  assert.ok(stopped());

  // The last word is each chat's own: another account's /watch after this
  // chat's old /unwatch made the stop stale, and the reports went on.
  say(5117, '/watch');
  await bot.runBotTick();
  say(5118, '/unwatch', 3000);
  say(5119, '/watch', 0, 77);
  mock.sent.length = 0;
  await bot.runBotTick();
  assert.equal(watching(), false, 'this chat\'s last word was /unwatch');
  assert.ok(stopped());
  assert.equal(watchingIn(77), true);
});

await check("a chat unlinked, or its account switched off, while a batch is answered gets nothing more of that account's", async () => {
  // Each chat's link was read once for the batch, and the batch answers one
  // command after another: a /holding after the unlink still went to the chat
  // with the positions of the account that had just let it go.
  const { unlink, setWatch } = await import('../tglinks.js');
  const bot = await import('../bot.js');
  const date = Math.floor(Date.now() / 1000);
  const say = (id, text, chat) => mock.updates.push({ update_id: id, message: { chat: { id: chat }, text, date } });
  const who = addUser('leaving@example.com');
  holding(who);
  const link = linkChat(who, 91, 1);
  say(6001, '/price', 91);
  say(6002, '/holding', 91);
  mock.sent.length = 0;
  mock.sentTo.length = 0;
  mock.tgDuring = () => unlink(who, link);
  await bot.runBotTick();
  mock.tgDuring = null;
  assert.deepEqual(mock.sentTo.filter((c) => c === '91'), ['91'], 'the /price before the unlink, and nothing after it');

  // /watch the same way: the list is read once per tick, before every send,
  // and an account switched off during an earlier report still got its own.
  const off = addUser('switched@example.com');
  holding(off);
  holding();
  const first = linkChat(OWNER, 93, 0);
  const second = linkChat(off, 94, 1);
  setWatch(first, true, 60_000);
  setWatch(second, true, 60_000);
  prepare('UPDATE telegram_watch SET next_at = ? WHERE link_id = ?').run(new Date(Date.now() - 2000).toISOString(), first);
  prepare('UPDATE telegram_watch SET next_at = ? WHERE link_id = ?').run(new Date(Date.now() - 1000).toISOString(), second);
  mock.sent.length = 0;
  mock.sentTo.length = 0;
  mock.tgDuring = () => prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(new Date().toISOString(), off);
  await bot.runBotTick();
  mock.tgDuring = null;
  assert.ok(mock.sentTo.includes('93'));
  assert.ok(!mock.sentTo.includes('94'), 'no report to a switched-off account');
  setWatch(first, false);
});

await check('a linked group upgraded to a supergroup keeps its link, from its service message or a refused send', async () => {
  // The upgrade changes the chat's id. Left on the old one, the new group's
  // commands were ignored as not linked and every alert was refused as a setup
  // error, put back uncounted, forever.
  const { sendFollowing, newLinkCode, openCodeExpiry } = await import('../tglinks.js');
  const bot = await import('../bot.js');
  const who = addUser('upgraded@example.com');
  const chatOf = (id) => prepare('SELECT chat_id, kind, alerts FROM telegram_links WHERE id = ?').get(id);
  const told = linkChat(who, -700, 1);
  mock.updates.push({ update_id: 7001, message: { chat: { id: -700, type: 'group' }, migrate_to_chat_id: -100700, date: Math.floor(Date.now() / 1000) } });
  await bot.runBotTick();
  assert.deepEqual({ ...chatOf(told) }, { chat_id: '-100700', kind: 'supergroup', alerts: 1 });

  const refused = linkChat(addUser('upgraded2@example.com'), -701, 1);
  mock.sent.length = 0;
  mock.sentTo.length = 0;
  mock.tg.push([400, 'Bad Request: group chat was upgraded to a supergroup chat', { migrate_to_chat_id: -100701 }]);
  const sent = await sendFollowing('Alert', { chatId: '-701' });
  assert.equal(sent.ok, true);
  assert.deepEqual(mock.sentTo, ['-100701']);
  assert.equal(chatOf(refused).chat_id, '-100701');

  // The page tells its own code from a newer one by the expiry the server
  // holds, so the one answered must be the one stored.
  const made = newLinkCode(who);
  assert.equal(openCodeExpiry(who), made.expiresAt);
});

/* ------------------------------------------------------------------ the end */

closeDb();
await new Promise((r) => mockServer.close(r));
fs.rmSync(tmp, { recursive: true, force: true });

if (process.exitCode) warn(`\n${passed} passed, some failed.`);
else say(`ok - ${passed} server checks`);
process.exit(process.exitCode ?? 0);

#!/usr/bin/env node
/**
 * Retakes every screenshot of the Online Docs (public/docs/img), light and dark.
 *
 *   node scripts/shoot-docs.mjs            take them all
 *   node scripts/shoot-docs.mjs --serve    only start the demo ledger, to look around
 *
 * The real server runs on a free port against a database in a temporary folder,
 * filled with made-up trades; prices, rates and Telegram are a mock on loopback.
 * Nothing touches the network or data/myaave.db. The pictures are taken by
 * headless Google Chrome over its DevTools protocol, with Node's own WebSocket,
 * so there is nothing to install (Node 22 or later).
 *
 * Retake them after a change to a screen the docs show. A shot that cannot find
 * what it is told to stops the run, so a renamed control is noticed here rather
 * than shipped as a picture of the wrong thing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'public', 'docs', 'img');
const serveOnly = process.argv.includes('--serve');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ethroundtrip-docs-'));
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const DEMO = { name: 'Demo User', email: 'demo@example.com', password: 'docs demo pass 2026' };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------- mocks */

const PRICES = {
  bitcoin: [97250, 0.2, 1.4, 4.1],
  'wrapped-bitcoin': [97180, 0.2, 1.4, 4.1],
  ethereum: [3180.4, 0.1, 2.2, 6.3],
  solana: [151.2, -0.2, -0.9, 3.5],
  'phantom-staked-sol': [167.85, -0.2, -0.9, 3.6],
};

const mock = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  req.resume();
  req.on('end', () => {
    if (req.url.startsWith('/coins/markets')) {
      return res.end(
        JSON.stringify(
          Object.entries(PRICES).map(([id, [price, h1, h24, d7]]) => ({
            id,
            current_price: price,
            price_change_percentage_1h_in_currency: h1,
            price_change_percentage_24h_in_currency: h24,
            price_change_percentage_7d_in_currency: d7,
          })),
        ),
      );
    }
    const history = req.url.match(/^\/coins\/([^/]+)\/history/);
    if (history) return res.end(JSON.stringify({ id: history[1], market_data: { current_price: { usd: PRICES[history[1]]?.[0] ?? 1 } } }));
    if (req.url.includes('/getMe')) return res.end('{"ok":true,"result":{"username":"ETHRoundtripDemoBot"}}');
    if (req.url.includes('/sendMessage')) return res.end('{"ok":true,"result":{}}');
    return res.end('{}');
  });
});

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

/* ------------------------------------------------------------------ server */

async function startLedger() {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const MOCK = `http://127.0.0.1:${mock.address().port}`;
  // A fixed port only to look around with --serve.
  const port = Number(process.env.DOCS_PORT) || (await freePort());
  const base = `http://localhost:${port}`;
  const mail = path.join(tmp, 'mail');
  const config = path.join(tmp, 'config.env');
  fs.mkdirSync(mail);
  fs.writeFileSync(config, `REGISTRATION_ENABLED=true\nTELEGRAM_BOT_TOKEN=000:demo\nAPP_BASE_URL=${base}\n`);
  const db = path.join(tmp, 'docs.db');

  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TZ: 'Europe/Rome',
    PORT: String(port),
    ETHROUNDTRIP_DB: db,
    ETHROUNDTRIP_CONFIG: config,
    ETHROUNDTRIP_MAIL_DIR: mail,
    ETHROUNDTRIP_ETH_URL: MOCK,
    ETHROUNDTRIP_TELEGRAM_URL: MOCK,
    ETHROUNDTRIP_FX_OFFLINE: '1',
    ETHROUNDTRIP_BOT_OFF: '1',
  };
  const server = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  for (let i = 0; ; i += 1) {
    await wait(100);
    if (await fetch(`${base}/api/version`).then((r) => r.ok, () => false)) break;
    assert.ok(i < 100 && server.exitCode === null, `the server did not start:\n${log}`);
  }
  return { base, db, mail, server };
}

/* -------------------------------------------------------------------- seed */

async function seed({ base, db, mail }) {
  let cookie = '';
  const api = async (method, url, body) => {
    const r = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: body && JSON.stringify(body),
    });
    const set = r.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const data = await r.json().catch(() => ({}));
    assert.ok(r.ok, `${method} ${url}: ${r.status} ${data.error ?? ''}`);
    return data;
  };

  await api('POST', '/api/auth/register', { ...DEMO, confirm: DEMO.password });
  let link = '';
  for (let i = 0; !link; i += 1) {
    assert.ok(i < 50, 'no sign-up mail was written');
    await wait(100);
    const file = fs.readdirSync(mail)[0];
    if (file) link = JSON.parse(fs.readFileSync(path.join(mail, file), 'utf8')).link;
  }
  await api('POST', '/api/auth/verify', { token: link.split('#verify=')[1], password: DEMO.password });

  const main = await api('POST', '/api/wallets', { name: 'Main wallet', network: 'ethereum', address: '0x4f3a1c9e7b2d8a6f0c5e9b1d3a7f2c8e6b4d0a19' });
  await api('POST', '/api/wallets', { name: 'Phantom', network: 'solana', address: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' });
  const wallet = main.wallet?.id ?? main.id;

  // One trade per line of the docs: the loan, then what was done with it.
  const trade = async (loan, ...stages) => {
    const made = await api('POST', '/api/trades', { side: 'long', borrow_currency: 'USDC', ...loan });
    const id = made.id ?? made.trade?.id;
    for (const s of stages) await api('PATCH', `/api/trades/${id}`, s);
    return id;
  };

  await trade(
    { platform: 'aave', borrow_date: '2025-05-02', borrow_amount: '8000', borrow_apr: '6' },
    { asset: 'eth', buy_date: '2025-05-02', buy_amount: '8000', buy_eth: '3.2', buy_gas_usd: '5' },
    { sell_date: '2025-06-03', sell_eth: '3.2', sell_amount: '8720', sell_gas_usd: '5' },
    { repay_date: '2025-06-03', repay_amount: '8042.08' },
  );
  await trade(
    { platform: 'kamino', borrow_date: '2026-07-06', borrow_amount: '4000', borrow_apr: '6' },
    { asset: 'sol', buy_date: '2026-07-06', buy_amount: '4000', buy_eth: '28' },
    { sell_date: '2026-08-03', sell_eth: '28', sell_amount: '3790' },
    { repay_date: '2026-08-03', repay_amount: '4018.41' },
  );
  // The sample the docs follow from start to end.
  const sample = await trade(
    { platform: 'aave', borrow_date: '2026-09-01', borrow_amount: '10000', borrow_apr: '5', wallet_id: wallet },
    { asset: 'eth', buy_date: '2026-09-01', buy_amount: '10000', buy_eth: '4', buy_gas_usd: '4' },
    { sell_date: '2026-10-01', sell_eth: '4', sell_amount: '11200', sell_gas_usd: '4' },
    { repay_date: '2026-10-01', repay_amount: '10041.10', repay_gas_usd: '2' },
  );
  const short = await trade(
    { platform: 'aave', side: 'short', asset: 'eth', borrow_date: '2026-10-05', borrow_amount: '2', borrow_apr: '2.5', borrow_currency: undefined, wallet_id: wallet },
    { sell_date: '2026-10-05', sell_eth: '2', sell_amount: '7000', sell_gas_usd: '4', borrow_currency: 'USDC' },
    { buy_date: '2026-10-20', buy_eth: '2.0021', buy_amount: '6300', buy_gas_usd: '4' },
    { repay_date: '2026-10-20', repay_amount: '2.0021' },
  );
  const held = await trade(
    { platform: 'aave', borrow_date: '2026-11-10', borrow_amount: '6000', borrow_apr: '5.2', borrow_currency: 'USDT', wallet_id: wallet },
    { asset: 'eth', buy_date: '2026-11-10', buy_amount: '6000', buy_eth: '2', buy_gas_usd: '3' },
  );
  const btc = await trade(
    { platform: 'morpho', borrow_date: '2026-11-20', borrow_amount: '9500', borrow_apr: '4.8' },
    { asset: 'cbbtc', buy_date: '2026-11-20', buy_amount: '9500', buy_eth: '0.1', buy_gas_usd: '5' },
  );
  await trade({ platform: 'etherfi', borrow_date: '2026-12-10', borrow_amount: '3000', borrow_apr: '4.5' });

  await api('PUT', `/api/trades/${held}/alert`, { kind: 'price', value: '3500', market: 'ETH' });
  await api('PUT', `/api/trades/${btc}/alert`, { kind: 'gain_usd', value: '600', market: 'BTC' });

  // A linked chat is made by writing to the bot, which the mock cannot do.
  const ledger = new Database(db);
  ledger.prepare('INSERT INTO telegram_links (user_id, chat_id, title, kind, alerts, created_at) VALUES (1, ?, ?, ?, 1, ?)').run('1000001', DEMO.name, 'private', new Date().toISOString());
  ledger.close();

  return { cookie, ids: { sample, short, held, btc } };
}

/* -------------------------------------------------------------------- main */

const ledger = await startLedger();
let stopped = null;
// Waits for the server to go before the folder is removed: closing its ledger
// writes to it, and the folder was made again. Each run's ledger and Chrome
// profile were left behind; nine were found.
const stop = () =>
  (stopped ??= (async () => {
    const gone = ledger.server.exitCode === null ? new Promise((r) => ledger.server.once('exit', r)) : null;
    ledger.server.kill('SIGTERM');
    mock.close();
    if (gone) await Promise.race([gone, wait(15_000)]);
    // A few times over: Chrome's helpers go on writing its profile for a moment
    // after it exits, and made the folder again behind a single remove.
    for (let i = 0; i < 10 && fs.existsSync(tmp); i += 1) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
      } catch {
        /* still in use; tried again below */
      }
      await wait(300);
    }
  })());
// SIGTERM and SIGHUP too: stopped by its PID, as a scratch server is, the
// script went and left its server running, orphaned, on the port.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, async () => {
    await stop();
    process.exit(0);
  });
}

try {
  const demo = await seed(ledger);
  if (serveOnly) {
    console.log(`Demo ledger on ${ledger.base}/login - ${DEMO.email}, password "${DEMO.password}"`);
    console.log(`Trades: ${JSON.stringify(demo.ids)}. Ctrl+C to stop.`);
  } else {
    const { shoot } = await import('./shoot-docs-screens.mjs');
    await shoot({ base: ledger.base, demo, out, tmp, chrome: CHROME });
    await stop();
  }
} catch (err) {
  await stop();
  throw err;
}

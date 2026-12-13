/**
 * The pictures of the Online Docs: what each one shows, and the few lines of
 * DevTools protocol that take it. Run through scripts/shoot-docs.mjs, which
 * starts the demo ledger these are pictures of.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// The year the demo ledger's trades are dated in (scripts/shoot-docs.mjs).
const SEED_YEAR = '2026';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const q = JSON.stringify;

/** A card of Settings, found by its title's id. */
const acct = (key) => `document.getElementById('acct-${key}-title').closest('section')`;
const one = (selector) => `document.querySelector(${q(selector)})`;

/**
 * One picture each. `url` to open, `steps` run in the page (each a script, or
 * `{ wait }` for an expression to become true), and `frame`: the elements the
 * picture is cut around. `height` cuts a long page off; `width` is the window's.
 */
const shots = (demo) => [
  { name: 'signin', url: '/login', signedOut: true, width: 640, frame: [one('.auth__brand'), one('#auth-mount'), one('#auth-links')] },
  { name: 'register', url: '/login#register', signedOut: true, width: 640, frame: [one('.auth__brand'), one('#auth-mount'), one('#auth-links')] },
  {
    name: 'overview',
    url: '/app',
    width: 1340,
    height: 790,
    frame: [one('.header'), one('#trades-years'), one('.hero'), one('#view-trades')],
    pad: 0,
  },
  {
    name: 'new-trade',
    url: '/app',
    width: 1100,
    steps: [`document.getElementById('new-trade').click()`, { wait: `!document.getElementById('new-trade-card').hidden` }],
    frame: [one('#new-trade-card')],
  },
  {
    name: 'trade-cards',
    url: '/app',
    width: 1340,
    steps: [`${one(`tr.row[data-trade="${demo.ids.sample}"]`)}.click()`, { wait: `!!${one('tr.detail')}` }],
    frame: [one(`tr.row[data-trade="${demo.ids.sample}"]`), one('tr.detail')],
  },
  {
    name: 'short-cards',
    url: '/app',
    width: 1340,
    steps: [`${one(`tr.row[data-trade="${demo.ids.short}"]`)}.click()`, { wait: `!!${one('tr.detail')}` }],
    frame: [one(`tr.row[data-trade="${demo.ids.short}"]`), one('tr.detail')],
  },
  {
    name: 'alert',
    url: '/app',
    width: 1100,
    viewport: 1100,
    steps: [
      `${one(`tr.row[data-trade="${demo.ids.held}"]`)}.click()`,
      { wait: `!!${one(`tr.detail [data-alert-trade="${demo.ids.held}"]`)}` },
      `${one(`tr.detail [data-alert-trade="${demo.ids.held}"]`)}.click()`,
      { wait: `!!${one('#alert-dialog [data-alert-kind="gain_usd"]')}` },
      `${one('#alert-dialog [data-alert-kind="gain_usd"]')}.click()`,
      `const i = ${one('#alert-dialog [data-alert-goal] input')}; i.value = '500'; i.dispatchEvent(new Event('input', { bubbles: true }))`,
      { wait: `${one('#alert-dialog [data-alert-preview]')}?.textContent.includes('Gain')` },
      `document.activeElement.blur()`,
    ],
    frame: [one('#alert-dialog')],
    pad: 0,
  },
  { name: 'alerts', url: '/app#alerts', width: 1100, frame: [one('#view-alerts')] },
  { name: 'stats', url: '/app#stats', width: 1340, height: 900, frame: [one('#view-stats')] },
  { name: 'wallets', url: '/app#wallets', width: 1100, height: 900, frame: [one('#view-wallets')] },
  {
    name: 'telegram',
    url: '/app#account',
    width: 900,
    steps: [
      { wait: `!!${one('#view-account')}?.textContent.includes('Link another chat')` },
      // The server refuses a second link code within a few seconds, and the
      // light picture's was just made.
      { pause: 4000 },
      `[...document.querySelectorAll('#view-account button')].find((b) => b.textContent.trim() === 'Link another chat').click()`,
      { wait: `document.querySelectorAll('.acct-qr__img').length === 2` },
      // The demo codes are dead and the bot is not real: blurred, so nobody
      // scans a picture and lands in a stranger's chat.
      `for (const s of document.querySelectorAll('.acct-qr__img')) s.style.filter = 'blur(3px)'`,
      `document.activeElement.blur()`,
    ],
    frame: [acct('telegram')],
  },
  {
    name: 'settings',
    url: '/app#account',
    width: 900,
    steps: [{ wait: `!!document.getElementById('acct-sessions-title') || !!document.getElementById('acct-devices-title')` }],
    frame: [acct('passkeys')],
  },
];

async function devtools(chrome, profile) {
  const child = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', 'about:blank'], {
    stdio: 'ignore',
  });
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; !fs.existsSync(portFile) || !fs.readFileSync(portFile, 'utf8').includes('\n'); i += 1) {
    assert.ok(i < 200, `Chrome did not start: ${chrome}`);
    await wait(100);
  }
  const [port, route] = fs.readFileSync(portFile, 'utf8').split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${port}${route}`);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('Chrome refused the DevTools connection'));
  });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    const waiting = pending.get(msg.id);
    if (!waiting) return;
    pending.delete(msg.id);
    if (msg.error) waiting.reject(new Error(`${waiting.method}: ${msg.error.message}`));
    else waiting.resolve(msg.result);
  };
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      id += 1;
      pending.set(id, { resolve, reject, method });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  return {
    send,
    // Waits for Chrome to go: still writing its profile, it kept the run's
    // folder from being removed.
    close: () => {
      ws.close();
      if (child.exitCode !== null) return Promise.resolve();
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      return Promise.race([gone, wait(5000)]);
    },
  };
}

export async function shoot({ base, demo, out, tmp, chrome }) {
  fs.mkdirSync(out, { recursive: true });
  const browser = await devtools(chrome, path.join(tmp, 'chrome'));
  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  // A misspelled name retook nothing and still ended as if it had.
  const names = shots(demo).map((s) => s.name);
  const unknown = only.filter((n) => !names.includes(n));
  if (unknown.length) {
    await browser.close();
    throw new Error(`No shot named ${unknown.join(', ')}. The shots: ${names.join(', ')}.`);
  }
  try {
    for (const theme of ['light', 'dark']) {
      for (const shot of shots(demo)) {
        if (only.length && !only.includes(shot.name)) continue;
        // A browser of its own for each, so no picture carries the last one's
        // open rows or windows.
        const { browserContextId } = await browser.send('Target.createBrowserContext');
        const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId });
        const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
        const page = (method, params) => browser.send(method, params, sessionId);
        const run = async (expression) => {
          const r = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
          assert.ok(!r.exceptionDetails, `${shot.name}: ${r.exceptionDetails?.exception?.description}\n  in ${expression}`);
          return r.result.value;
        };
        const until = async (expression) => {
          for (let i = 0; i < 80; i += 1) {
            if (await run(`(() => { try { return Boolean(${expression}); } catch { return false; } })()`)) return;
            await wait(100);
          }
          assert.fail(`${shot.name} (${theme}): never came true: ${expression}`);
        };
        const size = (width, height) => page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: false });

        await page('Page.enable');
        await page('Network.enable');
        await size(shot.width, shot.viewport ?? 900);
        await page('Page.addScriptToEvaluateOnNewDocument', {
          source: `localStorage.setItem('ethroundtrip-theme', ${q(theme)}); localStorage.setItem('ethroundtrip-stats-open', '[]');`,
        });
        if (!shot.signedOut) {
          const [name, value] = demo.cookie.split('=');
          await page('Network.setCookie', { name, value, url: base, httpOnly: true });
        }
        await page('Page.navigate', { url: `${base}${shot.url}` });
        await until(
          shot.signedOut
            ? `document.querySelector('#auth-mount form')`
            : // Only the Trades view draws the rows; the others say Loading until
              // the ledger is read.
              shot.url === '/app'
              ? `document.querySelector('#price-ticker')?.children.length && document.querySelector('tr.row[data-trade]')`
              : `document.querySelector('#price-ticker')?.children.length && !/Loading/.test(document.querySelector('main')?.innerText ?? 'Loading')`,
        );
        await run('document.fonts.ready.then(() => true)');
        // The demo trades are dated in SEED_YEAR, and the Trades and Stats tabs
        // open on the current year: from 2027 the sample was not drawn and the
        // run stopped on it. Their year tab is pressed when it is not already.
        if (!shot.signedOut) {
          const pressed = await run(`(() => {
            const tab = document.querySelector('[data-trades-year="${SEED_YEAR}"], [data-stats-year="${SEED_YEAR}"]');
            if (!tab || tab.classList.contains('is-active')) return false;
            tab.click();
            return true;
          })()`);
          if (pressed) await wait(400);
        }
        for (const step of shot.steps ?? []) {
          if (typeof step === 'string') await run(`{ ${step} }`);
          else if (step.pause) await wait(step.pause);
          else await until(step.wait);
        }
        // For the logos, the sparklines of the page's own fades, and the toast.
        await wait(700);
        await run('window.scrollTo(0, 0)');

        const pad = shot.pad ?? 12;
        const box = await run(`(() => {
          const boxes = [${shot.frame.join(',')}].map((el) => el.getBoundingClientRect()).filter((r) => r.width && r.height);
          const x = Math.min(...boxes.map((r) => r.left)) - ${pad};
          const y = Math.min(...boxes.map((r) => r.top)) + scrollY - ${pad};
          return {
            x: Math.max(0, x),
            y: Math.max(0, y),
            width: Math.min(innerWidth, Math.max(...boxes.map((r) => r.right)) + ${pad}) - Math.max(0, x),
            height: Math.max(...boxes.map((r) => r.bottom)) + scrollY + ${pad} - Math.max(0, y),
          };
        })()`);
        if (shot.height) box.height = Math.min(box.height, shot.height);
        const { data } = await page('Page.captureScreenshot', {
          format: 'webp',
          quality: 82,
          captureBeyondViewport: !shot.viewport,
          clip: { ...box, scale: 0.75 },
        });
        const file = path.join(out, `${shot.name}-${theme}.webp`);
        fs.writeFileSync(file, Buffer.from(data, 'base64'));
        console.log(`${path.basename(file)}  ${Math.round(box.width * 1.5)}x${Math.round(box.height * 1.5)}  ${Math.round(fs.statSync(file).size / 1024)} KB`);
        await browser.send('Target.disposeBrowserContext', { browserContextId });
      }
    }
  } finally {
    await browser.close();
  }
}

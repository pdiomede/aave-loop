#!/usr/bin/env node
/**
 * Checks for lib/statement.js: the two-page PDF behind the Statement button on
 * Stats. `npm run check` runs them after the input checks.
 *
 * The file is the very one the browser runs (it is served from
 * /lib/statement.js), so a statement built here is the one a click downloads.
 * The PDF is written by hand, so the first checks are that it is one: every
 * cross-reference offset lands on its object, each stream is the length it
 * says, and the page tree holds the two pages. The rest read the text the page sets - every
 * string is a literal `(...) Tj` - against figures worked out by hand.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { statsYear } from '../lib/calc.js';
import { LOGO } from '../lib/logo.js';
import { logoFromPng } from './make-logo.mjs';
import { statementPdf, statementFileName, pdfString, closedTrades, textWidth } from '../lib/statement.js';

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}\n  ${err.message.split('\n').join('\n  ')}`);
    process.exitCode = 1;
  }
}

const AS_OF = '2026-10-07';
// latin1, a byte to a character: a spread of every byte as arguments would
// overflow the call stack on a large enough file.
const text = (bytes) => new TextDecoder('latin1').decode(bytes);
const build = (trades, year = '2026', asOf = AS_OF) =>
  text(statementPdf(trades.filter((t) => statsYear(t, asOf) === year), year, asOf));
// A string the page sets, as it appears in the content stream.
const shows = (pdf, s) => pdf.includes(`${pdfString(s)} Tj`);

// A dollar loan bought and sold the same way: borrowed and spent `loan` on
// 4 ETH, sold for `proceeds`, repaid the principal at 0% on the day it sold.
let nextId = 1;
const trade = ({ loan, proceeds, buyGas, sellGas, month = '03', currency = 'USDT', open = false, ...over }) => ({
  id: nextId++,
  borrow_currency: currency,
  borrow_date: `2026-${month}-01`,
  borrow_amount: loan,
  borrow_apr: 0,
  borrow_gas_usd: 0,
  buy_date: `2026-${month}-01`,
  buy_amount: loan,
  buy_eth: 4,
  buy_gas_usd: buyGas,
  ...(open
    ? {}
    : {
        sell_date: `2026-${month}-11`,
        sell_amount: proceeds,
        sell_eth: 4,
        sell_gas_usd: sellGas,
        repay_date: `2026-${month}-11`,
        repay_amount: loan,
        repay_gas_usd: 0,
      }),
  ...over,
});

/* ------------------------------------------------------------- the module */

check('lib/statement.js imports calc.js and the logo, nothing else', () => {
  const src = readFileSync(new URL('../lib/statement.js', import.meta.url), 'utf8');
  const imports = [...src.matchAll(/^\s*import\s[^;]*?from\s+'([^']+)'/gm)].map((m) => m[1]);
  assert.deepEqual(imports, ['./calc.js', './logo.js']);
  assert.doesNotMatch(src, /\bimport\s*\(/);
  const logo = readFileSync(new URL('../lib/logo.js', import.meta.url), 'utf8');
  assert.doesNotMatch(logo, /^\s*import\s/m, 'the logo is data alone');
});

check('lib/logo.js is the logo the app shows, not an older copy', () => {
  const png = readFileSync(new URL('../public/ETHRoundtrip_logo_96.png', import.meta.url));
  assert.deepEqual(LOGO, logoFromPng(png), 'run node scripts/make-logo.mjs');
});

check('the logo is drawn, clipped round, from its image object', () => {
  const pdf = build([trade({ loan: 1000, proceeds: 1100, buyGas: 1, sellGas: 1 })]);
  // One image object, which both pages draw.
  assert.equal(pdf.match(/\/XObject << \/Logo 6 0 R >>/g).length, 2);
  assert.match(pdf, /6 0 obj\n<< \/Type \/XObject \/Subtype \/Image \/Width 96 \/Height 96 /);
  assert.match(pdf, /\/DecodeParms \[null << \/Predictor 15 \/Colors 3 \/BitsPerComponent 8 \/Columns 96 >>\]/);
  assert.match(pdf, /q [^Q]* W n 22 0 0 22 36 [\d.]+ cm \/Logo Do Q/);
});

check('the file name carries the year', () => {
  assert.equal(statementFileName('2026'), 'eth-roundtrip-statement-2026.pdf');
  assert.equal(statementFileName('../x'), 'eth-roundtrip-statement-all.pdf');
});

/* --------------------------------------------------------------- the file */

const sample = [
  trade({ loan: 10000, proceeds: 11000, buyGas: 2, sellGas: 3 }),
  trade({ loan: 5000, proceeds: 4800, buyGas: 1, sellGas: 1 }),
];

check('a well-formed PDF: offsets, stream length, trailer, two pages', () => {
  const pdf = build(sample);
  assert.ok(pdf.startsWith('%PDF-1.4\n'));
  assert.ok(pdf.endsWith('%%EOF\n'));
  assert.match(pdf, /^[\x0a\x20-\x7e]*$/, 'ASCII only, so a character is a byte');

  const startxref = Number(pdf.match(/startxref\n(\d+)\n%%EOF\n$/)[1]);
  assert.ok(pdf.startsWith('xref\n', startxref), 'startxref points at the table');
  const table = pdf.slice(startxref).split('\n');
  const [, count] = table[1].split(' ').map(Number);
  const links = (pdf.match(/\/Subtype \/Link /g) ?? []).length;
  assert.ok(links >= 2, 'the site and the ECB');
  assert.equal(count, 7 + 2 * 2 + links, 'six fixed objects, a page and its stream twice, and the links');
  const objects = new Map();
  for (let n = 1; n < count; n += 1) {
    const offset = Number(table[2 + n].slice(0, 10));
    assert.ok(pdf.startsWith(`${n} 0 obj\n`, offset), `object ${n} at ${offset}`);
    objects.set(n, pdf.slice(offset, pdf.indexOf('\nendobj\n', offset)));
  }
  assert.match(pdf, new RegExp(`/Size ${count} /Root 1 0 R /Info 5 0 R`));

  for (const [, length, stream] of pdf.matchAll(/\/Length (\d+) >>\nstream\n([\s\S]*?)\nendstream/g)) {
    assert.equal(stream.length, Number(length), 'every stream is the length it says');
  }

  // The tree names both pages, each page names its own stream and links.
  const kids = pdf.match(/\/Type \/Pages \/Kids \[([\d R ]+)\] \/Count 2 >>/);
  assert.ok(kids, 'a page tree of two');
  const pages = [...kids[1].matchAll(/(\d+) 0 R/g)].map((m) => Number(m[1]));
  assert.equal(pages.length, 2);
  assert.equal(pdf.match(/\/Type \/Page\b(?!s)/g).length, 2);
  let annotated = 0;
  for (const n of pages) {
    const page = objects.get(n);
    assert.match(page, /\/Type \/Page\b(?!s)/, `object ${n} is a page`);
    const stream = Number(page.match(/\/Contents (\d+) 0 R/)[1]);
    assert.match(objects.get(stream), /\/Length \d+ >>\nstream\n/, `page ${n}'s contents`);
    for (const [, a] of (page.match(/\/Annots \[([\d R ]+)\]/)?.[1] ?? '').matchAll(/(\d+) 0 R/g)) {
      assert.match(objects.get(Number(a)), /\/Subtype \/Link /, `annotation ${a}`);
      annotated += 1;
    }
  }
  assert.equal(annotated, links, 'every link is on a page');
});

// Each page's content stream, in order, and the strings it sets with their place.
const pageStreams = (pdf) =>
  [...pdf.matchAll(/\/Contents (\d+) 0 R/g)].map(([, n]) => {
    const at = pdf.indexOf(`\n${n} 0 obj\n`);
    return pdf.slice(at, pdf.indexOf('\nendobj\n', at + 1));
  });
const placed = (stream) =>
  [...stream.matchAll(/([\d.]+) ([\d.]+) Td \(((?:[^()\\]|\\.)*)\) Tj/g)].map(([, x, y, s]) => ({ x: +x, y: +y, s }));

check('strings are escaped and set in WinAnsi', () => {
  assert.equal(pdfString('a(b)c\\'), '(a\\(b\\)c\\\\)');
  assert.equal(pdfString('€ 5 · x'), '(\\200 5 \\267 x)');
  // Not a byte the font would map to some other letter.
  assert.equal(pdfString('café \u{1F600}'), '(caf? ?)');
});

/* ------------------------------------------------------------ the figures */

check('a percentage in the thousands is grouped, as money is', () => {
  // 10,000 USDT for ten days at 0%, sold for 13,000, $1 a swap: 2,998 net,
  // 2,998 / 10,000 x 365 / 10 x 100 = 1,094.27% annualized. It printed 1094.27%.
  const pdf = build([trade({ loan: 10000, proceeds: 13000, buyGas: 1, sellGas: 1 })]);
  assert.ok(pdf.includes('1,094.27%'), 'grouped');
  assert.ok(!pdf.includes('1094.27%'), 'never ungrouped');
});

check('Average hold rounds as the page prints it', () => {
  // 17 loans held a day and 3 held two: 23 / 20 = 1.15 days, which the page
  // prints 1.2. Through toFixed the statement printed 1.1.
  const held = (n, days) => trade({ loan: 1000, proceeds: 1010, buyGas: 0, sellGas: 0,
    sell_date: `2026-03-0${1 + days}`, repay_date: `2026-03-0${1 + days}`, id: 900 + n });
  const pdf = build(Array.from({ length: 20 }, (_, n) => held(n, n < 17 ? 1 : 2)));
  assert.ok(shows(pdf, '1.2 days'), 'rounded as the page does');
  assert.ok(!shows(pdf, '1.1 days'));
});

check('hand-worked year: totals, extremes, month, version', () => {
  const pdf = build(sample);
  // +1,000 less 5 of gas, and -200 less 2: +995 and -202, +793 between them.
  assert.ok(shows(pdf, '2026 statement'));
  assert.ok(shows(pdf, '1 Jan \u2013 7 Oct 2026'), 'the period, to the day it was drawn');
  assert.ok(!/\(v\d+\.\d+\.\d+\) Tj/.test(pdf), 'no version on the statement');
  assert.ok(!pdf.includes('Trades count in the year'), 'no scope note');
  assert.ok(shows(pdf, '+$793.00'), 'realized net gain');
  assert.ok(shows(pdf, '$15,000.00'), 'total borrowed');
  assert.ok(shows(pdf, '$7.00'), 'total fees paid');
  assert.ok(shows(pdf, '10.0 days'), 'average hold');
  assert.ok(shows(pdf, 'Biggest gain in USD') && shows(pdf, '+$995.00'));
  // The first row in the page's order: borrowed, interest, fees, then hold.
  const at = (label) => pdf.indexOf(`${pdfString(label)} Tj`);
  const order = ['Total borrowed', 'Interest paid', 'Total fees paid', 'Average hold'].map(at);
  assert.ok(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), `tile order ${order}`);
  assert.ok(shows(pdf, 'Biggest loss in USD') && shows(pdf, '-$202.00'));
  assert.ok(shows(pdf, '2 closed trades'));
  assert.ok(shows(pdf, 'Mar 2026'), 'month row');
  assert.ok(shows(pdf, 'USDT'), 'currency row');
});

check('a closing statement: open trades are left out of every figure', () => {
  // Open, and in a currency of its own, so any trace of it would show.
  const held = trade({ loan: 8000, buyGas: 2, month: '09', open: true, currency: 'GHO' });
  const unrated = trade({ loan: 9000, buyGas: 2, month: '10', open: true, currency: 'EURC' });
  const pdf = build([...sample, held, unrated]);
  assert.equal(pdf, build(sample), 'the same file as without them');
  assert.ok(!shows(pdf, 'Open positions') && !shows(pdf, 'OPEN') && !shows(pdf, 'GHO'));
  assert.ok(shows(pdf, '$15,000.00'), 'total borrowed is the closed trades\' alone');
  assert.ok(!pdf.includes('no exchange rate yet'), 'an open trade without a rate is not warned about');
  assert.deepEqual(closedTrades([...sample, held]).map((t) => t.id), sample.map((t) => t.id));
});

check('the period: the year to date, or the whole of a past year', () => {
  assert.ok(shows(build(sample), 'Closed trades, year to date'));
  const later = build(sample, '2026', '2027-02-01');
  assert.ok(shows(later, '1 Jan \u2013 31 Dec 2026'));
  assert.ok(shows(later, 'Closed trades'));
  assert.ok(!shows(later, 'Closed trades, year to date'));
});

check('the header names the site and links to it', () => {
  const pdf = build(sample);
  assert.ok(shows(pdf, 'ETH Roundtrip') && shows(pdf, ' :: ethroundtrip.com'));
  assert.match(pdf, /\/Annots \[9 0 R[\d R]*\]/);
  assert.match(pdf, /\/Subtype \/Link \/Rect \[[\d. ]+\] \/Border \[0 0 0\] \/A << \/S \/URI \/URI \(https:\/\/ethroundtrip\.com\) >>/);
});

check('the note links the European Central Bank reference rate to its tables, as Stats does', () => {
  const pdf = build(sample);
  const ecb = 'https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html';
  const hits = pdf.split(`/URI ${pdfString(ecb)}`).length - 1;
  assert.ok(hits >= 1 && hits <= 2, `one link, or two when the name wraps: ${hits}`);
  // Every word of the name is drawn in the accent colour, whichever line it is on.
  const accent = [...pdf.matchAll(/0\.420 0\.400 1\.000 rg [\d. ]+ Td \(([^)]*)\) Tj/g)].map((m) => m[1]).join(' ');
  assert.ok(accent.includes('European') && accent.includes('reference rate'), accent);
});

check('a figure that prints as zero carries no minus, and is not called a loss', () => {
  // Gross +0.996 less a dollar of gas: -0.004, which prints $0.00.
  const flat = trade({ loan: 1000, proceeds: 1000.996, buyGas: 0.5, sellGas: 0.5 });
  const pdf = build([flat]);
  assert.ok(shows(pdf, '$0.00'));
  assert.ok(!pdf.includes('(-$0.00)'));
  assert.ok(!shows(pdf, 'Biggest loss in USD'));
  assert.ok(shows(pdf, 'Smallest gain in USD'));
});

check('a closed euro trade with no rate is "no rate", not $0.00', () => {
  const pdf = build([trade({ loan: 9000, proceeds: 9500, buyGas: 1, sellGas: 1, currency: 'EURC' })]);
  assert.ok(shows(pdf, 'no rate'));
  assert.ok(shows(pdf, '1 trade has no exchange rate yet, so its gain and interest are left out of the totals below; its fees are counted.'));
  assert.ok(!shows(pdf, '$0.00'), 'nothing measured is printed as zero');
  assert.ok(shows(pdf, '-'), 'a dash where the rate is missing');
  assert.ok(shows(pdf, '1 closed trade, none with a rate yet'));
  // By month closed can hold only trades with a dollar result, so it says
  // why it is empty rather than that nothing closed.
  assert.ok(shows(pdf, '1 closed trade, none with an exchange rate yet.'));
  assert.ok(!shows(pdf, 'No trades have been closed yet.'));
});

check('a full year - twelve months, every coin and platform, a warning - fits its two pages', () => {
  const coins = ['USDT', 'EURC', 'DAI', 'USDC', 'GHO'];
  const year = Array.from({ length: 12 }, (_, i) => {
    const currency = coins[i % coins.length];
    const fx = currency === 'EURC' ? { borrow_fx: 1.1, buy_fx: 1.1, sell_fx: 1.11, repay_fx: 1.12 } : {};
    return trade({
      loan: 123456.78 + i,
      proceeds: 123456.78 + (i % 3 === 0 ? -9876.54 : 98765.43),
      buyGas: 12.34,
      sellGas: 5.67,
      month: String(i + 1).padStart(2, '0'),
      currency,
      ...fx,
      // Every asset in turn, so By asset draws all its rows. A BTC's quantity
      // for cbBTC and WBTC, a SOL's for SOL and PSOL, each in its range.
      ...[{}, { asset: 'cbbtc', buy_eth: 1.2, sell_eth: 1.2 }, { asset: 'wbtc', buy_eth: 1.2, sell_eth: 1.2 },
        { asset: 'sol', buy_eth: 900, sell_eth: 900 }, { asset: 'psol', buy_eth: 900, sell_eth: 900 }][i % 5],
      // Every platform in turn, and one from before the platform was asked.
      platform: ['aave', 'etherfi', 'morpho', 'jupiter', 'kamino', null][i % 6],
      // A fee left blank on an app that tracks gas: it adds nothing, and says nothing.
      ...(i === 6 ? { sell_gas_usd: null } : {}),
    });
  });
  // Closed without a rate, so the warning line and every chip are drawn.
  year.push(trade({ loan: 50000, proceeds: 52000, buyGas: 1, sellGas: 1, month: '09', currency: 'EURC' }));
  const pdf = build(year);
  assert.equal(pdf.match(/\/Type \/Page\b(?!s)/g).length, 2);
  const [first, second] = pageStreams(pdf);
  // By Month closed on the first page, By Platform and By Currency and Asset
  // on the second.
  for (const m of ['By Month closed', 'Jan 2026', 'Jun 2026', 'Dec 2026']) assert.ok(shows(first, m), m);
  assert.ok(!shows(second, 'By Month closed'));
  for (const c of coins) assert.ok(shows(second, c), c);
  for (const a of ['ETH', 'cbBTC', 'WBTC', 'SOL', 'PSOL', 'By Currency and Asset']) assert.ok(shows(second, a), a);
  for (const p of ['By Platform', 'Aave', 'Ether.fi', 'Morpho', 'Jupiter', 'Kamino', 'Not recorded']) {
    assert.ok(shows(second, p), p);
  }
  assert.ok(!shows(first, 'By Currency and Asset') && !shows(first, 'By Platform'));
  assert.ok(shows(second, 'European Central Bank reference rate'), 'the note under the table it explains');
  // Nothing drawn below the bottom margin of either page (y counts up from the foot).
  for (const page of [first, second]) {
    const lowest = Math.min(...placed(page).map((p) => p.y));
    assert.ok(lowest >= 36, `${lowest}pt from the foot`);
  }
});

check('By Platform opens the second page, over the closed trades alone', () => {
  // At 0%, repaid at par. Aave: 11,000 - 10,000 - 2 - 1 = +997.00. Kamino, on
  // Solana, records no gas: 5,300 - 5,000 = +300.00. Together +1,297.00, fees
  // $3.00, ten days each. The open Morpho trade is in no figure.
  const aave = trade({ loan: 10000, proceeds: 11000, buyGas: 2, sellGas: 1, month: '04', platform: 'aave' });
  const kamino = trade({ loan: 5000, proceeds: 5300, buyGas: 0, sellGas: 0, month: '05', platform: 'kamino', asset: 'sol', buy_eth: 30, sell_eth: 30 });
  const morpho = trade({ loan: 7777, buyGas: 1, month: '06', platform: 'morpho', open: true });
  const pdf = build([aave, kamino, morpho]);
  const [first, second] = pageStreams(pdf);
  assert.ok(!shows(first, 'By Platform'));
  const at = (s) => placed(second).find((p) => p.s === s);
  assert.ok(at('By Platform') && at('By Currency and Asset'), 'both cards on the second page');
  assert.ok(at('By Platform').y > at('By Currency and Asset').y, 'By Platform above By Currency');
  assert.ok(shows(second, 'Aave') && shows(second, 'Kamino'));
  assert.ok(!shows(pdf, 'Morpho') && !shows(pdf, '$7,777.00'), 'the open trade is left out');
  assert.ok(!shows(pdf, 'OPEN'), 'no Open column on a closing statement');
  const row = (label) => {
    const y = at(label).y;
    return placed(second).filter((p) => Math.abs(p.y - y) < 0.01).sort((a, b) => a.x - b.x).map((p) => p.s);
  };
  assert.deepEqual(row('Aave').slice(0, 8), ['Aave', '1', '$10,000.00', '$0.00', '$3.00', '10.0 days', '+$997.00', row('Aave')[7]]);
  assert.deepEqual(row('Kamino').slice(0, 7), ['Kamino', '1', '$5,000.00', '$0.00', '$0.00', '10.0 days', '+$300.00']);
  assert.deepEqual(row('Total').slice(0, 7), ['Total', '2', '$15,000.00', '$0.00', '$3.00', '10.0 days', '+$1,297.00']);
});

check("By Platform prints each app's share of Closed, Borrowed, Interest and Fees beneath them", () => {
  // One closed trade each: 50% and 50%. Aave borrowed 10,000 and Kamino 5,000
  // of the 15,000: 66.666...% and 33.333...%, to the nearest hundredth 66.67%
  // and 33.33%. Aave paid $3.00 of interest (10,003 repaid) and
  // Kamino $1.00: 75% and 25%. Aave's $2.00 of swap fees are all the fees;
  // Kamino, on Solana, carries none, a known $0.00 and so 0%.
  const aave = trade({ loan: 10000, proceeds: 11000, buyGas: 1, sellGas: 1, month: '04', platform: 'aave', repay_amount: 10003 });
  const kamino = trade({ loan: 5000, proceeds: 5300, buyGas: 0, sellGas: 0, month: '05', platform: 'kamino', repay_amount: 5001, asset: 'sol', buy_eth: 30, sell_eth: 30 });
  const [, second] = pageStreams(build([aave, kamino]));
  const at = (y) => placed(second).filter((p) => Math.abs(p.y - y) < 0.01).sort((a, b) => a.x - b.x);
  // The figures on the row's line, the shares on the line beneath, each
  // ending at its figure's right edge.
  const row = (label) => {
    const y = placed(second).find((p) => p.s === label).y;
    const figures = at(y).slice(1, 5);
    const shares = at(y - 8.5);
    shares.forEach((p, i) => {
      const fig = figures[i];
      assert.ok(Math.abs(p.x + textWidth(p.s.replace(/\\/g, ''), 'F1', 6.8) - (fig.x + textWidth(fig.s, label === 'Total' ? 'F2' : 'F1', 8.5))) < 0.01, `${p.s} under ${fig.s}`);
    });
    return [figures.map((p) => p.s), shares.map((p) => p.s.replace(/\\/g, ''))];
  };
  assert.deepEqual(row('Aave'), [['1', '$10,000.00', '$3.00', '$2.00'], ['(50.00%)', '(66.67%)', '(75.00%)', '(100.00%)']]);
  assert.deepEqual(row('Kamino'), [['1', '$5,000.00', '$1.00', '$0.00'], ['(50.00%)', '(33.33%)', '(25.00%)', '(0.00%)']]);
  assert.deepEqual(row('Total'), [['2', '$15,000.00', '$4.00', '$2.00'], ['(100.00%)', '(100.00%)', '(100.00%)', '(100.00%)']]);
});

check('a fee left blank is not flagged, in By Platform or under Total fees paid', () => {
  // The owner leaves the optional fees blank on purpose: the totals are the
  // fees recorded, $2.00 here, with no chip or line saying one is missing.
  const pdf = build([trade({ loan: 10000, proceeds: 11000, buyGas: 2, sellGas: null, platform: 'aave' })]);
  assert.ok(!pdf.includes('not recorded'), 'no "not recorded" anywhere');
  assert.ok(!pdf.includes('with fees not'), 'no line under Total fees paid');
  const [, second] = pageStreams(pdf);
  assert.equal(placed(second).filter((p) => p.s === '$2.00').length, 2, "Aave's Fees paid and the Total's");
});

check('By Platform: no two figures on a row run into each other, at nine figures', () => {
  const big = 123456789;
  const pdf = build([
    trade({ loan: big, proceeds: big + 12345678.9, buyGas: 12345.67, sellGas: null, platform: 'aave', borrow_apr: 5, repay_amount: big + 169118.89 }),
    trade({ loan: big, proceeds: big - 12345678.9, buyGas: 12345.67, sellGas: 99.99, month: '04', platform: null }),
    trade({ loan: 50000, proceeds: 52000, buyGas: 1, sellGas: 1, month: '05', currency: 'EURC', platform: 'etherfi' }),
  ]);
  const [, second] = pageStreams(pdf);
  const runs = [...second.matchAll(/\/(F\d) ([\d.]+) Tf [\d. ]+ rg ([\d.]+) ([\d.]+) Td \(((?:[^()\\]|\\.)*)\) Tj/g)].map(
    ([, font, size, x, y, s]) => ({ x: +x, y: +y, w: textWidth(s.replace(/\\(.)/g, '$1'), font, +size), s }),
  );
  const top = runs.find((r) => r.s === 'By Platform').y;
  const bottom = runs.find((r) => r.s.startsWith('By Currency')).y;
  const card = runs.filter((r) => r.y < top && r.y > bottom);
  assert.ok(card.some((r) => r.s === '$246,913,578.00'), 'the nine-figure total is drawn');
  assert.ok(card.some((r) => r.s === '\\(100.00%\\)'), 'the shares beneath are drawn, and measured too');
  const lines = new Map();
  for (const r of card) lines.set(r.y.toFixed(1), [...(lines.get(r.y.toFixed(1)) ?? []), r]);
  for (const line of lines.values()) {
    line.sort((a, b) => a.x - b.x);
    line.slice(1).forEach((r, i) => {
      const prev = line[i];
      assert.ok(prev.x + prev.w + 3 <= r.x, `"${prev.s}" runs into "${r.s}"`);
    });
  }
});

check('By month closed is one column, newest first, top to bottom', () => {
  // Eight months, as on the ledger that read as cut off at September: in two
  // columns Dec to Sep ran down the left and Aug to Jan down the right.
  const months = ['01', '02', '03', '08', '09', '10', '11', '12'];
  const pdf = build(months.map((month) => trade({ loan: 1000, proceeds: 1100, buyGas: 1, sellGas: 1, month })), '2026', '2026-12-20');
  const [first] = pageStreams(pdf);
  const rows = placed(first).filter((p) => /^[A-Z][a-z]{2} 2026$/.test(p.s));
  assert.deepEqual(rows.map((p) => p.s), ['Dec 2026', 'Nov 2026', 'Oct 2026', 'Sep 2026', 'Aug 2026', 'Mar 2026', 'Feb 2026', 'Jan 2026']);
  assert.equal(new Set(rows.map((p) => p.x)).size, 1, 'one column');
  assert.ok(rows.every((p, i) => i === 0 || p.y < rows[i - 1].y), 'each below the last');
});

check('each page is numbered, and the second says whose it is', () => {
  const [first, second] = pageStreams(build(sample));
  assert.ok(shows(first, 'Page 1 of 2') && shows(second, 'Page 2 of 2'));
  assert.ok(shows(second, 'ETH Roundtrip') && shows(second, ' :: ethroundtrip.com'));
  assert.ok(shows(second, '1 Jan – 7 Oct 2026'), 'the period');
  assert.ok(shows(first, '2026 statement') && !shows(second, '2026 statement'), 'the title once');
});

check('the note says which figure is not in dollars', () => {
  const pdf = build(sample);
  assert.ok(pdf.includes('Every figure is in US dollars, except the grey EURC total beneath its Borrowed figure.'));
  const page = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.match(page, /Every figure is in US dollars, except the grey EURC total beneath its\s+Borrowed figure\./, 'the Stats page says the same');
});

check('By asset: a row per asset, its figures adding up to the totals', () => {
  // At 0%, repaid at par: net gain = proceeds - loan - swap costs.
  // ETH: 11,000 - 10,000 - 2 - 1 = 997.00. cbBTC: 21,000 - 20,000 - 3 - 2 = 995.00.
  const eth = trade({ loan: 10000, proceeds: 11000, buyGas: 2, sellGas: 1, month: '04' });
  const btc = trade({ loan: 20000, proceeds: 21000, buyGas: 3, sellGas: 2, month: '05', asset: 'cbbtc', buy_eth: 0.2, sell_eth: 0.2 });
  const pdf = build([eth, btc]);
  for (const s of ['ASSET', 'ETH', 'cbBTC', '$10,000.00', '$20,000.00', '+$997.00', '+$995.00', '+$1,992.00']) {
    assert.ok(shows(pdf, s), s);
  }
});

check('a best or worst tile puts its date and its other figure on lines of their own', () => {
  // 100,000 EURC at 1.1 sold for 108,320 in ten days: $119,152.00 less the
  // $110,000.00 repaid and $2 of swap costs is +$9,150.00, and 9,150 / 110,000
  // x 365 / 10 x 100 is 303.61% annualized. Joined by a dot, "EURC, 11 Jan
  // 2026 \u00b7 +$9,150.00" was wider than its tile and wrapped mid-phrase.
  const rate = { borrow_fx: 1.1, buy_fx: 1.1, sell_fx: 1.1, repay_fx: 1.1 };
  const pdf = build([trade({ loan: 100000, proceeds: 108320, buyGas: 1, sellGas: 1, month: '01', currency: 'EURC', ...rate })]);
  const count = (s) => pdf.split(`${pdfString(s)} Tj`).length - 1;
  // One trade is the best and the worst of both kinds: four tiles.
  assert.equal(count('EURC, 11 Jan 2026'), 4, 'the coin and date, a line of their own on each tile');
  assert.equal(count('+303.61% (annualized)'), 2, 'the rate under each dollar tile');
  assert.ok(count('+$9,150.00') >= 4, 'the dollars under each rate tile, as well as above the dollar ones');
  const lines = [...pdf.matchAll(/\(((?:[^()\\]|\\.)*)\) Tj/g)].map((m) => m[1]);
  assert.ok(!lines.some((l) => l.includes('\\267')), lines.filter((l) => l.includes('\\267')).join(' | '));
});

if (process.exitCode) console.error(`\n${passed} passed, some failed.`);
else console.log(`ok - ${passed} statement checks`);

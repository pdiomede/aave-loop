#!/usr/bin/env node
/**
 * Checks for the arithmetic in lib/calc.js. `npm run check`.
 *
 * Not a test framework: the repo has no dependencies for one and this needs
 * none. Every trade is built here, never read from a database, and every figure
 * is derived on a fixed day, so the answer is the same on any machine on any
 * date. Expected values are worked out by hand from the inputs, not by calling
 * the function under test a second time - a check that recomputes the code's
 * own formula agrees with any bug in it.
 */
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  derive,
  unrealisedUsd,
  estimatedGainUsd,
  estimatedGainPct,
  netGainPct,
  hasEstimate,
  estimateNeedsPrice,
  openGainsUsd,
  parseAmount,
  summaryReport,
  breakdownTotal,
  derivedOn,
  intervalMs,
  parseDate,
  isProvisionalFx,
  accruedInterest,
  annualizedPct,
  stages,
  statsYear,
  statsYears,
  summarize,
  assetOf,
  priceFor,
  ethHeldNow,
  yearView,
  tradeYears,
  activeInYear,
  tradeAt,
  shortNow,
  unsizedShort,
  isRealized,
  cents,
  sharesOf,
  printsZero,
  goalForGainUsd,
  goalForGainPct,
  gainTargetError,
  gainTargetText,
} from '../lib/calc.js';
import { tradesCsv, csvFileName } from '../lib/csv.js';

const AS_OF = '2026-10-01';
const PRICE = 3450;
// 30,000 at 4% a year for the 30 days from 1 September to 1 October, simple
// interest on a 365 day year.
const INTEREST = (30000 * 0.04 * 30) / 365;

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
// A dollar figure to the cent, for expectations built from printed terms.
const c2 = (v) => Math.round(v * 100) / 100;
const near = (actual, expected, what) =>
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) < 1e-6,
    `${what}: expected ${expected}, got ${actual}`,
  );

/* ------------------------------------------------------------------ trades */

// Borrowed 30,000, all of it spent on 10 ETH at 3,000, $3 + $5 of gas so far.
const held = (over = {}) => ({
  id: 1,
  borrow_date: '2026-09-01',
  borrow_amount: 30000,
  borrow_currency: 'USDT',
  borrow_apr: 4,
  borrow_gas_usd: 3,
  buy_date: '2026-09-01',
  buy_amount: 30000,
  buy_eth: 10,
  buy_gas_usd: 5,
  ...over,
});
// The same, sold in full for 33,000 on 20 September with $4 of gas.
const sold = (over = {}) =>
  held({ sell_date: '2026-09-20', sell_amount: 33000, sell_eth: 10, sell_gas_usd: 4, ...over });
// Repaid on 1 October for principal plus the interest.
const closed = (over = {}) =>
  sold({ repay_date: '2026-10-01', repay_amount: 30000 + INTEREST, repay_gas_usd: 0, ...over });
const eur = (rate) => ({ borrow_currency: 'EURC', borrow_fx: rate, buy_fx: rate, sell_fx: rate, repay_fx: rate });

const est = (t, price = PRICE, fxNow = {}) => estimatedGainUsd(t, derive(t, AS_OF), price, fxNow);

/* -------------------------------------------------------------- the module */

check('lib/calc.js imports nothing, so it still runs in the browser', () => {
  const src = readFileSync(new URL('../lib/calc.js', import.meta.url), 'utf8');
  // Static imports, re-exports and dynamic imports alike.
  assert.doesNotMatch(src, /^\s*import[\s{*'"]/m);
  assert.doesNotMatch(src, /^\s*export\s[^;]*\sfrom\s/m);
  assert.doesNotMatch(src, /\bimport\s*\(/);
});

check('a figure prints as zero only when its digits do, and every formatter asks the one test', () => {
  // -0.049999999999999996 stands for -0.05: its digits print 0.1 at one place,
  // and on the raw float the test called it zero, so it showed as "0.1%",
  // grey, with no minus. The same at two places for -0.005, "$0.01".
  assert.equal(printsZero(-0.049999999999999996, 1), false);
  assert.equal(printsZero(-0.0049999999999999996, 2), false);
  // Below the half it is zero, whichever side of zero.
  assert.equal(printsZero(-0.04, 1), true);
  assert.equal(printsZero(0.0049, 2), true);
  assert.equal(printsZero(0, 2), true);
  assert.equal(printsZero(-0.01, 2), false);
  // The page, the Statement and Telegram each kept a copy; one went wrong.
  for (const file of ['../public/app.js', '../lib/statement.js', '../format.js']) {
    const src = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /toFixed\([^)]*\)\) === 0/, `${file} tests for zero itself`);
  }
});

/* ---------------------------------------------------------- held positions */

check('held dollar loan: ETH at today\'s price less cost, interest and gas', () => {
  near(est(held()), 10 * PRICE - 30000 - c2(INTEREST) - 8, 'estimate'); // interest as printed
});

check('held dollar loan agrees with unrealisedUsd, which Telegram alerts use', () => {
  const t = held();
  near(est(t), unrealisedUsd(derive(t, AS_OF), PRICE), 'estimate');
});

check('held euro loan: gain % is the return on the 30,000 EURC spent, at today\'s rate both sides', () => {
  // 30,000 EURC bought at 1.05, EURC at 1.17 today: the gain at today's rate
  // over the 30,000 EURC at today's rate too, so -2.06%, not over $31,500.
  const t = held(eur(1.05));
  // As printed: $31,500.00 at 1.05 plus the $3,600.00 move is $35,100.00.
  const gain = 10 * PRICE - 35100 - c2(INTEREST * 1.17) - 8;
  near(estimatedGainPct(t, derive(t, AS_OF), PRICE, { EURC: 1.17 }), (gain / (30000 * 1.17)) * 100, 'pct');
});

check('a sale within 0.01% of the purchase is a full exit, its whole cost taken off', () => {
  // 9.9995 of 10 ETH sold for 33,000 and 30,000 repaid, fees 0: the card shows
  // a full exit, so 33,000 - 30,000 = 3,000, not 33,000 - 29,998.50.
  const t = { ...held({ borrow_apr: 0, borrow_gas_usd: 0, buy_gas_usd: 0 }), sell_date: '2026-09-20',
    sell_amount: 33000, sell_eth: 9.9995, sell_gas_usd: 0, repay_date: '2026-09-20', repay_amount: 30000, repay_gas_usd: 0 };
  const d = derive(t, AS_OF);
  assert.equal(d.isPartialSale, false);
  near(d.netGainUsd, 3000, 'net gain');
});

check('held dollar loan: gain % is over the 30,000 spent on the ETH', () => {
  const t = held();
  near(estimatedGainPct(t, derive(t, AS_OF), PRICE), ((34500 - 30000 - INTEREST - 8) / 30000) * 100, 'pct');
});

check('Net gain %: a closed trade over the cost of what it sold, an open one as the alert prints it', () => {
  const pctOf = (t, price = PRICE, fx = {}) => netGainPct(t, derive(t, AS_OF), price, fx);
  // 33,000 less 30,000, $98.63 of interest and $12 of fees is $2,889.37.
  near(pctOf(closed()), (2889.37 / 30000) * 100, 'closed gain');
  // Sold for 29,000 instead: -$1,110.63.
  near(pctOf(closed({ sell_amount: 29000 })), (-1110.63 / 30000) * 100, 'closed loss');
  // 6 of the 10 sold for 21,000: they had cost 18,000, and the 4 kept are in
  // neither figure. 21,000 - 18,000 - 98.63 - 12 is $2,889.37.
  near(pctOf(closed({ sell_amount: 21000, sell_eth: 6 })), (2889.37 / 18000) * 100, 'closed part sale');
  // Euros at 1.1 throughout: 36,300 - 33,000 - 108.49 - 12 over $33,000.
  near(pctOf(closed(eur(1.1))), (3179.51 / 33000) * 100, 'closed euro');
  // Open: at the price given, the closed figure's rule never applied.
  near(pctOf(held()), ((34500 - 30000 - 98.63 - 8) / 30000) * 100, 'held');
  near(pctOf(held(), 2900), ((29000 - 30000 - 98.63 - 8) / 30000) * 100, 'held at a loss');
  assert.equal(pctOf(held(), null), null, 'no price');
  assert.equal(pctOf(closed(eur(null))), null, 'closed with no rate');
});

check('a loan with nothing bought has no gain %', () => {
  const t = { ...held(), buy_date: null, buy_amount: null, buy_eth: null, buy_gas_usd: null };
  assert.equal(estimatedGainPct(t, derive(t, AS_OF), PRICE), null);
});

check('held dollar loan ignores any rate it is handed', () => {
  near(est(held(), PRICE, { USDT: 2 }), 10 * PRICE - 30000 - c2(INTEREST) - 8, 'estimate');
});

check('held euro loan is marked at today\'s rate, not the purchase rate', () => {
  // $31,500.00 at 1.05 plus the $3,600.00 move to 1.17, interest to the cent.
  near(est(held(eur(1.05)), PRICE, { EURC: 1.17 }), 10 * PRICE - 35100 - c2(INTEREST * 1.17) - 8, 'estimate');
});

check('held euro loan falls back to its stored rates without today\'s', () => {
  near(est(held(eur(1.05))), 10 * PRICE - 31500 - c2(INTEREST * 1.05) - 8, 'estimate');
});

check('held euro loan saved before any rate is converted at today\'s', () => {
  // From the terms as the alert prints them: 30,000 EURC at 1.1225 is
  // $33,675.00, and the interest at today's rate to the cent.
  near(est(held(eur(null)), PRICE, { EURC: 1.1225 }), 10 * PRICE - 33675 - c2(INTEREST * 1.1225) - 8, 'estimate');
});

check('held euro loan with no rate at all has no estimate, not a zero', () => {
  assert.equal(est(held(eur(null))), null);
});

check('held position with no ETH price has no estimate', () => {
  assert.equal(est(held(), null), null);
});

/* ------------------------------------------------------- sold, not repaid */

check('sold in full: the projection, whatever ETH does now', () => {
  const expected = 33000 - 30000 - c2(INTEREST) - 12; // interest as printed
  near(est(sold()), expected, 'at a price');
  near(est(sold(), null), expected, 'with no price');
});

check('sold in full agrees with the CSV\'s projectedNetGainUsd', () => {
  const t = sold();
  near(est(t), derive(t, AS_OF).projectedNetGainUsd, 'estimate');
});

check('partial sale counts the ETH still held at today\'s price', () => {
  // 6 of 10 ETH sold for 21,000: the gain on those, plus 4 ETH at today's
  // price less the 12,000 they cost.
  const t = sold({ sell_amount: 21000, sell_eth: 6 });
  near(est(t), 21000 - 18000 - c2(INTEREST) - 12 + (4 * PRICE - 12000), 'estimate'); // interest as printed
});

check('a sale that keeps less than prints is a full exit, in the asset\'s own places', () => {
  // 0.29996 of 0.3 sold keeps 0.00004: "0.0000" to ETH's four places, which
  // read "Still held 0.0000 ETH" on the card. To cbBTC's eight it is a holding.
  const t = { borrow_date: '2026-09-01', borrow_amount: 900, borrow_currency: 'USDC', borrow_apr: 0,
    buy_date: '2026-09-01', buy_amount: 900, buy_eth: 0.3, buy_gas_usd: 0,
    sell_date: '2026-09-10', sell_amount: 1000, sell_eth: 0.29996, sell_gas_usd: 0 };
  const eth = derive({ ...t, asset: 'eth' }, AS_OF);
  assert.equal(eth.isPartialSale, false);
  assert.equal(eth.grossGain, 100); // 1,000 received less the 900 spent
  assert.equal(ethHeldNow(eth), 0);
  const btc = derive({ ...t, asset: 'cbbtc' }, AS_OF);
  assert.equal(btc.isPartialSale, true);
  assert.equal(btc.grossGain, 100.12); // 1,000 less 900 x 0.29996 / 0.3 = 899.88
  assert.ok(Math.abs(ethHeldNow(btc) - 0.00004) < 1e-12);
});

check('a sale is judged on Bought and Sold as printed, so half a unit is not float noise', () => {
  // 0.1 less 0.09995 is 5.000000000000837e-5 raw, which printed 0.0001: the
  // card read Bought 0.1000, Sold 0.1000, Still held 0.0001. Sold prints as
  // the whole purchase, so it is a full exit, as 0.3 less 0.29995 already was.
  const t = { borrow_date: '2026-09-01', borrow_amount: 300, borrow_currency: 'USDC', borrow_apr: 0,
    buy_date: '2026-09-01', buy_amount: 300, buy_gas_usd: 0, sell_date: '2026-09-10', sell_amount: 330, sell_gas_usd: 0 };
  for (const [buy, sell] of [[0.1, 0.09995], [0.3, 0.29995]]) {
    const d = derive({ ...t, buy_eth: buy, sell_eth: sell }, AS_OF);
    assert.equal(d.isPartialSale, false, `${buy} less ${sell}`);
    assert.equal(ethHeldNow(d), 0);
  }
  // A real part sale keeps Bought less Sold as printed: 1.2346 less 0.5000.
  const part = derive({ ...t, buy_eth: 1.23456, sell_eth: 0.5 }, AS_OF);
  assert.equal(part.isPartialSale, true);
  assert.ok(Math.abs(part.retainedEth - 0.7346) < 1e-12, part.retainedEth);
});

check('partial sale needs the ETH price, a full one does not', () => {
  const part = sold({ sell_amount: 21000, sell_eth: 6 });
  assert.equal(est(part, null), null);
  assert.equal(estimateNeedsPrice(derive(part, AS_OF)), true);
  assert.equal(estimateNeedsPrice(derive(sold(), AS_OF)), false);
});

check('partial euro sale is marked at today\'s rate, like a held one', () => {
  const t = sold({ ...eur(1.1), sell_amount: 21000, sell_eth: 6 });
  // As printed: 3,000 EURC gross at 1.2 is $3,600.00, the interest to the
  // cent, and the 4 ETH kept less their cost of 12,000 EURC at 1.2, $14,400.00.
  const expected = 3600 - c2(INTEREST * 1.2) - 12 + (4 * PRICE - 14400);
  near(est(t, PRICE, { EURC: 1.2 }), expected, 'estimate');
});

check('partial euro sale falls back to its stored rates without today\'s', () => {
  const t = sold({ ...eur(1.1), sell_amount: 21000, sell_eth: 6 });
  // As printed at the stored 1.1: $3,300.00 gross, the interest to the cent,
  // and the 4 ETH kept less their cost of $13,200.00.
  const expected = 3300 - c2(INTEREST * 1.1) - 12 + (4 * PRICE - 13200);
  near(est(t, PRICE), expected, 'estimate');
});

check('selling a sliver of a euro position moves its estimate by the sliver only', () => {
  // 0.01 ETH sold at today's price, no gas on the sale: closing today should
  // come to the same thing either way. At 1.15 the sliver's $34.50 is exactly
  // 30.00 EURC, a figure a card can print; at 1.17 it was 29.487179..., which
  // the Sold card shows as 29.49.
  const fx = { EURC: 1.15 };
  const before = est(held(eur(1.05)), PRICE, fx);
  const after = est(sold({ ...eur(1.05), sell_amount: 30, sell_eth: 0.01, sell_gas_usd: 0 }), PRICE, fx);
  // $31,500.00 at the purchase's 1.05 plus the $3,000.00 move to 1.15, and
  // the interest at 1.15 to the cent, as the alert prints them.
  near(before, 10 * PRICE - 34500 - c2(INTEREST * 1.15) - 8, 'held');
  near(after, before, 'after the sliver');
});

check('euro sale saved before any rate is converted at today\'s', () => {
  // As printed: the 3,000 EURC gross at 1.2 is $3,600.00, the interest to the cent.
  near(est(sold(eur(null)), PRICE, { EURC: 1.2 }), 3600 - c2(INTEREST * 1.2) - 12, 'estimate');
});

check('euro partial sale with no stored rate: the ETH kept costs today\'s rate too', () => {
  const t = sold({ ...eur(null), sell_amount: 21000, sell_eth: 6 });
  // As printed: 3,000 EURC gross at 1.2 is $3,600.00, the interest to the
  // cent, and the 4 ETH kept less their cost of 12,000 EURC at 1.2, $14,400.00.
  const expected = 3600 - c2(INTEREST * 1.2) - 12 + (4 * PRICE - 14400);
  near(est(t, PRICE, { EURC: 1.2 }), expected, 'estimate');
});

/* ------------------------------------------------- nothing to estimate */

check('a closed trade has its result, not an estimate', () => {
  const d = derive(closed(), AS_OF);
  assert.equal(hasEstimate(d), false);
  assert.equal(estimatedGainUsd(closed(), d, PRICE, {}), null);
  // Repaid 30,098.630137..., which the Repaid card prints 30,098.63: the result
  // is what the card adds up to, 33,000 - 30,098.63 - 12.
  near(d.netGainUsd, 2889.37, 'net gain');
});

check('a closed partial sale is the gain on the ETH sold, nothing more', () => {
  const t = closed({ sell_amount: 21000, sell_eth: 6 });
  const d = derive(t, AS_OF);
  near(d.netGainUsd, 21000 - 18000 - 98.63 - 12, 'net gain'); // interest as printed
  // In the coin too, which is what a dollar coin's Sold card prints: 6 of the
  // 10 ETH bought for 30,000 cost 18,000.
  assert.equal(d.costOfSoldEth, 18000);
  assert.equal(d.grossGain, 3000);
});

check('a loan with nothing bought holds no position to value', () => {
  const t = { id: 9, borrow_date: '2026-09-01', borrow_amount: 30000, borrow_currency: 'USDT', borrow_apr: 4, borrow_gas_usd: 3 };
  assert.equal(hasEstimate(derive(t, AS_OF)), false);
});

/* ------------------------------------------------------------ the header */

check('openGainsUsd sums the open positions and skips the rest', () => {
  const g = openGainsUsd([closed({ id: 3 }), sold({ id: 2 }), held({ id: 1 })], { ETH: PRICE }, {}, AS_OF);
  assert.deepEqual(g.rows.map((r) => r.id), [1, 2]);
  // The lines as printed: 34,500 - 30,000 - 98.6301 - 8 = 4,393.37 held, and
  // 33,000 - 30,000 - 98.6301 - 12 = 2,889.37 sold. The total is their sum.
  near(g.total, 4393.37 + 2889.37, 'total');
  assert.equal(g.missing, 0);
});

check('openGainsUsd: no ETH price, no total, rather than the sold ones alone', () => {
  const g = openGainsUsd([held({ id: 1 }), sold({ id: 2 })], {}, {}, AS_OF);
  assert.equal(g.total, null);
  assert.equal(g.missing, 1);
});

check('openGainsUsd: no ETH price is fine when nothing depends on it', () => {
  const g = openGainsUsd([sold({ id: 2 })], {}, {}, AS_OF);
  near(g.total, 2889.37, 'total'); // 33,000 - 30,000 - 98.6301 - 12, to the cent
});

check('openGainsUsd: an unknown position is missing, never a zero', () => {
  const g = openGainsUsd([held({ id: 1 }), held({ id: 2, ...eur(null) })], { ETH: PRICE }, {}, AS_OF);
  near(g.total, 4393.37, 'total'); // 34,500 - 30,000 - 98.6301 - 8, to the cent
  assert.equal(g.missing, 1);
});

/* ------------------------------------------------------- typed amounts */

check('amounts in either convention, including three decimals', () => {
  const cases = {
    '1.234,567': 1234.567, '26.810,928': 26810.928, '1.234,5678': 1234.5678,
    '32.000,00': 32000, '12,345.67': 12345.67, '1.234.567,89': 1234567.89,
    '12,000': 12000, '0,125': 0.125, '8,0773': 8.0773, '$1.234,56': 1234.56,
    // A comma that cannot be grouping is the decimal point: no whole part, or
    // four digits or more before it, or text grouped by spaces. Each was read
    // as a thousand times the figure.
    ',125': 0.125, ',500': 0.5, '30000,125': 30000.125, '1368,738': 1368.738,
    '35 401,022': 35401.022, '1,234,567': 1234567,
  };
  for (const [text, want] of Object.entries(cases)) assert.equal(parseAmount(text), want, text);
});

check('a partial euro sale\'s dollar cost is its coin cost at the rate shown under it', () => {
  // 29,876.54 EURC on 9.8765 ETH at 1.0857, 3.3333 ETH sold: the card prints
  // 10,083.28 EURC "at 1.0857", and 10,083.28 x 1.0857 = 10,947.416, $10,947.42.
  const d = derive({
    id: 1, borrow_currency: 'EURC', borrow_date: '2026-03-01', borrow_amount: 29876.54, borrow_apr: 0,
    borrow_fx: 1.0857, buy_date: '2026-03-01', buy_amount: 29876.54, buy_eth: 9.8765, buy_fx: 1.0857,
    buy_gas_usd: 0, sell_date: '2026-03-05', sell_amount: 11000, sell_eth: 3.3333, sell_fx: 1.0857, sell_gas_usd: 0,
  }, AS_OF);
  assert.equal(d.costOfSoldEth, 10083.28);
  assert.equal(d.costOfSoldEthUsd, 10947.42);
  assert.equal(d.grossGainUsd, d.sellUsd - d.costOfSoldEthUsd);
});

check('malformed grouping is refused, not read as some other number', () => {
  for (const text of ['1,5.3', '12,34.56', '1,25.50', '1.2.3,4']) assert.equal(parseAmount(text), null, text);
});

/* ---------------------------------------------- rounding as printed */

// A dollar loan flat but for its gas, so the net gain is minus the gas.
const flat = (gas) => ({
  id: 7, borrow_date: '2026-09-01', borrow_amount: 10000, borrow_currency: 'USDC', borrow_apr: 0,
  borrow_gas_usd: 0, buy_date: '2026-09-02', buy_amount: 10000, buy_eth: 3, buy_gas_usd: gas,
  sell_date: '2026-09-03', sell_amount: 10000, sell_eth: 3, sell_gas_usd: 0,
  repay_date: '2026-09-04', repay_amount: 10000, repay_gas_usd: 0, created_at: '2026-09-01T00:00:00Z',
});

check("By Platform's interest shares: each its figure over the Total, rounded on its own", () => {
  // Three apps paying $1.00 each: 100 / 3 is 33.33 and a third, and the same
  // figure reads the same share, 33.33 three times; the column adds to 99.99.
  const paid = (id, platform, interest) => ({ ...flat(0), id, platform, repay_amount: 10000 + interest });
  const r = summaryReport(
    [
      paid(1, 'aave', 1),
      paid(2, 'morpho', 1),
      paid(3, 'kamino', 1),
      paid(4, 'jupiter', 0),
      // Ether.fi's only trade is open: no interest measured, so no share.
      { ...flat(0), id: 5, platform: 'etherfi', sell_date: null, sell_amount: null, sell_eth: null, repay_date: null, repay_amount: null },
    ],
    AS_OF,
  );
  const share = Object.fromEntries(r.byPlatform.map((b) => [b.platform, b.interestShare]));
  assert.deepEqual(share, { aave: 33.33, etherfi: null, morpho: 33.33, jupiter: 0, kamino: 33.33 });
  assert.equal(breakdownTotal(r).interestShare, 100);
  // $412.37, $7.85 and $1.66 of $421.88 print 97.75%, 1.86% and 0.39% -
  // 97.7458..., 1.8607... and 0.3935... rounded.
  assert.deepEqual(sharesOf([41237, null, 785, 166]), [97.75, null, 1.86, 0.39]);
  // Nothing paid, or a negative part, leaves nothing to share out.
  const none = summaryReport([paid(1, 'aave', 0), paid(2, 'morpho', 0)], AS_OF);
  assert.deepEqual(none.byPlatform.map((b) => b.interestShare), [null, null]);
  assert.equal(breakdownTotal(none).interestShare, null);
  assert.deepEqual(sharesOf([500, -100]), [null, null]);
});

check("By Platform's shares of Closed, Borrowed and Fees: each its figure over the Total", () => {
  // Aave closes three $10,000 loans with $1.00 of fees each, Morpho two with
  // $2.00, Kamino one (Solana: no fees, a known $0.00), and Ether.fi has one
  // $10,000 loan open with $5.00 paid to buy. No interest anywhere.
  const t = (id, platform, gas, over = {}) => ({ ...flat(gas), id, platform, ...over });
  const open = { sell_date: null, sell_amount: null, sell_eth: null, repay_date: null, repay_amount: null };
  const r = summaryReport(
    [t(1, 'aave', 1), t(2, 'aave', 1), t(3, 'aave', 1), t(4, 'morpho', 2), t(5, 'morpho', 2), t(6, 'kamino', 0), t(7, 'etherfi', 5, open)],
    AS_OF,
  );
  const column = (k) => Object.fromEntries(r.byPlatform.map((b) => [b.platform, b[k]]));
  // Closed 3, 2, 1 of 6: 50, 33.33 and a third, 16.66 and two thirds, each
  // rounded to the nearest hundredth. Ether.fi's dash of a Closed gets no share.
  assert.deepEqual(column('closedShare'), { aave: 50, etherfi: null, morpho: 33.33, kamino: 16.67 });
  // Borrowed 30,000, 10,000, 20,000, 10,000 of 70,000: 42.857..., 14.285...,
  // 28.571..., 14.285... Ether.fi's and Kamino's equal loans read the same.
  assert.deepEqual(column('borrowedShare'), { aave: 42.86, etherfi: 14.29, morpho: 28.57, kamino: 14.29 });
  // Fees $3, $5, $4 and $0.00 of $12: 25, 41.66 and two thirds, 33.33 and a
  // third, 0.
  assert.deepEqual(column('feesShare'), { aave: 25, etherfi: 41.67, morpho: 33.33, kamino: 0 });
  assert.deepEqual(column('interestShare'), { aave: null, etherfi: null, morpho: null, kamino: null });
  const total = breakdownTotal(r);
  assert.deepEqual([total.closedShare, total.borrowedShare, total.interestShare, total.feesShare], [100, 100, null, 100]);
});

check('By Platform: the same figure reads the same share, even where the column then misses 100.00%', () => {
  // Five apps that each closed 2 of 13 trades are 15.3846...% each. Rounded so
  // the column added to exactly 100.00%, two of them read 15.39% beside three
  // reading 15.38%; each reads 15.38% now, beside Aave's 3 of 13 at 23.08%.
  const t = (id, platform) => ({ ...flat(0), id, platform });
  const ledger = [t(1, 'aave'), t(2, 'aave'), t(3, 'aave')];
  ['etherfi', 'morpho', 'jupiter', 'kamino', null].forEach((p, i) => ledger.push(t(10 + 2 * i, p), t(11 + 2 * i, p)));
  const r = summaryReport(ledger, AS_OF);
  assert.deepEqual(r.byPlatform.map((b) => b.closedShare), [23.08, 15.38, 15.38, 15.38, 15.38, 15.38]);
  assert.equal(breakdownTotal(r).closedShare, 100);
  // A share is rounded half up: 1 of 8 is exactly 12.5, 1 of 16,000 cents is
  // 0.00625%, which prints 0.01%.
  assert.deepEqual(sharesOf([1, 7]), [12.5, 87.5]);
  assert.deepEqual(sharesOf([1, 15999]), [0.01, 99.99]);
});

check("By Platform's shares: on random ledgers each column adds up to its Total, each share its nearest hundredth", () => {
  // The share's whole is the rows added up, so the rows have to add up to the
  // Total printed under them, or the shares would be of some other figure.
  let seed = 20261209;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const centsOf = (v) => (v === null ? null : cents(v));
  const COLUMNS = [
    ['closedShare', (b) => (b.closed > 0 ? b.closed : null), (tot) => tot.closed],
    ['borrowedShare', (b) => centsOf(b.borrowed), (tot) => centsOf(tot.borrowed)],
    ['interestShare', (b) => centsOf(b.interestPaid), (tot) => centsOf(tot.interestPaid)],
    ['feesShare', (b) => centsOf(b.feesPaid), (tot) => centsOf(tot.feesPaid)],
  ];
  for (let run = 0; run < 300; run += 1) {
    const ledger = Array.from({ length: 1 + Math.floor(rnd() * 12) }, (_, i) => {
      const loan = Math.round(1000 + rnd() * 90000) / 100 * 100 + Math.floor(rnd() * 100) / 100;
      const eur = rnd() < 0.3;
      const rate = (stage) => (eur && rnd() < 0.8 ? { [`${stage}_fx`]: 1.05 + rnd() / 10, [`${stage}_fx_date`]: '2026-09-01' } : {});
      const stage = pick(['borrowed', 'bought', 'sold', 'closed', 'closed', 'closed']);
      const gas = () => (rnd() < 0.2 ? null : Math.round(rnd() * 2000) / 100);
      const trade = {
        ...flat(gas()), id: i + 1, platform: pick(['aave', 'etherfi', 'morpho', 'jupiter', 'kamino', null]),
        borrow_currency: eur ? 'EURC' : 'USDC', borrow_amount: loan, buy_amount: loan, borrow_gas_usd: gas(),
        sell_amount: Math.round(loan * (0.9 + rnd() / 5) * 100) / 100, sell_gas_usd: gas(), repay_gas_usd: gas(),
        // Now and then repaid for less than borrowed: an interest below zero.
        repay_amount: Math.round(loan * (rnd() < 0.05 ? 0.999 : 1 + rnd() / 50) * 100) / 100,
        ...rate('borrow'), ...rate('buy'), ...rate('sell'), ...rate('repay'),
      };
      const blank = (...keys) => Object.fromEntries(keys.map((k) => [k, null]));
      if (stage === 'borrowed') Object.assign(trade, blank('buy_date', 'buy_amount', 'buy_eth', 'buy_gas_usd'));
      if (stage === 'borrowed' || stage === 'bought') Object.assign(trade, blank('sell_date', 'sell_amount', 'sell_eth', 'sell_gas_usd'));
      if (stage !== 'closed') Object.assign(trade, blank('repay_date', 'repay_amount', 'repay_gas_usd'));
      return trade;
    });
    const r = summaryReport(ledger, AS_OF);
    const total = breakdownTotal(r);
    for (const [share, partOf, totalOf] of COLUMNS) {
      const parts = r.byPlatform.map(partOf);
      const known = parts.filter((p) => p !== null);
      const whole = known.reduce((a, b) => a + b, 0);
      if (known.length) assert.equal(whole, totalOf(total), `run ${run}: ${share}'s rows add up to its Total`);
      const shares = r.byPlatform.map((b) => b[share]);
      const sharing = whole > 0 && known.every((p) => p >= 0);
      parts.forEach((p, i) => {
        if (p === null || !sharing) return assert.equal(shares[i], null, `run ${run}: ${share} has none`);
        // The nearest hundredth to p / whole: never half a hundredth or more off.
        assert.ok(Math.abs(shares[i] - (p / whole) * 100) <= 0.005 + 1e-9, `run ${run}: ${share} ${shares[i]} is ${(p / whole) * 100}`);
        assert.equal(Math.round(shares[i] * 100) / 100, shares[i], `run ${run}: ${share} to two places`);
        parts.forEach((q, j) => q === p && assert.equal(shares[j], shares[i], `run ${run}: equal ${share}s read alike`));
      });
      // Each within half a hundredth, so the column within that per row of 100.
      const sum = Math.round(shares.reduce((a, v) => a + (v ?? 0), 0) * 100);
      if (sharing) assert.ok(Math.abs(sum - 10000) <= known.length / 2, `run ${run}: ${share} adds to ${sum / 100}`);
      assert.equal(total[share], sharing ? 100 : null, `run ${run}: the Total's ${share}`);
    }
  }
});

check('a Jupiter or Kamino trade counts no gas, and none is missing', () => {
  // flat(2): a 10,000 loop at 0% whose 2 of fees are the whole loss. On
  // Jupiter the fees stored are not counted, nor is the repayment's blank one.
  const evm = derive({ ...flat(2), platform: 'aave', repay_gas_usd: null }, AS_OF);
  assert.deepEqual([evm.netGainUsd, evm.feesUsd, evm.feesMissing, evm.gasless], [-2, 2, ['repay'], false]);
  const sol = derive({ ...flat(2), platform: 'jupiter', repay_gas_usd: null }, AS_OF);
  assert.deepEqual([sol.netGainUsd, sol.netGain, sol.feesUsd, sol.feesMissing, sol.gasless], [0, 0, null, [], true]);
  // Stats: Kamino's trade adds no fee and is no trade with fees not recorded.
  const r = summaryReport([{ ...flat(2), id: 1, platform: 'aave' }, { ...flat(2), id: 2, platform: 'kamino', repay_gas_usd: null }], AS_OF);
  assert.deepEqual([r.feesPaid, r.feesUnrecorded], [2, 0]);
  // Kamino's alone: no fee is a known $0.00, not a dash for one unmeasured.
  const k = summaryReport([{ ...flat(2), id: 3, platform: 'kamino' }], AS_OF);
  assert.deepEqual([k.feesPaid, k.feesUnrecorded], [0, 0]);
  // The CSV leaves its gas columns blank, and its fees_usd is the $0.00 Stats
  // counts, not a blank that read as a fee nobody recorded.
  const [head, row] = tradesCsv([{ ...flat(2), platform: 'jupiter' }]).trim().split(/\r?\n/).map((l) => l.split(';'));
  for (const c of ['buy_swap_cost_usd', 'sell_swap_cost_usd', 'fees_not_recorded']) assert.equal(row[head.indexOf(c)], '', c);
  assert.equal(row[head.indexOf('fees_usd')], '0');
});

check('the CSV rounds a half cent away from zero, as the page prints it', () => {
  const [head, row] = tradesCsv([flat(1.375)]).trim().split(/\r?\n/).map((l) => l.split(';'));
  assert.equal(row[head.indexOf('net_gain_usd')], '-1,38');
  assert.equal(row[head.indexOf('fees_usd')], '1,38');
});

check('the CSV rounds 1.005 to 1.01, as the page prints it', () => {
  // Multiplying by 100 first lands on 100.49999999999999 and rounds down.
  const [head, row] = tradesCsv([flat(1.005)]).trim().split(/\r?\n/).map((l) => l.split(';'));
  assert.equal(row[head.indexOf('fees_usd')], '1,01');
  assert.equal(row[head.indexOf('net_gain_usd')], '-1,01');
});

check('a product on a half cent rounds up, on the card, in the CSV and in an estimate', () => {
  // 43,539.25 EURC at 1.14 is 49,634.745 by hand, held as 49634.744999999995;
  // 9,738.80 at 1.0125 is 9,860.535. Each printed a cent low.
  const t = {
    id: 1, borrow_date: '2026-09-01', borrow_amount: 43539.25, borrow_currency: 'EURC', borrow_apr: 4, borrow_fx: 1.14,
    buy_date: '2026-09-01', buy_amount: 9738.8, buy_eth: 3, buy_fx: 1.0125, buy_gas_usd: 1,
  };
  const d = derive(t, AS_OF);
  assert.equal(d.borrowUsd, 49634.75);
  assert.equal(d.buyUsd, 9860.54);
  const [head, row] = tradesCsv([t]).trim().split(/\r?\n/).map((l) => l.split(';'));
  assert.equal(row[head.indexOf('borrow_usd')], '49634,75');
  // 0.3 bought, 0.2 sold for 600: the 0.1 kept is worth 123.445 at $1,234.45,
  // so $123.45, and the estimate is -66.67 + 123.45 - 333.33 = -276.55. The
  // quantity kept, 0.3 - 0.2, is held as 0.09999999999999998.
  const p = {
    id: 2, side: 'long', platform: 'aave', borrow_date: '2026-09-01', borrow_amount: 1000, borrow_currency: 'USDC', borrow_apr: 0,
    borrow_gas_usd: 0, buy_date: '2026-09-01', buy_amount: 1000, buy_eth: 0.3, buy_gas_usd: 0,
    sell_date: '2026-09-02', sell_amount: 600, sell_eth: 0.2, sell_gas_usd: 0,
  };
  assert.equal(cents(estimatedGainUsd(p, derive(p, AS_OF), 1234.45)), -27655);
});

check('the CSV defuses a note a spreadsheet would run as a formula', () => {
  const [head, row] = tradesCsv([{ ...flat(1), notes: '=1+1' }]).trim().split(/\r?\n/).map((l) => l.split(';'));
  assert.equal(row[head.indexOf('notes')], "'=1+1");
  assert.equal(row[head.indexOf('net_gain_usd')], '-1', 'a negative figure stays a number');
});

check('the blended rate weighs each trade by its loan and its days', () => {
  // $50 on 10,000 over 1 day (182.5% annualized) and $900 on 30,000 over 90
  // days (12.17%). Blended is all the gain over all the capital-days:
  // 950 * 36500 / (10,000 * 1 + 30,000 * 90) = 12.7952%. Unweighted it would
  // read 97.33%, weighted by size alone 54.75%.
  const usdc = (id, from, to, loan, gain) => ({
    id, borrow_currency: 'USDC', borrow_date: from, borrow_amount: loan, borrow_apr: 0, borrow_gas_usd: 0,
    buy_date: from, buy_amount: loan, buy_eth: 4, buy_gas_usd: 0, sell_date: to, sell_amount: loan + gain,
    sell_eth: 4, sell_gas_usd: 0, repay_date: to, repay_amount: loan, repay_gas_usd: 0,
  });
  const r = summaryReport([usdc(1, '2026-09-01', '2026-09-02', 10000, 50), usdc(2, '2026-06-01', '2026-08-30', 30000, 900)], AS_OF);
  near(r.avgPct, (950 * 36500) / 2710000, 'blended');
});

// The file as Excel will read it: rows split on CRLF, cells on the semicolon.
const csvRows = (trades, asOf = AS_OF) => {
  const text = tradesCsv(trades, asOf);
  const [head, ...rows] = text.replace(/^﻿/, '').trimEnd().split('\r\n').map((l) => l.split(';'));
  return { text, head, rows, at: (row, k) => row[head.indexOf(k)] };
};

check('the CSV is UTF-8 with a byte order mark, CRLF lines, oldest borrow first', () => {
  const later = { ...flat(1), id: 8, borrow_date: '2026-09-01' };
  const earlier = { ...flat(1), id: 9, borrow_date: '2026-08-01' };
  const { text, rows, at } = csvRows([later, earlier]);
  assert.ok(text.startsWith('﻿'));
  assert.equal(text.split('\r\n').length, 4, 'header, two rows, and a final CRLF');
  assert.deepEqual(rows.map((r) => at(r, 'id')), ['9', '8']);
});

check('the CSV leaves an unknown figure and an unreached stage empty, never 0', () => {
  // Borrowed only, with a swap fee left behind on the purchase it never made.
  const t = { id: 3, borrow_date: '2026-09-01', borrow_amount: 1000, borrow_currency: 'USDC', borrow_apr: 4, borrow_gas_usd: 0, buy_gas_usd: 5 };
  const { rows, at } = csvRows([t]);
  for (const k of ['net_gain_usd', 'buy_date', 'buy_swap_cost_usd', 'annualized_pct']) assert.equal(at(rows[0], k), '', k);
  assert.equal(at(rows[0], 'borrow_gas_usd'), '0', 'a recorded 0 is a 0');
});

check('the CSV writes the platform after the currency, empty when not recorded', () => {
  const { head, rows, at } = csvRows([{ ...flat(1), id: 1, platform: 'etherfi' }, { ...flat(1), id: 2, platform: null }]);
  assert.equal(head.indexOf('platform'), head.indexOf('currency') + 1);
  assert.equal(at(rows[0], 'platform'), 'etherfi');
  assert.equal(at(rows[1], 'platform'), '');
});

check('the CSV writes a tiny cbBTC quantity in digits, never in exponent form', () => {
  // 0.00000015 cbBTC was "1.5e-7" in the file, text to a spreadsheet; the
  // digits are the same, the point moved.
  const tiny = { ...flat(0), asset: 'cbbtc', buy_amount: 0.02, buy_eth: 0.00000015, sell_amount: 0.02, sell_eth: 0.00000015 };
  const { rows, at, text } = csvRows([tiny]);
  assert.equal(at(rows[0], 'buy_qty'), '0,00000015');
  assert.equal(at(rows[0], 'sell_qty'), '0,00000015');
  assert.ok(!/\de-\d/.test(text), 'no exponent anywhere in the file');
});

check('the CSV quotes a note holding a semicolon or a quote', () => {
  const { text } = csvRows([{ ...flat(1), notes: 'a; "b"' }]);
  assert.ok(text.includes(';"a; ""b"""\r\n'));
});

check('the CSV keeps an estimate out of net_gain_usd and rounds the rate as the page does', () => {
  // Sold, not repaid: no result yet, only the projection.
  const open = { ...flat(1), repay_date: null, repay_amount: null, repay_gas_usd: null };
  const { rows, at } = csvRows([open]);
  assert.equal(at(rows[0], 'net_gain_usd'), '');
  assert.notEqual(at(rows[0], 'net_gain_estimate_usd'), '');
  // Closed: -1 on 10,000 over 3 days is -1.2167% annualized, printed -1.22%.
  const closed1 = csvRows([flat(1)]);
  assert.equal(closed1.at(closed1.rows[0], 'annualized_pct'), '-1,22');
  // +4.50 on 10,000 over 3 days: 4.5 / 10,000 x 365 / 3 x 100 = 5.475%, which
  // the page prints 5.48%. Through toFixed the file wrote 5,47.
  const half = csvRows([{ ...flat(0), sell_amount: 10004.5 }]);
  assert.equal(half.at(half.rows[0], 'annualized_pct'), '5,48');
});

check('the CSV files a trade by the year it was repaid, and names the file by year', () => {
  const across = { ...flat(1), borrow_date: '2025-12-30', buy_date: '2025-12-30', sell_date: '2026-01-02', repay_date: '2026-01-02' };
  const { rows, at } = csvRows([across]);
  assert.equal(at(rows[0], 'stats_year'), '2026');
  assert.equal(csvFileName('2026'), 'eth-roundtrip-trades-2026.csv');
  assert.equal(csvFileName('all'), 'eth-roundtrip-trades-all.csv');
  assert.equal(csvFileName('../x'), 'eth-roundtrip-trades-all.csv');
});

check('the CSV\'s gas columns add up to its fees_usd', () => {
  // Two fees typed as 1.005, which the cards print $1.01 each and fees_usd
  // counts as 2.02. Written as typed, the columns read 1,005 and 1,005.
  const t = { ...flat(1.005), borrow_gas_usd: 1.005 };
  const [head, row] = tradesCsv([t]).trim().split(/\r?\n/).map((l) => l.split(';'));
  assert.equal(row[head.indexOf('borrow_gas_usd')], '1,01');
  assert.equal(row[head.indexOf('fees_usd')], '2,02');
});

check('a timer interval from the environment stays where a timer can use it', () => {
  assert.equal(intervalMs(undefined, 3600000), 3600000);
  assert.equal(intervalMs('abc', 3600000), 3600000);
  assert.equal(intervalMs('-5', 3600000), 3600000);
  assert.equal(intervalMs('2000', 3600000), 2000);
  // Above 2^31 - 1 Node fires every millisecond instead.
  assert.equal(intervalMs('99999999999', 3600000), 2147483647);
});

/* ------------------------------------------------- totals add up as printed */

// A dollar trade that nets 99.004: 1,100 for the ETH that cost 1,000, less a
// swap fee of 0.996 (fees take three decimals). It prints $99.00.
const cent = (id, month, over = {}) => ({
  id, borrow_currency: 'USDT', borrow_date: `2026-${month}-01`, borrow_amount: 1000, borrow_apr: 0, borrow_gas_usd: 0,
  buy_date: `2026-${month}-01`, buy_amount: 1000, buy_eth: 1, buy_gas_usd: 0.996,
  sell_date: `2026-${month}-02`, sell_amount: 1100, sell_eth: 1, sell_gas_usd: 0,
  repay_date: `2026-${month}-02`, repay_amount: 1000, repay_gas_usd: 0, ...over,
});

check('every money total is the sum of its lines as printed', () => {
  // Three trades of $99.00 each, in three months. The total of the raw
  // figures, 297.012, printed $297.01 over three lines of $99.00.
  const r = summaryReport([cent(1, '03'), cent(2, '04'), cent(3, '05')], AS_OF);
  assert.deepEqual(r.byMonth.map((m) => m.netGain), [99, 99, 99]);
  assert.equal(r.byCurrency[0].netGain, 297);
  assert.equal(r.netGain, 297);
  assert.equal(r.feesPaid, 3, 'three fees of 0.996, each printed $1.00');
});

check('a half cent is a cent in a total, as the page prints it', () => {
  // A fee of 1.005 prints $1.01; multiplying by 100 first rounded it to 1.00.
  const r = summaryReport([cent(1, '03', { buy_gas_usd: 1.005 }), cent(2, '04', { buy_gas_usd: 1.005 })], AS_OF);
  assert.equal(r.feesPaid, 2.02);
  // Each card: Gross +100.00, less the fee it prints, $1.01, is $98.99. Taking
  // off the raw 1.005 left 98.995, printed $99.00 under lines adding to 98.99.
  assert.equal(r.netGain, 197.98);
});

check('the header\'s estimate is the sum of the positions under it', () => {
  // Held 1 ETH bought for 1,000 at 0%, fee 0.996, ETH at 1,100: 99.004 each.
  const held1 = (id) => ({ ...cent(id, '09'), sell_date: null, sell_amount: null, sell_eth: null, repay_date: null, repay_amount: null });
  const g = openGainsUsd([held1(1), held1(2)], { ETH: 1100 }, {}, AS_OF);
  assert.equal(g.total, 198);
});

check('a loss that prints as -$0.01 is counted as a loss', () => {
  const r = summaryReport([flat(0.005)], AS_OF);
  assert.equal(r.losses, 1);
  assert.equal(r.wins, 0);
});

check('a trade dated after today is derived on its own day', () => {
  assert.equal(derivedOn(held({ borrow_date: '2026-10-02', buy_date: '2026-10-02' }), AS_OF), '2026-10-02');
  assert.equal(derivedOn(held(), AS_OF), AS_OF);
});

/* ------------------------------------------- production's script policy */

// The hashes production's nginx Content Security Policy admits, one per inline
// script on the public pages. Editing a script changes its hash and the browser
// then blocks it - silently, in production only. That is how the 1.3.5 theme
// fix shipped and never ran. If a check below fails on purpose, the new hash
// has to go into nginx's Content-Security-Policy line too, and then here.
const CSP_PINNED = [
  // The theme read before first paint, on both pages, under the
  // ethroundtrip-theme key and the old myaave-theme one.
  'sha256-ydfKTROXhrKp+JMGg4E0f5iPi3jzeU8+11xdzEbfRvs=',
  // The theme toggle, the same on both pages: storage and the system theme
  // get a try each (a dark system with storage blocked turned light), it
  // follows the system live while nobody has chosen here (showing a choice
  // saved meanwhile in another tab), and it saves under the new key.
  'sha256-W9be3A+UEXvbL09tjpkkWtuJt36Q7WGeXBruE3mVoH0=',
];

const inlineScriptHashes = (file) => {
  const html = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(
    (m) => `sha256-${createHash('sha256').update(m[1], 'utf8').digest('base64')}`,
  );
};

check('the landing pages\' inline scripts are the ones nginx admits', () => {
  for (const file of ['landing/index.html', 'landing/404.html']) {
    for (const h of inlineScriptHashes(file)) assert.ok(CSP_PINNED.includes(h), `${file}: ${h} is not in nginx's CSP`);
  }
});

check('the ledger page has no inline script for the CSP to block', () => {
  assert.deepEqual(inlineScriptHashes('public/index.html'), []);
});

// The Online Docs: a renamed screenshot or heading leaves a broken picture or a
// dead link nobody would see until a reader did, and the text holds to its
// style (no em dashes).
check('the Online Docs: no inline script, every picture in both themes, every link lands', () => {
  assert.deepEqual(inlineScriptHashes('public/docs/index.html'), []);
  const html = readFileSync(new URL('../public/docs/index.html', import.meta.url), 'utf8');
  const shown = [...html.matchAll(/src="\/docs\/img\/([^"]+)-(light|dark)\.webp"/g)];
  assert.ok(shown.length > 0, 'the docs show screenshots');
  for (const [, name] of shown) {
    for (const theme of ['light', 'dark']) {
      assert.ok(shown.some((m) => m[1] === name && m[2] === theme), `${name} is not shown in ${theme}`);
      assert.ok(existsSync(new URL(`../public/docs/img/${name}-${theme}.webp`, import.meta.url)), `${name}-${theme}.webp is missing`);
    }
  }
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.has(id), `nothing on the page is #${id}`);
  for (const file of ['index.html', 'docs.js', 'docs.css']) {
    const text = readFileSync(new URL(`../public/docs/${file}`, import.meta.url), 'utf8');
    assert.ok(!text.includes('\u2014'), `${file} has an em dash`);
  }
});

// What the public pages load. Production's nginx serves `/landing/` (and `/`)
// without its password and everything else behind it, so a resource outside
// `/landing/` makes the browser ask a visitor to log in on the public page -
// the landing logo did that, from the root, in every browser without saved
// credentials. Links a visitor follows (`<a href>`, canonical, preconnect) are
// not loads and are left out; Google Fonts is the one outside host.
const LANDING_SITE = 'https://ethroundtrip.com';
const FONT_HOSTS = ['https://fonts.googleapis.com/', 'https://fonts.gstatic.com/'];
const LOADING_RELS = /\b(stylesheet|icon|apple-touch-icon|manifest|preload|modulepreload|mask-icon)\b/i;

function landingLoads(file) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  if (file.endsWith('.css')) return [...text.matchAll(/url\(\s*['"]?([^'")]+)/g)].map((m) => m[1]);
  const urls = [];
  for (const m of text.matchAll(/<(?:img|script|source|video|audio|iframe)\b[^>]*?\ssrc="([^"]+)"/gi)) urls.push(m[1]);
  for (const m of text.matchAll(/\ssrcset="([^"]+)"/gi)) {
    for (const part of m[1].split(',')) urls.push(part.trim().split(/\s+/)[0]);
  }
  for (const m of text.matchAll(/<link\b[^>]*>/gi)) {
    const rel = m[0].match(/\srel="([^"]+)"/i)?.[1] ?? '';
    const href = m[0].match(/\shref="([^"]+)"/i)?.[1];
    if (href && LOADING_RELS.test(rel)) urls.push(href);
  }
  // The preview image a scraper fetches without the password, too.
  for (const m of text.matchAll(/<meta\b[^>]*(?:property|name)="(?:og:image|twitter:image)"[^>]*>/gi)) {
    const content = m[0].match(/\scontent="([^"]+)"/i)?.[1];
    if (content) urls.push(content);
  }
  return urls;
}

check('the public pages load only from /landing/, and every file they name is there', () => {
  for (const file of ['landing/index.html', 'landing/404.html', 'landing/styles.css']) {
    const loads = landingLoads(file);
    assert.ok(loads.length > 0 || file.endsWith('.css'), `${file}: found nothing it loads`);
    for (const raw of loads) {
      if (raw.startsWith('data:') || FONT_HOSTS.some((h) => raw.startsWith(h))) continue;
      const local = raw.startsWith(LANDING_SITE) ? raw.slice(LANDING_SITE.length) : raw;
      assert.ok(local.startsWith('/landing/'), `${file} loads ${raw}, outside /landing/: nginx asks for the password there`);
      const onDisk = new URL(`..${local.split(/[?#]/)[0]}`, import.meta.url);
      assert.ok(existsSync(onDisk), `${file} loads ${raw}, which is not in landing/`);
    }
  }
});

/* ----------------------------------------------- dates, spans and stages */

check('an impossible date is not a date', () => {
  assert.equal(parseDate('2026-02-31'), null);
  assert.equal(parseDate('2026-02-28'), Date.UTC(2026, 1, 28));
});

check('a stand-in rate is asked about again only while its day is recent', () => {
  // A Saturday trade on Friday's rate, asked about the Monday after: still
  // replaceable. Eleven days on, the rate it has is the rate.
  assert.equal(isProvisionalFx('2026-09-19', '2026-09-18', '2026-09-21'), true);
  assert.equal(isProvisionalFx('2026-09-19', '2026-09-18', '2026-09-30'), false);
  assert.equal(isProvisionalFx('2026-09-19', '2026-09-19', '2026-09-20'), false, 'its own day\'s rate');
});

check('a backwards span has no interest and no rate; a same-day one counts as a day', () => {
  assert.equal(accruedInterest(1000, 4, -1), null);
  assert.equal(annualizedPct(10, 1000, -1), null);
  // 10 on 1,000 in a day: 1% a day, 365% a year.
  near(annualizedPct(10, 1000, 0), 365, 'same day');
});

check('a stage with an amount of 0 is not filled in', () => {
  assert.equal(stages(held({ buy_amount: 0 })).bought, false);
  assert.equal(stages(held()).bought, true);
});

check('selling more ETH than was bought leaves none held, not a negative', () => {
  // Aave's interest: 10.5 ETH sold of 10 bought.
  assert.equal(derive(sold({ sell_eth: 10.5 }), AS_OF).retainedEth, 0);
});

check('an unrecorded fee is not a free one, and a blank Aave fee is not unrecorded', () => {
  const none = derive(held({ borrow_gas_usd: null, buy_gas_usd: null }), AS_OF);
  assert.equal(none.feesUsd, null);
  assert.deepEqual(none.feesMissing, ['borrow', 'buy']);
  // The swap fee is there and the lend fee left blank: nothing is missing.
  assert.deepEqual(derive(held({ buy_lend_gas_usd: null }), AS_OF).feesMissing, []);
});

/* ---------------------------------------------------------- the year tabs */

check('an open trade counts in the current year, and the tabs run newest first', () => {
  const open = held({ id: 1, borrow_date: '2025-12-01', buy_date: '2025-12-01' });
  assert.equal(statsYear(open, AS_OF), '2026');
  const old = closed({ id: 2, borrow_date: '2024-03-01', buy_date: '2024-03-01', sell_date: '2024-03-05', repay_date: '2024-03-06' });
  assert.deepEqual(statsYears([old, open], AS_OF), ['2026', '2024']);
});

/* --------------------------------------------------------------- Stats */

// A dollar trade closed on `to`: 1,000 on 1 ETH, sold for 1,000 + gain.
const shut = (id, to, gain, over = {}) => ({
  id, borrow_currency: 'USDC', borrow_date: '2026-03-01', borrow_amount: 1000, borrow_apr: 0, borrow_gas_usd: 0,
  buy_date: '2026-03-01', buy_amount: 1000, buy_eth: 1, buy_gas_usd: 0, sell_date: to, sell_amount: 1000 + gain,
  sell_eth: 1, sell_gas_usd: 0, repay_date: to, repay_amount: 1000, repay_gas_usd: 0, ...over,
});

check('Stats: months run newest first, and a flat trade is neither won nor lost', () => {
  const r = summaryReport([shut(1, '2026-03-11', 50), shut(2, '2026-05-11', 0)], AS_OF);
  assert.deepEqual(r.byMonth.map((m) => m.label), ['May 2026', 'Mar 2026']);
  assert.equal(r.wins, 1);
  assert.equal(r.losses, 0);
});

check('Stats: Total borrowed counts open trades; Average hold only closed ones with a result', () => {
  // Closed in 10 days, a 2,000 loan still open, and a closed euro trade with
  // no rate held 30 days, which has no dollar result to average.
  const open = { id: 3, borrow_currency: 'USDC', borrow_date: '2026-09-01', borrow_amount: 2000, borrow_apr: 0 };
  const rateless = shut(4, '2026-03-31', 10, { borrow_currency: 'EURC' });
  const r = summaryReport([shut(1, '2026-03-11', 50), open, rateless], AS_OF);
  assert.equal(r.totalBorrowed, 3000, '1,000 closed + 2,000 open; the euro trade has no rate');
  assert.equal(r.avgHoldDays, 10);
});

check('Stats: a closed trade whose rate cannot be worked out is not ranked by rate', () => {
  // Dated backwards, so annualizedPct answers null. Compared as a number it
  // sat below every positive rate and took "smallest".
  const odd = shut(2, '2026-02-20', 5);
  const r = summaryReport([shut(1, '2026-03-11', 50), odd], AS_OF);
  assert.equal(r.worstPct.id, 1);
});

check('Stats: the Total line under By Platform, asset and currency is its columns added up', () => {
  // Aave +50 on ETH in 10 days, Morpho +30 on cbBTC in 20, one recorded
  // nowhere +20 in 5, 2,000 open on Morpho with nothing bought, and a closed
  // EURC trade with no rate: counted, but in no dollar figure.
  // Wallets: 2 holds trades 1 and 4, 1 holds trade 2, trades 3 and 5 none.
  const open = { id: 4, borrow_currency: 'USDC', borrow_date: '2026-09-01', borrow_amount: 2000, borrow_apr: 0, platform: 'morpho', wallet_id: 2 };
  const r = summaryReport([
    shut(1, '2026-03-11', 50, { platform: 'aave', wallet_id: 2 }),
    shut(2, '2026-03-21', 30, { platform: 'morpho', asset: 'cbbtc', buy_eth: 0.01, sell_eth: 0.01, wallet_id: 1 }),
    shut(3, '2026-03-06', 20),
    open,
    shut(5, '2026-03-11', 10, { borrow_currency: 'EURC', platform: 'aave' }),
  ], AS_OF);
  const total = breakdownTotal(r);
  // Worked by hand: 4 closed, 1 open, 1,000 x 3 + 2,000 borrowed in dollars,
  // +100 net, and (50/1000*365/10*10 + 30/1000*365/20*20 + 20/1000*365/5*5)
  // / (10 + 20 + 5) thousand-days = 36.5 / 35 * 100 = 104.2857...%.
  assert.deepEqual([total.closed, total.open, total.borrowed, total.netGain], [4, 1, 5000, 100]);
  assert.ok(Math.abs(total.avgPct - 3650 / 35) < 1e-9, `avgPct ${total.avgPct}`);
  assert.equal(total.missingFx, 1);
  const add = (rows, f) => rows.reduce((a, b) => a + Math.round((b[f] ?? 0) * 100), 0) / 100;
  for (const rows of [r.byPlatform, r.byWallet, r.byAsset, r.byCurrency]) {
    assert.deepEqual([add(rows, 'closed'), add(rows, 'open'), add(rows, 'borrowed'), add(rows, 'netGain')], [4, 1, 5000, 100]);
  }
  // A tab whose only loan has no rate: Borrowed is unknown, not $0.00.
  const none = breakdownTotal(summaryReport([{ ...open, borrow_currency: 'EURC' }], AS_OF));
  assert.equal(none.borrowed, null);
});

check('Stats: By wallet groups by the wallet named, none last, and an id that names none counts as none', () => {
  // 1,000 at 0% on 1 ETH each: wallet 2 +50 and +10 (one id arriving as
  // text), wallet 1 +40, and four naming no wallet: none, 0, a fraction, junk.
  const r = summaryReport([
    shut(1, '2026-03-11', 50, { wallet_id: 2 }),
    shut(2, '2026-03-11', 40, { wallet_id: 1 }),
    shut(3, '2026-03-11', 10, { wallet_id: '2' }),
    shut(4, '2026-03-11', 5),
    shut(5, '2026-03-11', 5, { wallet_id: 0 }),
    shut(6, '2026-03-11', 5, { wallet_id: 1.5 }),
    shut(7, '2026-03-11', 5, { wallet_id: 'x' }),
  ], AS_OF);
  assert.deepEqual(r.byWallet.map((b) => b.wallet), [1, 2, null]);
  assert.deepEqual(r.byWallet.map((b) => [b.closed, b.borrowed, b.netGain]), [[1, 1000, 40], [2, 2000, 60], [4, 4000, 20]]);
  assert.ok(r.byWallet.every((b) => !('borrowedNative' in b) && !('netGainNative' in b)), 'dollars only');
});

check('the CSV names each trade\'s wallet, its address and chain, and defuses a name read as a formula', () => {
  const wallets = { 3: { name: '=Main', address: '0xAbC0000000000000000000000000000000000001', chain: 'Base' } };
  const text = tradesCsv([{ ...flat(0), wallet_id: 3 }, { ...flat(0), id: 8 }], AS_OF, (id) => wallets[id] ?? null);
  const [head, a, b] = text.trim().split(/\r?\n/).map((l) => l.split(';'));
  const at = (row, c) => row[head.indexOf(c)];
  assert.deepEqual([at(a, 'wallet'), at(a, 'wallet_address'), at(a, 'wallet_chain')], ["'=Main", '0xAbC0000000000000000000000000000000000001', 'Base']);
  assert.deepEqual([at(b, 'wallet'), at(b, 'wallet_address'), at(b, 'wallet_chain')], ['', '', '']);
  // Called with no wallets at all, as before: the columns are there, empty.
  const [, c] = tradesCsv([{ ...flat(0), wallet_id: 3 }], AS_OF).trim().split(/\r?\n/).map((l) => l.split(';'));
  assert.equal(c[head.indexOf('wallet')], '');
});

check('Stats: Morpho has a By Platform row of its own, after Aave and Ether.fi', () => {
  // 1,000 at 0% on 1 ETH each: Morpho +40, Aave +50, and one recorded nowhere.
  const r = summaryReport([
    shut(1, '2026-03-11', 40, { platform: 'morpho' }),
    shut(2, '2026-03-11', 50, { platform: 'aave' }),
    shut(3, '2026-03-11', 20),
  ], AS_OF);
  assert.deepEqual(r.byPlatform.map((b) => b.platform), ['aave', 'morpho', null]);
  assert.deepEqual([r.byPlatform[1].closed, r.byPlatform[1].borrowed, r.byPlatform[1].netGain], [1, 1000, 40]);
});

check('Stats: By Platform splits the tab by platform, unrecorded last, and its rows add up', () => {
  // Three closed 1,000 loans, each at 0% on 1 ETH: Aave +50 in 10 days,
  // Ether.fi +30 in 20, and one recorded nowhere +20 in 5; plus 2,000 still
  // open on Ether.fi and one naming a platform this ledger does not know,
  // which counts as not recorded rather than as a row of its own.
  const open = { id: 4, borrow_currency: 'USDC', borrow_date: '2026-09-01', borrow_amount: 2000, borrow_apr: 0, platform: 'etherfi' };
  const r = summaryReport([
    shut(3, '2026-03-06', 20),
    shut(2, '2026-03-21', 30, { platform: 'etherfi' }),
    open,
    shut(1, '2026-03-11', 50, { platform: 'aave' }),
    shut(5, '2026-03-11', 0, { platform: 'uniswap' }),
  ], AS_OF);
  assert.deepEqual(r.byPlatform.map((b) => b.platform), ['aave', 'etherfi', null]);
  const [aave, etherfi, none] = r.byPlatform;
  assert.deepEqual([aave.closed, aave.open, aave.borrowed, aave.netGain], [1, 0, 1000, 50]);
  assert.deepEqual([etherfi.closed, etherfi.open, etherfi.borrowed, etherfi.netGain], [1, 1, 3000, 30]);
  assert.deepEqual([none.closed, none.open, none.borrowed, none.netGain], [2, 0, 2000, 20]);
  // 50 on 1,000 over 10 days is 182.5% a year; 30 over 20 days is 54.75%.
  assert.ok(Math.abs(aave.avgPct - 182.5) < 1e-9, aave.avgPct);
  assert.ok(Math.abs(etherfi.avgPct - 54.75) < 1e-9, etherfi.avgPct);
  assert.equal(r.byPlatform.reduce((s, b) => s + b.netGain, 0), r.netGain);
  assert.equal(r.byPlatform.reduce((s, b) => s + b.borrowed, 0), r.totalBorrowed);
  assert.ok(!('borrowedNative' in aave), 'no native sum across coins');
});

// --- the Trades tab's years. A dollar loan of 7,000 at 0% from 12 Dec 2025,
// 2.5 ETH bought that day and sold on 13 Jan 2026 for 7,500, no gas: +500 in
// 2026, and an open position of $7,000 at the end of 2025.
const decJan = {
  id: 2, borrow_currency: 'USDC', borrow_date: '2025-12-12', borrow_amount: 7000, borrow_apr: 0, borrow_gas_usd: 0,
  buy_date: '2025-12-12', buy_amount: 7000, buy_eth: 2.5, buy_gas_usd: 0,
  sell_date: '2026-01-13', sell_amount: 7500, sell_eth: 2.5, sell_gas_usd: 0,
  repay_date: '2026-01-13', repay_amount: 7000, repay_gas_usd: 0,
};
// Repaid within 2025 (+100), open since 2024 and never repaid, and repaid in
// 2024 (+50): in no year after it.
const in2025 = { ...decJan, id: 1, borrow_date: '2025-03-01', buy_date: '2025-03-01', sell_date: '2025-03-05', sell_amount: 7100, repay_date: '2025-03-05' };
const since2024 = { id: 3, borrow_currency: 'USDC', borrow_date: '2024-06-01', borrow_amount: 2000, borrow_apr: 0, borrow_gas_usd: 0 };
const in2024 = { ...decJan, id: 4, borrow_date: '2024-02-01', buy_date: '2024-02-01', sell_date: '2024-02-03', sell_amount: 7050, repay_date: '2024-02-03' };

check('Trades years: a trade is in every year it was active in, and the current year is always there', () => {
  assert.deepEqual(tradeYears([], AS_OF), ['2026']);
  assert.deepEqual(tradeYears([decJan], AS_OF), ['2026', '2025']);
  // 2025 holds only a position opened in 2024 and still open, and still has its tab.
  assert.deepEqual(tradeYears([since2024], AS_OF), ['2026', '2025', '2024']);
  assert.deepEqual([2024, 2025, 2026].map((y) => activeInYear(decJan, String(y), AS_OF)), [false, true, true]);
  assert.deepEqual([2023, 2024, 2025, 2026].map((y) => activeInYear(in2024, String(y), AS_OF)), [false, true, false, false]);
  assert.deepEqual([2023, 2024, 2025, 2026].map((y) => activeInYear(since2024, String(y), AS_OF)), [false, true, true, true]);
  // A repayment date without its amount is not a repayment.
  assert.equal(activeInYear({ ...in2024, repay_amount: null }, '2026', AS_OF), true);
});

check('Trades years: the current year holds a trade dated after today, read as it is', () => {
  // The server takes its own tomorrow from a reader ahead of it: a loan dated
  // tomorrow, and a trade repaid tomorrow, seen by a reader still on today.
  const next = '2026-10-02';
  const loan = { id: 7, borrow_currency: 'USDC', borrow_date: next, borrow_amount: 5000, borrow_apr: 0 };
  const repaid = { ...decJan, id: 8, borrow_date: '2026-09-20', buy_date: '2026-09-20', sell_date: next, repay_date: next };
  const v = yearView([loan, repaid], '2026', AS_OF);
  assert.deepEqual(v.rows.map((t) => t.id), [7, 8]);
  const s = summarize(v.snapshot, v.end);
  assert.deepEqual([s.closedCount, s.netGain, s.openCount], [1, 500, 1]);
});

check('Trades years: tradeAt blanks the stages after its day, and only those', () => {
  const at = tradeAt({ ...decJan, derived: { stale: true } }, '2025-12-31');
  for (const f of ['sell_date', 'sell_amount', 'sell_eth', 'sell_gas_usd', 'repay_date', 'repay_amount', 'repay_gas_usd']) {
    assert.equal(at[f], null, f);
  }
  assert.deepEqual([at.borrow_amount, at.buy_date, at.buy_eth], [7000, '2025-12-12', 2.5]);
  assert.ok(!('derived' in at), 'a cached derive of the whole trade is not carried over');
  assert.equal(derive(at, '2025-12-31').status, 'HOLDING');
  assert.deepEqual(tradeAt(decJan, '2026-01-13'), decJan, 'a stage on the day itself stays');
  // A sale cannot stand once its purchase is blanked.
  const late = tradeAt({ ...decJan, buy_date: '2026-01-02' }, '2025-12-31');
  assert.deepEqual([late.buy_date, late.sell_date, late.repay_date], [null, null, null]);
});

check('Trades years: a gain counts once, in its closing year; a Dec->Jan loan is open on 31 Dec', () => {
  const trades = [decJan, in2025, since2024, in2024];
  const tiles = (year) => {
    const v = yearView(trades, year, AS_OF);
    const s = summarize(v.snapshot, v.end);
    return { rows: v.rows.map((t) => t.id).sort(), end: v.end, closed: s.closedCount, open: s.openCount, gain: s.netGain, out: s.deployed };
  };
  assert.deepEqual(tiles('2024'), { rows: [3, 4], end: '2024-12-31', closed: 1, open: 1, gain: 50, out: 2000 });
  assert.deepEqual(tiles('2025'), { rows: [1, 2, 3], end: '2025-12-31', closed: 1, open: 2, gain: 100, out: 9000 });
  assert.deepEqual(tiles('2026'), { rows: [2, 3], end: AS_OF, closed: 1, open: 1, gain: 500, out: 2000 });
  // The years add up to All, each gain counted once.
  const all = tiles('all');
  assert.equal(all.gain, 50 + 100 + 500);
  assert.equal(all.closed, 3);
  // An empty year: no rows, nothing closed or open, no gain.
  assert.deepEqual(tiles('2023'), { rows: [], end: '2023-12-31', closed: 0, open: 0, gain: null, out: null });
});

check('Stats: By Long/Short splits closed trades by side, Long, Short, unrecorded last, and adds up', () => {
  // Closed 1,000 loans at 0% on 1 ETH: two longs +50 and +30, a short -20,
  // one recorded nowhere +10 and one naming a side this ledger does not know,
  // +5, counted as not recorded; plus a long still open, in no row. The short
  // is a real one: 1 ETH borrowed, sold for 1,000, bought back for 1,020.
  const open = { id: 9, borrow_currency: 'USDC', borrow_date: '2026-09-01', borrow_amount: 2000, borrow_apr: 0, side: 'long' };
  const short = {
    id: 3, side: 'short', asset: 'eth', borrow_currency: 'USDC', borrow_date: '2026-03-01', borrow_amount: 1,
    borrow_apr: 0, sell_date: '2026-03-01', sell_amount: 1000, sell_eth: 1, sell_gas_usd: 0,
    buy_date: '2026-03-11', buy_amount: 1020, buy_eth: 1, buy_gas_usd: 0, repay_date: '2026-03-11', repay_amount: 1,
  };
  const r = summaryReport([
    shut(4, '2026-03-11', 10),
    short,
    open,
    shut(1, '2026-03-11', 50, { side: 'long' }),
    shut(2, '2026-03-21', 30, { side: 'long' }),
    shut(5, '2026-03-11', 5, { side: 'sideways' }),
  ], AS_OF);
  assert.deepEqual(r.bySide.map((b) => b.side), ['long', 'short', null]);
  assert.deepEqual(r.bySide.map((b) => [b.trades, b.netGain, b.borrowed]), [[2, 80, 2000], [1, -20, 1000], [2, 15, 2000]]);
  assert.equal(r.bySide.reduce((s, b) => s + b.netGain, 0), r.netGain);
  assert.equal(r.bySide.reduce((s, b) => s + b.trades, 0), r.valuedCount);
});

check('Stats: the coin total under Borrowed adds the loans as printed', () => {
  // Two EURC loans of 10,000.005 at 1.1 each print 10,000.01 and $11,000.01;
  // the coin line must read 20,000.02 beside $22,000.02, not 20,000.01.
  const e = (id) => ({ id, borrow_currency: 'EURC', borrow_date: '2026-09-01', borrow_amount: 10000.005, borrow_apr: 4, borrow_fx: 1.1 });
  const [row] = summaryReport([e(1), e(2)], AS_OF).byCurrency;
  assert.equal(row.borrowed, 22000.02);
  assert.equal(row.borrowedNative, 20000.02);
});

check('Stats: a trade repaid with no full sale is not open, and has no estimate', () => {
  // A legacy row: bought, repaid, never sold. CLOSED to `derive`, without a
  // result - so not an open position, in any count or on the hero.
  const t = { id: 8, borrow_currency: 'USDC', borrow_date: '2025-08-01', borrow_amount: 10000, borrow_apr: 4,
    buy_date: '2025-08-02', buy_amount: 10000, buy_eth: 4, buy_gas_usd: 1, repay_date: '2025-08-30',
    repay_amount: 10031, platform: 'aave' };
  const d = derive(t, AS_OF);
  assert.equal(d.status, 'CLOSED');
  const r = summaryReport([t], AS_OF);
  assert.equal(r.openCount, 0);
  assert.equal(r.byPlatform[0].open, 0);
  assert.equal(r.byCurrency[0].open, 0);
  assert.equal(estimatedGainUsd(t, d, 3450), null);
});

check('Stats: open capital is what has not been repaid', () => {
  // Repaid without a sale - the server refuses it, the maths must not count
  // it as capital still out either way.
  const repaidUnsold = held({ id: 5, repay_date: '2026-09-10', repay_amount: 30000 });
  assert.equal(summarize([repaidUnsold], AS_OF).deployed, null);
});

check('a euro loan cost splits into interest and currency rows that add up to it', () => {
  // Several fractional cases: the two rows as printed always sum to the cost.
  for (const [b, r, bf, rf] of [[30000.55, 30123.99, 1.1234, 1.1412], [9999.99, 10055.5, 1.0507, 1.0731], [12345.67, 12400.01, 1.1789, 1.0923]]) {
    const d = derive(closed({ ...eur(bf), repay_fx: rf, borrow_amount: b, repay_amount: r }), AS_OF);
    const P = (v) => Math.round(Number(Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false })) * 100) * Math.sign(v);
    assert.equal(P(d.interestPaidUsd) + P(d.principalFxUsd), P(d.loanCostUsd), `${b} at ${bf} to ${rf}`);
  }
  // One the two rates alone would miss by a cent: borrowed 9,999.99 at 1.1234
  // ($11,233.99), repaid 10,040.99 at 1.1111 ($11,156.54), so the loan cost
  // -$77.45 with $45.56 of it interest (41 x 1.1111). The rates give the
  // currency -122.9999, printed -$123.00, and the rows -$77.44; what is left
  // of the cost is -$123.01, and they add up.
  const d = derive(closed({ ...eur(1.1234), repay_fx: 1.1111, borrow_amount: 9999.99, repay_amount: 10040.99 }), AS_OF);
  near(d.loanCostUsd, -77.45, 'loan cost');
  near(d.interestPaidUsd, 45.56, 'of which interest');
  near(d.principalFxUsd, -123.01, 'of which currency');
});

/* ------------------------------------------------------------------ assets */

// The same loan, all 30,000 spent on 0.3 cbBTC - 100,000 a coin - with the
// same $3 + $5 of gas. cbBTC is valued at BTC's price.
const btc = (over = {}) => held({ asset: 'cbbtc', buy_eth: 0.3, ...over });

check('a trade that names no asset bought ETH; cbBTC is valued at BTC', () => {
  assert.equal(assetOf({}), 'eth');
  assert.equal(assetOf({ asset: 'doge' }), 'eth');
  assert.equal(assetOf({ asset: 'cbbtc' }), 'cbbtc');
  assert.equal(derive(btc(), AS_OF).asset, 'cbbtc');
  assert.equal(priceFor(btc(), { ETH: 3450, BTC: 97000 }), 97000);
  assert.equal(priceFor(held(), { ETH: 3450, BTC: 97000 }), 3450);
  assert.equal(priceFor(btc(), { ETH: 3450 }), null);
});

check('openGainsUsd values each position at its own market', () => {
  const g = openGainsUsd([held({ id: 1 }), btc({ id: 2 })], { ETH: 3450, BTC: 97000 }, {}, AS_OF);
  // ETH: 34,500 - 30,000 - 98.63 - 8 = 4,393.37. cbBTC: 0.3 x 97,000 is
  // 29,100.00, less the same 30,000, 98.63 and 8: -1,006.63. Marked at ETH's
  // price the cbBTC would have read 1,035 - 30,106.63 = -29,071.63.
  assert.deepEqual(g.rows.map((r) => r.id), [1, 2]);
  near(g.rows[1].gain, -1006.63, 'cbBTC position');
  near(g.total, 4393.37 - 1006.63, 'total');
});

// The same again in WBTC, 0.3 of it. WBTC is valued at its own price.
const wb = (over = {}) => held({ asset: 'wbtc', buy_eth: 0.3, ...over });

check('WBTC is valued at its own price, not at BTC\'s as cbBTC is', () => {
  assert.equal(assetOf({ asset: 'wbtc' }), 'wbtc');
  assert.equal(priceFor(wb(), { ETH: 3450, BTC: 97000, WBTC: 96500 }), 96500);
  assert.equal(priceFor(wb(), { ETH: 3450, BTC: 97000 }), null, 'no WBTC price is no price');
  const g = openGainsUsd([btc({ id: 1 }), wb({ id: 2 })], { ETH: 3450, BTC: 97000, WBTC: 96500 }, {}, AS_OF);
  // cbBTC: -1,006.63, as above. WBTC: 0.3 x 96,500 is 28,950.00, less the
  // 30,000, 98.63 and 8: -1,156.63. At BTC's price it would have read -1,006.63.
  near(g.rows[1].gain, -1156.63, 'WBTC position');
  near(g.total, -1006.63 - 1156.63, 'total');
});

check('a held quantity is worth what it prints as, so the worth and the gain agree', () => {
  // 3.33334999 ETH prints 3.3333: worth 3.3333 x 3,500 = 11,666.55, less the
  // 10,000 and 2 of fees, +1,664.55. From the raw quantity the worth was
  // 11,666.72 and the gain +1,664.72, under a printed worth of 11,666.55.
  const t = { id: 1, borrow_date: '2026-09-01', borrow_amount: 10000, borrow_currency: 'USDC', borrow_apr: 0,
    buy_date: '2026-09-01', buy_amount: 10000, buy_eth: 3.33334999, buy_gas_usd: 2, platform: 'aave' };
  const d = derive(t, AS_OF);
  assert.equal(d.ethHeld, 3.3333);
  near(unrealisedUsd(d, 3500), 1664.55, 'gain from the worth as printed');
});

check('an estimate takes the purchase as its card prints it, not as stored', () => {
  // Partial: spent 10,000.005 (printed 10,000.01) on 4 ETH, sold 1 for 3,000.
  // 500.00 gross + 3 x 3,000 held - (10,000.01 - 2,500.00) = +1,999.99.
  const partial = { id: 1, borrow_date: '2026-09-01', borrow_amount: 10000, borrow_currency: 'USDC', borrow_apr: 0,
    borrow_gas_usd: 0, buy_date: '2026-09-01', buy_amount: 10000.005, buy_eth: 4, buy_gas_usd: 0,
    sell_date: '2026-09-05', sell_amount: 3000, sell_eth: 1, sell_gas_usd: 0, platform: 'aave' };
  near(estimatedGainUsd(partial, derive(partial, AS_OF), 3000, {}), 1999.99, 'partial sale');
  // EURC with no purchase rate yet, at today's 1.1: 12,000.00 - 10,000.28 x 1.1
  // (11,000.308, printed 11,000.31) = +999.69.
  const eur = { id: 2, borrow_date: '2026-09-01', borrow_amount: 10000, borrow_currency: 'EURC', borrow_apr: 0,
    borrow_gas_usd: 0, buy_date: '2026-09-01', buy_amount: 10000.275, buy_eth: 4, buy_gas_usd: 0, platform: 'aave' };
  near(estimatedGainUsd(eur, derive(eur, AS_OF), 3000, { EURC: 1.1 }), 999.69, 'euro, no purchase rate');
});

check('SOL and PSOL are each valued at their own price', () => {
  const sol = held({ id: 3, asset: 'sol', buy_eth: 200 });
  const psol = held({ id: 4, asset: 'psol', buy_eth: 180 });
  const prices = { ETH: 3450, BTC: 97000, WBTC: 96500, SOL: 150, PSOL: 165 };
  assert.equal(priceFor(sol, prices), 150);
  assert.equal(priceFor(psol, prices), 165);
  assert.equal(priceFor(psol, { ...prices, PSOL: undefined }), null, 'no PSOL price is no price, not SOL\'s');
  const g = openGainsUsd([sol, psol], prices, {}, AS_OF);
  // SOL: 200 x 150 is 30,000.00, less the 30,000, 98.63 and 8: -106.63.
  // PSOL: 180 x 165 is 29,700.00: -406.63. At SOL's price it would have read
  // 27,000.00 - 30,106.63 = -3,106.63.
  near(g.rows[0].gain, -106.63, 'SOL position');
  near(g.rows[1].gain, -406.63, 'PSOL position');
  near(g.total, -106.63 - 406.63, 'total');
});

check("Stats: By Platform carries each app's interest, fees and average hold, adding up", () => {
  // Aave: +50 in 10 days repaying 1,002.74 (2.74 interest) with $2.50 + $1.25
  // of swaps, and +30 in 20 days repaying 1,001.11 (1.11) with $1 - 3.85 of
  // interest, $4.75 of fees, held 15 days on average - plus 2,000 still open
  // with its borrow gas not recorded, so 1 trade's fees are left out. Jupiter,
  // +20 in 5 days: its $9 typed is ignored, a known $0.00, not unmeasured.
  // Nowhere: +10 in 10 days with $0.50. The tab: 3.85, 5.25, (10+20+5+10)/4.
  const open = { id: 5, borrow_currency: 'USDC', borrow_date: '2026-09-01', borrow_amount: 2000, borrow_apr: 0, platform: 'aave' };
  const r = summaryReport([
    shut(1, '2026-03-11', 50, { platform: 'aave', repay_amount: 1002.74, buy_gas_usd: 2.5, sell_gas_usd: 1.25 }),
    shut(2, '2026-03-21', 30, { platform: 'aave', repay_amount: 1001.11, buy_gas_usd: 1 }),
    open,
    shut(3, '2026-03-06', 20, { platform: 'jupiter', buy_gas_usd: 9 }),
    shut(4, '2026-03-11', 10, { buy_gas_usd: 0.5 }),
  ], AS_OF);
  const cost = (b) => [b.interestPaid, b.feesPaid, b.feesUnrecorded, b.avgHoldDays];
  assert.deepEqual(r.byPlatform.map((b) => b.platform), ['aave', 'jupiter', null]);
  assert.deepEqual(r.byPlatform.map(cost), [[3.85, 4.75, 1, 15], [0, 0, 0, 5], [0, 0.5, 0, 10]]);
  assert.deepEqual(cost(breakdownTotal(r)), [3.85, 5.25, 1, 11.25]);
  assert.deepEqual(cost(breakdownTotal(r)), cost(r), 'the Total is the Performance tiles');
  // A platform with only an open trade has no closed loan to average or charge.
  const only = summaryReport([{ ...open, borrow_gas_usd: 0 }], AS_OF).byPlatform[0];
  assert.deepEqual(cost(only), [null, 0, 0, null]);
});

check('Stats: Jupiter and Kamino have By Platform rows of their own, after Morpho, adding up', () => {
  // 1,000 at 0% on 1 ETH each: Jupiter +40, Kamino -15, Morpho +25.
  const r = summaryReport([
    shut(1, '2026-03-11', 40, { platform: 'jupiter' }),
    shut(2, '2026-03-12', -15, { platform: 'kamino' }),
    shut(3, '2026-03-13', 25, { platform: 'morpho' }),
  ], AS_OF);
  assert.deepEqual(r.byPlatform.map((b) => b.platform), ['morpho', 'jupiter', 'kamino']);
  assert.deepEqual(r.byPlatform.map((b) => b.netGain), [25, 40, -15]);
  assert.equal(r.byPlatform.reduce((s, b) => s + b.netGain, 0), r.netGain);
  assert.equal(r.netGain, 50);
});

check('openGainsUsd: no BTC price leaves the total unknown, not the ETH alone', () => {
  const g = openGainsUsd([held({ id: 1 }), btc({ id: 2 })], { ETH: 3450 }, {}, AS_OF);
  assert.equal(g.total, null);
  assert.equal(g.missing, 1);
  near(g.rows[0].gain, 4393.37, 'the ETH position still has its figure');
});

check('By asset splits the tab by what was bought, and its rows add up', () => {
  const none = { id: 9, borrow_date: '2026-09-01', borrow_amount: 30000, borrow_currency: 'USDT', borrow_apr: 4, borrow_gas_usd: 3, asset: 'cbbtc' };
  const r = summaryReport([closed({ id: 3 }), btc({ id: 4, sell_date: '2026-09-20', sell_amount: 33000, sell_eth: 0.3, sell_gas_usd: 4, repay_date: '2026-10-01', repay_amount: 30000 + INTEREST, repay_gas_usd: 0 }), none], AS_OF);
  // A loan with nothing bought is in no asset's row, whatever its column
  // holds, but in a row of its own.
  assert.deepEqual(r.byAsset.map((b) => b.asset), ['eth', 'cbbtc', null]);
  // Each closed trade: 33,000 - 30,000 - 98.63 interest - $12 of gas = 2,889.37.
  near(r.byAsset[0].netGain, 2889.37, 'ETH');
  near(r.byAsset[1].netGain, 2889.37, 'cbBTC');
  assert.equal(r.byAsset[2].netGain, null);
  assert.equal(r.byAsset[2].open, 1);
  near(r.byAsset.reduce((a, b) => a + b.borrowed, 0), r.totalBorrowed, 'borrowed adds up');
  near(r.byAsset[0].netGain + r.byAsset[1].netGain, r.netGain, 'net gain adds up');
});

check('the CSV heads the whole cost of a swap as a cost, not as gas', () => {
  // "Costs & Fees (swap)" is gas plus the DEX fee: 12.50 is the whole swap.
  const { head, rows, at } = csvRows([{ ...flat(12.5), id: 1 }]);
  assert.ok(!head.includes('buy_swap_gas_usd') && !head.includes('sell_swap_gas_usd'));
  assert.equal(at(rows[0], 'buy_swap_cost_usd'), '12,5');
  assert.equal(at(rows[0], 'sell_swap_cost_usd'), '0');
});

check('the CSV names the asset after the platform, and its quantity in full', () => {
  const sat = { ...flat(1), id: 1, platform: 'aave', asset: 'cbbtc', buy_eth: 0.01234567, sell_eth: 0.01234567 };
  const open = { id: 2, borrow_date: '2026-09-01', borrow_amount: 1000, borrow_currency: 'USDC', borrow_apr: 4, asset: 'eth' };
  const { head, rows, at } = csvRows([sat, open]);
  assert.equal(head.indexOf('asset'), head.indexOf('platform') + 1);
  assert.ok(!head.includes('buy_eth'), 'a cbBTC quantity is not headed ETH');
  const row = rows.find((r) => at(r, 'id') === '1');
  assert.equal(at(row, 'asset'), 'cbbtc');
  assert.equal(at(row, 'buy_qty'), '0,01234567');
  assert.equal(at(row, 'sell_qty'), '0,01234567');
  // Nothing bought: the picker's ETH is not a fact about the trade.
  assert.equal(at(rows.find((r) => at(r, 'id') === '2'), 'asset'), '');
});

/* ------------------------------------------------------------------ shorts */

// A short: 10 ETH borrowed at 2% on 1 September and sold at once for 34,500
// USDC ($3 + $5 gas). 30 days of interest is 10 x 2% x 30/365 = 0.016438 ETH,
// so 10.0164 is owed on 1 October, bought back for 30,000 ($4 gas) and repaid.
const OWED = 10.0164;
const shortOpen = (over = {}) => ({
  id: 41,
  side: 'short',
  asset: 'eth',
  borrow_date: '2026-09-01',
  borrow_amount: 10,
  borrow_currency: 'USDC',
  borrow_apr: 2,
  borrow_gas_usd: 3,
  sell_date: '2026-09-01',
  sell_amount: 34500,
  sell_eth: 10,
  sell_gas_usd: 5,
  ...over,
});
const shortBack = (over = {}) =>
  shortOpen({ buy_date: '2026-10-01', buy_amount: 30000, buy_eth: OWED, buy_gas_usd: 4, ...over });
const shortClosed = (over = {}) =>
  shortBack({ repay_date: '2026-10-01', repay_amount: OWED, repay_gas_usd: 0, ...over });

check('short closed at a profit: the sale less the buy-back and the fees', () => {
  const d = derive(shortClosed(), AS_OF);
  assert.equal(d.status, 'CLOSED');
  // Buying back the 10 sold, at 30,000 / 10.0164 an ETH.
  const cover = c2((10 * 30000) / OWED);
  near(d.coverCost, cover, 'cover');
  near(d.grossGain, 34500 - cover, 'gross');
  // The 0.0164 ETH of interest is the rest of the 30,000.
  near(d.interestPaid, 30000 - cover, 'interest');
  near(d.netGain, 34500 - 30000 - 12, 'net');
  near(d.netGainUsd, 4488, 'net usd');
  near(d.borrowUsd, 34500, 'loan size is the sale');
  near(d.pct, (4488 / 34500) * (365 / 30) * 100, 'annualized');
  assert.ok(isRealized(d) && d.fxComplete);
});

check('short closed at a loss when the asset rose', () => {
  const d = derive(shortClosed({ buy_amount: 36000 }), AS_OF);
  near(d.netGainUsd, 34500 - 36000 - 12, 'net usd');
  near(d.grossGain + 0, 34500 - c2((10 * 36000) / OWED), 'gross');
});

check('short in EURC: each swap at its own rate, no borrow or repay rate needed', () => {
  const t = shortClosed({ borrow_currency: 'EURC', sell_amount: 31000, sell_fx: 1.1, buy_amount: 28000, buy_fx: 1.05 });
  const d = derive(t, AS_OF);
  assert.ok(d.fxComplete, 'no rate missing for the loan');
  const cover = c2((10 * 28000) / OWED);
  const coverUsd = c2(cover * 1.05);
  near(d.grossGainUsd, 34100 - coverUsd, 'gross usd');
  near(d.interestPaidUsd, 29400 - coverUsd, 'interest usd');
  near(d.netGainUsd, 34100 - 29400 - 12, 'net usd');
  // Fees in the coin: the borrow's at the sale's rate, the repay's at the buy-back's.
  near(d.netGain, 31000 - 28000 - (3 / 1.1 + 5 / 1.1 + 4 / 1.05), 'net native');
  near(d.borrowNative, 31000, 'loan in the coin');
});

check('short repaid the next day: its interest is no part of the cover cost', () => {
  // A day at 2% on 10 ETH is 0.000548, owed 10.0005; bought back for
  // 30,001.50, ETH at 3,000. Buying back the 10 sold is 30,000.00 and the
  // 0.0005 of interest 1.50 - under 0.01% of the loan, it read 0.00.
  const one = { buy_date: '2026-09-02', buy_amount: 30001.5, buy_eth: 10.0005, repay_date: '2026-09-02', repay_amount: 10.0005 };
  const d = derive(shortClosed(one), AS_OF);
  near(d.coverCost, 30000, 'cover');
  near(d.grossGain, 4500, 'gross');
  near(d.interestPaid, 1.5, 'interest');
  near(d.netGainUsd, 34500 - 30001.5 - 12, 'net usd');
  // Bought back and not repaid: the projection takes the interest off once.
  const b = derive(shortBack({ buy_date: '2026-09-02', buy_amount: 30001.5, buy_eth: 10.0005 }), '2026-09-02');
  // 0.0005 ETH at 3,000, as owed and repaid, not the raw 0.000548 ($1.64).
  near(b.projectedNetGainUsd, 34500 - 30000 - 1.5 - 12, 'projection');
});

check('Net gain % of a closed short is over what its sale brought in', () => {
  const t = shortClosed();
  near(netGainPct(t, derive(t, AS_OF), PRICE), (4488 / 34500) * 100, 'pct');
});

check('short bought back past the repayment: the change is not charged', () => {
  // 10.02 bought for 30,012 where 10.0164 was repaid: 30,012 / 10.02 an ETH.
  const t = shortClosed({ buy_amount: 30012, buy_eth: 10.02 });
  const d = derive(t, AS_OF);
  const price = 30012 / 10.02;
  near(d.repaidCost, c2(price * OWED), 'repaid cost');
  near(d.netGainUsd, 34500 - c2(price * OWED) - 12, 'net usd');
});

check('short with part of the loan unsold: it goes back in the repayment at no cost', () => {
  // 9.5 of 10 sold at 3,450; 9.5164 bought back for 28,500, which with the
  // 0.5 kept repays 10.0164.
  const t = shortClosed({ sell_amount: 32775, sell_eth: 9.5, buy_amount: 28500, buy_eth: 9.5164 });
  const d = derive(t, AS_OF);
  near(d.netGainUsd, 32775 - 28500 - 12, 'net usd');
  near(d.coverCost, c2((9.5 * 28500) / 9.5164), 'cover');
  near(d.borrowUsd, 34500, 'loan at the sale price');
});

check('open short: the sale less buying back what is owed now, less the fees', () => {
  const t = shortOpen();
  const d = derive(t, AS_OF);
  assert.equal(d.status, 'HOLDING');
  assert.equal(d.owed, OWED);
  near(est(t, 3000), 34500 - c2(OWED * 3000) - 8, 'estimate');
  near(estimatedGainPct(t, d, 3000), ((34500 - c2(OWED * 3000) - 8) / 34500) * 100, 'pct of the sale');
  assert.ok(estimateNeedsPrice(d));
  assert.equal(est(t, null), null);
  assert.equal(ethHeldNow(d), 0, 'a short holds none');
  assert.equal(shortNow(d), OWED);
});

check('open short in EURC is marked at today\'s rate when known', () => {
  const t = shortOpen({ borrow_currency: 'EURC', sell_amount: 31000, sell_fx: 1.1 });
  near(est(t, 3000, { EURC: 1.2 }), 37200 - c2(OWED * 3000) - 8, 'today\'s rate');
  near(est(t, 3000), 34100 - c2(OWED * 3000) - 8, 'the sale\'s own');
});

check('short bought back and not repaid: the projection, whatever the price does', () => {
  const t = shortBack();
  const d = derive(t, AS_OF);
  assert.equal(d.status, 'SOLD');
  // All 10.0164 owed were bought back for the 30,000, so repaying them costs
  // just that, and the estimate is what it closes at: 34,500 - 30,000 - 12.
  near(est(t, 9999), 4488, 'projection');
  near(est(t, 9999), derive(shortClosed(), AS_OF).netGainUsd, 'as closed');
  near(netGainPct(t, d, 9999), (4488 / 34500) * 100, 'pct');
  assert.ok(!estimateNeedsPrice(d));
});

check('short not sold yet: no estimate, and no dollar size rather than a missing rate', () => {
  const t = { ...shortOpen(), sell_date: null, sell_amount: null, sell_eth: null, sell_gas_usd: null };
  const d = derive(t, AS_OF);
  assert.equal(d.status, 'OPEN');
  assert.ok(!hasEstimate(d) && unsizedShort(d));
  const s = summarize([t], AS_OF);
  assert.equal(s.deployed, null);
  assert.equal(s.deployedUnsized, 1);
  assert.equal(s.deployedMissingFx, 0);
});

check('longs and shorts together still add up in Stats', () => {
  const r = summaryReport([closed(), shortClosed()], AS_OF);
  near(r.netGain, derive(closed(), AS_OF).netGainUsd + 4488, 'net gain');
  near(r.bySide.reduce((a, b) => a + b.netGain, 0), r.netGain, 'by side');
  near(r.byAsset.reduce((a, b) => a + b.netGain, 0), r.netGain, 'by asset');
  near(r.byCurrency.reduce((a, b) => a + b.borrowed, 0), r.totalBorrowed, 'borrowed');
  near(r.totalBorrowed, 30000 + 34500, 'the short\'s loan at its sale');
});

check('a short at a year\'s end keeps its sale and loses the later buy-back', () => {
  const d = derive(tradeAt(shortClosed(), '2026-09-15'), '2026-09-15');
  assert.equal(d.status, 'HOLDING');
});

check('the CSV writes a short\'s loan and repayment as quantities, and its side', () => {
  const { rows, at } = csvRows([shortClosed()]);
  assert.equal(at(rows[0], 'side'), 'short');
  assert.equal(at(rows[0], 'asset'), 'eth');
  assert.equal(at(rows[0], 'borrow_amount'), '10');
  assert.equal(at(rows[0], 'repay_amount'), '10,0164');
  assert.equal(at(rows[0], 'borrow_fx'), '');
  assert.equal(at(rows[0], 'net_gain_usd'), '4488');
});

check('the CSV writes a status as its pill reads it: REBOUGHT, and BORROWED for OPEN', () => {
  // A short is SOLD to `derive` once bought back; its sale was its first
  // swap, so the pill says REBOUGHT, and the file wrote SOLD beside it.
  // OPEN, the loan with no position, prints BORROWED on the pill and here.
  const unswapped = {
    ...flat(0), id: 5, buy_date: null, buy_amount: null, buy_eth: null,
    sell_date: null, sell_amount: null, sell_eth: null, repay_date: null, repay_amount: null,
  };
  const trades = [shortOpen(), shortBack({ id: 43 }), shortClosed({ id: 42 }), { ...flat(0), id: 3, repay_date: null, repay_amount: null }, unswapped];
  assert.equal(derive(unswapped).status, 'OPEN');
  const { rows, at } = csvRows(trades);
  const status = Object.fromEntries(rows.map((r) => [at(r, 'id'), at(r, 'status')]));
  // A long sold and not repaid stays SOLD.
  assert.deepEqual(status, { 3: 'SOLD', 5: 'BORROWED', 41: 'HOLDING', 42: 'CLOSED', 43: 'REBOUGHT' });
});

check('open short with part of its loan unsold: only what was sold is bought back', () => {
  // 9.5 of 10 ETH sold at 3,450 for 32,775, no interest yet, $3 + $5 fees.
  // Bought back now at 3,450 it is 32,775 for the 9.5 and the 0.5 kept goes
  // straight back: flat, less the fees.
  const t = shortOpen({ borrow_date: AS_OF, sell_date: AS_OF, sell_amount: 32775, sell_eth: 9.5 });
  const d = derive(t, AS_OF);
  assert.equal(d.toBuyBack, 9.5);
  assert.equal(shortNow(d), 9.5);
  near(est(t, 3450), 32775 - 9.5 * 3450 - 8, 'flat less fees');
  // Its closed result at that price agrees: bought 9.5 back for 32,775, repaid 10.
  const closedAt = derive({ ...t, buy_date: AS_OF, buy_amount: 32775, buy_eth: 9.5, buy_gas_usd: 0, repay_date: AS_OF, repay_amount: 10, repay_gas_usd: 0 }, AS_OF);
  near(closedAt.netGainUsd, -8, 'closed the same day');
});

check('By currency lists the euro coin after every dollar one, whatever it gained', () => {
  // EURC gains the most here (sold for 36,000 at 1.1), DAI the least; by gain
  // alone EURC came first. Dollar coins by gain, then EURC, then the unsold short.
  const unsold = { ...shortOpen({ id: 54 }), sell_date: null, sell_amount: null, sell_eth: null, sell_gas_usd: null };
  const r = summaryReport(
    [
      closed({ id: 51, borrow_currency: 'DAI', sell_amount: 31000 }),
      closed({ id: 52, ...eur(1.1), sell_amount: 36000 }),
      closed({ id: 53, borrow_currency: 'USDC' }),
      unsold,
    ],
    AS_OF,
  );
  const gain = (c) => r.byCurrency.find((b) => b.currency === c).netGain;
  assert.ok(gain('EURC') > gain('USDC') && gain('USDC') > gain('DAI'));
  assert.deepEqual(r.byCurrency.map((b) => b.currency), ['USDC', 'DAI', 'EURC', null]);
});

check('Stats files a short not sold yet under no coin, and the CSV names none', () => {
  const unsold = { ...shortOpen({ id: 51 }), sell_date: null, sell_amount: null, sell_eth: null, sell_gas_usd: null };
  const r = summaryReport([closed({ id: 50 }), unsold], AS_OF);
  assert.deepEqual(r.byCurrency.map((b) => [b.currency, b.closed, b.open]), [['USDT', 1, 0], [null, 0, 1]]);
  assert.equal(r.byCurrency.reduce((a, b) => a + b.open, 0), r.openCount);
  const { rows, at } = csvRows([unsold]);
  assert.equal(at(rows[0], 'currency'), '');
});

check('By platform, wallet and asset say when a short not sold yet is left out of Borrowed, as the tile does', () => {
  // On Aave, from wallet 1: a long still open, 30,000 USDC borrowed, and 10
  // ETH borrowed short, not sold yet. Both rows count two open trades and
  // borrow 30,000: the short has no dollar size until its sale, and the rows
  // and their Total have to say so, as Total borrowed does.
  const long = { id: 72, side: 'long', borrow_currency: 'USDC', borrow_date: '2026-09-01', borrow_amount: 30000, borrow_apr: 0, platform: 'aave', wallet_id: 1 };
  const unsold = { ...shortOpen({ id: 71 }), platform: 'aave', wallet_id: 1, sell_date: null, sell_amount: null, sell_eth: null, sell_gas_usd: null };
  const r = summaryReport([long, unsold], AS_OF);
  assert.equal(r.totalBorrowedUnsized, 1);
  for (const [name, rows] of [['platform', r.byPlatform], ['wallet', r.byWallet]]) {
    assert.deepEqual(rows.map((b) => [b.open, b.borrowed, b.unsized]), [[2, 30000, 1]], name);
  }
  // By asset: the short is ETH from its loan, the long has bought nothing yet.
  assert.deepEqual(r.byAsset.map((b) => [b.asset, b.borrowed, b.unsized]), [['eth', null, 1], [null, 30000, 0]]);
  // By currency files it under no coin, a row that says so in its name.
  assert.deepEqual(r.byCurrency.map((b) => [b.currency, b.unsized]), [['USDC', 0], [null, 1]]);
  const total = breakdownTotal(r);
  assert.deepEqual([total.open, total.borrowed, total.unsized], [2, 30000, 1]);
});

check('longs and shorts that won, lost and broke even: Stats adds them up and scores them', () => {
  // Long: 33,000 less 30,000, interest 98.63 and $12 fees is +2,889.37; sold
  // for 29,000 it is -1,110.63. Short: +4,488.00 (above); bought back for
  // 36,000 it is -1,512.00; for 34,488 it is 34,500 - 34,488 - 12 = 0.00.
  const trades = [
    closed({ id: 61, side: 'long' }),
    closed({ id: 62, side: 'long', sell_amount: 29000 }),
    shortClosed({ id: 63 }),
    shortClosed({ id: 64, buy_amount: 36000 }),
    shortClosed({ id: 65, buy_amount: 34488 }),
  ];
  const r = summaryReport(trades, AS_OF);
  near(r.netGain, 2889.37 - 1110.63 + 4488 - 1512 + 0, 'realized');
  assert.equal(r.wins, 2);
  assert.equal(r.losses, 2);
  assert.equal(r.winRate, 50);
  assert.equal(r.best.id, 63);
  assert.equal(r.worst.id, 64);
  near(r.bySide.find((b) => b.side === 'long').netGain, 2889.37 - 1110.63, 'long side');
  near(r.bySide.find((b) => b.side === 'short').netGain, 4488 - 1512, 'short side');
  near(r.byCurrency.reduce((a, b) => a + b.borrowed, 0), r.totalBorrowed, 'borrowed adds up');
  near(r.totalBorrowed, 30000 * 2 + 34500 * 3, 'longs at their loan, shorts at their sale');
});

/* ------------------------------------------------------------- gain goals */

// The held trade's estimate is c2(10p) - 30,000 - 98.63 interest - $8 fees,
// so c2(10p) - 30,106.63; a gain goal is the price, to the cent, at which that
// is reached from where it stands at the reference price.
check('gain goal, long: the lowest price whose printed gain reaches the target', () => {
  const t = held();
  const d = derive(t, AS_OF);
  // From $3,000 (-106.63): +$500 needs 10p >= 30,606.63, so $3,060.67 (+500.07),
  // where $3,060.66 prints +499.97.
  assert.equal(goalForGainUsd(t, d, 500, 3000), 3060.67);
  // +10% of the 30,000 spent is +$3,000: 10p >= 33,106.63, $3,310.67.
  assert.equal(goalForGainPct(t, d, 10, 3000), 3310.67);
});

check('gain goal, long, already past it: reached on the way down, never a cent early', () => {
  const t = held();
  const d = derive(t, AS_OF);
  // At $3,450 the gain is +4,393.37. A -$1,000 stop is reached once 10p <=
  // 29,106.63: $2,910.66 (-1,000.07); at $2,910.67 it is still -999.93.
  assert.equal(goalForGainUsd(t, d, -1000, PRICE), 2910.66);
  // +$500, below today's gain, is waited for the same way: $3,060.66.
  assert.equal(goalForGainUsd(t, d, 500, PRICE), 3060.66);
  // Break-even: 10p <= 30,106.63, $3,010.66.
  assert.equal(goalForGainUsd(t, d, 0, PRICE), 3010.66);
  // A loss bigger than the whole position needs a price below nothing.
  assert.equal(goalForGainUsd(t, d, -40000, PRICE), null);
});

check('gain goal, euro long: at today\'s rate, as the message marks it', () => {
  const t = held(eur(1.05));
  const d = derive(t, AS_OF);
  // c2(10p) - 35,100.00 - 115.40 (98.63... at 1.17) - 8 = c2(10p) - 35,223.40.
  // +$1,000 is 10p >= 36,223.40: $3,622.34 exactly.
  assert.equal(goalForGainUsd(t, d, 1000, PRICE, { EURC: 1.17 }), 3622.34);
  // +2% of 30,000 EURC at 1.17, $35,100, is $702: 10p >= 35,925.40, $3,592.54.
  assert.equal(goalForGainPct(t, d, 2, PRICE, { EURC: 1.17 }), 3592.54);
});

check('gain goal, short: its gain rises as the price falls', () => {
  const t = shortOpen();
  const d = derive(t, AS_OF);
  // 34,500 - c2(10.0164p) - 8. +$500 needs c2(10.0164p) <= 33,992.00: the
  // highest such price is $3,393.63 (33,991.96, +500.04); $3,393.64 is
  // 33,992.06, +499.94.
  assert.equal(goalForGainUsd(t, d, 500, PRICE), 3393.63);
  // From $3,000 (+4,442.80) a -$1,000 stop is reached once c2(10.0164p) >=
  // 35,492.00: $3,543.39 (35,492.01); $3,543.38 is 35,491.91.
  assert.equal(goalForGainUsd(t, d, -1000, 3000), 3543.39);
});

check('gain goal at today\'s gain: today\'s price, on the side the gain rises, never behind it', () => {
  // 0.05 ETH for 150, no interest, no fees: c2(0.05p) - 150. At $3,456.78
  // that is 172.84 - 150 = +22.84. Every price from $3,456.70 (172.835)
  // prints +22.84 too, and the search took the lowest, below today's price:
  // saved as a fall, it fired once the gain had dropped under the goal.
  const small = held({ borrow_amount: 150, buy_amount: 150, buy_eth: 0.05, borrow_apr: 0, borrow_gas_usd: 0, buy_gas_usd: 0 });
  assert.equal(goalForGainUsd(small, derive(small, AS_OF), 22.84, 3456.78), 3456.78);
  // The short's 34,500 - c2(10.0164 x 3,450 = 34,556.58) - 8 = -64.58 now.
  // $3,450 itself would be read as a rise (`directionFor`), so its goal is
  // the next cent down, $3,449.99: 34,556.48, -64.48.
  const t = shortOpen();
  assert.equal(goalForGainUsd(t, derive(t, AS_OF), -64.58, PRICE), 3449.99);
});

check('gain goal: nothing to work from is no goal', () => {
  const t = held();
  const d = derive(t, AS_OF);
  assert.equal(goalForGainUsd(t, d, 500, null), null, 'no reference price');
  assert.equal(goalForGainUsd(t, d, NaN, PRICE), null);
  const none = { ...held(), buy_date: null, buy_amount: null, buy_eth: null, buy_gas_usd: null };
  assert.equal(goalForGainUsd(none, derive(none, AS_OF), 500, PRICE), null, 'nothing bought');
});

check('gain goal: the rule the form and the server share, and how it reads', () => {
  assert.equal(gainTargetError('gain_pct', 10), null);
  assert.equal(gainTargetError('gain_pct', -5), null, 'a stop');
  assert.equal(gainTargetError('gain_usd', 0), null, 'break-even');
  assert.match(gainTargetError('gain_pct', -100), /100%/);
  assert.match(gainTargetError('gain_usd', 2e12), /slipped/);
  assert.equal(gainTargetText('gain_pct', 10), '+10%');
  assert.equal(gainTargetText('gain_pct', -2.5), '-2.5%');
  assert.equal(gainTargetText('gain_usd', -250), '-$250.00');
  assert.equal(gainTargetText('gain_usd', 1500), '+$1,500.00');
  // Signed as printed: break-even reads as the message's Gain does, $0.00.
  assert.equal(gainTargetText('gain_usd', 0), '$0.00');
  assert.equal(gainTargetText('gain_usd', -0.004), '$0.00');
  assert.equal(gainTargetText('gain_pct', -0.001), '0%');
  // A typographic minus, or a dash pasted for one, is a minus.
  assert.equal(parseAmount('\u22125'), -5);
  assert.equal(parseAmount('\u2013250'), -250);
});

check('gain goal: a short can lose 100% and more, a long cannot', () => {
  // A short loses its whole sale once the price passes about double it: the
  // -100% stop on the short above is reached at $6,887.91, and refusing it
  // read "a price of nothing" while -$34,500 in dollars was taken.
  assert.equal(gainTargetError('gain_pct', -100, 'short'), null);
  assert.equal(gainTargetError('gain_pct', -150, 'short'), null);
  assert.match(gainTargetError('gain_pct', -100, 'long'), /price of nothing/);
  assert.match(gainTargetError('gain_pct', -100), /price of nothing/, 'a trade with no side is a long');
  const t = shortOpen();
  const d = derive(t, AS_OF);
  const goal = goalForGainPct(t, d, -100, PRICE);
  assert.ok(goal > 6800 && goal < 7000, `-100% on the short at ${goal}`);
  assert.ok(estimatedGainPct(t, d, goal) <= -100);
});

if (process.exitCode) console.error(`\n${passed} passed, some failed.`);
else console.log(`ok - ${passed} checks`);

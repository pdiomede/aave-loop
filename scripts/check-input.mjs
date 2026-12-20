#!/usr/bin/env node
/**
 * Checks for lib/input.js: how the forms read a typed or pasted figure, and
 * what they accept. `npm run check` runs them after the calc checks.
 *
 * The file is the very one the browser runs (it is served from /lib/input.js),
 * so a case here is a case on the page. Each one below is a figure a person
 * can type or paste, with what it must come to written out by hand, and most
 * are a bug this ledger has shipped: "3,20" saved as a $320 fee, "32.000,00" as
 * a loan of 32, "1.5 ETH ($5175)" as 1.55175 ETH, "1e5" as 15.
 */
import assert from 'node:assert/strict';
import { parseAmount } from '../lib/calc.js';
import { sanitizeNumeric, validateField, contextFrom, unitOf, labelOf } from '../lib/input.js';
import {
  keccak256,
  toChecksumAddress,
  parseAddress,
  parseTxHash,
  base58Length,
  walletName,
  walletNameError,
  shortAddress,
} from '../lib/address.js';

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

// What the field holds after each keystroke, as the page's input handler
// leaves it, and what the form then reads from it.
const typed = (text) => [...text].reduce((field, ch) => sanitizeNumeric(field + ch), '');
// A paste, a drop or an autofill arrives whole.
const pasted = (text) => sanitizeNumeric(text);
const reads = (field) => parseAmount(field);

/* ----------------------------------------------------------- typed figures */

check('a typed decimal comma is a decimal point', () => {
  assert.equal(reads(typed('3,20')), 3.2);
  assert.equal(reads(typed('4,27')), 4.27);
  assert.equal(reads(typed('8,0773')), 8.0773);
  assert.equal(reads(typed('0,125')), 0.125);
  // A comma that cannot be grouping, typed a key at a time: the fee ",125"
  // and the loan "30000,125" were read as 125 and 30,000,125.
  assert.equal(reads(typed(',125')), 0.125);
  assert.equal(reads(typed('30000,125')), 30000.125);
  assert.equal(reads(typed('35 401,022')), 35401.022);
  assert.equal(validateField('buy_gas_usd', ',125'), null);
});

check('a typed European thousands figure keeps its size', () => {
  assert.equal(reads(typed('32.000,00')), 32000);
  assert.equal(reads(typed('3.450,50')), 3450.5);
});

check('typed thousands and a half-typed point read as meant', () => {
  assert.equal(reads(typed('1,500')), 1500);
  assert.equal(reads(typed('12,000')), 12000);
  assert.equal(reads(typed('1500.')), 1500);
});

check('a typed exponent is refused, not read as other digits', () => {
  assert.equal(typed('1e5'), '1e5');
  assert.equal(reads(typed('1e5')), null);
  assert.equal(validateField('borrow_amount', typed('1e5')), 'Amount borrowed must be a number.');
});

/* ---------------------------------------------------------- pasted figures */

check('a pasted symbol or unit is stripped', () => {
  assert.equal(reads(pasted('$12,000')), 12000);
  assert.equal(reads(pasted('12,000 EURC')), 12000);
  assert.equal(reads(pasted('€1.234,56')), 1234.56);
  assert.equal(reads(pasted('1 234,56')), 1234.56);
});

check('a paste with text between two numbers is refused, not glued into one', () => {
  for (const text of ['1.5 ETH ($5175)', '1.5 ETH ($5,175.00)', '3 (≈$3.20)', '0.000321 ETH ($1.03)']) {
    assert.equal(reads(pasted(text)), null, text);
  }
});

check('a pasted grouping the server refuses is refused here too', () => {
  for (const text of ['1,25.50', '1.234.567']) assert.equal(reads(pasted(text)), parseAmount(text), text);
});

/* ------------------------------------------------------------- the rules */

check('a required field must be filled, an optional fee may be blank', () => {
  assert.equal(validateField('borrow_amount', ''), 'Amount borrowed is required.');
  assert.equal(validateField('buy_gas_usd', ''), 'Costs & Fees (swap) is required.');
  assert.equal(validateField('sell_gas_usd', '', { platform: 'aave' }), 'Costs & Fees (swap) is required.');
  // Solana records no gas: Jupiter's and Kamino's swaps need no cost.
  assert.equal(validateField('buy_gas_usd', '', { platform: 'jupiter' }), null);
  assert.equal(validateField('sell_gas_usd', '', { platform: 'kamino' }), null);
  assert.equal(validateField('borrow_gas_usd', ''), null);
  assert.equal(validateField('repay_gas_usd', ''), null);
  assert.equal(validateField('buy_lend_gas_usd', ''), null);
});

check('a fee of 0 is a figure, a negative one is not', () => {
  assert.equal(validateField('buy_gas_usd', '0'), null);
  assert.equal(validateField('repay_gas_usd', '-1'), 'A gas fee cannot be negative.');
});

check('an APR is a percent between 0 and 100', () => {
  assert.equal(validateField('borrow_apr', '0'), null);
  assert.equal(validateField('borrow_apr', pasted('-1.2')), 'APR cannot be negative.');
  assert.equal(validateField('borrow_apr', '427'), 'APR looks too high. Enter it as a percent, for example 4.27.');
});

check('a date is between Ethereum and today, in stage order', () => {
  assert.equal(validateField('buy_date', '2999-01-01'), 'Purchase date cannot be in the future.');
  assert.equal(validateField('borrow_date', '2015-07-29'), 'Borrow date is before Ethereum existed. Check the year.');
  assert.equal(
    validateField('sell_date', '2026-09-01', { buy_date: '2026-09-05' }),
    'Sale date cannot be before the purchase.',
  );
  assert.equal(
    validateField('buy_date', '2026-09-10', { sell_date: '2026-09-05' }),
    'Purchase date cannot be after the sale.',
  );
});

check('a gain goal can be a gain, a stop or break-even, never a loss of 100%', () => {
  assert.equal(validateField('gain_pct', '10'), null);
  assert.equal(validateField('gain_pct', '-5'), null, 'a stop');
  assert.equal(validateField('gain_pct', '0'), null, 'break-even');
  assert.equal(validateField('gain_pct', '-100'), 'A loss of 100% or more is a price of nothing. Type a smaller loss.');
  assert.equal(validateField('gain_usd', '1,500'), null);
  assert.equal(validateField('gain_usd', '-250'), null);
  assert.equal(validateField('gain_usd', ''), 'Gain goal is required.');
  assert.equal(validateField('gain_usd', 'abc'), 'Gain goal must be a number.');
  // The minus survives typing, a keystroke at a time.
  assert.equal(sanitizeNumeric('-5'), '-5');
  // And pasted as typography has it, or as a dash: stripped, "\u22125" was 5,
  // a stop saved as a target.
  assert.equal(sanitizeNumeric('\u22125'), '-5');
  assert.equal(sanitizeNumeric('\u2013250'), '-250');
  // A short can lose its whole sale and more; the form asks its side.
  assert.equal(validateField('gain_pct', '-100', { side: 'short' }), null);
  assert.equal(validateField('gain_pct', '-100', { side: 'long' }), 'A loss of 100% or more is a price of nothing. Type a smaller loss.');
});

check('an alert goal is within its market\'s own range', () => {
  const slip = 'That looks like a slipped digit. The price is in dollars.';
  assert.equal(validateField('goal_price', '0.5'), slip);
  assert.equal(validateField('goal_price', '3500'), null);
  // "3.500" typed the European way on an ETH trade was a $3.50 goal, and a
  // BTC "100.000" one of $100: each inside the $1-$1M every market shared.
  assert.equal(validateField('goal_price', '100.000', { asset: 'cbbtc' }), slip);
  // ETH's own range starts at $1, so "3.500" is caught by the price now.
  assert.equal(validateField('goal_price', '3.500', { asset: 'eth' }), null, 'no price, nothing to judge by');
  assert.equal(
    validateField('goal_price', '3.500', { asset: 'eth', market_price: 3450 }),
    "That is nowhere near ETH's price now, $3,450.00. Check the goal.",
  );
  assert.equal(validateField('goal_price', '5000', { asset: 'eth', market_price: 3450 }), null);
  assert.equal(validateField('goal_price', '345', { asset: 'eth', market_price: 3450 }), null);
  assert.equal(validateField('goal_price', '96500', { asset: 'cbbtc' }), null);
  assert.equal(validateField('goal_price', '160', { asset: 'sol' }), null);
  assert.equal(validateField('goal_price', '16000', { asset: 'sol' }), slip);
  // A short's goal by the same rules: its own rules ran first, knew no goal,
  // and let every price through to Save.
  const short = { side: 'short', asset: 'eth', market_price: 3450 };
  assert.equal(validateField('goal_price', '3.500', short), "That is nowhere near ETH's price now, $3,450.00. Check the goal.");
  assert.equal(validateField('goal_price', '0.5', short), slip);
  assert.equal(validateField('goal_price', '3300', short), null);
});

check('the ETH price a purchase implies must be one ETH could trade at', () => {
  // 25,000 for 80,773 ETH is 0.3095 an ETH: 8.0773 typed without its point.
  assert.equal(
    validateField('buy_eth', '80773', { buy_amount: 25000, borrow_currency: 'USDC' }),
    'That is 0.3095 USDC per ETH. Check the amount and the ETH.',
  );
  assert.equal(validateField('buy_eth', '8.0773', { buy_amount: 25000 }), null);
});

check('a sale may run 10% over the ETH bought, not past it', () => {
  assert.equal(validateField('sell_eth', '10.03', { buy_eth: 10 }), null);
  assert.equal(validateField('sell_eth', '11.5', { buy_eth: 10 }), 'That is more than 10% above the 10.0000 ETH you bought.');
});

check('a repayment is at least the loan and not double it', () => {
  assert.equal(
    validateField('repay_amount', '29000', { borrow_amount: 30000 }),
    'A repayment cannot be less than the 30,000.00 borrowed.',
  );
  assert.equal(validateField('repay_amount', '60001', { borrow_amount: 30000 }), 'That is a long way above the 30,000.00 borrowed.');
  assert.equal(validateField('repay_amount', '30098.63', { borrow_amount: 30000 }), null);
});

check('an amount must be more than zero', () => {
  assert.equal(validateField('borrow_amount', '0'), 'Amount borrowed must be greater than zero.');
  assert.equal(validateField('buy_eth', '0'), 'ETH purchased must be greater than zero.');
  assert.equal(validateField('borrow_amount', '0,01'), null);
});

// The mirrors: editing an earlier stage into a conflict with a later one, which
// only the server used to catch, naming a field that was not on screen.
check('an earlier stage cannot be moved or cut past a later one', () => {
  assert.equal(validateField('borrow_date', '2026-03-10', { buy_date: '2026-03-05' }), 'Borrow date cannot be after the purchase.');
  assert.equal(validateField('borrow_date', '2026-03-05', { buy_date: '2026-03-05' }), null, 'the same day is fine');
  // 6 ETH sold: 5 bought is too few even with Aave's 10%, 5.5 is not (6.05).
  assert.equal(validateField('buy_eth', '5', { sell_eth: 6 }), 'You already sold 6.0000 ETH.');
  assert.equal(validateField('buy_eth', '5.5', { sell_eth: 6 }), null);
  // 30,100 repaid: a loan of 31,000 is more than was paid back, 10,000 under half.
  assert.equal(validateField('borrow_amount', '31000', { repay_amount: 30100 }), 'You repaid 30,100.00, which is less than this.');
  assert.equal(validateField('borrow_amount', '10000', { repay_amount: 30100 }), 'You repaid 30,100.00, more than double this.');
  assert.equal(validateField('borrow_amount', '30000', { repay_amount: 30100 }), null);
});

/* --------------------------------------------------- the form's own context */

check('a field is judged against what is typed beside it, not the saved trade', () => {
  // Saved: 30,000 for 10 ETH. Typed: 30 for 0.01 ETH, which is $3,000 an ETH.
  // Against the saved 30,000 the same 0.01 ETH reads $3,000,000 and is refused.
  const saved = { buy_amount: 30000, buy_eth: 10, borrow_currency: 'EURC' };
  const ctx = contextFrom(saved, { buy_amount: '30', buy_eth: '0.01' }, 'buy_eth');
  assert.equal(ctx.buy_amount, 30);
  assert.equal(ctx.buy_eth, 10, 'the field being judged is not laid over');
  assert.equal(ctx.borrow_currency, 'EURC');
  assert.equal(validateField('buy_eth', '0.01', ctx), null);
  assert.notEqual(validateField('buy_eth', '0.01', saved), null);
});

check('a field typed blank counts as blank, not as the saved figure', () => {
  assert.equal(contextFrom({ buy_amount: 30000 }, { buy_amount: '' }, 'buy_eth').buy_amount, null);
});

check('a new trade is in the first coin until another is picked', () => {
  assert.equal(unitOf({}), 'DAI');
  assert.equal(unitOf({ borrow_currency: 'EURC' }), 'EURC');
});

check('a repayment is judged against the loan as printed, to the cent', () => {
  // 10,000.005 prints as 10,000.01, so 10,000.00 would be interest of -$0.01.
  assert.notEqual(validateField('repay_amount', '10000', { borrow_amount: 10000.005 }), null);
  assert.equal(validateField('repay_amount', '10000.01', { borrow_amount: 10000.005 }), null);
  assert.notEqual(validateField('borrow_amount', '10000.005', { repay_amount: 10000 }), null);
});

check('the side is required, long or short in any case', () => {
  assert.equal(validateField('side', ''), 'Long or short is required.');
  assert.equal(validateField('side', 'sideways'), 'Pick long or short.');
  assert.equal(validateField('side', 'long'), null);
  assert.equal(validateField('side', 'Short'), null);
});

check('the platform is required, one of Aave, Ether.fi, Morpho, Jupiter or Kamino, and kept as a word', () => {
  assert.equal(validateField('platform', ''), 'Platform is required.');
  assert.equal(validateField('platform', 'uniswap'), 'Pick a platform.');
  assert.equal(validateField('platform', 'aave'), null);
  assert.equal(validateField('platform', 'EtherFi'), null);
  assert.equal(validateField('platform', 'Morpho'), null);
  assert.equal(validateField('platform', 'Jupiter'), null);
  assert.equal(validateField('platform', 'kamino'), null);
  assert.equal(contextFrom({}, { platform: 'etherfi' }).platform, 'etherfi');
});

check('the wallet is optional, and an id when given', () => {
  // Blank is "No wallet", not a missing field.
  assert.equal(validateField('wallet_id', ''), null);
  assert.equal(validateField('wallet_id', '12'), null);
  for (const raw of ['abc', '0', '1.5', '-3']) assert.equal(validateField('wallet_id', raw), 'Pick one of your saved wallets.', raw);
});

check('the asset is required, one of ETH, cbBTC, WBTC, SOL or PSOL, and kept as a word', () => {
  assert.equal(validateField('asset', ''), 'Asset is required.');
  assert.equal(validateField('asset', 'doge'), 'Pick an asset.');
  assert.equal(validateField('asset', 'cbbtc'), null);
  assert.equal(validateField('asset', 'wbtc'), null);
  assert.equal(validateField('asset', 'SOL'), null);
  assert.equal(validateField('asset', 'psol'), null);
  assert.equal(validateField('asset', 'ETH'), null);
  assert.equal(contextFrom({}, { asset: 'cbbtc' }).asset, 'cbbtc');
});

check('a purchase price is judged against its own asset\'s range, not one for all', () => {
  // 2.9 typed for ETH and left there after picking WBTC: $3,448 a WBTC, an ETH
  // price, which the one range every asset shared let through.
  assert.equal(
    validateField('buy_eth', '2.9', { asset: 'wbtc', borrow_currency: 'USDC', buy_amount: 10000 }),
    'That is 3,448 USDC per WBTC. Check the amount and the WBTC.',
  );
  assert.equal(
    validateField('buy_eth', '2.9', { asset: 'cbbtc', borrow_currency: 'USDC', buy_amount: 10000 }),
    'That is 3,448 USDC per cbBTC. Check the amount and the cbBTC.',
  );
  // The other way: 0.1 typed for WBTC and left on ETH, for 12,000, is $120,000 an ETH.
  assert.equal(
    validateField('buy_eth', '0.1', { asset: 'eth', borrow_currency: 'USDC', buy_amount: 12000 }),
    'That is 120,000 USDC per ETH. Check the amount and the ETH.',
  );
  // Real prices pass, at the edges of each range too.
  assert.equal(validateField('buy_eth', '0.1', { asset: 'wbtc', borrow_currency: 'USDC', buy_amount: 9500 }), null);
  assert.equal(validateField('buy_eth', '1', { asset: 'wbtc', borrow_currency: 'USDC', buy_amount: 10000 }), null);
  assert.equal(validateField('buy_eth', '2.9', { asset: 'eth', borrow_currency: 'USDC', buy_amount: 10000 }), null);
  assert.equal(validateField('buy_eth', '1', { asset: 'eth', borrow_currency: 'USDC', buy_amount: 10000 }), null);
  // A cbBTC's quantity left after switching to ETH: 0.1 for 9,700 is $97,000
  // an ETH, which ETH's old $100,000 ceiling let through.
  assert.equal(
    validateField('buy_eth', '0.1', { asset: 'eth', borrow_currency: 'USDC', buy_amount: 9700 }),
    'That is 97,000 USDC per ETH. Check the amount and the ETH.',
  );
  // SOL's range ends at $1,000: an ETH quantity left on SOL, 3 for 10,000.
  assert.equal(
    validateField('buy_eth', '3', { asset: 'sol', borrow_currency: 'USDC', buy_amount: 10000 }),
    'That is 3,333 USDC per SOL. Check the amount and the SOL.',
  );
  assert.equal(validateField('buy_eth', '66.6667', { asset: 'sol', borrow_currency: 'USDC', buy_amount: 10000 }), null);
  assert.equal(validateField('buy_eth', '60', { asset: 'psol', borrow_currency: 'USDC', buy_amount: 10000 }), null);
});

check('a cbBTC trade names its fields and its messages for cbBTC, and its goal for BTC', () => {
  const t = { asset: 'cbbtc', borrow_currency: 'USDC' };
  assert.equal(labelOf('buy_eth', t), 'cbBTC purchased');
  assert.equal(labelOf('sell_eth', t), 'cbBTC sold');
  assert.equal(labelOf('goal_price', t), 'BTC goal price');
  assert.equal(validateField('buy_eth', '', t), 'cbBTC purchased is required.');
  assert.equal(validateField('goal_price', '', t), 'BTC goal price is required.');
  // 30,000 for 0.01 is 3,000,000 a coin: a slipped digit, named per cbBTC.
  assert.equal(
    validateField('buy_eth', '0.01', { ...t, buy_amount: 30000 }),
    'That is 3,000,000 USDC per cbBTC. Check the amount and the cbBTC.',
  );
  // Quantities to cbBTC's own eight places, as the card prints them.
  assert.equal(
    validateField('sell_eth', '0.5', { ...t, buy_eth: 0.01234567 }),
    'That is more than 10% above the 0.01234567 cbBTC you bought.',
  );
  assert.equal(
    validateField('buy_eth', '0.001', { ...t, buy_amount: 100, sell_eth: 0.01234567 }),
    'You already sold 0.01234567 cbBTC.',
  );
  // An ETH trade reads exactly as it did.
  assert.equal(labelOf('buy_eth', {}), 'ETH purchased');
  assert.equal(labelOf('goal_price', {}), 'ETH goal price');
});

check('a figure past a trillion, or an amount that prints as 0.00, is refused as the server refuses it', () => {
  assert.equal(validateField('buy_gas_usd', '2000000000000', {}), 'That looks like a slipped digit.');
  assert.equal(validateField('borrow_amount', '2000000000000', {}), 'That looks like a slipped digit.');
  assert.match(validateField('borrow_amount', '0.004', {}), /must be at least 0\.01\.$/);
  assert.equal(validateField('borrow_amount', '0.01', {}), null);
  // A fee or a quantity is not an amount of the coin: 0.004 stays a figure.
  assert.equal(validateField('buy_gas_usd', '0.004', {}), null);
  assert.equal(validateField('buy_eth', '0.004', { buy_amount: 12 }), null);
  // The implied price from the amount as printed: 0.014 prints 0.01, and
  // 0.01 for 0.014 ETH is $0.71 an ETH.
  assert.match(validateField('buy_eth', '0.014', { buy_amount: 0.014, borrow_currency: 'USDC' }), /^That is 0\.7143 USDC per ETH/);
});

check('a goal is judged to the cent, and a quantity that prints as zero is refused, as the server does', () => {
  // 0.999 is a $1.00 goal to the server; the form refused it on the raw figure.
  assert.equal(validateField('goal_price', '0.999', {}), null);
  // The ceiling is BTC's now (each market has its own range): $1M to the cent.
  assert.equal(validateField('goal_price', '1000000.004', { asset: 'cbbtc' }), null);
  assert.match(validateField('goal_price', '0.994', {}), /slipped digit/);
  assert.match(validateField('goal_price', '1000000.005', { asset: 'cbbtc' }), /slipped digit/);
  assert.equal(validateField('buy_eth', '0.00004', { buy_amount: 0.12 }), 'ETH purchased must be at least 0.0001.');
  assert.equal(validateField('sell_eth', '0.00004', {}), 'ETH sold must be at least 0.0001.');
  assert.equal(validateField('buy_eth', '0.00000001', { asset: 'cbbtc', buy_amount: 0.01 }), null);
});

/* ------------------------------------------------- wallet addresses (lib/address.js) */

check('Keccak-256 gives the published digests, not SHA3-256\'s', () => {
  assert.equal(keccak256(''), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(keccak256('abc'), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  assert.equal(
    keccak256('The quick brown fox jumps over the lazy dog'),
    '4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15',
  );
});

// EIP-55's own test vectors, copied from the EIP: an address whose checksum
// happens to be all capitals, all lowercase, and mixed.
const EIP55 = [
  '0x52908400098527886E0F7030069857D2E4169EE7',
  '0x8617E340B3D01FA5F11F306F4090FD50E238070D',
  '0xde709f2102306220921060314715629080e2fb77',
  '0x27b1fdb04752bbc536007a920d24acb045561c26',
  '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed',
  '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359',
  '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB',
  '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb',
];

check('an address is checksummed as EIP-55 does it', () => {
  for (const a of EIP55) {
    assert.equal(toChecksumAddress(a.toLowerCase()), a);
    assert.equal(toChecksumAddress(a.toUpperCase().replace('0X', '0x')), a);
    assert.deepEqual(parseAddress(a), { address: a });
  }
});

check('an address typed in one case is accepted and stored checksummed, spaces trimmed', () => {
  const a = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
  assert.deepEqual(parseAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'), { address: a });
  assert.deepEqual(parseAddress('0x5AAEB6053F3E94C9B9A09F33669435E7EF1BEAED'), { address: a });
  assert.deepEqual(parseAddress(`  ${a}\n`), { address: a });
  // "0X" is the prefix in capitals, not a checksum.
  assert.deepEqual(parseAddress('0X5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'), { address: a });
});

check('an address whose capitals do not match its checksum is refused, not corrected', () => {
  // One letter's case flipped: the last d of ...BeAed.
  assert.match(parseAddress('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD').error, /checksum/);
  assert.match(parseAddress('0xfb6916095ca1df60bB79Ce92cE3Ea74c37c5d359').error, /checksum/);
});

check('what is not an Ethereum address is refused, saying why', () => {
  assert.match(parseAddress('').error, /required/);
  assert.match(parseAddress('   ').error, /required/);
  assert.match(parseAddress(42).error, /text/);
  assert.match(parseAddress('vitalik.eth').error, /ENS/);
  assert.match(parseAddress('5aaeb6053f3e94c9b9a09f33669435e7ef1beaed').error, /starts with 0x/);
  assert.match(parseAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beae').error, /39 characters after the 0x/);
  assert.match(parseAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed0').error, /41 characters/);
  assert.match(parseAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaeg').error, /0-9 and a-f/);
  assert.match(parseAddress('0x0000000000000000000000000000000000000000').error, /zero address/);
});

check('a Solana address is base58 of 32 bytes, kept exactly as typed', () => {
  const sol = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU';
  assert.deepEqual(parseAddress(` ${sol} `, 'solana'), { address: sol });
  // USDC's mint, and the system program (all ones, 32 zero bytes).
  assert.equal(parseAddress('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'solana').address, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  assert.equal(base58Length('1'.repeat(32)), 32);
  // 0, O, I and l are not base58.
  assert.match(parseAddress(`${sol.slice(0, -1)}0`, 'solana').error, /only base58/);
  assert.match(parseAddress(sol.slice(0, 30), 'solana').error, /not a Solana address/);
  assert.match(parseAddress(`${sol}abc`, 'solana').error, /not a Solana address/);
  // The right length but not 32 bytes: no "44 characters, which is 32 to 44".
  assert.equal(parseAddress('z'.repeat(44), 'solana').error, 'That does not read as a Solana address: check it for a typo.');
  assert.match(parseAddress('0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', 'solana').error, /A Solana address is base58/);
  assert.match(parseAddress('toly.sol', 'solana').error, /\.sol names are not looked up/);
  // And a base58 one is no Ethereum address.
  assert.match(parseAddress(sol, 'ethereum').error, /starts with 0x/);
});

check('a transaction hash is read for its chain: 0x lowercase, or a Solana signature as pasted', () => {
  const sig = '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
  assert.deepEqual(parseTxHash(` ${sig} `, 'solana'), { hash: sig });
  assert.match(parseTxHash(sig.slice(0, 60), 'solana').error, /Solana transaction signature/);
  assert.match(parseTxHash(`0x${'ab'.repeat(32)}`, 'solana').error, /Solana transaction signature/);
  assert.deepEqual(parseTxHash(`0x${'AB'.repeat(32)}`, 'base'), { hash: `0x${'ab'.repeat(32)}` });
  assert.match(parseTxHash(sig, 'ethereum').error, /0x and 64 characters/);
});

check('a wallet name is required, on one line, and at most 40 characters as seen', () => {
  assert.equal(walletName('  Ledger \n  main\t'), 'Ledger main');
  assert.equal(walletNameError('Ledger'), null);
  assert.match(walletNameError(''), /required/);
  assert.match(walletNameError(' \n '), /required/);
  assert.match(walletNameError(null), /text/);
  assert.equal(walletNameError('x'.repeat(40)), null);
  assert.match(walletNameError('x'.repeat(41)), /40 characters/);
  // A flag is two code points and four UTF-16 units, and one character.
  assert.equal(walletNameError('\u{1F1EE}\u{1F1F9}'.repeat(40)), null);
  assert.match(walletNameError('\u{1F1EE}\u{1F1F9}'.repeat(41)), /40 characters/);
  assert.match(walletNameError('a\u0007b'), /cannot be shown/);
});

check('a short address keeps the 0x, four characters and the last four', () => {
  assert.equal(shortAddress('0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed'), '0x5aAe…eAed');
});

check('a short\'s loan and repayment are quantities of its asset, to its places', () => {
  const t = { side: 'short', asset: 'eth', borrow_amount: 10, sell_amount: 34500 };
  assert.equal(labelOf('borrow_amount', t), 'ETH borrowed');
  assert.equal(labelOf('buy_eth', t), 'ETH rebought');
  // 0.004 is a long's 0.00 USDC, but 0.0040 ETH on a short.
  assert.equal(validateField('borrow_amount', '0.004', t), null);
  assert.equal(validateField('borrow_amount', '0.00001', t), 'ETH borrowed must be at least 0.0001.');
  assert.equal(validateField('borrow_amount', '0.004', {}), 'Amount borrowed must be at least 0.01.');
  assert.equal(validateField('repay_amount', '9.9999', t), 'A repayment cannot be less than the 10.0000 ETH borrowed.');
  assert.equal(validateField('repay_amount', '10.0164', t), null);
  assert.equal(validateField('repay_amount', '21', t), 'That is a long way above the 10.0000 ETH borrowed.');
});

check('before an asset is picked a quantity names none, and is not judged to any asset\'s places', () => {
  // A new short and a purchase start on no asset; `assetOf` falls back to ETH,
  // and 0.00001 typed first was "ETH borrowed must be at least 0.0001." under
  // a field reading Quantity borrowed - a figure cbBTC's places would keep.
  const short = { side: 'short', asset: '' };
  assert.equal(labelOf('borrow_amount', short), 'Quantity borrowed');
  assert.equal(validateField('borrow_amount', '', short), 'Quantity borrowed is required.');
  assert.equal(validateField('borrow_amount', '0.00001', short), null);
  assert.equal(labelOf('buy_eth', { asset: '' }), 'Quantity purchased');
  assert.equal(validateField('buy_eth', '0.00001', { asset: '' }), null);
  // Picked, the asset's own words and places.
  assert.equal(validateField('borrow_amount', '0.00001', { side: 'short', asset: 'eth' }), 'ETH borrowed must be at least 0.0001.');
  assert.equal(validateField('borrow_amount', '0.00001', { side: 'short', asset: 'cbbtc' }), null);
  // A trade with no asset in its context is the saved one's, ETH by default.
  assert.equal(labelOf('buy_eth', {}), 'ETH purchased');
});

check('a short sells no more than it borrowed, at a price its asset could trade at', () => {
  const t = { side: 'short', asset: 'eth', borrow_amount: 10, sell_amount: 34500 };
  assert.equal(validateField('sell_eth', '10', t), null);
  assert.equal(validateField('sell_eth', '10.5', t), 'That is more than the 10.0000 ETH borrowed.');
  // 34,500 for 0.5 ETH is $69,000 an ETH.
  assert.match(validateField('sell_eth', '0.5', t), /^That is 69,000 DAI per ETH/);
  assert.equal(validateField('borrow_amount', '9', { ...t, sell_eth: 10 }), 'You already sold 10.0000 ETH.');
});

check('a short buys back what it sold and owes, not ten times it', () => {
  // 10 ETH borrowed at 2% on 1 September, sold for 34,500; on 1 October 10.0164
  // is owed. A slipped digit, 100.164 for 30,049.20, is ETH at $300, inside
  // ETH's range: saved, the trade closed $27,000 up on the $3,000 its cost
  // came to. Short of what was sold by a tenth is no full buy-back either.
  const t = { side: 'short', asset: 'eth', borrow_date: '2026-09-01', borrow_amount: 10, borrow_apr: 2, sell_eth: 10, sell_amount: 34500, buy_date: '2026-10-01', buy_amount: 30049.2 };
  assert.equal(validateField('buy_eth', '10.0164', t), null);
  assert.equal(validateField('buy_eth', '11', t), null, 'within a tenth of what is owed');
  assert.equal(validateField('buy_eth', '100.164', t), 'That is more than 10% above the 10.0164 ETH owed on that day.');
  assert.equal(validateField('buy_eth', '9.1', t), null, 'within a tenth of what was sold');
  assert.equal(validateField('buy_eth', '9', t), 'That is more than 10% below the 10.0000 ETH sold.');
  // The same pair from the other side, on the Sold and Borrowed forms.
  const back = { ...t, buy_eth: 10.0164 };
  assert.equal(validateField('sell_eth', '10', back), null);
  assert.equal(validateField('sell_eth', '10', { ...back, buy_eth: 9 }), 'You rebought 9.0000 ETH, more than 10% below this.');
  assert.equal(validateField('borrow_amount', '10', back), null);
  assert.equal(validateField('borrow_amount', '10', { ...back, sell_eth: 1, buy_eth: 100.164 }), 'You rebought 100.1640 ETH, more than 10% above what this owed then.');
});

check('a short\'s amount, typed after its quantity, is held to the asset\'s price range too', () => {
  // The Sold and Rebought forms ask the quantity first: 345,000 typed for
  // 34,500 is ETH at $34,500, out of ETH's range, and was refused only at Save.
  const t = { side: 'short', asset: 'eth', borrow_currency: 'USDC', borrow_date: '2026-09-01', borrow_amount: 10, borrow_apr: 2, sell_eth: 10 };
  assert.equal(validateField('sell_amount', '34500', t), null);
  assert.equal(validateField('sell_amount', '345000', t), 'That is 34,500 USDC per ETH. Check the amount and the ETH.');
  const back = { ...t, sell_amount: 34500, buy_date: '2026-10-01', buy_eth: 10.0164 };
  assert.equal(validateField('buy_amount', '30049.20', back), null);
  assert.equal(validateField('buy_amount', '300492', back), 'That is 30,000 USDC per ETH. Check the amount and the ETH.');
  // No quantity yet, nothing to judge it by.
  assert.equal(validateField('sell_amount', '345000', { ...t, sell_eth: null }), null);
});

check("a long's amount is judged against its quantity too", () => {
  // The Sold form starts the quantity filled in, below the amount: 65,000
  // received for 2 ETH was refused only at Save, on the quantity.
  const t = { asset: 'eth', borrow_currency: 'USDT', buy_amount: 6000, buy_eth: 2, sell_eth: 2 };
  assert.equal(validateField('sell_amount', '6500', t), null);
  assert.equal(validateField('sell_amount', '65000', t), 'That is 32,500 USDT per ETH. Check the amount and the ETH.');
  assert.equal(validateField('buy_amount', '600000', t), 'That is 300,000 USDT per ETH. Check the amount and the ETH.');
  // With no quantity yet, or no asset picked, there is no price to judge.
  assert.equal(validateField('sell_amount', '65000', { ...t, sell_eth: null }), null);
  assert.equal(validateField('buy_amount', '600000', { ...t, asset: null }), null);
});

check('a purchase starts on no asset: one must be picked, and no quantity is judged as ETH meanwhile', () => {
  // Started on ETH, a SOL purchase on Jupiter left on it was kept as ETH at
  // $150, inside ETH's range, and valued at +$189,960 for a -$40 position.
  assert.equal(validateField('asset', '', { buy_amount: 10000 }), 'Asset is required.');
  // The form reads its blank picker as null (`contextFrom`): a cbBTC quantity
  // typed before the pick is not "97,000 USDC per ETH".
  const typed = contextFrom({ borrow_currency: 'USDC', asset: 'eth' }, { asset: '', buy_amount: '9700' }, 'buy_eth');
  assert.equal(validateField('buy_eth', '0.1', typed), null);
  // Once picked it is judged as that asset.
  const eth = contextFrom({ borrow_currency: 'USDC', asset: 'eth' }, { asset: 'eth', buy_amount: '9700' }, 'buy_eth');
  assert.equal(validateField('buy_eth', '0.1', eth), 'That is 97,000 USDC per ETH. Check the amount and the ETH.');
});

check('long or short is refused the moment it is picked once a swap is recorded, as the server refuses it', () => {
  // The Borrowed editor offered the other side on a trade already bought, and
  // the switch was refused only at Save, after its fields were typed in.
  const loan = { side: 'long', asset: 'eth', borrow_currency: 'USDC', borrow_date: '2026-09-01', borrow_amount: 30000 };
  const pick = (saved, side) => validateField('side', side, contextFrom(saved, { side }, 'side'));
  const LOCKED = 'Long or short cannot change once a swap is recorded.';
  assert.equal(pick({ ...loan, buy_date: '2026-09-01', buy_amount: 30000, buy_eth: 10 }, 'short'), LOCKED);
  assert.equal(pick({ ...loan, side: 'short', sell_date: '2026-09-02', sell_amount: 30000, sell_eth: 10 }, 'long'), LOCKED);
  // Only the loan recorded: still a pick. Its own side, always.
  assert.equal(pick(loan, 'short'), null);
  assert.equal(pick({ ...loan, buy_date: '2026-09-01', buy_amount: 30000, buy_eth: 10 }, 'long'), null);
  // A trade from before the side was asked for may be recorded Long, never Short.
  const old = { ...loan, side: null, buy_date: '2026-09-01', buy_amount: 30000, buy_eth: 10 };
  assert.equal(pick(old, 'long'), null);
  assert.equal(pick(old, 'short'), LOCKED);
  // A new trade has nothing recorded to lock it.
  assert.equal(validateField('side', 'short', contextFrom({}, { side: 'short' }, 'side')), null);
});

check('ETH cannot be switched to or from SOL or PSOL once a quantity is recorded; SOL and PSOL can', () => {
  // Their ranges overlap: 66.6667 SOL for 10,000 switched to ETH passed as ETH at $150.
  const bought = { side: 'long', asset: 'sol', borrow_currency: 'USDC', buy_date: '2026-09-01', buy_amount: 10000, buy_eth: 66.6667 };
  const pick = (saved, asset) => validateField('asset', asset, contextFrom(saved, { asset }, 'asset'));
  assert.equal(pick(bought, 'eth'), 'SOL and ETH trade at overlapping prices, so a trade\'s asset cannot move between them once its purchase is recorded. If it was ETH, delete the trade and enter it again.');
  assert.match(pick({ ...bought, asset: 'psol' }, 'eth'), /^PSOL and ETH trade at overlapping prices/);
  assert.match(pick({ ...bought, asset: 'eth', buy_amount: 30000, buy_eth: 10 }, 'psol'), /^ETH and PSOL trade at overlapping prices/);
  // PSOL is staked SOL: a PSOL purchase left on the SOL Kamino starts on could only be deleted.
  assert.equal(pick(bought, 'psol'), null, 'SOL to PSOL is a correction');
  assert.equal(pick({ ...bought, asset: 'psol' }, 'sol'), null, 'and back');
  assert.equal(pick(bought, 'sol'), null, 'its own asset');
  // A first purchase is a pick, whatever the column held; its own fields in the form do not make it recorded.
  const fresh = { side: 'long', asset: 'eth', borrow_currency: 'USDC' };
  assert.equal(validateField('asset', 'sol', contextFrom(fresh, { asset: 'sol', buy_date: '2026-09-01', buy_amount: '10000', buy_eth: '66.6667' }, 'asset')), null);
  // cbBTC and WBTC are both bitcoin: switching between them stays a correction.
  assert.equal(pick({ ...bought, asset: 'cbbtc', buy_eth: 0.1 }, 'wbtc'), null);
  // A short once sold; before the sale its loan is typed beside the picker.
  const short = { side: 'short', asset: 'sol', borrow_currency: 'USDC', borrow_amount: 10, sell_date: '2026-09-02', sell_amount: 1500, sell_eth: 10 };
  assert.match(pick(short, 'eth'), /once its sale is recorded/);
  assert.equal(pick({ ...short, sell_date: null, sell_amount: null, sell_eth: null }, 'eth'), null);
});

check('a short\'s asset, picked on its Borrowed card, is judged against its sale and buy-back', () => {
  // 1 cbBTC sold for 86,730 USDT: switched to ETH that is ETH at $86,730,
  // refused at Save on the Rebought quantity, a field not on the card.
  const t = { side: 'short', asset: 'cbbtc', borrow_currency: 'USDT', borrow_date: '2026-09-01', borrow_amount: 1, borrow_apr: 2, sell_eth: 1, sell_amount: 86730 };
  assert.equal(validateField('asset', 'eth', t), 'The sale recorded works out at 86,730 USDT per ETH, not a price ETH trades at.');
  assert.equal(validateField('asset', 'wbtc', t), null, 'priced like WBTC too');
  const back = { ...t, sell_amount: 9000, buy_eth: 1, buy_amount: 86000 };
  assert.equal(validateField('asset', 'eth', { ...back, sell_amount: 3000 }), 'The buy-back recorded works out at 86,000 USDT per ETH, not a price ETH trades at.');
  // Nothing sold yet, nothing to judge it by; and a long's asset is judged on its Bought card.
  assert.equal(validateField('asset', 'eth', { ...t, sell_eth: null, sell_amount: null }), null);
  assert.equal(validateField('asset', 'eth', { ...t, side: 'long' }), null);
});

check('a short\'s dates run borrow, sale, buy-back, repayment', () => {
  const t = { side: 'short', borrow_date: '2026-09-01', sell_date: '2026-09-02', buy_date: '2026-09-10' };
  assert.equal(validateField('buy_date', '2026-09-01', t), 'Rebought date cannot be before the sale.');
  assert.equal(validateField('sell_date', '2026-09-11', t), 'Sale date cannot be after the buy-back.');
  assert.equal(validateField('repay_date', '2026-09-09', t), 'Repayment date cannot be before the buy-back.');
});

if (process.exitCode) console.error(`\n${passed} passed, some failed.`);
else console.log(`ok - ${passed} input checks`);

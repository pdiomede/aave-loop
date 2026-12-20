/**
 * myAave trade math.
 *
 * This module is imported by the Node server AND served directly to the
 * browser, so both sides run identical formulas. Keep it dependency free
 * and side effect free. Nothing here may import anything, ever: the moment it
 * reaches for the database or the network it stops working in the browser.
 */

/**
 * A rate is USD per one unit of the borrowed coin, so `usd = native * fx`, and
 * a dollar pegged coin is exactly 1. Nothing inverts a rate, with one named
 * exception: a gas fee is typed in dollars, and taking it off a euro result
 * divides it by the rate of the stage it was paid on (see `derive`).
 *
 * EURC is a euro stablecoin, so it is converted with the euro's rate. There is
 * no free keyless feed for EURC itself, and the coin tracks the euro closely
 * enough that the ECB reference rate is the honest approximation. It is an
 * approximation all the same, which is why the rate that was used and the day
 * it was published are both recorded on the trade rather than assumed.
 *
 * Pegging on the currency rather than on the ticker also means a second euro
 * coin would reuse the same rates without another line of lookup code.
 */
export const CURRENCY_META = {
  USDC: { peg: 'USD', label: 'USD Coin' },
  USDT: { peg: 'USD', label: 'Tether' },
  DAI: { peg: 'USD', label: 'Dai' },
  GHO: { peg: 'USD', label: 'Aave GHO' },
  EURC: { peg: 'EUR', label: 'Euro Coin' },
};

// An explicit array rather than Object.keys, so the order of the dropdown is a
// decision rather than a consequence of how the object above was typed: by
// ticker, alphabetically. A new trade starts on the first (see `unitOf`).
export const CURRENCIES = ['DAI', 'EURC', 'GHO', 'USDC', 'USDT'];

export const PEGGED_CURRENCIES = CURRENCIES.filter((c) => CURRENCY_META[c].peg === 'USD');

/**
 * Where the loop was run. Stored as the lowercase id; the label and the logo
 * are only for the page. Required on a new trade, but a trade from before the
 * field existed has none until someone says (scripts/set-platform.mjs), and a
 * missing platform is shown as not recorded rather than guessed as Aave.
 */
export const PLATFORM_META = {
  aave: { label: 'Aave', art: '/aave.png' },
  etherfi: { label: 'Ether.fi', art: '/etherfi.png' },
  morpho: { label: 'Morpho', art: '/morpho.jpg' },
  // Solana's: Jupiter's lending (Jupiter Lend) and Kamino. A transaction
  // there costs a fraction of a cent, so their trades record no gas at all
  // (`tracksGas`).
  jupiter: { label: 'Jupiter', art: '/jupiter.jpg', chain: 'solana' },
  kamino: { label: 'Kamino', art: '/kamino.jpg', chain: 'solana' },
};

export const PLATFORMS = ['aave', 'etherfi', 'morpho', 'jupiter', 'kamino'];

/**
 * The side a trade was opened as, stored lowercase in `trades.side`. Required
 * on a new trade and never guessed, as the platform is; a trade from before it
 * was asked for has none until scripts/set-side.mjs marks it, and is worked out
 * as a long, which every trade was then.
 *
 * A long borrows the stablecoin, buys the asset, sells it and repays the coin.
 * A short runs the other way: it borrows the asset, sells it for the
 * stablecoin, buys it back and repays the asset (`deriveShort`). The columns
 * keep their direction, not their order: `sell_*` is always the asset going
 * out for the coin and `buy_*` the coin going out for the asset, so a short's
 * sale is its first swap. On a short `borrow_amount` and `repay_amount` are
 * quantities of the asset, `borrow_apr` is the asset's borrow rate, and
 * `borrow_currency` is the coin the sale was paid in.
 */
export const SIDE_META = {
  long: { label: 'Long' },
  short: { label: 'Short' },
};

export const SIDES = ['long', 'short'];

/** Whether a trade is worked out as a short: only when it says so. */
export const isShort = (t) => t?.side === 'short';

/**
 * A trade's stages in the order they happen: a long buys then sells, a short
 * sells then buys back. The keys are the columns' (`buy`, `sell`), never the
 * order: a short's `sell` is still its sale.
 */
export const stageOrder = (t) => (isShort(t) ? ['borrow', 'sell', 'buy', 'repay'] : ['borrow', 'buy', 'sell', 'repay']);

/**
 * Whether a trade's gas is asked for and counted: not on a Solana platform,
 * where it is a fraction of a cent. A fee stored on such a trade is kept, and
 * counts again if its platform is changed back to one that tracks gas. A trade
 * with no platform recorded tracks it, as every trade did before.
 */
export const tracksGas = (t) => PLATFORM_META[t?.platform]?.chain !== 'solana';

/**
 * What the loan bought: ETH, cbBTC, WBTC, SOL or PSOL, stored lowercase in `trades.asset`. Every
 * trade from before the choice existed bought ETH - it was the only one - so
 * the column defaults to 'eth' and that is a fact, not a guess.
 *
 * `buy_eth` / `sell_eth` keep their names, in the database and the API, and
 * hold units of whichever asset this is; so do `derive`'s `ethHeld`,
 * `retainedEth` and `costOfSoldEth`. "ETH" in those names means the asset.
 *
 * `market` is the price the asset is valued at. cbBTC is Coinbase's wrapped
 * bitcoin, redeemable one to one, so it is marked at BTC's price: the ticker,
 * the alerts and every estimate say BTC, and a cbBTC alert goal is a BTC
 * price. `dp` is how many decimals a quantity prints to - ETH's four are about
 * 30 cents at today's prices, and cbBTC's eight are its own token decimals,
 * so a quantity reads back exactly as the wallet showed it.
 *
 * WBTC is wrapped bitcoin too, and eight decimals like cbBTC, but it is valued
 * at its own price, market `WBTC`, not at BTC's: a WBTC that drifts from
 * bitcoin shows in its estimate rather than only once it is sold, and a WBTC
 * alert goal is a WBTC price. It values trades only: the header's ticker and
 * Telegram's /price and /watch follow `TICKER_MARKETS` only.
 *
 * `priceRange` is what one unit can plausibly have cost, for the slipped-digit
 * test a purchase or sale is held to (`unitPriceInRange`). One range for every
 * asset, $1 to $1M, let a quantity typed for ETH and left in the field after
 * switching to WBTC through: 2.9 "WBTC" for $10,000 read as WBTC at $3,448.
 * ETH tops out at $10,000 - twice its highest, about $4,900 - and bitcoin
 * has not been under $10,000 since 2020 (cbBTC only exists since 2024), so
 * the two ranges meet only at that edge, and a quantity meant for the other
 * asset falls outside its own. ETH's ended at $100,000 and the ranges
 * overlapped from $10,000 up: 0.1 cbBTC for 9,700 switched to ETH was kept
 * as ETH at $97,000, and valued at ETH's price a $9,350 loss. Raise it only
 * if ETH ever trades near $10,000.
 *
 * SOL and PSOL (Phantom's staked SOL, worth a little more than a SOL as its
 * staking rewards accrue) are Solana's, each valued at its own price, four
 * decimals like ETH. SOL's highest was under $300, so $1,000 bounds them; an
 * ETH quantity left in the field after switching to SOL reads as SOL at ETH's
 * price and is refused while ETH is over $1,000. Between SOL and PSOL, or a
 * SOL quantity left on ETH, the ranges overlap and cannot tell: ETH is never
 * switched to or from them once bought (`LOCKED_GROUPS`); SOL and PSOL, a
 * few percent apart, may be, as a correction.
 */
export const ASSET_META = {
  eth: {
    ticker: 'ETH',
    label: 'Ether',
    art: '/eth.png',
    market: 'ETH',
    dp: 4,
    placeholder: '8.0773',
    priceRange: [1, 10_000],
  },
  cbbtc: {
    ticker: 'cbBTC',
    label: 'Coinbase Wrapped BTC',
    art: '/cbbtc.png',
    market: 'BTC',
    dp: 8,
    placeholder: '0.01234567',
    priceRange: [10_000, 1_000_000],
  },
  wbtc: {
    ticker: 'WBTC',
    label: 'Wrapped Bitcoin',
    art: '/wbtc.png',
    market: 'WBTC',
    dp: 8,
    placeholder: '0.01234567',
    priceRange: [10_000, 1_000_000],
  },
  sol: {
    ticker: 'SOL',
    label: 'Solana',
    art: '/sol.jpg',
    // An opaque square, not a round logo on transparency: drawn to fill its
    // disc, or at 11px it read as a black square in a white ring.
    fill: true,
    market: 'SOL',
    dp: 4,
    placeholder: '48.2716',
    priceRange: [1, 1_000],
  },
  psol: {
    ticker: 'PSOL',
    label: 'Phantom Staked SOL',
    art: '/psol.png',
    market: 'PSOL',
    dp: 4,
    placeholder: '44.1327',
    priceRange: [1, 1_000],
  },
};

// The picker's order; a new purchase starts on the first.
export const ASSETS = ['eth', 'cbbtc', 'wbtc', 'sol', 'psol'];

// The prices the app follows and values trades at, fetched in one request.
export const MARKETS = ['ETH', 'BTC', 'WBTC', 'SOL', 'PSOL'];

// The ones shown for themselves - the header's ticker, /price and /watch - in
// that order, PSOL under SOL by the owner's choice. WBTC is fetched to value
// its trades, not to be followed.
export const TICKER_MARKETS = ['BTC', 'ETH', 'SOL', 'PSOL'];

/** A list in words, "BTC, ETH, SOL and PSOL": the sentences that name them follow the tables. */
export const inWords = (items, last = 'or') =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} ${last} ${items[items.length - 1]}`;

// "ETH, cbBTC, WBTC, SOL or PSOL" and "BTC, ETH, SOL and PSOL".
export const ASSET_WORDS = inWords(ASSETS.map((a) => ASSET_META[a].ticker));
export const TICKER_WORDS = inWords(TICKER_MARKETS, 'and');
export const PLATFORM_WORDS = inWords(PLATFORMS.map((p) => PLATFORM_META[p].label));

/** A trade's asset, ETH for a row that names none (a fixture, an old export). */
export const assetOf = (t) => (ASSETS.includes(t?.asset) ? t.asset : ASSETS[0]);

/** The asset's own entry in `ASSET_META`. */
export const assetMeta = (t) => ASSET_META[assetOf(t)];

/** The market a trade is valued at: one of `MARKETS`. */
export const marketOf = (t) => assetMeta(t).market;

/** The price `t` is valued at, out of a `{ ETH, BTC, ... }` map of numbers, one per market. */
export const priceFor = (t, prices) => {
  const p = prices?.[marketOf(t)];
  return Number.isFinite(p) ? p : null;
};

export const FX_STAGES = ['borrow', 'buy', 'sell', 'repay'];

/**
 * How long a rate published before the day it is applied to is still worth
 * asking about again.
 *
 * The ECB publishes once per business day, in the afternoon. A trade saved
 * that morning is converted at the day before's rate, and asking again later
 * replaces that stand-in with the real thing. Once the day is a few days past,
 * there is nothing left to replace: the day was a weekend or an ECB holiday,
 * and the rate carried forward from the business day before it is the rate,
 * permanently.
 *
 * This used to be tested by asking whether the day was a weekday, which left
 * every ECB holiday, Christmas and Easter among them, queued for replacement
 * forever and re-fetched on every refresh.
 */
export const FX_PROVISIONAL_DAYS = 4;

/** The currency a coin is worth one of. Anything unknown is assumed a dollar. */
export function pegOf(currency) {
  return CURRENCY_META[currency]?.peg ?? 'USD';
}

export function isUsdPegged(currency) {
  return pegOf(currency) === 'USD';
}

export const STATUS = {
  OPEN: 'OPEN',
  HOLDING: 'HOLDING',
  SOLD: 'SOLD',
  CLOSED: 'CLOSED',
};

/**
 * A trade's status as it is printed: the History table's pill and the CSV's
 * `status`. A short is SOLD once bought back (`deriveShort`), but its sale is
 * its first swap, so the word reads as the position just opened: it prints
 * REBOUGHT. The CSV wrote the bare SOLD beside a pill reading REBOUGHT.
 * OPEN prints BORROWED: it is the loan with no position, before the first
 * swap or after the second, and "open" read beside HOLDING as an open market
 * position. Only the word: `STATUS.OPEN`, the API's `status` and the filter's
 * `open` key are unchanged.
 */
export const statusLabel = (d) =>
  d.status === STATUS.OPEN ? 'BORROWED' : d.side === 'short' && d.status === STATUS.SOLD ? 'REBOUGHT' : d.status;

const DAY_MS = 86400000;

/** Parse an ISO 'YYYY-MM-DD' string into a UTC timestamp, or null. */
export function parseDate(iso) {
  if (typeof iso !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim());
  if (!m) return null;
  const [, y, mo, d] = m;
  const ts = Date.UTC(+y, +mo - 1, +d);
  const back = new Date(ts);
  // Reject impossible dates such as 2026-02-31.
  if (back.getUTCFullYear() !== +y || back.getUTCMonth() !== +mo - 1 || back.getUTCDate() !== +d) {
    return null;
  }
  return ts;
}

/**
 * Today as an ISO 'YYYY-MM-DD' string on the local calendar.
 *
 * This used to slice a UTC timestamp, which anywhere east of UTC is yesterday
 * for part of the day: in Tokyo the forms prefilled yesterday from 09:00 local
 * onwards and then refused the user's own today as "in the future". The local
 * calendar is the one both sides should agree on, which on the dev Mac they
 * do; in production the server is another machine, and agrees only when its
 * service sets `TZ` to the reader's zone (server.js says so at startup).
 * Spans are unaffected, because `parseDate` still builds UTC midnights.
 * Given a moment, its day on the same calendar (an alert's `fired_at`).
 */
export function todayISO(now = new Date()) {
  const mo = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${mo}-${d}`;
}

/** Whole days between two ISO dates, or null when either is unusable. */
/**
 * A timer interval from the environment, kept where a timer can use it. Node
 * turns anything above 2^31 - 1 ms, or below 1, into 1 ms - so a huge value
 * set to "switch it off" fired the hourly rate refresher a thousand times in
 * three seconds. Below a second, or unreadable, it is the default.
 */
export function intervalMs(value, fallback) {
  const n = Number(value);
  if (value == null || value === '' || !Number.isFinite(n) || n < 1000) return fallback;
  return Math.min(n, 2_147_483_647);
}

/**
 * The day to derive a trade on: today, or the trade's own latest date when
 * that is later. The server accepts its own tomorrow from a reader ahead of
 * it, and a trade dated after the day it is derived on has negative days and
 * no interest - /holding then said a dollar trade had no exchange rate, held
 * for "-1d". The browser derives on the reader's own day and never needs it.
 */
export function derivedOn(t, asOf = todayISO()) {
  const dates = [asOf, t.borrow_date, t.buy_date, t.sell_date, t.repay_date];
  return dates.filter((d) => typeof d === 'string' && parseDate(d) !== null).sort().at(-1);
}

export function daysBetween(fromISO, toISO) {
  const a = parseDate(fromISO);
  const b = parseDate(toISO);
  if (a === null || b === null) return null;
  return Math.round((b - a) / DAY_MS);
}

/**
 * Is a stored rate a stand-in that asking again could still replace?
 *
 * True only when the rate was published before the day it is applied to AND
 * that day is recent enough for the real rate to still be on its way. Both
 * halves matter: the first alone marks every weekend forever, and the second
 * alone marks days that were converted at their own published rate.
 */
export function isProvisionalFx(stageDate, rateDate, asOf = todayISO()) {
  if (typeof stageDate !== 'string' || typeof rateDate !== 'string') return false;
  if (rateDate >= stageDate) return false;
  const age = daysBetween(stageDate, asOf);
  return age !== null && age <= FX_PROVISIONAL_DAYS;
}

/**
 * With no dot, a comma groups thousands only where the whole figure is a
 * well-formed grouped number: one to three leading digits, not starting with
 * 0, then groups of exactly three. "12,000" is twelve thousand - the one
 * reading the text cannot settle, and the common one here.
 *
 * Any other single comma is the decimal point, which is what each of these
 * was and each was once read as something else:
 * - one or two digits after it: stripped blind, "32000,50" was 3200050;
 * - four or more: "8,0773" ETH stored 80,773 ETH at an ETH price of $0.31;
 * - a whole part of only zeros: a gas fee of 0,125 was stored as $125;
 * - no whole part, or four digits or more before it - nothing grouped looks
 *   like that, and space-grouped text arrives here with its spaces gone:
 *   ",125" was $125, "30000,125" was 30,000,125 and a pasted fr-FR
 *   "35 401,022" was 35,401,022, each a thousand times the figure.
 * Two commas that are not grouping in threes are left for `parseAmount` to
 * refuse.
 */
const GROUPED_COMMA = /^[+-]?[1-9]\d{0,2}(,\d{3})+$/;

export function normaliseAmountText(text) {
  const s = String(text ?? '');
  // Both separators at once leave no guessing: the last one is the decimal
  // point and the other groups thousands, in threes. Read by the comma rules
  // below instead, "26.810,928" lost its comma and its dot became the decimal
  // point - 26.81 for 26,810.93, a thousandth of the amount - and "1,25.50"
  // went through as 1.255. Grouping that is not in threes is left as it came,
  // for `parseAmount` to refuse.
  const dot = s.lastIndexOf('.');
  const comma = s.lastIndexOf(',');
  if (dot !== -1 && comma !== -1) {
    const [dec, group] = comma > dot ? [',', '.'] : ['.', ','];
    const parts = s.split(dec);
    const grouped = new RegExp(`^\\D*\\d{1,3}(\\${group}\\d{3})+$`);
    if (parts.length !== 2 || !grouped.test(parts[0])) return s;
    return `${parts[0].split(group).join('')}.${parts[1]}`;
  }
  if (!s.includes(',') || GROUPED_COMMA.test(s)) return s.replace(/,/g, '');
  return s.indexOf(',') === comma ? s.replace(',', '.') : s;
}

/**
 * Read a typed or pasted amount, the same way on both sides of the wire.
 *
 * Accepts what people actually paste: thousands separators in either
 * convention, a currency symbol, a trailing percent, surrounding spaces, and
 * the trailing dot of a half typed "1500." on its way to "1500.75". Rejects
 * anything else rather than deleting characters until it parses, which used to
 * turn "1e5" into 15 in the browser while the server read 100000.
 * Returns null when the text is not a single finite number.
 */
/** Characters that are a minus when typed or pasted before a figure. */
export const MINUS_LIKE = /[\u2212\u2012\u2013\u2014\ufe63\uff0d]/g;

export function parseAmount(text) {
  if (typeof text === 'number') return Number.isFinite(text) ? text : null;
  if (typeof text !== 'string') return null;
  // A minus sign as typography has it (U+2212) or a dash pasted for one is a
  // minus: a gain goal takes a loss, and "\u22125" read as nothing at all here.
  const cleaned = normaliseAmountText(text.replace(MINUS_LIKE, '-').replace(/[\s\u00a0\u202f$%]/g, ''));
  if (cleaned === '') return null;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
// Amounts and quantities must be positive to count as filled in. A rate of
// exactly 0 is meaningful, so it goes through `num` rather than this.
const qty = (v) => (num(v) !== null && v > 0 ? v : null);
const div = (a, b) => (num(a) !== null && num(b) !== null && b !== 0 ? a / b : null);
// Convert a native amount to dollars. Either side missing means the answer is
// unknown, which is not the same as zero and must never be rendered as one.
const toUsd = (v, rate) => (num(v) !== null && num(rate) !== null ? v * rate : null);

/**
 * A dollar figure in whole cents, rounded exactly as the page prints it.
 *
 * Every money total adds these, not the raw figures. A converted or fee-laden
 * result carries fractions of a cent, and a total of the raw figures, rounded
 * once at the end, did not add up from the lines it was shown with: three
 * trades of 99.004 printed $99.00 each, in the History table and in By month
 * closed, under a total of $297.01, and a real ledger's months added to
 * $8,156.72 under a Realized net gain of $8,156.71. Added as printed, every
 * line of a card - and of the statement - adds up to the figure above it.
 *
 * Rounded by the call the page formats with, half a cent away from zero on
 * the decimal as written: multiplying by 100 first took 1.005 to 1.00 where
 * the page prints $1.01 (see `money` in lib/csv.js). A formatter made once,
 * because a total is redrawn on every ETH quote. The figure goes through
 * `asDecimal` first, as it does in every formatter that prints one.
 */
const CENTS = new Intl.NumberFormat('en-US', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
  useGrouping: false,
});
export function cents(v) {
  return Math.sign(v) * Math.round(Number(CENTS.format(asDecimal(Math.abs(v)))) * 100);
}

/**
 * Each part's share of the whole, in percent to two places, each rounded on
 * its own to the nearest hundredth of a percent (a half up), so the same
 * figure always reads the same share. They were rounded so a column added to
 * exactly 100.00% - the hundredths left over handed to the largest remainders -
 * and two platforms that each closed 2 of 13 trades read 15.39% and 15.38%;
 * the owner chose equal shares for equal figures, so a column can add to
 * 99.99% or 100.01% under its Total's 100.00%.
 *
 * `parts` are whole numbers - cents, or a count of trades - or null for a
 * part with nothing measured, which gets no share. When the whole is not above
 * zero, or a part is below it, there is nothing to share out and every share
 * is null: a negative interest would make another row's share run past 100%.
 * Worked in BigInt, since cents times 10,000 can pass the integers a float
 * holds exactly.
 */
export function sharesOf(parts) {
  const known = parts.filter((p) => p !== null);
  const whole = known.reduce((a, b) => a + b, 0);
  if (whole <= 0 || known.some((p) => p < 0)) return parts.map(() => null);
  // p / whole in hundredths of a percent, rounded half up in whole numbers:
  // floor((20,000 p + whole) / 2 whole).
  const W = BigInt(whole);
  return parts.map((p) => (p === null ? null : Number((BigInt(p) * 20000n + W) / (2n * W)) / 100));
}

/**
 * A figure with the noise of float arithmetic taken off: its first 15
 * significant digits, which is every digit an amount, a rate or a quantity
 * here can carry. The formatters round the decimal a float is written as, and
 * a product landing on a half cent is often written just under it:
 * 43,539.25 EURC at 1.14 is 49,634.745, held as 49634.744999999995, and it
 * printed $49,634.74 beside a rate any reader multiplies to .75. About one
 * figure in ten that sat on a half cent went down. Every formatter that prints a
 * figure calls this first (`amount` on the page, `money` in the CSV, the
 * statement's and Telegram's), so a total and its lines still round alike.
 */
export const asDecimal = (v) => (Number.isFinite(v) ? Number(v.toPrecision(15)) : v);

/**
 * Whether a figure rounds to all zeros at the `dp` places it is printed to -
 * the test every formatter takes its sign and colour from, on the page, on the
 * Statement and in Telegram, so a minus or a red never sits on digits that are
 * all zero. Rounded as the digits are, `asDecimal` first: each kept its own
 * copy rounding the raw float, and -0.049999999999999996, which stands for
 * -0.05, read as zero at one place while its digits printed 0.1 - a fall shown
 * as "0.1%", grey, with no minus.
 */
export const printsZero = (v, dp) => Number(asDecimal(Math.abs(v)).toFixed(dp)) === 0;

// One formatter per number of places, made on first use, as `CENTS` is.
const QTY = new Map();

/**
 * A quantity of `asset` as its card prints it - to the asset's
 * `ASSET_META.dp`, rounded by the call the page formats with - as a number.
 */
export function qtyAsPrinted(v, asset) {
  const dp = (ASSET_META[asset] ?? ASSET_META[ASSETS[0]]).dp;
  if (!QTY.has(dp)) {
    QTY.set(dp, new Intl.NumberFormat('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp, useGrouping: false }));
  }
  return Math.sign(v) * Number(QTY.get(dp).format(asDecimal(Math.abs(v))));
}

/** The same figure in dollars, as printed: `cents(v) / 100`, null kept null. */
// A figure in dollars as printed, to the cent; null stays null. Exported for
// the alert goal, which is watched as it is shown.
export const asPrinted = (v) => (num(v) === null ? null : cents(v) / 100);

/**
 * Simple interest accrued on a loan.
 * amount * apr% * days / 365
 */
export function accruedInterest(amount, aprPercent, days) {
  if (num(amount) === null || num(aprPercent) === null || num(days) === null) return null;
  if (days < 0) return null;
  return amount * (aprPercent / 100) * (days / 365);
}

/**
 * Annualized simple return on the borrowed capital.
 * This is the '%' column of the source spreadsheet: a 3 day trade that nets
 * 7.2% reads as 876%, because the figure is scaled to a full year.
 */
export function annualizedPct(netGain, loan, days) {
  if (num(netGain) === null || num(loan) === null || num(days) === null || loan === 0) return null;
  // A backwards span means the dates are inconsistent. Math.max would have
  // turned that into a confident looking rate, so report nothing instead.
  if (days < 0) return null;
  // A same day open and close still represents a day of capital at work.
  const span = Math.max(days, 1);
  return (netGain / loan) * (365 / span) * 100;
}

/** Stage completion flags for a raw trade row. */
export function stages(t) {
  const bought = t.buy_date != null && qty(t.buy_amount) !== null && qty(t.buy_eth) !== null;
  const sold = t.sell_date != null && qty(t.sell_amount) !== null && qty(t.sell_eth) !== null;
  const repaid = t.repay_date != null && qty(t.repay_amount) !== null;
  return { borrowed: true, bought, sold, repaid };
}

/**
 * A price that could be real, for ETH and BTC alike: at least a dollar and at
 * most a million (BTC trades near a tenth of that). The alert goal's bounds.
 * Shared, so the form and the server cannot draw the line in two places, which
 * is how a goal of $0.50 passed the form and was then refused by the save.
 */
export const priceInRange = (p) => Number.isFinite(p) && p >= 1 && p <= 1_000_000;

/**
 * The test a purchase's or sale's implied price has to pass: within its own
 * asset's `priceRange`. A quantity typed without its decimal point - "80773"
 * for 8.0773 - stored ETH at $0.31 and put $278 million on Open positions,
 * with nothing anywhere to refuse it; and one typed for another asset passed
 * the one range every asset shared (see `ASSET_META`). Shared by the form and
 * the server, as `priceInRange` is.
 */
export function unitPriceInRange(p, asset) {
  const [lo, hi] = (ASSET_META[asset] ?? ASSET_META[ASSETS[0]]).priceRange;
  return Number.isFinite(p) && p >= lo && p <= hi;
}

/**
 * What an asset is told when a swap already recorded is not priced like it:
 * the swap's figures stand, so it is the asset that does not fit. Shared by
 * the form - a short's Borrowed card, where its asset is picked away from its
 * sale and buy-back - and the server (`checkUnitPrice`), so the two say it
 * alike.
 */
/**
 * The assets whose price ranges overlap, so the range check cannot tell one's
 * quantity from another's, grouped by what they are: ETH ($1-$10k) against
 * SOL and PSOL ($1-$1k). A SOL purchase switched to ETH passed as ETH at $150
 * and was valued at ETH's price. Within a group a switch is a correction, as
 * between cbBTC and WBTC, both bitcoin: PSOL is staked SOL a few percent over
 * SOL's price, and when SOL and PSOL were locked too, a PSOL purchase left on
 * the SOL a Solana platform starts on (`startingAsset`) could only be deleted
 * and entered again.
 */
export const LOCKED_GROUPS = [['eth'], ['sol', 'psol']];

/**
 * Why a trade's asset may not move from its saved one to `to`, or null: never
 * from one of `LOCKED_GROUPS` to another once a quantity is recorded in the
 * asset - a long's purchase, a short's sale. Before then the asset is only a
 * pick, and a short's loan is typed beside its picker. Shared by the forms and
 * the server.
 */
export function assetSwitchError(saved, to) {
  const was = assetOf(saved);
  const groupOf = (a) => LOCKED_GROUPS.find((g) => g.includes(a));
  if (!to || to === was || !groupOf(was) || !groupOf(to) || groupOf(was) === groupOf(to)) return null;
  const st = stages(saved);
  const short = isShort(saved);
  if (!(short ? st.sold : st.bought)) return null;
  const [a, b] = [ASSET_META[was].ticker, ASSET_META[to].ticker];
  return `${a} and ${b} trade at overlapping prices, so a trade's asset cannot move between them once its ${
    short ? 'sale' : 'purchase'
  } is recorded. If it was ${b}, delete the trade and enter it again.`;
}

/**
 * Why a trade may not move from its saved side to `to`, or null. The side
 * decides what the loan is - the coin on a long, the asset on a short - so it
 * changes only while nothing but the loan is recorded. Long recorded for the
 * first time on a trade from before the side was asked for changes nothing: it
 * was worked out as a long already. Shared by the forms and the server.
 */
export function sideSwitchError(saved, to) {
  const was = saved.side ?? null;
  if (!to || to === was || (was == null && to !== 'short')) return null;
  const st = stages(saved);
  return st.bought || st.sold || st.repaid ? 'Long or short cannot change once a swap is recorded.' : null;
}

export const swapPriceText = (noun, price, coin, ticker) =>
  `The ${noun} recorded works out at ${price.toLocaleString('en-US', { maximumSignificantDigits: 4 })} ${coin} per ${ticker}, not a price ${ticker} trades at.`;

/**
 * The test an alert's goal has to pass: within its market's own range, the
 * one a purchase of that market's asset is held to (`ASSET_META.priceRange`),
 * not the $1-$1M every market shared. "3.500" typed the European way on an
 * ETH trade saved a $3.50 goal, and a cbBTC goal of "100.000" one of $100,
 * each waiting quietly for a price it would never see. Shared by the form and
 * the server.
 */
export function goalInRange(p, market) {
  const asset = ASSETS.find((a) => ASSET_META[a].market === market);
  return asset ? unitPriceInRange(p, asset) : priceInRange(p);
}

/**
 * Whether a goal is within a tenth to ten times the market's price now: a
 * slipped digit's factor of a thousand is far outside it, any goal somebody
 * means is well inside. ETH's own range starts at $1, so "3.500" typed the
 * European way as $3.50 passed `goalInRange` with ETH at $3,450. True when
 * there is no price to judge by. Shared by the form and the server.
 */
export const GOAL_SPAN = 10;
export function goalNearPrice(goal, price) {
  if (!(Number.isFinite(price) && price > 0)) return true;
  return goal >= price / GOAL_SPAN && goal <= price * GOAL_SPAN;
}

/** What a goal too far from the price is told, in the form and by the server. */
export const goalFarText = (market, price) =>
  `That is nowhere near ${market}'s price now, $${price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}. Check the goal.`;

/**
 * The largest figure any amount, quantity or fee takes: a trillion. Far past
 * any real loop, and far short of where `cents` multiplies into Infinity. A
 * swap cost of 1e307 was saved, and from then on every total in the ledger -
 * Realized net gain, fees, By month - read null, because one trade's fee in
 * cents was Infinity and JSON writes that as null. Shared by the form and the
 * server, like `priceInRange`.
 */
export const FIGURE_MAX = 1_000_000_000_000;

/**
 * How far a sale may run past the ETH bought. ETH supplied on Aave earns
 * interest, so withdrawing it all and selling it sells more than was bought:
 * at 2% a year the 0.01% this used to allow was spent in two days, and the
 * real sale could not be recorded. A tenth over is years of that interest and
 * still refuses a slipped digit, which is ten times. `derive` already caps the
 * sold fraction at the whole purchase.
 */
export const SELL_OVER_BUY = 1.1;

/**
 * The quantity a short's buy-back can be, shared by the server
 * (`checkShortChronology`) and the form (`shortQtyError`): from what it sold
 * less a tenth to what it owed on the day plus a tenth, the slack a long's
 * sale has over its purchase (`SELL_OVER_BUY`). A short is bought back in
 * full - what was sold, and its interest - so a figure outside that is a
 * slipped digit: 100.164 ETH rebought for 30,049.20 is ETH at $300, inside
 * ETH's own range, and closed a short sold for 34,500 at a $31,491 gain, its
 * buy-back costed at $3,000. A bound is null while what it is worked from is
 * not there; with no rebought date the interest is left out.
 */
export function rebuyRange(t) {
  const loan = num(t.borrow_amount);
  const sold = num(t.sell_eth);
  const interest = loan === null ? null : accruedInterest(loan, t.borrow_apr, daysBetween(t.borrow_date, t.buy_date));
  const owed = loan === null ? null : loan + (interest ?? 0);
  return { sold, owed, min: sold === null ? null : sold / SELL_OVER_BUY, max: owed === null ? null : owed * SELL_OVER_BUY };
}

/** The column holding what a stage's transaction cost in gas, in dollars. */
export const gasKey = (stage) => `${stage}_gas_usd`;

/**
 * The Aave legs of a loop, which not every trade has: supplying the ETH once it
 * is bought, and withdrawing it before it is sold. Unlike the fee above, whose
 * NULL means not recorded, a NULL here means none was paid, and it never makes a stage "not
 * recorded".
 */
export const OPTIONAL_GAS = { buy: ['buy_lend_gas_usd'], sell: ['sell_unstake_gas_usd'] };

/** Every gas column a stage carries, the stage's own one first. */
export const gasKeys = (stage) => [gasKey(stage), ...(OPTIONAL_GAS[stage] ?? [])];

/** The stages a trade has actually reached, in order (a short's sale first). */
export function reachedStages(st, short = false) {
  const swaps = short ? [st.sold && 'sell', st.bought && 'buy'] : [st.bought && 'buy', st.sold && 'sell'];
  return ['borrow', ...swaps, st.repaid && 'repay'].filter(Boolean);
}

/**
 * Derive every computed value for one trade row.
 * Fields stay null until their inputs exist, so a borrow only trade is valid.
 *
 * Every figure comes in two currencies. The native one is what was actually
 * borrowed, spent and repaid, and is what the four stage cards show. The `Usd`
 * one is what it was worth in dollars on the day it happened, and is the only
 * figure the totals are allowed to add up, because adding euros to dollars
 * gives a number that means nothing.
 */
export function derive(t, asOf = todayISO()) {
  if (isShort(t)) return deriveShort(t, asOf);
  const st = stages(t);

  const status = st.repaid
    ? STATUS.CLOSED
    : st.sold
      ? STATUS.SOLD
      : st.bought
        ? STATUS.HOLDING
        : STATUS.OPEN;

  // A dollar coin is one to one whether or not a rate was ever written to the
  // row. That keeps every ledger made before exchange rates existed computing
  // exactly as it did, and it lets the browser derive a half typed form that
  // has no rates on it yet.
  const pegged = isUsdPegged(t.borrow_currency);
  const rateOf = (stage) => (pegged ? 1 : num(t[`${stage}_fx`]));

  const bFx = rateOf('borrow');
  const uFx = rateOf('buy');
  const sFx = rateOf('sell');
  const rFx = rateOf('repay');

  // The four amounts as their cards print them, to the cent, in the coin and in
  // dollars alike: a result is the difference of figures someone can read off
  // the cards, never of digits past the cent that no card shows. On a dollar
  // coin, where the card prints the coin result and the table the dollar one,
  // it is also what keeps the two the same figure. Stage detection still reads
  // the row as stored (`stages`).
  const B = asPrinted(t.borrow_amount);
  const U = asPrinted(t.buy_amount);
  const S = asPrinted(t.sell_amount);
  const R = asPrinted(t.repay_amount);

  const buyPrice = st.bought ? div(U, t.buy_eth) : null;
  const sellPrice = st.sold ? div(S, t.sell_eth) : null;

  // Gross gain is the proceeds less what the ETH actually sold cost to buy.
  // Subtracting the whole purchase from a partial sale reads as a huge loss
  // even when the sale was profitable, so scale the basis to the ETH sold.
  // When the position is closed out in full this is simply buy_amount.
  //
  // "In full" within the same tolerance `isPartialSale` uses, so the basis and
  // the card agree. Scaled by the exact ratio, 9.9995 of 10 ETH sold was shown
  // as a full exit - no "Cost of ETH sold", no "Still held" - while its gain
  // took off only 29,998.50 of the 30,000 spent: +3,001.50 under a card whose
  // own lines add up to +3,000.00. A sale above the purchase (Aave supply
  // interest) is a full exit too.
  //
  // So is one whose sale prints as the whole purchase: the tolerance is
  // relative, so a sale of 0.29996 of 0.3 ETH kept 0.00004 and read "Still
  // held 0.0000 ETH", a holding nothing on the card could show. Bought and
  // Sold are compared as printed, to the asset's places (8 for cbBTC), not by
  // their raw difference: that one is float noise at half a unit - 0.3 less
  // 0.29995 printed 0.0000 and 0.1 less 0.09995 printed 0.0001 - and the
  // second read Bought 0.1000, Sold 0.1000, Still held 0.0001.
  const asset = assetOf(t);
  const isPartialSale =
    st.sold &&
    st.bought &&
    t.sell_eth < t.buy_eth * 0.9999 &&
    qtyAsPrinted(t.sell_eth, asset) < qtyAsPrinted(t.buy_eth, asset);
  const soldFraction = st.sold && st.bought ? (isPartialSale ? t.sell_eth / t.buy_eth : 1) : null;
  // As printed - "Cost of ETH sold" on the Sold card - so Received less it is
  // the Gross gain printed under them. A full exit's cost is the amount spent.
  const costOfSoldEth =
    soldFraction === null ? null : soldFraction === 1 ? U : asPrinted(U * soldFraction);
  const grossGain = costOfSoldEth === null ? null : S - costOfSoldEth;
  // Kept after a partial sale, as Bought less Sold printed, so the card's
  // three lines add up; otherwise what was bought less any sale.
  const retainedEth = !st.bought
    ? null
    : isPartialSale
      ? Math.max(qtyAsPrinted(t.buy_eth, asset) - qtyAsPrinted(t.sell_eth, asset), 0)
      : Math.max(t.buy_eth - (st.sold ? t.sell_eth : 0), 0);

  // Days of the loan: to the repayment when closed, otherwise running to today.
  const endDate = st.repaid ? t.repay_date : asOf;
  const days = daysBetween(t.borrow_date, endDate);
  const elapsedDays = daysBetween(t.borrow_date, asOf);

  const interest = accruedInterest(B, t.borrow_apr, days);
  const suggestedRepay = interest === null ? null : B + interest;

  // Net gain is the gain on the ETH actually sold, less the financing cost of
  // the loan. When the whole position was bought with the loan and sold in one
  // go this is exactly `proceeds - repaid`, which is how the source
  // spreadsheet states it. Written this way it stays correct for a partial
  // sale too, where `proceeds - repaid` would charge the entire loan against
  // only part of the position and report a profitable trade as a large loss.
  const interestPaid = st.repaid ? R - B : null;

  // Gas, typed in dollars, one fee per stage reached plus the
  // optional Aave ones on the purchase and the sale (see `OPTIONAL_GAS`).
  // Summed over the stages reached only, so a fee left behind on a stage that
  // was later cleared does not go on costing money.
  //
  // The borrow's and the repayment's own fee may be left blank, and so may
  // the swaps' on a trade recorded before fees were asked for. An unrecorded fee
  // is not a free one: `feesUsd` stays null when nothing was recorded, and
  // `feesMissing` names the stages that have no figure, so the interface can say
  // "not recorded" instead of printing $0.00. The results below subtract what
  // was recorded, which on such a trade is nothing, so its figures read exactly
  // as they did before.
  const reached = reachedStages(st);
  // On a Solana platform no stage carries gas: no fee is counted, and none is
  // missing - "not recorded" would say a fee was due that nobody asks for.
  const gasless = !tracksGas(t);
  const gasStages = gasless ? [] : reached;
  //
  // Only the stage's own fee can be missing: an optional one left blank is a leg
  // that was not taken, so it adds nothing and names no stage.
  // Each fee as its card prints it, so Total fees paid is the sum of the gas
  // rows above it: two fees of 1.005 print $1.01 each, and the total read $2.01.
  const gasRecorded = gasStages.flatMap((s) => gasKeys(s).map((k) => asPrinted(t[k]))).filter((v) => v !== null);
  const feesUsd = gasRecorded.length > 0 ? gasRecorded.reduce((a, b) => a + b, 0) : null;
  const feesMissing = gasStages.filter((s) => num(t[gasKey(s)]) === null);
  const fees = feesUsd ?? 0;

  // The fees in the borrowed coin, for the native result. Gas is paid in
  // dollars, so for a dollar coin it comes off as it stands (the rate is
  // exactly 1, as for every other conversion of it). For any other coin each
  // fee is converted at the rate of its own stage, the day it was paid - the
  // one place in this module a rate is divided by, because a figure typed in
  // dollars has to reach a euro result somehow and inventing a rate is worse.
  // A fee on a stage whose rate is not known yet leaves the native result
  // unknown rather than short; a fee of 0 needs no rate at all.
  let feesNative = 0;
  // An optional Aave fee is paid the same day as its stage, so it converts at
  // that stage's rate too.
  for (const s of gasStages) {
    for (const key of gasKeys(s)) {
      const fee = asPrinted(t[key]);
      if (fee === null || fee === 0) continue;
      const rate = rateOf(s);
      if (feesNative === null || rate === null || rate === 0) {
        feesNative = null;
        continue;
      }
      feesNative += pegged ? fee : fee / rate;
    }
  }

  const netGain =
    st.sold && st.repaid && grossGain !== null && feesNative !== null
      ? grossGain - interestPaid - feesNative
      : null;

  // While a position is sold but not yet repaid, estimate the same figure from
  // the interest accrued so far.
  const openNet =
    st.sold && !st.repaid && grossGain !== null && interest !== null && feesNative !== null
      ? grossGain - interest - feesNative
      : null;

  /* ------------------------------------------------------------ in dollars */

  // Each leg as its card prints it, in whole cents. Every dollar result below
  // is a difference of these, so a card adds up line by line: converted
  // unrounded, a euro trade's Gross gain less its Loan cost and fees missed
  // the Net gain printed under them by a cent on about one closed trade in
  // four, and so did Received less the cost, and the two "of which" rows.
  const borrowUsd = asPrinted(toUsd(B, bFx));
  const buyUsd = st.bought ? asPrinted(toUsd(U, uFx)) : null;
  const sellUsd = st.sold ? asPrinted(toUsd(S, sFx)) : null;
  const repayUsd = st.repaid ? asPrinted(toUsd(R, rFx)) : null;

  // The cost basis is marked at the day of the purchase, never the day of the
  // sale. Converting it at the sale's rate would fold the currency's own move
  // into the trading gain and count it twice, since the loan already carries
  // that move below.
  //
  // On a partial sale it is the coin figure on the card converted at the rate
  // printed under it. Taken as a share of the dollar purchase instead, it
  // missed that product by a cent on about a quarter of partial euro sales:
  // 10,083.28 EURC "at 1.0857" over $10,947.41, where the two multiply to
  // $10,947.42.
  const costOfSoldEthUsd =
    soldFraction === null || buyUsd === null
      ? null
      : soldFraction === 1
        ? buyUsd
        : asPrinted(toUsd(costOfSoldEth, uFx));
  const grossGainUsd =
    sellUsd === null || costOfSoldEthUsd === null ? null : sellUsd - costOfSoldEthUsd;

  // The ETH price has to be converted too. Dividing a euro amount by a quantity
  // of ETH gives euros per ETH, and the interface labels that column dollars.
  const buyPriceUsd = div(buyUsd, t.buy_eth);
  const sellPriceUsd = div(sellUsd, t.sell_eth);

  // A forecast on a loan still running, so it is converted at the borrow rate:
  // no later rate exists yet, and inventing one would dress a guess up as a
  // measurement.
  const accruedInterestUsd = toUsd(interest, bFx);
  const suggestedRepayUsd =
    borrowUsd === null || accruedInterestUsd === null ? null : borrowUsd + accruedInterestUsd;

  // What the loan really cost in dollars, which for a euro loan is the interest
  // plus whatever the euro did to the principal in the meantime. It can be
  // negative: if the euro fell between borrowing and repaying, the loan was
  // cheaper in dollars than the interest alone. That is a real result, not a
  // bug, so it is shown split into its two parts rather than hidden.
  const interestPaidUsd = asPrinted(toUsd(interestPaid, rFx));
  const loanCostUsd =
    repayUsd === null || borrowUsd === null ? null : repayUsd - borrowUsd;
  // What the currency did to the principal, borrow_amount * (rFx - bFx), taken
  // as what is left of the loan cost once the interest is out, so the two
  // "of which" rows add up to the Loan cost printed over them.
  const principalFxUsd =
    st.repaid && loanCostUsd !== null && interestPaidUsd !== null ? loanCostUsd - interestPaidUsd : null;

  const netGainUsd =
    grossGainUsd === null || loanCostUsd === null ? null : grossGainUsd - loanCostUsd - fees;

  // The headline rate is annualized on the dollar result, so that a euro trade
  // and a dollar trade can be put side by side at all.
  const pct = annualizedPct(netGainUsd, borrowUsd, days);
  const pctNative = annualizedPct(netGain, B, days);

  // Omits the currency's unrealized move on the principal, because the loan has
  // not been repaid and that move has not happened yet.
  const projectedNetGainUsd =
    grossGainUsd === null || accruedInterestUsd === null || st.repaid
      ? null
      : // The interest to the cent, as the estimate built on it takes it.
        grossGainUsd - asPrinted(accruedInterestUsd) - fees;

  // Which stages this trade has actually reached, and so which ones need a rate
  // at all. An open trade is not missing a sale rate; it has not sold anything.
  const fxNeeded = pegged
    ? []
    : reached;
  const fxMissing = fxNeeded.filter((s) => num(t[`${s}_fx`]) === null);

  // Stages converted at a rate published before the day of the transaction,
  // while that day is recent enough for the real rate to still arrive. The
  // figure shown is the honest best available either way; this only says which
  // ones asking again could still improve.
  const fxProvisional = fxNeeded.filter(
    (s) => num(t[`${s}_fx`]) !== null && isProvisionalFx(t[`${s}_date`], t[`${s}_fx_date`], asOf),
  );

  const fx = {};
  for (const s of FX_STAGES) {
    fx[s] = {
      rate: rateOf(s),
      // For a dollar coin the rate was not looked up anywhere, so the date of
      // the transaction is the honest answer.
      date: pegged ? t[`${s}_date`] ?? null : t[`${s}_fx_date`] ?? null,
    };
  }

  return {
    status,
    stages: st,
    side: 'long',
    // The loan in its own coin, as printed: what By currency's native column
    // adds. A short's is the sale's worth of its asset in the coin.
    borrowNative: B,
    // whichever asset the trade bought. Every quantity here - `ethHeld`, `retainedEth`,
    // `costOfSoldEth` - is in units of it, whatever its name says (see
    // `ASSET_META`), and every price is per unit of it.
    asset: assetOf(t),
    days,
    elapsedDays,
    buyPrice,
    sellPrice,
    grossGain,
    costOfSoldEth,
    retainedEth,
    isPartialSale,
    accruedInterest: interest,
    interestPaid,
    suggestedRepay,
    netGain,
    pct,
    pctNative,
    projectedNetGain: openNet,
    feesUsd,
    feesMissing,
    gasless,
    // As printed, as `retainedEth` is: every message prints the quantity to
    // its asset's places, and worked from the raw one the worth under it was
    // another number - 3.33334999 ETH printed 3.3333, worth $11,666.55 on
    // /holding and $11,666.72 in the alert, its gain built from the second.
    ethHeld: st.bought && !st.sold ? qtyAsPrinted(t.buy_eth, assetOf(t)) : null,

    borrowUsd,
    buyUsd,
    sellUsd,
    repayUsd,
    costOfSoldEthUsd,
    grossGainUsd,
    buyPriceUsd,
    sellPriceUsd,
    accruedInterestUsd,
    suggestedRepayUsd,
    interestPaidUsd,
    principalFxUsd,
    loanCostUsd,
    netGainUsd,
    projectedNetGainUsd,

    isUsdPegged: pegged,
    fx,
    // Where the rates came from. One value for the row, because that is what
    // the row stores: repeating it inside each stage claimed a provenance per
    // transaction that a single `fx_source` column cannot support.
    fxSource: pegged ? 'peg' : t.fx_source ?? null,
    fxMissing,
    fxComplete: fxMissing.length === 0,
    fxProvisional,
  };
}

/**
 * `derive` for a short: the asset borrowed, sold for the coin, bought back and
 * repaid. The same keys mean the same things where they can - a result in the
 * coin and in dollars, the swaps' prices, the fees - so the totals, Stats and
 * the table read a short as they read a long; the keys only a long has
 * (`ethHeld`, `retainedEth`, `costOfSoldEth`, the loan's currency move) are
 * null, so nothing long-shaped is drawn from a short by mistake.
 *
 * Status follows its own order: OPEN until the sale, HOLDING while the asset
 * is sold and not bought back (the position is open), SOLD once bought back
 * and not repaid, CLOSED once repaid.
 *
 * The result is the coin the sale brought in less the coin the asset repaid
 * cost to buy back. Split as a long's is: Gross gain, the sale less buying
 * back what was sold (`coverCost`), then the interest - the extra asset the
 * repayment took, at the buy-back's price (`interestPaid`) - and the fees. The
 * interest is worked out as what is left of the repayment's cost once the
 * cover is out, so Gross gain less it is exactly the sale less what the
 * repayment cost: a buy-back of exactly the repayment costs what was spent on
 * it, to the cent, and the card's lines add up. Part of the loan left unsold
 * goes back in the repayment and costs nothing; anything bought back beyond
 * the repayment is change that was not needed, and is not charged.
 *
 * In dollars each swap converts at its own day's rate, so a short settled in
 * EURC carries what the euro did between the sale and the buy-back in its
 * gross gain. The loan itself is in the asset, so there is no currency effect
 * on its principal and its borrow and repay rates are never needed.
 */
function deriveShort(t, asOf = todayISO()) {
  const st = stages(t);
  const status = st.repaid ? STATUS.CLOSED : st.bought ? STATUS.SOLD : st.sold ? STATUS.HOLDING : STATUS.OPEN;

  const pegged = isUsdPegged(t.borrow_currency);
  const rateOf = (stage) => (pegged ? 1 : num(t[`${stage}_fx`]));
  const uFx = rateOf('buy');
  const sFx = rateOf('sell');

  // Quantities as their cards print them, to the asset's places; coin amounts
  // to the cent.
  const asset = assetOf(t);
  const q = (v) => (num(v) === null ? null : qtyAsPrinted(v, asset));
  const B = q(t.borrow_amount);
  const R = st.repaid ? q(t.repay_amount) : null;
  const S = st.sold ? asPrinted(t.sell_amount) : null;
  const U = st.bought ? asPrinted(t.buy_amount) : null;
  const soldQty = st.sold ? q(t.sell_eth) : null;
  const boughtQty = st.bought ? q(t.buy_eth) : null;

  const buyPrice = st.bought ? div(U, t.buy_eth) : null;
  const sellPrice = st.sold ? div(S, t.sell_eth) : null;

  // The same quantity, by the tolerance a long's full exit is judged with
  // (`isPartialSale`): within 0.01%, or the same as printed.
  const same = (a, b) => a !== null && b !== null && (Math.abs(a - b) <= Math.abs(b) * 0.0001 || q(a) === q(b));
  // The coin `qty` of the asset cost at the buy-back: what was spent when it is
  // the quantity bought back, as printed, else at the buy-back's price, to the
  // cent. Not by `same`'s 0.01%: what a buy-back takes over the quantity sold
  // is the interest, and a day's at 2% is 0.005% - 10.0005 bought back for 10
  // sold charged all 30,001.50 to Cost of ETH sold and read Interest cost 0.00
  // under "Interest 0.0005 ETH".
  const backCost = (qty) => (buyPrice === null || qty === null ? null : q(boughtQty) === q(qty) ? U : asPrinted(buyPrice * qty));

  const endDate = st.repaid ? t.repay_date : asOf;
  const days = daysBetween(t.borrow_date, endDate);
  const elapsedDays = daysBetween(t.borrow_date, asOf);

  // Interest runs in the asset: owed is the loan plus it, as printed.
  const interestQty = accruedInterest(B, t.borrow_apr, days);
  const suggestedRepay = interestQty === null ? null : B + interestQty;
  const owed = suggestedRepay === null || st.repaid ? null : q(suggestedRepay);

  // What part of the loan was never sold goes straight back in the repayment.
  const unsold = soldQty !== null && B !== null ? Math.max(q(B - soldQty), 0) : null;
  // What closing it today would have to buy: what is owed less what was never
  // sold and is still in hand. Valued as `owed`, 9.5 of 10 ETH sold at 3,450
  // and priced at 3,450 again read -$1,725 - the unsold 0.5 charged as if it
  // had to be bought - where buying back now comes out flat.
  const toBuyBack = owed === null || unsold === null ? null : Math.max(q(owed - unsold), 0);
  const coverCost = st.sold && st.bought ? backCost(soldQty) : null;
  const grossGain = S !== null && coverCost !== null ? S - coverCost : null;
  const repaidCost = st.repaid && st.bought && unsold !== null ? backCost(q(R - unsold)) : null;
  const interestPaid = repaidCost !== null && coverCost !== null ? repaidCost - coverCost : null;

  // Gas, as `derive` counts it: one fee per stage reached and the optional legs.
  const reached = reachedStages(st, true);
  const gasless = !tracksGas(t);
  const gasStages = gasless ? [] : reached;
  const gasRecorded = gasStages.flatMap((s) => gasKeys(s).map((k) => asPrinted(t[k]))).filter((v) => v !== null);
  const feesUsd = gasRecorded.length > 0 ? gasRecorded.reduce((a, b) => a + b, 0) : null;
  const feesMissing = gasStages.filter((s) => num(t[gasKey(s)]) === null);
  const fees = feesUsd ?? 0;
  // In the coin, each at its own stage's rate. The borrow and the repayment
  // have no rate of their own on a short (nothing in the coin moves), so their
  // fees take the nearest swap's: the sale's for the borrow, the buy-back's
  // for the repayment.
  const feeRate = (s) => (pegged ? 1 : s === 'borrow' ? sFx : s === 'repay' ? uFx : rateOf(s));
  let feesNative = 0;
  for (const s of gasStages) {
    for (const key of gasKeys(s)) {
      const fee = asPrinted(t[key]);
      if (fee === null || fee === 0) continue;
      const rate = feeRate(s);
      if (feesNative === null || rate === null || rate === 0) {
        feesNative = null;
        continue;
      }
      feesNative += pegged ? fee : fee / rate;
    }
  }

  const netGain =
    st.repaid && grossGain !== null && interestPaid !== null && feesNative !== null
      ? grossGain - interestPaid - feesNative
      : null;
  // Bought back and not repaid yet: what repaying today would cost, less the
  // cover, the very sum `interestPaid` is once it is repaid. From the raw
  // interest (0.000548 ETH where 0.0005 is owed and repaid) the estimate stood
  // up to 15 cents off the result it closed at the same day.
  const owedCost = st.bought && !st.repaid ? backCost(toBuyBack) : null;
  const interestSoFar = owedCost !== null && coverCost !== null ? owedCost - coverCost : null;
  const openNet =
    grossGain !== null && interestSoFar !== null && feesNative !== null ? grossGain - interestSoFar - feesNative : null;

  /* ------------------------------------------------------------ in dollars */

  const sellUsd = S === null ? null : asPrinted(toUsd(S, sFx));
  const buyUsd = U === null ? null : asPrinted(toUsd(U, uFx));
  const usdAtBuy = (v) => (v === null ? null : v === U ? buyUsd : asPrinted(toUsd(v, uFx)));
  const coverCostUsd = usdAtBuy(coverCost);
  const grossGainUsd = sellUsd === null || coverCostUsd === null ? null : sellUsd - coverCostUsd;
  const repaidCostUsd = usdAtBuy(repaidCost);
  const interestPaidUsd = repaidCostUsd === null || coverCostUsd === null ? null : repaidCostUsd - coverCostUsd;
  const netGainUsd = grossGainUsd === null || interestPaidUsd === null ? null : grossGainUsd - interestPaidUsd - fees;

  const buyPriceUsd = div(buyUsd, t.buy_eth);
  const sellPriceUsd = div(sellUsd, t.sell_eth);

  // The loan's size is the asset borrowed at the sale's price: the coin it
  // brought in when all of it was sold. Unknown until the sale, since nothing
  // else records what the asset was worth.
  const borrowNative = S === null ? null : same(soldQty, B) ? S : asPrinted(B * sellPrice);
  const borrowUsd = borrowNative === null ? null : borrowNative === S ? sellUsd : asPrinted(toUsd(borrowNative, sFx));

  const pct = annualizedPct(netGainUsd, borrowUsd, days);
  const pctNative = annualizedPct(netGain, borrowNative, days);

  const projectedNetGainUsd =
    grossGainUsd !== null && owedCost !== null && coverCostUsd !== null
      ? grossGainUsd - (usdAtBuy(owedCost) - coverCostUsd) - fees
      : null;

  // Only the swaps move the coin, so only they need a rate.
  const fxNeeded = pegged ? [] : reached.filter((s) => s === 'sell' || s === 'buy');
  const fxMissing = fxNeeded.filter((s) => num(t[`${s}_fx`]) === null);
  const fxProvisional = fxNeeded.filter(
    (s) => num(t[`${s}_fx`]) !== null && isProvisionalFx(t[`${s}_date`], t[`${s}_fx_date`], asOf),
  );
  const fx = {};
  for (const s of FX_STAGES) {
    fx[s] = { rate: rateOf(s), date: pegged ? t[`${s}_date`] ?? null : t[`${s}_fx_date`] ?? null };
  }

  return {
    status,
    stages: st,
    side: 'short',
    borrowNative,
    asset,
    days,
    elapsedDays,
    buyPrice,
    sellPrice,
    grossGain,
    // A long's only.
    costOfSoldEth: null,
    retainedEth: null,
    isPartialSale: false,
    ethHeld: null,
    accruedInterest: null,
    // The short's own: the loan and what it costs, in the asset.
    borrowQty: B,
    soldQty,
    boughtQty,
    unsoldQty: unsold,
    interestQty,
    interestSoFar,
    owed,
    toBuyBack,
    coverCost,
    repaidCost,
    interestPaid,
    suggestedRepay,
    netGain,
    pct,
    pctNative,
    projectedNetGain: openNet,
    feesUsd,
    feesMissing,
    gasless,

    borrowUsd,
    buyUsd,
    sellUsd,
    repayUsd: null,
    costOfSoldEthUsd: null,
    coverCostUsd,
    repaidCostUsd,
    grossGainUsd,
    buyPriceUsd,
    sellPriceUsd,
    accruedInterestUsd: null,
    suggestedRepayUsd: null,
    interestPaidUsd,
    principalFxUsd: null,
    loanCostUsd: interestPaidUsd,
    netGainUsd,
    projectedNetGainUsd,

    isUsdPegged: pegged,
    fx,
    fxSource: pegged ? 'peg' : t.fx_source ?? null,
    fxMissing,
    fxComplete: fxMissing.length === 0,
    fxProvisional,
  };
}

/**
 * A trade counts as realized only once it has been both sold and repaid, which
 * is the point at which a net gain exists. `summarize` used to call every
 * repaid trade closed while `summaryReport` required a net gain, so the two
 * disagreed about the same row.
 *
 * This gates on the trade, not on its dollar result. A trade whose exchange rate
 * has not been fetched yet is still closed and still finished; it is only its
 * worth in dollars that is unknown. Counting it as open would be a lie about the
 * trade rather than about the money.
 *
 * It used to read `d.netGain !== null`, which meant the same thing until gas
 * fees arrived: a euro trade's native net gain now also needs the rate of every
 * stage that carried a fee (see `derive`), and gating on it would have filed a
 * closed EURC trade as open while one of those rates was still missing. A gross gain exists
 * exactly when the old native gain did - sold, with a purchase to measure it
 * against - and repaid is what CLOSED already says.
 */
export function isRealized(d) {
  return d.status === STATUS.CLOSED && d.grossGain !== null;
}

/**
 * What an open position is up or down at a given price.
 *
 * Everything else in this file works from the trade alone, and this needs one
 * fact the trade does not carry: what the asset it bought costs today. That is why the
 * projected gain above begins only once the ETH is sold and the proceeds are a
 * fact. Handed a price, though, the same subtraction can be done a stage
 * earlier - what the ETH would fetch, less what was spent on it, less the
 * interest the loan has run up since - and taking the price as an argument
 * keeps this module as pure as the rest of it. It fetches nothing.
 *
 * Null whenever any part of that is unknown, which on a loan in a currency
 * that is not a dollar means until its exchange rate has been looked up. A
 * gain missing a term is not a smaller gain, it is a wrong one.
 */
export function unrealisedUsd(d, price) {
  if (!Number.isFinite(d.ethHeld) || !Number.isFinite(price)) return null;
  if (!Number.isFinite(d.buyUsd) || !Number.isFinite(d.accruedInterestUsd)) return null;
  // Less the gas already paid to borrow, buy and lend, which is as spent as the
  // purchase is.
  //
  // From the terms as the alert prints them - Worth now, the interest, the
  // fees - each to the cent, so its lines add up to the gain under them.
  // Subtracted raw, a quarter of messages missed by a cent: $13,033.06 less
  // 12,345.67, $63.56 and $1.01 is $622.82, printed +$622.83.
  return asPrinted(d.ethHeld * price) - d.buyUsd - asPrinted(d.accruedInterestUsd) - (d.feesUsd ?? 0);
}

/**
 * What an open position would come to if it were closed today: the one
 * estimate the header, the table's Net gain column and Telegram's /holding all
 * print, so the same trade never reads two ways. Null for anything else - a
 * closed trade has a real result, and a loan with nothing bought yet holds no
 * position to value, the way the table gives it a dash.
 *
 * A trade still holding its ETH (or cbBTC) is valued at `price`, its market's. One that has sold but not
 * repaid has its proceeds, so it takes the projection `derive` already makes -
 * plus, after a partial sale, the ETH still held at `price` less what that ETH
 * cost. Leaving that ETH out understated every such position by its whole
 * value. Only the estimate counts it: once the loan is repaid the result is
 * the gain on the ETH sold, because nothing records what the rest was worth on
 * that day.
 *
 * Every open position on a loan in another currency is marked at today's
 * exchange rate, `fxNow[currency]`, the way its ETH is marked at today's price:
 * closing it today means selling at this price and repaying the coin at this
 * rate. Unlike everywhere else in this module, which never marks an open
 * position to a rate nobody transacted at, because this figure is a rough
 * "where would I stand" and says so. Today's rate is the ECB's daily one, not a
 * live quote. Without it the trade's stored rates stand in.
 *
 * Held and sold alike. A sold trade once kept its stored rates while a held one
 * took today's, and selling 0.01 ETH of a euro position moved its estimate by
 * the whole currency move on the principal - $3,612 on 30,000 EURC bought at
 * 1.05 with the euro at 1.17 - for a sale worth $34.50.
 */
export function estimatedGainUsd(t, d, price, fxNow = {}) {
  if (!hasEstimate(d)) return null;
  const today = estimateRate(t, d, fxNow);
  if (d.side === 'short') return shortMarkedUsd(t, d, price, today);
  if (Number.isFinite(d.ethHeld)) return markedUsd(t, d, price, today);

  if (today !== null) {
    const base = soldMarkedUsd(d, today);
    if (base === null || !holdsAfterSale(d)) return base;
    if (!Number.isFinite(price)) return null;
    // The ETH kept and its cost to the cent too, like every term here.
    // The purchase as its card prints it (`U` in derive), as every other term
    // here is: from the stored 10,000.005 the cost left was 7,500.00 where the
    // card's 10,000.01 less 2,500.00 is 7,500.01, and the estimate missed its
    // card by a cent.
    return base + asPrinted(d.retainedEth * price) - asPrinted((asPrinted(t.buy_amount) - d.costOfSoldEth) * today);
  }

  // No rate for today: the projection at the trade's stored rates, and the ETH
  // kept at the cost those same rates put on it.
  const stored = d.projectedNetGainUsd;
  if (stored === null || !holdsAfterSale(d)) return stored;
  if (!Number.isFinite(price)) return null;
  return stored + asPrinted(d.retainedEth * price) - (d.buyUsd - d.costOfSoldEthUsd);
}

/**
 * `estimatedGainUsd` as a percentage of what the ETH cost: the return on the
 * "Spent" line of the alert window, not on the whole loan, which can be more
 * than went into ETH. The cost is taken at the rate the gain was marked at -
 * today's for a coin that is not a dollar when it is known, otherwise the
 * purchase's own - so the rate cancels and the figure is the return in the
 * coin that was spent: -618.29 EURC on 30,000 EURC is -2.06%, whatever the
 * euro did. It is not the dollar gain over the purchase's dollar cost, which
 * would divide a figure at today's rate by one at the purchase's. Null
 * whenever the gain or that cost is unknown.
 */
export function estimatedGainPct(t, d, price, fxNow = {}) {
  const gain = estimatedGainUsd(t, d, price, fxNow);
  if (gain === null) return null;
  const cost = gainBaseUsd(t, d, fxNow);
  return cost !== null ? (gain / cost) * 100 : null;
}

/**
 * What `estimatedGainPct` is a percentage of, in dollars: the purchase (a
 * short's sale, as the alert's Received line) at the rate the gain is marked
 * at. Its own function so a goal set as a percentage (`goalForGainPct`) is a
 * share of the same figure the message's Gain (%) divides by. Null when it is
 * not known or not above zero.
 */
export function gainBaseUsd(t, d, fxNow = {}) {
  const rate = estimateRate(t, d, fxNow);
  const cost =
    d.side === 'short'
      ? rate !== null
        ? toUsd(asPrinted(t.sell_amount), rate)
        : d.sellUsd
      : rate !== null
        ? toUsd(asPrinted(t.buy_amount), rate)
        : d.buyUsd;
  return num(cost) !== null && cost > 0 ? cost : null;
}

/**
 * The percentage beside the Net gain column's dollars: a closed trade's result
 * over what the asset it sold had cost (a short's, over what its sale brought
 * in), an open one's `estimatedGainPct`, as the alert prints it. Both are the
 * gain over the trade, not a yearly rate. Closed, the cost is that of what was
 * sold, not of the whole purchase: after a partial sale the result counts
 * nothing of the ETH kept, so neither can what it is measured against. Null
 * whenever the gain or that cost is unknown.
 */
export function netGainPct(t, d, price, fxNow = {}) {
  if (num(d.netGainUsd) === null) return estimatedGainPct(t, d, price, fxNow);
  const cost = num(d.side === 'short' ? d.sellUsd : d.costOfSoldEthUsd);
  return cost !== null && cost > 0 ? (d.netGainUsd / cost) * 100 : null;
}

/**
 * The ways an alert's goal can be typed: a price of the trade's market, or a
 * gain on the trade, as a percentage (`estimatedGainPct`) or in dollars
 * (`estimatedGainUsd`). Every one is stored and watched as a price: a gain is
 * turned into the price at which it is reached (`goalForGainUsd`), on today's
 * interest and rate, so the interest run up after the goal is set lowers the
 * gain the message reads when it fires by that much.
 */
// In the order the alert window offers them: dollars before the percentage.
export const GOAL_KINDS = ['price', 'gain_usd', 'gain_pct'];

/**
 * The price, to the cent, at which an open position's estimate
 * (`estimatedGainUsd`, as printed) reaches `target` dollars, coming from where
 * it stands at `ref`: the first price on the way at which the gain is at least
 * the target when it is short of it now, at most the target when it is past it
 * (a stop, or a goal set below today's gain), so that the alert, which fires
 * once the price is at or past the goal, never fires a cent before the gain is
 * there. A long's gain rises with the price, a short's as it falls. Null when
 * the trade has no estimate, holds nothing whose price moves it, or no price
 * above zero gets there.
 *
 * The estimate is a straight line in the price, so one step from `ref` lands
 * within a cent or two; the rest is a search over whole cents, because every
 * term of the estimate is rounded to the cent as the message prints it and a
 * price worked out on the raw line could print a gain a cent short.
 */
export function goalForGainUsd(t, d, target, ref, fxNow = {}) {
  if (!Number.isFinite(target) || !Number.isFinite(ref) || ref <= 0) return null;
  const slope = d.side === 'short' ? -d.toBuyBack : d.ethHeld;
  if (!Number.isFinite(slope) || slope === 0) return null;
  const g0 = estimatedGainUsd(t, d, ref, fxNow);
  if (g0 === null) return null;
  const want = cents(target);
  // Searched as q = s * (price in cents), along which the gain only grows.
  const s = slope > 0 ? 1 : -1;
  const gainAt = (q) => {
    const g = estimatedGainUsd(t, d, (s * q) / 100, fxNow);
    return g === null ? null : cents(g);
  };
  // Past the target now: it is reached on the way down, at the last q whose
  // gain is still no more than it, one before the first that is more.
  const past = cents(g0) > want;
  const beyond = past
    ? (q) => {
        const g = gainAt(q);
        return g !== null && g > want;
      }
    : (q) => {
        const g = gainAt(q);
        return g !== null && g >= want;
      };
  const top = Math.round(FIGURE_MAX * 100);
  // A goal not reached is searched for from `ref` on the side the gain rises,
  // never behind it: with the gain already printing as the target, the first
  // cent that prints it lay below `ref` on a small holding (one cent of gain
  // spans several of price), and was saved as a fall - a +$496.63 goal on 0.1
  // cbBTC fired reading +$396.63. For a short that side is strictly below
  // `ref`, since `directionFor` reads a goal equal to it as a rise.
  const r = Math.abs(ref * 100 - Math.round(ref * 100)) < 1e-6 ? Math.round(ref * 100) : ref * 100;
  const qRef = s > 0 ? Math.ceil(r) : Math.floor(-r) + 1;
  const qLo = past ? (s > 0 ? 1 : -top) : Math.max(s > 0 ? 1 : -top, qRef);
  const qHi = s > 0 ? top : -1;
  if (qLo > qHi) return null;
  const guess = (ref + (target - g0) / slope) * 100;
  if (!Number.isFinite(guess)) return null;
  const q = firstTrue(beyond, Math.min(qHi, Math.max(qLo, s * Math.round(guess))), qLo, qHi);
  if (q === null) return null;
  if (!past) return (s * q) / 100;
  return q === qLo ? null : (s * (q - 1)) / 100;
}

/**
 * The least whole number in [lo, hi] for which `test` holds, `test` being
 * false and then true along it; null when it never holds. Starts at `from`
 * and widens by doubling steps to a bracket, then halves it.
 */
function firstTrue(test, from, lo, hi) {
  let yes;
  let no;
  if (test(from)) {
    yes = from;
    for (let step = 1; ; step *= 2) {
      if (yes === lo) return lo;
      const q = Math.max(lo, yes - step);
      if (!test(q)) {
        no = q;
        break;
      }
      yes = q;
    }
  } else {
    no = from;
    for (let step = 1; ; step *= 2) {
      if (no === hi) return null;
      const q = Math.min(hi, no + step);
      if (test(q)) {
        yes = q;
        break;
      }
      no = q;
    }
  }
  while (yes - no > 1) {
    const mid = Math.floor((yes + no) / 2);
    if (test(mid)) yes = mid;
    else no = mid;
  }
  return yes;
}

/**
 * What is wrong with a gain typed as a goal, or null: shared by the form and
 * the server, as `goalInRange` is. A loss is a goal too (a stop), and so is
 * nought, break-even. A long cannot lose 100%, which is a price of nothing;
 * a short can, and more, once the price passes double its sale's, so `side`
 * is asked: a -100% stop on a short was refused in those words, though the
 * same stop in dollars was taken.
 */
export function gainTargetError(kind, n, side = null) {
  if (!Number.isFinite(n)) return 'Type a number.';
  if (Math.abs(n) > FIGURE_MAX) return 'That looks like a slipped digit.';
  if (kind === 'gain_pct' && side !== 'short' && n <= -100) {
    return 'A loss of 100% or more is a price of nothing. Type a smaller loss.';
  }
  return null;
}

/**
 * How a gain goal reads in a sentence: "+10%", "-$250.00". Signed from the
 * figure as printed, so break-even reads "$0.00", never "+$0.00", as the
 * message's own Gain line does (`signedUsd`).
 */
export function gainTargetText(kind, n) {
  const abs = asDecimal(Math.abs(n)).toLocaleString('en-US', {
    minimumFractionDigits: kind === 'gain_usd' ? 2 : 0,
    maximumFractionDigits: 2,
  });
  const sign = /[1-9]/.test(abs) ? (n < 0 ? '-' : '+') : '';
  return kind === 'gain_usd' ? `${sign}$${abs}` : `${sign}${abs}%`;
}

/** `goalForGainUsd` for a gain typed as a percentage of `gainBaseUsd`. */
export function goalForGainPct(t, d, pct, ref, fxNow = {}) {
  const base = gainBaseUsd(t, d, fxNow);
  if (base === null || !Number.isFinite(pct)) return null;
  return goalForGainUsd(t, d, (base * pct) / 100, ref, fxNow);
}

/**
 * A short closed today. While open (sold, not bought back): what the sale
 * brought in, at today's rate when known, less buying back what is owed - the
 * loan and its interest so far, less any of it never sold (`toBuyBack`) - at
 * `price`, less the fees, each term to the
 * cent as the alert prints them. Once bought back and not repaid: the coin
 * result less the interest so far, at today's rate, as `soldMarkedUsd` does for
 * a long; without today's rate, the projection at the trade's own.
 */
function shortMarkedUsd(t, d, price, rate) {
  if (d.status === STATUS.HOLDING) {
    if (!Number.isFinite(price) || !Number.isFinite(d.toBuyBack)) return null;
    const proceeds = shortProceedsUsd(t, d, rate);
    if (proceeds === null) return null;
    return proceeds - asPrinted(d.toBuyBack * price) - (d.feesUsd ?? 0);
  }
  if (rate === null) return d.projectedNetGainUsd;
  if (!Number.isFinite(d.grossGain) || !Number.isFinite(d.interestSoFar)) return null;
  return asPrinted(d.grossGain * rate) - asPrinted(d.interestSoFar * rate) - (d.feesUsd ?? 0);
}

/** An open short's sale in dollars: at today's `rate` when known, else at the sale's own. */
export function shortProceedsUsd(t, d, rate) {
  if (rate !== null) return asPrinted(asPrinted(t.sell_amount) * rate);
  return d.sellUsd;
}

/**
 * What an open short - sold, not bought back - has to buy back in its asset:
 * what it owes less any part of the loan never sold. Otherwise 0.
 */
export function shortNow(d) {
  return d.side === 'short' && d.status === STATUS.HOLDING && Number.isFinite(d.toBuyBack) ? d.toBuyBack : 0;
}

/**
 * The rate `estimatedGainUsd` marks a trade at: 1 for a dollar coin, today's
 * for any other when it is known, null when the stored rates stand in. Exported
 * so a message can say which rate a figure was converted at.
 */
export function estimateRate(t, d, fxNow = {}) {
  if (d.isUsdPegged) return 1;
  const rate = fxNow?.[t.borrow_currency];
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

/** Whether `estimatedGainUsd` has a position to value at all. */
export function hasEstimate(d) {
  // Nor a repaid one without a full sale: it is CLOSED to `derive`, and was
  // valued on the hero as an open position at today's price.
  if (isRealized(d) || d.stages.repaid) return false;
  // A short has a position from its sale on: nothing is at stake before it.
  if (d.side === 'short') return d.stages.sold;
  return Number.isFinite(d.ethHeld) || (d.stages.sold && !d.stages.repaid);
}

/** Whether the estimate moves with the asset's price, so is unknown without one. */
export function estimateNeedsPrice(d) {
  if (d.side === 'short') return hasEstimate(d) && d.status === STATUS.HOLDING;
  return hasEstimate(d) && (Number.isFinite(d.ethHeld) || holdsAfterSale(d));
}

/** Sold, not repaid, and some of the ETH bought is still held - "Still held" on the card. */
function holdsAfterSale(d) {
  return d.side !== 'short' && d.stages.sold && !d.stages.repaid && d.isPartialSale && d.retainedEth > 0;
}

/**
 * The ETH - or cbBTC, in its units - a trade holds now: all it bought while unsold, what it kept after a
 * partial sale until repaid, and otherwise none. Telegram's /holding and the
 * /watch gate ask this rather than the alerts' HOLDING SQL, which counts any
 * sale as holding nothing: a trade that sold 1 of 4 ETH, its card reading
 * "Still held", was "Nothing is being held right now" to the bot.
 */
export function ethHeldNow(d) {
  // A short holds none: what it has open is owed (`shortNow`).
  if (d.side === 'short') return 0;
  if (Number.isFinite(d.ethHeld)) return d.ethHeld;
  return holdsAfterSale(d) ? d.retainedEth : 0;
}

/**
 * Every open position's estimate and their sum, for the header's Open
 * positions tile.
 *
 * `total` is over the known figures only and null when there are none: a
 * position with no figure is counted in `missing`, never added as a zero.
 * With no price for a position's market the total is null outright whenever
 * that position depends on it, since a sum of the others alone would be
 * printed as the whole.
 *
 * `prices` is a `{ ETH, BTC }` map of numbers: each position is valued at its
 * own asset's market (`priceFor`), so a cbBTC trade is never marked at ETH's
 * price. A missing market leaves only the positions in it unpriced.
 */
export function openGainsUsd(trades, prices = {}, fxNow = {}, asOf = todayISO()) {
  const rows = [];
  let total = 0;
  let known = 0;
  let missing = 0;
  let unpriced = 0;
  for (const t of trades) {
    const d = t.derived ?? derive(t, asOf);
    if (!hasEstimate(d)) continue;
    const price = priceFor(t, prices);
    if (price === null && estimateNeedsPrice(d)) unpriced += 1;
    const gain = estimatedGainUsd(t, d, price, fxNow);
    rows.push({ id: t.id, gain });
    if (gain === null) missing += 1;
    else {
      // In cents as printed, so the total is the sum of the lines under it.
      total += cents(gain);
      known += 1;
    }
  }
  // In trade order, so the line under the total reads the way the ids count.
  rows.sort((a, b) => a.id - b.id);
  return { rows, total: known > 0 && unpriced === 0 ? total / 100 : null, missing };
}

/**
 * A held position closed today: the ETH at `price`, less what it cost and the
 * interest run up, both in the borrowed coin at today's `rate`, less the gas
 * already paid. On a dollar coin the rate is 1 and this is `unrealisedUsd`.
 */
function markedUsd(t, d, price, r) {
  if (r === null) return unrealisedUsd(d, price);
  if (!Number.isFinite(price) || !Number.isFinite(d.accruedInterest)) return null;
  // As printed, as `unrealisedUsd` is. The alert gives the purchase at its own
  // rate and then the move since, so the cost here is that pair when the
  // purchase rate is known, and the coin cost at today's rate when not.
  const moved =
    Number.isFinite(t.buy_fx) && Number.isFinite(d.buyUsd) ? asPrinted(-asPrinted(t.buy_amount) * (r - t.buy_fx)) : null;
  // The purchase as printed, as `derive` takes it: 10,000.275 EURC printed
  // 10,000.28 but was costed as 11,000.30 at 1.1, where the card's figure is
  // 11,000.31.
  const cost = moved !== null ? d.buyUsd - moved : asPrinted(asPrinted(t.buy_amount) * r);
  return asPrinted(d.ethHeld * price) - cost - asPrinted(d.accruedInterest * r) - (d.feesUsd ?? 0);
}

/** A sale not yet repaid, its coin result converted at `rate`. */
function soldMarkedUsd(d, rate) {
  if (rate === null) return null;
  if (!Number.isFinite(d.grossGain) || !Number.isFinite(d.accruedInterest)) return null;
  return asPrinted(d.grossGain * rate) - asPrinted(d.accruedInterest * rate) - (d.feesUsd ?? 0);
}

/**
 * Realized and convertible: the trade has a dollar result that can be added to
 * other dollar results. Every money total is gated on this, every count on
 * `isRealized`, which is what lets a trade with no rate be honestly reported as
 * closed without its unknown value leaking into a total as a zero.
 */
export function hasUsdResult(d) {
  return isRealized(d) && d.netGainUsd !== null;
}

/** A short whose asset is not sold yet: borrowed, with no dollar size until the sale. */
export const unsizedShort = (d) => d.side === 'short' && !d.stages.sold;

/** Aggregate figures for the header tiles. */
export function summarize(trades, asOf = todayISO()) {
  // Both money totals in whole cents, as printed (see `cents`).
  let netGain = 0;
  let closed = 0;
  let valued = 0;
  let open = 0;
  let weightedPct = 0;
  let weight = 0;
  let deployed = 0;
  let deployedValued = 0;
  let deployedMissingFx = 0;
  let deployedUnsized = 0;
  let missingFx = 0;
  let provisionalFx = 0;
  const missingFxIds = [];

  for (const t of trades) {
    const d = t.derived ?? derive(t, asOf);
    if (!d.fxComplete) {
      missingFx += 1;
      missingFxIds.push(t.id);
    }
    if (d.fxProvisional?.length) provisionalFx += 1;
    if (isRealized(d)) {
      closed += 1;
      if (hasUsdResult(d)) {
        valued += 1;
        netGain += cents(d.netGainUsd);
        if (d.pct !== null) {
          // Weighted on the dollar size of the loan, not the native one. Thirty
          // thousand euros and thirty thousand dollars are not the same amount
          // of capital and must not carry the same weight.
          //
          // And on time as well as capital: weighting on size alone let a one
          // day flip that made $50 count as heavily as a ninety day trade that
          // made $900, which dragged the headline rate from 38% to 110%.
          const w = d.borrowUsd * Math.max(d.days ?? 1, 1);
          weightedPct += d.pct * w;
          weight += w;
        }
      }
    } else if (!d.stages.repaid) {
      // Open means not yet repaid, as the tooltips and `statsYear` have it. A
      // row repaid with no full sale - refused by the API now, but older rows
      // carry it - is CLOSED to `derive` without a result, and counted here it
      // read as an open position in a past year, under a column headed "not
      // yet repaid".
      open += 1;
      // An open loan with no rate yet is real capital of an unknown dollar
      // size. It cannot be added, but the count beside the total includes it,
      // so the two disagree unless the total says it is incomplete.
      // A short not sold yet has no size in dollars at all - nothing has
      // priced its asset - which is not a missing rate, so it is said apart.
      if (d.borrowUsd !== null) {
        deployed += cents(d.borrowUsd);
        deployedValued += 1;
      } else if (unsizedShort(d)) deployedUnsized += 1;
      else deployedMissingFx += 1;
    }
  }

  return {
    // Null, not zero, when nothing has a dollar result yet. A closed trade
    // whose rate has not been fetched made a real gain that simply is not
    // known in dollars, and printing that as $0.00 states a figure nobody
    // measured.
    netGain: valued > 0 ? netGain / 100 : null,
    closedCount: closed,
    valuedCount: valued,
    openCount: open,
    avgPct: weight > 0 ? weightedPct / weight : null,
    // Null when no open loan has a rate, for the same reason as `netGain`:
    // capital of an unknown dollar size printed as "1 ($0.00)", a figure
    // nobody measured, with the chip beside it contradicting it.
    deployed: deployedValued > 0 ? deployed / 100 : null,
    deployedMissingFx,
    deployedUnsized,
    missingFx,
    missingFxIds,
    // Rows carrying a stand-in rate. Not missing, but still replaceable, which
    // is why the interface offers to ask again even when nothing is missing.
    provisionalFx,
  };
}

/* ------------------------------------------------------------------ report */

const MONTH_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

/** '2026-01-13' becomes { key: '2026-01', label: 'Jan 2026' }. */
export function monthOf(iso) {
  if (typeof iso !== 'string' || iso.length < 7) return null;
  const [y, m] = iso.split('-');
  const idx = Number(m) - 1;
  if (!MONTH_NAMES[idx]) return null;
  return { key: `${y}-${m}`, label: `${MONTH_NAMES[idx]} ${y}` };
}

/**
 * The year a trade is reported under on the Stats view.
 *
 * The year it was repaid, because that is when the loan was closed and the
 * result became a fact - the same rule "By month closed" has always used, so a
 * trade opened in December and repaid in January lands in the same year as its
 * month row does. Repaid, not realized: a loan settled without the ETH being
 * sold still has a closure date, and filing it anywhere else would split one
 * trade's figures between two years.
 *
 * A trade not repaid yet has no closure date, so it counts in the year it is
 * still running in, which is always the current one. That keeps capital still
 * out visible on this year's tab rather than on the year it happened to start.
 *
 * Asks `derive` rather than testing `repay_date`, because a date without an
 * amount is not a repayment and the two tests have drifted before.
 */
export function statsYear(t, asOf = todayISO()) {
  const d = t.derived ?? derive(t, asOf);
  const iso = d.stages.repaid ? t.repay_date : asOf;
  return typeof iso === 'string' && iso.length >= 4 ? iso.slice(0, 4) : null;
}

/** Every year some trade is reported under, newest first. */
export function statsYears(trades, asOf = todayISO()) {
  const years = new Set();
  for (const t of trades) {
    const y = statsYear(t, asOf);
    if (y) years.add(y);
  }
  return [...years].sort((a, b) => (a < b ? 1 : -1));
}

/*
 * --- The Trades tab's years.
 *
 * Not `statsYear`'s: Stats files a trade under the one year it was repaid in
 * (an open one under the current year), and its tabs add up to All. The Trades
 * tab shows a trade in every year it was active in - a loan from 12 Dec 2025
 * repaid on 13 Jan 2026 is in both - and its tiles read each year as it stood
 * at that year's end (`tradeAt`), so the gain still lands once, in the year it
 * was repaid, and the Dec->Jan trade is an open position on 2025's.
 */

/** A year's last day, or `asOf` while the year is still running. */
export const yearEnd = (year, asOf = todayISO()) => {
  const end = `${year}-12-31`;
  return end < asOf ? end : asOf;
};

/** A year's first day. */
export const yearStart = (year) => `${year}-01-01`;

/** The date a trade was repaid, or null while it is not (`stages` decides, never the date alone). */
const repaidOn = (t) => (stages(t).repaid ? t.repay_date : null);

/**
 * Whether a trade was active at some point of `year`: borrowed by its last
 * day, and not repaid before its first. The calendar's last day, not `asOf`:
 * the server accepts its own tomorrow from a reader ahead of it, and a loan
 * dated tomorrow was in no year at all, missing from this year's table.
 */
export function activeInYear(t, year, asOf = todayISO()) {
  if (typeof t?.borrow_date !== 'string' || t.borrow_date > `${year}-12-31`) return false;
  const repaid = repaidOn(t);
  return repaid === null || repaid >= yearStart(year);
}

/**
 * Every year some trade was active in, and the current year whatever the
 * ledger holds, newest first: from each loan's year through its repayment's,
 * or through this year while it is open, so a year a long position ran through
 * with nothing else in it still has a tab.
 */
export function tradeYears(trades, asOf = todayISO()) {
  const current = Number(asOf.slice(0, 4));
  const years = new Set([current]);
  for (const t of trades) {
    const from = Number(String(t?.borrow_date ?? '').slice(0, 4));
    if (!Number.isInteger(from) || from < 1970 || from > current) continue;
    const repaid = repaidOn(t);
    const to = repaid ? Math.min(Number(repaid.slice(0, 4)), current) : current;
    for (let y = from; y <= Math.max(from, to); y += 1) years.add(y);
  }
  return [...years].sort((a, b) => b - a).map(String);
}

// Each stage's own fields, blanked together by `tradeAt`: its date, figures,
// fees and rate.
const STAGE_FIELDS = {
  buy: ['buy_date', 'buy_amount', 'buy_eth', 'buy_gas_usd', 'buy_lend_gas_usd', 'buy_fx', 'buy_fx_date'],
  sell: ['sell_date', 'sell_amount', 'sell_eth', 'sell_gas_usd', 'sell_unstake_gas_usd', 'sell_fx', 'sell_fx_date'],
  repay: ['repay_date', 'repay_amount', 'repay_gas_usd', 'repay_fx', 'repay_fx_date'],
};

/**
 * The trade as it stood at the end of `endISO`: a copy with every stage dated
 * after that day blanked, so `derive(copy, endISO)` gives its status, days and
 * interest then. A stage after a blanked one goes too - a sale cannot stand
 * without its purchase. For the tiles only: never saved, never drawn as a row.
 */
export function tradeAt(t, endISO) {
  const copy = { ...t };
  delete copy.derived;
  let cut = false;
  // In the order they happen: a short's buy-back cannot stand without its sale.
  for (const stage of stageOrder(t).slice(1)) {
    const fields = STAGE_FIELDS[stage];
    const date = t[`${stage}_date`];
    if (cut || (typeof date === 'string' && date > endISO)) {
      cut = true;
      for (const f of fields) copy[f] = null;
    }
  }
  return copy;
}

/**
 * Everything the Trades tab draws for one year, in one place: `rows`, the
 * trades active in it, as they are (the table); `snapshot`, the same trades as
 * they stood at `end` (the tiles); and `end`, the day the tiles are read on -
 * 31 Dec for a past year, today for the current one. `'all'` is every trade,
 * live, as the tab was before it had years.
 */
export function yearView(trades, year, asOf = todayISO()) {
  if (year === 'all') return { rows: trades, snapshot: trades, end: asOf, past: false };
  const end = yearEnd(year, asOf);
  const rows = trades.filter((t) => activeInYear(t, year, asOf));
  // The year still running is read as it is, not cut at today: a repayment
  // dated tomorrow (a reader behind the one who saved it) was blanked, and the
  // tiles counted as open, with no gain, a trade its own row called CLOSED.
  const past = end < asOf;
  return { rows, snapshot: past ? rows.map((t) => tradeAt(t, end)) : rows, end, past };
}

/** Weighted mean, ignoring entries with no value or no weight. */
function weightedMean(pairs) {
  let total = 0;
  let weight = 0;
  for (const [value, w] of pairs) {
    if (num(value) === null || num(w) === null || w <= 0) continue;
    total += value * w;
    weight += w;
  }
  return weight > 0 ? total / weight : null;
}

/**
 * The trades on a tab, bucketed by `keyOf` - the coin, or the app it was run
 * on - with the same counts and money in every bucket, so By currency and By
 * App are worked out by one loop and cannot come to disagree about what a
 * row counts. Dollars are summed in whole cents, as printed, so the rows of
 * either table add up to Total borrowed and Realized net gain.
 */
function groupBuckets(rows, keyOf) {
  const map = new Map();
  for (const { t, d } of rows) {
    const key = keyOf(t);
    if (!map.has(key)) {
      map.set(key, {
        key,
        closed: 0,
        open: 0,
        borrowed: 0,
        borrowedValued: 0,
        borrowedNative: 0,
        netGain: 0,
        netGainNative: 0,
        nativeCount: 0,
        valued: 0,
        missingFx: 0,
        unsized: 0,
        pctPairs: [],
      });
    }
    const bucket = map.get(key);
    if (!d.fxComplete) bucket.missingFx += 1;
    // A short not sold yet is open with no dollar size, so Borrowed leaves it
    // out; counted, so the row can say so, as Total borrowed does. Unsaid, By
    // platform read "Open 2, Borrowed $30,000.00" over a long and an unsold
    // short, under a tile saying a short was left out.
    if (unsizedShort(d)) bucket.unsized += 1;
    // Borrowed is what was borrowed, realized or not. Counting only closed
    // trades showed a dash against a currency with $50,000 still outstanding,
    // which contradicted the Open positions tile on the same page.
    // Both lines of the Borrowed cell have to cover the same trades. The
    // dollar total can only include a trade whose rate is known, so the native
    // total beneath it must be gated the same way: summing every trade there
    // while the dollars omitted some read as a rate of 0.74 on a column of
    // euros converted at 1.06 to 1.13, and the two lines are shown precisely so
    // one can be checked against the other. The `no rate` chip on the row is
    // what says some trades are missing from both.
    // Dollars in whole cents, as printed (see `cents`), so the rows add up to
    // Total borrowed and Realized net gain.
    if (d.borrowUsd !== null) {
      bucket.borrowed += cents(d.borrowUsd);
      // In cents as printed too: summed raw, two loans of 10,000.005 EURC that
      // each print 10,000.01 totalled 20,000.01 under a dollar line of the
      // two printed figures added up. The loan in the coin (`borrowNative`),
      // never `borrow_amount`, which on a short is a quantity of its asset.
      bucket.borrowedNative += cents(d.borrowNative);
      bucket.borrowedValued += 1;
    }
    if (isRealized(d)) {
      bucket.closed += 1;
      // A euro trade has no native result while a stage carrying a fee has no
      // rate yet (see `derive`). Added unguarded, its null counted as 0 and the
      // total quietly understated the bucket that held it.
      if (d.netGain !== null) {
        bucket.netGainNative += d.netGain;
        bucket.nativeCount += 1;
      }
      if (hasUsdResult(d)) {
        bucket.valued += 1;
        bucket.netGain += cents(d.netGainUsd);
        bucket.pctPairs.push([d.pct, d.borrowUsd * Math.max(d.days ?? 1, 1)]);
      }
    } else if (!d.stages.repaid) {
      // Not repaid, as in `summarize`: a repaid trade with no full sale is
      // not an open one.
      bucket.open += 1;
    }
  }
  return [...map.values()].map((b) => ({
    key: b.key,
    closed: b.closed,
    open: b.open,
    borrowed: b.borrowedValued > 0 ? b.borrowed / 100 : null,
    borrowedNative: b.borrowedNative / 100,
    netGain: b.valued > 0 ? b.netGain / 100 : null,
    netGainNative: b.closed > 0 && b.nativeCount === b.closed ? b.netGainNative : null,
    missingFx: b.missingFx,
    unsized: b.unsized,
    avgPct: weightedMean(b.pctPairs),
  }));
}

/**
 * The Total line under Stats' By Platform, By wallet, By asset and By currency,
 * from the same report their rows come from. Every trade is in exactly one row
 * of each table (a platform or none recorded, a wallet or none, an asset or
 * nothing bought yet), and the
 * rows' dollars are summed in cents as printed, so Closed, Open, Borrowed and
 * Net gain are the columns added up. Avg annualized is not a sum: it is the
 * same blended rate over every row, weighted as each row's is (dollars times
 * days), which is the tab's own headline rate. Borrowed is null, not $0.00,
 * when no loan in the tab has a rate.
 */
/**
 * By Platform's shares, one per column that carries one: the field each row
 * gets, and the part of the column it is taken from (`amount` turns a dollar
 * figure into its cents as printed, null staying null).
 */
const PLATFORM_SHARES = [
  ['closedShare', (b) => (b.closed > 0 ? b.closed : null)],
  ['borrowedShare', (b, amount) => amount(b.borrowed)],
  ['interestShare', (b, amount) => amount(b.interestPaid)],
  ['feesShare', (b, amount) => amount(b.feesPaid)],
];

export function breakdownTotal(report) {
  return {
    closed: report.closedCount,
    open: report.openCount,
    borrowed:
      report.tradeCount > report.totalBorrowedMissingFx + (report.totalBorrowedUnsized ?? 0) ? report.totalBorrowed : null,
    netGain: report.netGain,
    avgPct: report.avgPct,
    missingFx: report.missingFx,
    // The shorts not sold yet that Borrowed leaves out, as `unsized` on a row.
    unsized: report.totalBorrowedUnsized ?? 0,
    // By Platform's cost columns. Interest and fees are the rows added up (both
    // summed in cents); Avg hold is the tab's own average, not a sum.
    interestPaid: report.interestPaid,
    // The whole each column's shares add up to, once there is one to share.
    ...Object.fromEntries(
      PLATFORM_SHARES.map(([share]) => [share, (report.byPlatform ?? []).some((b) => b[share] !== null) ? 100 : null]),
    ),
    feesPaid: report.feesPaid,
    feesUnrecorded: report.feesUnrecorded,
    avgHoldDays: report.avgHoldDays,
  };
}

/**
 * What the loans cost and how long they ran, over `rows` ({ t, d } pairs): the
 * Performance card's Interest paid, Total fees paid and Average hold for the
 * whole tab, and By Platform's columns of the same name for each app's trades.
 * One function for both, so a row and the tile above it cannot come to count
 * different trades. Dollars are summed in whole cents, as printed, so the
 * platforms' interest and fees add up to the tab's.
 */
function costFigures(rows) {
  const valued = rows.filter(({ d }) => hasUsdResult(d));
  const interestPaid = valued.reduce((sum, { d }) => sum + cents(d.interestPaidUsd ?? 0), 0) / 100;
  // Every fee paid by the trades on this tab, open ones included, the way Total
  // borrowed counts them. Gas is spent the moment the transaction lands - an
  // open trade has already paid to borrow and to buy - and it is typed in
  // dollars, so a closed euro trade still waiting on a rate has a known fee all
  // the same. Gated like interest, the total read only the closed and valued
  // trades and understated what the year actually paid. Null until some trade
  // has a fee on it, and the trades with a stage still unrecorded are counted
  // rather than folded in as free, so the tile can say its total is short.
  // A Solana platform's trade is a known $0, not an unmeasured fee: a card of
  // Jupiter trades alone read "Total fees paid -" under a tip saying they
  // carry no fees.
  const withFees = rows.filter(({ d }) => d.feesUsd !== null || d.gasless);
  const feesPaid = withFees.reduce((sum, { d }) => sum + cents(d.feesUsd ?? 0), 0) / 100;
  // Measured over the same trades the money figures use. Taken over all closed
  // trades it described a different population from every other row in the
  // card, which is a quiet way to make two correct numbers look inconsistent.
  const holdDays = valued.map(({ d }) => d.days).filter((v) => num(v) !== null);
  return {
    interestPaid: valued.length > 0 ? interestPaid : null,
    feesPaid: withFees.length > 0 ? feesPaid : null,
    feesUnrecorded: rows.filter(({ d }) => d.feesMissing.length > 0).length,
    avgHoldDays: holdDays.length > 0 ? holdDays.reduce((a, b) => a + b, 0) / holdDays.length : null,
  };
}

/**
 * Everything the Stats view shows, derived from the same rows the table
 * renders, and called once per year tab over that year's trades. Only closed
 * trades contribute to realized figures; open ones are counted separately so
 * capital still at work is never mistaken for a result.
 *
 * Every figure here is in dollars, converted at the rate published for the day
 * of each transaction. The one exception is the by currency table, where a
 * native total is meaningful precisely because the rows are grouped by currency.
 */
export function summaryReport(trades, asOf = todayISO()) {
  const rows = trades.map((t) => ({ t, d: t.derived ?? derive(t, asOf) }));
  const closed = rows.filter(({ d }) => isRealized(d));
  // Closed and convertible. Money comes from here; counts come from `closed`.
  const valued = rows.filter(({ d }) => hasUsdResult(d));

  // --- by stablecoin. A short not sold yet has no coin - it is picked on the
  // sale, and the column holds a stand-in till then - so it keeps a row of its
  // own, `currency: null`, last: filed under the stand-in, every new short
  // was counted as an open DAI trade. A coin not pegged to the dollar (EURC)
  // comes after every dollar one, by the user's choice: its dollar figures
  // carry the euro's move too, and ranked by gain it sat between USDC and DAI
  // on the Stats tab and the Statement. Keyed on the peg, so a second euro
  // coin would join it.
  const byCurrency = groupBuckets(rows, (t) => (isShort(t) && !stages(t).sold ? null : t.borrow_currency))
    .map(({ key, ...b }) => ({ currency: key, ...b }))
    // Comparing two nulls as -Infinity minus -Infinity yields NaN, which makes
    // the sort order undefined. Rank the unrealized rows last explicitly.
    .sort((a, b) => {
      if ((a.currency === null) !== (b.currency === null)) return a.currency === null ? 1 : -1;
      if (a.currency !== null && isUsdPegged(a.currency) !== isUsdPegged(b.currency)) {
        return isUsdPegged(a.currency) ? -1 : 1;
      }
      if (a.netGain === null && b.netGain === null) return a.currency < b.currency ? -1 : 1;
      if (a.netGain === null) return 1;
      if (b.netGain === null) return -1;
      return b.netGain - a.netGain;
    });

  // --- by platform. A trade from before the platform was asked for keeps a row of
  // its own, `platform: null`, so the rows still add up to the totals above
  // them. In the platforms' own order rather than by gain: a handful of rows
  // that changed places from one year tab to the next would be harder to read
  // than they are to rank. The native amounts are dropped, because one app
  // holds loans in several coins and their sum would be a figure in no coin.
  const order = (p) => (p === null ? PLATFORMS.length : PLATFORMS.indexOf(p));
  const platformOf = (t) => (PLATFORMS.includes(t.platform) ? t.platform : null);
  // With each app's interest, fees and average hold (`costFigures`), the
  // columns that replaced a Performance card per app.
  const byPlatform = groupBuckets(rows, platformOf)
    .map(({ key, borrowedNative, netGainNative, ...b }) => ({
      platform: key,
      ...b,
      ...costFigures(rows.filter(({ t }) => platformOf(t) === key)),
    }))
    .sort((a, b) => order(a.platform) - order(b.platform));
  // Each app's share of the tab's closed trades, borrowed, interest and fees,
  // printed in brackets beneath each figure on Stats and the Statement: its
  // figure over the column's Total, rounded on its own (`sharesOf`). Taken
  // from the figures as printed - a count, or cents - and only where a figure
  // is printed: a row whose cell reads a dash (no closed trade, no dollar
  // figure yet) has no share under it.
  const amountPart = (v) => (v === null ? null : cents(v));
  for (const [share, partOf] of PLATFORM_SHARES) {
    const shares = sharesOf(byPlatform.map((b) => partOf(b, amountPart)));
    byPlatform.forEach((b, i) => {
      b[share] = shares[i];
    });
  }

  // --- by asset bought, built the same way. A loan with nothing bought yet has
  // no asset in fact - the picker's ETH is only where it starts - so it keeps a
  // row of its own, `asset: null`, and the rows still add up to the totals.
  const assetRank = (a) => (a === null ? ASSETS.length : ASSETS.indexOf(a));
  // A short borrowed its asset, so it has one from the start.
  const byAsset = groupBuckets(rows, (t) => (stages(t).bought || isShort(t) ? assetOf(t) : null))
    .map(({ key, borrowedNative, netGainNative, ...b }) => ({ asset: key, ...b }))
    .sort((a, b) => assetRank(a.asset) - assetRank(b.asset));

  // --- by wallet the trade names, built the same way. A trade naming none has
  // a row of its own, `wallet: null`, so the rows add up to the totals. Keyed
  // by the wallet's id, which is all a trade holds: the names are the page's,
  // which orders the rows by them as the Wallets tab does. Dollars only, as By
  // Platform: one wallet borrows in several coins. An id that is not a whole
  // number above 0 names no wallet and counts as none.
  const walletKey = (t) => {
    const id = Number(t.wallet_id);
    return t.wallet_id != null && t.wallet_id !== '' && Number.isInteger(id) && id > 0 ? id : null;
  };
  const byWallet = groupBuckets(rows, walletKey)
    .map(({ key, borrowedNative, netGainNative, ...b }) => ({ wallet: key, ...b }))
    .sort((a, b) => (a.wallet ?? Infinity) - (b.wallet ?? Infinity));

  // --- by month of realization
  const byMonthMap = new Map();
  for (const { t, d } of valued) {
    const month = monthOf(t.repay_date);
    if (!month) continue;
    if (!byMonthMap.has(month.key)) {
      byMonthMap.set(month.key, { ...month, trades: 0, netGain: 0, borrowed: 0 });
    }
    const bucket = byMonthMap.get(month.key);
    bucket.trades += 1;
    bucket.netGain += cents(d.netGainUsd);
    bucket.borrowed += cents(d.borrowUsd);
  }
  const byMonth = [...byMonthMap.values()]
    .map((m) => ({ ...m, netGain: m.netGain / 100, borrowed: m.borrowed / 100 }))
    .sort((a, b) => (a.key < b.key ? 1 : -1));

  // --- by side opened as, over the same closed and valued trades as By month
  // closed and summed the same way, so its rows add up to Realized net gain
  // too. A trade with no side recorded keeps a row of its own, `side: null`.
  // Long, Short, then that one.
  const bySideMap = new Map();
  for (const { t, d } of valued) {
    const side = SIDES.includes(t.side) ? t.side : null;
    if (!bySideMap.has(side)) bySideMap.set(side, { side, trades: 0, netGain: 0, borrowed: 0 });
    const bucket = bySideMap.get(side);
    bucket.trades += 1;
    bucket.netGain += cents(d.netGainUsd);
    bucket.borrowed += cents(d.borrowUsd);
  }
  const sideRank = (s) => (s === null ? SIDES.length : SIDES.indexOf(s));
  const bySide = [...bySideMap.values()]
    .map((b) => ({ ...b, netGain: b.netGain / 100, borrowed: b.borrowed / 100 }))
    .sort((a, b) => sideRank(a.side) - sideRank(b.side));

  // --- extremes, ranked twice over the same trades.
  //
  // In dollars, because a euro gain and a dollar gain are not comparable as
  // typed; and in the annualized rate, because the two orders disagree and the
  // disagreement is the interesting part. A trade held four days that made $75
  // can be the best return on this ledger and the smallest cheque on it at the
  // same time, and a card that only ever ranked one way could not say so.
  //
  // The rate ranking skips a trade whose `pct` is null, which `hasUsdResult`
  // says nothing about: `annualizedPct` answers null on a zero loan, on a date
  // it cannot read and on a span that runs backwards. Compared unguarded, null
  // sits below every positive rate and would take "smallest" on a ledger where
  // nothing had gone wrong at all.
  let best = null;
  let worst = null;
  let bestPct = null;
  let worstPct = null;
  for (const { t, d } of valued) {
    const entry = { id: t.id, currency: t.borrow_currency, date: t.repay_date, netGain: d.netGainUsd, pct: d.pct };
    if (best === null || d.netGainUsd > best.netGain) best = entry;
    if (worst === null || d.netGainUsd < worst.netGain) worst = entry;
    if (!Number.isFinite(d.pct)) continue;
    if (bestPct === null || d.pct > bestPct.pct) bestPct = entry;
    if (worstPct === null || d.pct < worstPct.pct) worstPct = entry;
  }

  // Scored over the trades whose dollar result is known. A trade waiting on a
  // rate is neither a win nor a loss, and counting it as either would be made up.
  // A trade that came out exactly flat is neither a win nor a loss. Counting it
  // as a loss reported a break-even ledger as 0% won.
  //
  // Judged in whole cents, the figure as printed. Flat to the cent is not flat
  // in floating point once fees come off: 12.30 - 10.10 - 2.20 left
  // -1.09e-12, printed $0.00 on the card and scored a loss here.
  // Half away from zero, as the page prints: Math.round took -0.005 up to 0,
  // so a trade the card shows as -$0.01, in red, was scored neither. `cents`
  // rounds by the page's own call, so 1.005 is a cent as well.
  const wins = valued.filter(({ d }) => cents(d.netGainUsd) > 0).length;
  const losses = valued.filter(({ d }) => cents(d.netGainUsd) < 0).length;
  const decided = wins + losses;
  const currencyEffect = valued.reduce((sum, { d }) => sum + cents(d.principalFxUsd ?? 0), 0) / 100;

  return {
    ...summarize(trades, asOf),
    tradeCount: rows.length,
    valuedCount: valued.length,
    // Everything borrowed, open or closed, to agree with the by currency table
    // on the same page. It used to count only closed trades, so a ledger with
    // capital still out reported a total smaller than the column beneath it.
    totalBorrowed: rows.reduce((sum, { d }) => sum + cents(d.borrowUsd ?? 0), 0) / 100,
    // The trades that total cannot include, because their borrow rate is not
    // known yet. Without it the tile read $10,000.00 over a tab that had also
    // borrowed EUR 15,000, with nothing to say the total was short; the Open
    // positions tile has carried a chip for exactly this case all along.
    totalBorrowedMissingFx: rows.filter(({ d }) => d.borrowUsd === null && !unsizedShort(d)).length,
    // Shorts not sold yet: borrowed, but of no dollar size until the sale.
    totalBorrowedUnsized: rows.filter(({ d }) => unsizedShort(d)).length,
    ...costFigures(rows),
    currencyEffect: valued.length > 0 ? currencyEffect : null,
    winRate: decided > 0 ? (wins / decided) * 100 : null,
    wins,
    losses,
    byCurrency,
    byPlatform,
    byWallet,
    byAsset,
    byMonth,
    bySide,
    best,
    worst,
    bestPct,
    worstPct,
  };
}

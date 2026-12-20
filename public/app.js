import {
  printsZero,
  derive,
  summarize,
  summaryReport,
  breakdownTotal,
  statsYears,
  statsYear,
  yearView,
  tradeYears,
  activeInYear,
  stages,
  accruedInterest,
  daysBetween,
  todayISO,
  parseAmount,
  CURRENCIES,
  CURRENCY_META,
  PLATFORMS,
  PLATFORM_META,
  SIDES,
  SIDE_META,
  ASSETS,
  ASSET_META,
  MARKETS,
  TICKER_MARKETS,
  ASSET_WORDS,
  PLATFORM_WORDS,
  tracksGas,
  assetOf,
  marketOf,
  priceFor,
  FX_STAGES,
  isUsdPegged,
  gasKey,
  openGainsUsd,
  estimatedGainUsd,
  estimatedGainPct,
  estimateRate,
  hasEstimate,
  estimateNeedsPrice,
  isShort,
  stageOrder,
  qtyAsPrinted,
  asDecimal,
  unsizedShort,
  statusLabel,
  GOAL_KINDS,
  gainTargetText,
} from '/lib/calc.js';
import { tradesCsv, csvFileName } from '/lib/csv.js';
import { initAccount, renderAccountView, leaveAccountView, wireAccountView, accountId, noteAccount, markAccountView } from '/account.js';
import { statementPdf, statementFileName, closedTrades } from '/lib/statement.js';
import {
  EARLIEST_DATE,
  SWAP_FEE,
  sanitizeNumeric,
  validateField,
  contextFrom,
  unitOf,
  labelOf,
  TEXT_FIELDS,
} from '/lib/input.js';
import {
  NETWORKS,
  NETWORK_META,
  networkOf,
  isSolana,
  parseAddress,
  parseTxHash,
  walletName,
  walletNameError,
  shortAddress,
} from '/lib/address.js';

/* ------------------------------------------------------------- formatters */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// Money is always shown to the cent and a quantity always to its asset's own
// places - four for ETH, eight for cbBTC (`ASSET_META.dp`) - so that columns
// line up and a rounded figure never hides a real difference. The one exception
// is the trades table's Amount cell (`tableQty`), cut to four for width, with
// the exact figure in its title and on the cards.
const USD_DP = 2;

function amount(v, dp) {
  // As `cents` rounds it: 49634.744999999995 is the 49,634.745 it stands for.
  return asDecimal(Math.abs(v)).toLocaleString('en-US', {
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  });
}

// Sign and colour are both decided on the figure as printed rather than as
// held (`printsZero`, from lib/calc.js), because a minus or a red on digits that
// are all zero reads as a loss that did not happen: a net gain of -0.0043
// printed `-$0.00` in red, on a trade that had in truth come out level.

function usd(v, digits = USD_DP) {
  if (!isNum(v)) return '';
  return `${v < 0 && !printsZero(v, digits) ? '-' : ''}$${amount(v, digits)}`;
}

function signedUsd(v) {
  if (!isNum(v)) return '';
  return `${printsZero(v, USD_DP) ? '' : v < 0 ? '-' : '+'}$${amount(v, USD_DP)}`;
}

/**
 * A stablecoin amount carries its own ticker instead of a dollar sign. The
 * cards are all denominated in the coin that was borrowed, so "32,000.00 USDT"
 * reads in one line. Prices stay in dollars, since ETH and BTC are quoted in dollars.
 */
function money(v, currency) {
  if (!isNum(v)) return '';
  return `${v < 0 && !printsZero(v, USD_DP) ? '-' : ''}${amount(v, USD_DP)} ${currency}`;
}

function signedMoney(v, currency) {
  if (!isNum(v)) return '';
  return `${printsZero(v, USD_DP) ? '' : v < 0 ? '-' : '+'}${amount(v, USD_DP)} ${currency}`;
}

/** A quantity of `t`'s asset, to its own decimals, without the ticker. */
function assetQty(v, t) {
  return isNum(v) ? amount(v, ASSET_META[assetOf(t)].dp) : '';
}

/**
 * A quantity for the trades table's Amount cell: at most four places. Eight
 * for cbBTC and WBTC (0.16590800) made the cell wide enough to run into the
 * Trade date column's dates; the exact figure is in the cell's title.
 */
function tableQty(v, t) {
  return isNum(v) ? amount(v, Math.min(4, ASSET_META[assetOf(t)].dp)) : '';
}

/** The same with the ticker: "0.01234567 cbBTC". */
function assetAmount(v, t) {
  return isNum(v) ? `${assetQty(v, t)} ${ASSET_META[assetOf(t)].ticker}` : '';
}

/** The asset's ticker, "ETH" or "cbBTC". */
const tickerOf = (t) => ASSET_META[assetOf(t)].ticker;

// Grouped like money (`amount`): a short trade's annualized return runs into
// the thousands, and Stats printed +4321.87% beside +$186.40.
function pct(v, digits = 2) {
  if (!isNum(v)) return '';
  return `${v < 0 && !printsZero(v, digits) ? '-' : ''}${amount(v, digits)}%`;
}

/**
 * The same figure carrying its sign, for a place where the direction is the
 * point: a price movement, or a return set beside a dollar one that already
 * reads `+$1,250.00`.
 *
 * The sign comes from the figure as printed, not as held, so -0.04 at one
 * decimal is `0.0%` rather than `-0.0%` - a minus on a figure whose digits are
 * all zero reads as a fall that did not happen. `format.js` applies the same
 * rule server-side; this is its counterpart, because nothing in `format.js` is
 * served to the browser.
 */
function signedPct(v, digits = 2) {
  if (!isNum(v)) return '';
  return `${printsZero(v, digits) ? '' : v < 0 ? '-' : '+'}${amount(v, digits)}%`;
}

/**
 * Up, down, or neither - decided on the figure as printed, exactly as the sign
 * above it is.
 *
 * `gainClass` reads the number as held, which on a movement too small to show
 * disagrees with the digits beside it: -0.04% and +0.02% both print `0.0%`, and
 * the pair sat in the header one red and one green. Same figure, two colours.
 */
function pctClass(v, digits = 2) {
  if (!isNum(v)) return '';
  if (printsZero(v, digits)) return 'flat';
  return v < 0 ? 'neg' : 'pos';
}

function fmtDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  // Escaped, because every caller drops the result straight into innerHTML and
  // one of the dates it formats is the rate publication day, which arrives
  // from outside the app.
  return esc(`${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`);
}

/**
 * The calendar day an ISO instant fell on, locally.
 *
 * `created_at` is stored as a UTC instant while every other date in the ledger
 * is a calendar day on the local clock, the one `todayISO` settled on. Slicing
 * the instant named the wrong day for anyone whose clock is not UTC: a trade
 * added at 00:09 in Berlin was stamped as added the day before.
 */
function localDay(instant) {
  const t = instant ? new Date(instant) : null;
  if (!t || Number.isNaN(t.getTime())) return '';
  const mo = String(t.getMonth() + 1).padStart(2, '0');
  const d = String(t.getDate()).padStart(2, '0');
  return `${t.getFullYear()}-${mo}-${d}`;
}

/**
 * The local wall clock time of an ISO instant, to the minute.
 *
 * `fired_at` is stored in UTC like `created_at`, so slicing the string prints
 * the wrong hour for everyone whose clock is not UTC - the same trap `localDay`
 * above exists for.
 */
function localTime(instant) {
  const t = instant ? new Date(instant) : null;
  if (!t || Number.isNaN(t.getTime())) return '';
  return `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
}

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[c]);

/** The money counterpart of `pctClass`, reading the figure as printed. */
const gainClass = (v, dp = USD_DP) =>
  !isNum(v) ? '' : printsZero(v, dp) ? 'flat' : v >= 0 ? 'pos' : 'neg';

/**
 * The marker that carries an explanation. A real button, so the sentence can be
 * reached by keyboard and by tap, neither of which a native title allowed. It
 * does nothing when pressed: CSS draws the bubble from data-tip, which is the
 * whole point, since a title waits a second before it appears.
 *
 * aria-label repeats the sentence because the visible glyph is only a question
 * mark, which tells a screen reader nothing.
 */
const hintMark = (tip) =>
  tip ? ` <button type="button" class="kv__hint" data-tip="${esc(tip)}" aria-label="${esc(tip)}">?</button>` : '';

/**
 * A column header that can be asked what it means. The trigger is the header
 * itself rather than a marker beside it, because a question mark on all ten
 * columns doubles the weight of a row that is meant to be scanned.
 *
 * Sighted hover only, exactly like the title it replaces. Exposing it to a
 * screen reader would fold the sentence into the column header's accessible
 * name and have it read out against every cell in the column.
 */
const hintHead = (label, tip, cls = '') =>
  `<th${cls ? ` class="${cls}"` : ''} data-tip="${esc(tip)}"><span class="th-tip">${label}</span></th>`;

/**
 * Every explanation on the Stats view, in one place, so the wording can be checked
 * against lib/calc.js rather than against the label sitting above it.
 *
 * Each one says which trades it counts. That is the detail that makes two
 * correct figures look inconsistent when it quietly differs between them, and
 * it is what sent this ledger looking for math bugs that were not there.
 */
const TIPS = {
  netGain:
    'What closed trades made: the sale, less the purchase, the loan cost and gas. ' +
    'Trades still waiting on a rate are left out.',
  avgPct:
    'Return on the capital used, weighted by loan size and days held. ' +
    'Not an average of the rates in the table.',
  interestPaid:
    'Interest on closed loans with a dollar result, at each repay date\'s rate; a short\'s, paid in its asset, ' +
    'at the price it was rebought at. Open loans and trades waiting on a rate are left out.',
  currencyEffect:
    'How the currency moved the principal between borrowing and repaying. ' +
    'Negative means it moved your way. Always zero on a dollar loan, and on a short, whose loan is its asset: ' +
    'what the euro does between its sale and its rebuy is in its gain.',
  totalBorrowed:
    "Everything borrowed by this tab's trades, open ones included, at each borrow date's rate; " +
    'a short at what its asset sold for, and one not sold yet left out. A running total, not what is at risk today.',
  avgHold: 'Average days from borrowing to repaying, over closed trades with a dollar result.',
  feesPaid:
    "Every fee on this tab's trades, open ones too: the borrow and repay gas, the swaps' costs and fees, " +
    `and the gas to lend and unstake the ${ASSET_WORDS}. A fee left blank adds nothing. ` +
    'Trades on Solana platforms (Jupiter, Kamino) carry no fees.',
  best:
    "The largest dollar result among closed trades that have one. The rate under it is that trade's own. " +
    'The % tiles rank by rate and often pick another trade.',
  worst: 'The smallest dollar result among closed trades that have one. With a loss, it is the biggest one.',
  bestPct:
    'The best annualized return among closed trades with a dollar result, often not the biggest dollar gain. ' +
    'Trades held briefly are scaled to a full year, so one good day can show a huge rate.',
  worstPct:
    'The weakest annualized return among closed trades with a dollar result, or the biggest loss by rate. ' +
    'Trades whose rate cannot be worked out are left out, not counted as zero.',
  // Closed is sold and repaid (`isRealized`): "Repaid trades" also described an
  // older row repaid with nothing sold, which is counted in neither column.
  cur: {
    currency: 'The stablecoin borrowed, or a short\'s sold for. A short not sold yet has no coin, and a row of its own.',
    closed: 'Trades sold and repaid in this currency.',
    open: 'Trades in this currency not yet repaid.',
    borrowed:
      'Everything borrowed in this currency, open and closed, in dollars, and what shorts sold for in it. ' +
      'Below, the same total in the coin.',
    netGain: 'Dollar result of closed trades in this currency, after gas.',
    avgPct: 'Closed trades in this currency, blended by loan size and days held.',
  },
  platform: {
    platform: 'Where the loop was run. A trade from before this was asked for is not recorded.',
    closed: 'Trades sold and repaid on this platform. In brackets beneath, its share of the Total.',
    open: 'Trades on this platform not yet repaid.',
    borrowed:
      'Everything borrowed on this platform, open and closed, in dollars; a short at what it sold for, one not sold yet left out. ' +
      'In brackets beneath, its share of the Total.',
    netGain: 'Dollar result of closed trades on this platform, after gas.',
    avgPct: 'Closed trades on this platform, blended by loan size and days held.',
    interestPaid:
      "Interest on this platform's closed loans with a dollar result, at each repay date's rate; a short's, " +
      'paid in its asset, at the price it was rebought at. Open loans and trades waiting on a rate are left out. ' +
      'In brackets beneath, its share of the Total.',
    feesPaid:
      "Every fee on this platform's trades, open ones too: gas and the swaps' costs and fees. " +
      'A fee left blank adds nothing. Solana platforms (Jupiter, Kamino) carry no fees. ' +
      'In brackets beneath, its share of the Total.',
    avgHold:
      "Average days from borrowing to repaying, over this platform's closed trades with a dollar result. " +
      'The Total is the average over all of them, not a sum.',
  },
  wallet: {
    wallet: 'The wallet the trade was run from, as named under Wallets, in the account menu. A trade that names none has its own row.',
    closed: 'Trades from this wallet, sold and repaid.',
    open: 'Trades from this wallet not yet repaid.',
    borrowed:
      'Everything borrowed by trades run from this wallet, open and closed, in dollars; a short at what it sold for, ' +
      'one not sold yet left out.',
    netGain: 'Dollar result of closed trades from this wallet, after gas.',
    avgPct: 'Closed trades from this wallet, blended by loan size and days held.',
  },
  // A short is filed under the asset it borrowed from the day it borrows it
  // (`summaryReport`), so these speak of both sides: "Trades that bought
  // this" counted an unsold short, and "borrowed to buy this" a short's sale.
  asset: {
    asset: 'What a long bought, or a short borrowed to sell. A long with nothing bought yet has no asset, and its own row.',
    closed: 'Trades in this asset, long or short, sold and repaid.',
    open: 'Trades in this asset not yet repaid, a short not sold yet included.',
    borrowed:
      'Everything borrowed to buy this, open and closed, in dollars; a short of it at what it sold for, one not sold yet left out.',
    netGain: 'Dollar result of closed trades in this asset, after gas.',
    avgPct: 'Closed trades in this asset, blended by loan size and days held.',
  },
  month: {
    month: 'The month the loan was repaid, which is when the gain became real.',
    trades: 'Trades closed this month with a dollar result.',
    netGain: 'Dollar result this month, after gas.',
    share: "This month's result compared with the largest month in the table.",
  },
  side: {
    side: 'The side the trade was opened as. A trade from before it was asked for has none, and its own row.',
    trades: 'Closed trades opened on this side with a dollar result.',
    netGain: 'Dollar result of closed trades opened on this side, after gas.',
    share: "This row's result compared with the largest in the table.",
  },
  noRate: 'No rate yet. Use Fetch rates on Stats.',
  estToday: "Estimated at today's exchange rate. This trade's own rate is not fetched yet; it is looked up every hour.",
  alerts: {
    trade:
      'The trade the goal is on. A new goal replaces one not yet reached, and adds a row otherwise; a reached goal still waiting to be sent is kept, as FAILED.',
    goal: "The price to wait for, in USD, of what the trade holds: BTC's for a cbBTC trade, and every other asset's own - ETH's, WBTC's, SOL's or PSOL's.",
    direction:
      "Set when saved, against the market's price at that moment, or the price the position opened at (a long's purchase, a short's sale) when no recent price could be had. A goal above it waits for a rise; below it, for a fall.",
    // Both sides' words: a short's position closes on its buy-back, and
    // "sold, or the purchase undone" described only a long's.
    status:
      'ARMED: still watched. FIRED: goal reached. FAILED: not delivered - three failed tries, or replaced by a new goal before it went. ' +
      'CLOSED: the position closed (a long sold, a short rebought, or the swap that opened it undone), or its asset changed, so it is no longer watched. ' +
      '"not sent": reached, but not delivered. Under ARMED it goes once Telegram takes it; under FIRED, FAILED or CLOSED it will not.',
    suspended:
      'No position open now (a long sold, a short rebought, or the swap that opened it undone), so this goal is not checked. It closes at the next check.',
    set: 'When it was saved.',
    firedAt: 'When the goal was reached, and at what price. A dash until it is.',
  },
  wallets: {
    name: 'What this wallet is called here. No two share a name, in any case.',
    address:
      'On Ethereum and its rollups, checksummed (EIP-55): the mix of capitals is a check on the rest, so a typo in a pasted address shows, ' +
      'and one typed all in one case is saved in this form. On Solana, base58 kept exactly as pasted: it has no checksum.',
    network: `The chain the address is used on: ${NETWORKS.map((n) => NETWORK_META[n].label).join(', ').replace(/, ([^,]*)$/, ' or $1')}.`,
    added: 'When it was added to this list.',
    trades: 'Trades linked to this wallet. One in use cannot be deleted until they name another, or none.',
  },
};

// Artwork for the stablecoins we have it for. The rest fall back to a
// tinted circle carrying the ticker.
const COIN_ART = {
  USDC: '/usdc.svg',
  USDT: '/usdt.svg',
  DAI: '/dai.svg',
  GHO: '/gho.svg',
  EURC: '/eurc.svg',
};

function coin(currency) {
  const art = COIN_ART[currency];
  return art
    ? `<img class="coin coin--art" src="${art}" alt="${esc(currency)}" width="26" height="26" />`
    : `<span class="coin coin--${esc(currency)}">${esc(currency)}</span>`;
}

/**
 * A trade in a coin that is not a dollar carries its amount twice: what was
 * actually borrowed or spent, and what that was worth in dollars on the day.
 * The rate and the day it was published are stated alongside, because a
 * converted figure nobody can check against the ECB's own tables is worse than
 * no figure at all. On a weekend the published day is the Friday before, which
 * is why it is shown rather than assumed to be the transaction date.
 */
/*
 * The dollar figure and the rate that produced it are two separate facts, and
 * on a card a quarter of the page wide they do not fit on one line. Each gets
 * its own, which also puts the provenance directly under the number it
 * explains rather than trailing off the edge of the card.
 */
function fxNote(usdValue, leg) {
  if (!isNum(usdValue)) return RATE_MISSING;
  const at = leg && isNum(leg.rate) ? `<span class="fx-note__rate">at ${leg.rate.toFixed(4)}${
    leg.date ? ` on ${fmtDate(leg.date)}` : ''
  }</span>` : '';
  return `<span class="fx-note__usd">${usd(usdValue)}</span>${at}`;
}

/**
 * An app's logo, small. A trade from before the field existed has none, and
 * gets an empty dashed circle rather than an Aave logo nobody recorded.
 * Decorative: the name is always written beside it.
 */
function platformLogo(p) {
  const meta = PLATFORM_META[p];
  const img = meta
    ? `<img src="${meta.art}" alt="" width="18" height="18" />`
    : '<span class="platform-mark__none"></span>';
  return `<span class="platform-mark" aria-hidden="true">${img}</span>`;
}

/**
 * Where one trade was run, as the logo with the sentence in the CSS tooltip.
 * Only on the expanded trade's Borrowed card: the table row leaves it out, at
 * the user's call, so the row reads coin and amount as it always did.
 */
function platformMark(p) {
  const meta = PLATFORM_META[p];
  const tip = meta ? `This trade happened on ${meta.label}` : 'Platform not recorded';
  return platformLogo(p).replace(
    '<span class="platform-mark" aria-hidden="true">',
    `<span class="platform-mark" data-tip="${esc(tip)}">`,
  );
}

// Focusable, with the sentence in the text a screen reader reads, as the
// Alerts chips are: on hover alone, why a figure is missing was out of reach
// by keyboard and silent to a screen reader.
const RATE_MISSING = `<span class="chip chip--warn" tabindex="0" data-tip="${esc(TIPS.noRate)}">no rate<span class="sr-only">: ${esc(
  TIPS.noRate,
)}</span></span>`;

/** A warning chip, its sentence reachable by keyboard and read aloud, as `RATE_MISSING` is. */
const warnChip = (label, tip) =>
  `<span class="chip chip--warn" tabindex="0" data-tip="${esc(tip)}">${esc(label)}<span class="sr-only">: ${esc(
    tip,
  )}</span></span>`;

// Beside a dollar total that leaves out a short not sold yet (`unsizedShort`):
// its loan is a quantity of its asset, with no dollar size until the sale.
// Not "no rate", which would send the reader to fetch rates that cannot help.
const NOT_SOLD = warnChip('not sold', 'A short not sold yet is left out: its loan is in its asset, and has a size in dollars once sold.');
const notSold = (n) => (n ? ` ${NOT_SOLD}` : '');

/**
 * What stands between an open position and a sound estimate on the price side:
 * no price for its market at all, or only one the server calls stale (older
 * than the alert check would act on; `freshPrice` in alerts.js). WBTC has no
 * row in the header's ticker, so a missing or old WBTC price showed nowhere -
 * its positions read "-", or an estimate at a price hours old, with no reason
 * given. Empty when the position needs no price or its price is fresh.
 */
function priceNote(t, d) {
  if (!estimateNeedsPrice(d)) return '';
  const market = marketOf(t);
  const q = state.prices[market];
  if (!isNum(q?.price)) return warnChip('no price', `No ${market} price right now, so this position is not estimated.`);
  if (quoteStale(q)) {
    return warnChip('old price', `Estimated at the ${market} price fetched ${fetchedAgo(q.fetchedAt)}; no newer one could be had.`);
  }
  return '';
}

/** The asset's logo, small and decorative: its ticker is always written beside it. */
const assetMark = (t, size = 15) =>
  `<img class="asset-mark${ASSET_META[assetOf(t)].fill ? ' asset-mark--fill' : ''}" src="${ASSET_META[assetOf(t)].art}" alt="" width="${size}" height="${size}" />`;

/* ------------------------------------------------------- sorting + paging */

// Both tables, the trades and the alerts: they read the same constant, so the
// two pagers always agree about how long a page is.
const PAGE_SIZE = 10;

/**
 * Browser storage under the app's name, `ethroundtrip-<name>`. Read under the
 * old one too, `myaave-<name>` from before 20 Nov 2026, so a saved theme, sort
 * or set of open cards carries over; the next save moves it to the new key.
 * Either can throw where storage is blocked, and every caller catches it.
 */
function stored(name) {
  return localStorage.getItem(`ethroundtrip-${name}`) ?? localStorage.getItem(`myaave-${name}`);
}

function store(name, value) {
  localStorage.setItem(`ethroundtrip-${name}`, value);
  localStorage.removeItem(`myaave-${name}`);
}

// Newest borrow date first, which is the order the server already sends and
// therefore what the table showed before it could be sorted at all.
const DEFAULT_SORT = { key: 'trade', dir: 'desc' };

const STATUS_ORDER = { OPEN: 0, HOLDING: 1, SOLD: 2, CLOSED: 3 };

/**
 * What each column sorts on.
 *
 * Net gain reads the same figure the cell shows, the projection included, not
 * just the realized one. Sorting a column by a number other than the one on
 * screen looks like a bug even when the ordering is correct.
 */
const SORT_KEYS = {
  trade: (t) => t.borrow_date,
  // Quantities of two assets are not one scale - 0.1 cbBTC is worth more than
  // 8 ETH - so the column groups by asset first, ETH then cbBTC, and sorts by
  // quantity within each. The key keeps its old name so a saved sort survives.
  // A short's cell shows what it borrowed (`rowQty`), so it sorts on that: on
  // `buy_eth` an open short sorted as empty, and a closed one by a figure its
  // cell does not show.
  eth: (t) => (isNum(rowQty(t)) ? [ASSETS.indexOf(assetOf(t)), rowQty(t)] : null),
  buy: (t, d) => d.buyPriceUsd,
  sell: (t, d) => d.sellPriceUsd,
  // The day the asset was sold, once the sale is recorded in full (`stages`),
  // as the Trade date cell gates the repayment's day on `stages.repaid`.
  sold: (t, d) => (d.stages.sold ? t.sell_date : null),
  days: (t, d) => d.days,
  gain: (t, d) => shownGain(t, d),
  pct: (t, d) => d.pct,
  status: (t, d) => STATUS_ORDER[d.status],
};

const SORT_LABELS = {
  trade: 'Trade date',
  eth: 'Amount',
  buy: 'Buy price',
  sell: 'Sell price',
  sold: 'Sell date',
  days: 'Days',
  gain: 'Net gain',
  pct: 'Annualized',
  status: 'Status',
};

function loadSort() {
  try {
    const saved = JSON.parse(stored('sort') || 'null');
    if (saved && SORT_KEYS[saved.key] && (saved.dir === 'asc' || saved.dir === 'desc')) {
      return saved;
    }
  } catch (e) {
    /* private browsing, or something else wrote nonsense to the key */
  }
  return { ...DEFAULT_SORT };
}

// Every card that folds: on Stats the breakdown tables, and on Wallets the
// Addresses card. A key no longer here is dropped on load: the platforms'
// own, from the Performance card each had before By Platform took over its
// figures, among them.
const FOLDING_CARDS = ['by-platform', 'by-wallet', 'by-asset', 'by-currency', 'by-month', 'by-side', 'addresses'];

function loadStatsOpen() {
  try {
    const saved = JSON.parse(stored('stats-open') || '[]');
    if (Array.isArray(saved)) return new Set(saved.filter((k) => FOLDING_CARDS.includes(k)));
  } catch (e) {
    /* private browsing, or something else wrote nonsense to the key */
  }
  return new Set();
}

function saveStatsOpen() {
  try {
    store('stats-open', JSON.stringify([...state.statsOpen]));
  } catch (e) {
    /* the cards simply start collapsed next time */
  }
}

/**
 * Privacy mode: the summary tiles' figures hidden (`statTiles`), for a screen
 * someone else can see. Kept in this browser, and like the theme it outlives
 * Log out and a change of account (`forgetSavedChoices` in account.js), which
 * clear every other saved choice: it is a choice about the screen, not the
 * ledger.
 */
function loadPrivacy() {
  try {
    return stored('privacy') === '1';
  } catch (e) {
    return false;
  }
}

function savePrivacy() {
  try {
    store('privacy', state.privacy ? '1' : '0');
  } catch (e) {
    /* the choice simply will not persist */
  }
}

function saveSort() {
  try {
    store('sort', JSON.stringify(state.sort));
  } catch (e) {
    /* the sort simply will not persist */
  }
}

/**
 * The History table's status filter, the chips beside its heading. Borrowed
 * (key `open`, status OPEN) takes SOLD too: a trade sold and not repaid holds
 * nothing but still owes its loan, and its pill is Borrowed's colour. A
 * part-sold trade is SOLD as well, so it is under Borrowed, as its pill's
 * colour says, though /holding counts what it kept. Remembered
 * per Trades year across views and restarts (`saveYearFilters`); the filter
 * narrows the table only,
 * never the totals, Stats or Onchain Data, which read every trade.
 *
 * The status chips combine: state.filter is the list of those pressed, in
 * TRADE_FILTERS order, and a trade shows if any of them takes it. An empty
 * list is All. All three pressed is stored as All too (`pickFilter`): they
 * cover every status derive() returns, so it is the same table, and one way
 * to read "everything" keeps the All chip honest.
 */
const TRADE_FILTERS = ['all', 'closed', 'open', 'holding'];

const FILTER_STATUSES = {
  closed: ['CLOSED'],
  open: ['OPEN', 'SOLD'],
  holding: ['HOLDING'],
};

// The `open` key stays as saved filters name it; only its word is Borrowed,
// as the pill prints OPEN (`statusLabel`).
const FILTER_LABELS = { all: 'All', closed: 'Closed', open: 'Borrowed', holding: 'Holding' };

/* What each chip takes, as its tooltip. Borrowed says what it is not most of
   all: it was called Open, which read beside Holding as an open leveraged
   position, and it is the loan alone, before the purchase or after the sale. */
const FILTER_TIPS = {
  // On the platforms picked under it: its count takes that row, and "every
  // trade on this tab" stood over Kamino's 3 of 11.
  all: 'Every trade on this tab, whatever its status, on the platforms picked below.',
  // Both swaps, either side's: a short is rebought, not sold, before it is repaid.
  closed: 'Both swaps done and the loan repaid: the result is final.',
  open:
    'Outstanding loan with no active trading position. Funds have been borrowed but not yet swapped, ' +
    'or the position has been exited but the loan has not yet been repaid.',
  holding: 'A leveraged position is open: a long bought and not yet sold, or a short sold and not yet rebought.',
};

/** A list of chip keys as state.filter holds it: known status chips only, once
 *  each, in TRADE_FILTERS order, and [] for All - all three included. */
function pickFilter(keys) {
  const picked = TRADE_FILTERS.filter((f) => f in FILTER_STATUSES && keys.includes(f));
  return picked.length === Object.keys(FILTER_STATUSES).length ? [] : picked;
}

/** The status chips as saved before they were kept per year; read only to
 *  seed the year shown when no per-year map exists yet (`loadYearFilters`). */
function loadFilter() {
  try {
    // Saved as the keys joined by commas, or 'all'; a single key saved before
    // the chips combined ('closed') reads as that one chip.
    const saved = stored('trade-filter');
    if (typeof saved === 'string') return pickFilter(saved.split(','));
  } catch (e) {
    /* private browsing */
  }
  return [];
}

/** The status row is saved with the platform row, under the year shown. */
function saveFilter() {
  saveYearFilters();
}

/**
 * History's second row of chips, under the status chips: where a trade was
 * run. It works as the status row does - its chips combine, All clears them,
 * every one pressed is All, remembered with it per year - and the two rows
 * narrow together: a trade shows if the status row takes it AND the platform
 * row does ("Closed" with "Aave" and "Kamino" is closed trades on either).
 *
 * The apps by name, as the user reads them, so a new platform's chip needs
 * nothing here. Then `none`: a trade from before the platform was asked for,
 * or naming one this copy does not know, filed as not recorded, as Stats'
 * By platform files it. Its chip is drawn only while such a trade exists or
 * it is pressed (`platformChips`), so on a ledger whose platforms are all
 * filled in the row is the apps alone, and pressing every one is All.
 */
const PLATFORM_FILTERS = [
  'all',
  ...[...PLATFORMS].sort((a, b) => PLATFORM_META[a].label.localeCompare(PLATFORM_META[b].label)),
  'none',
];

const platformKey = (t) => (PLATFORMS.includes(t.platform) ? t.platform : 'none');

const platformFilterLabel = (p) =>
  p === 'all' ? 'All' : p === 'none' ? 'Not recorded' : PLATFORM_META[p].label;

const PLATFORM_NONE_TIP = 'Trades from before the platform was asked for, with none recorded.';

/** As `pickFilter`, for the platform row: known chips only, once each, in
 *  PLATFORM_FILTERS order. Every chip drawn pressed is All, decided where the
 *  chips are known (the click), not here. */
const pickPlatforms = (keys) => PLATFORM_FILTERS.filter((p) => p !== 'all' && keys.includes(p));

/** The platform chips the row draws: the apps, and Not recorded while a trade
 *  in the ledger has none, or while it is pressed, so it can be let go. */
function platformChips() {
  const none =
    state.platformFilter.includes('none') || state.trades.some((t) => platformKey(t) === 'none');
  return PLATFORM_FILTERS.filter((p) => p !== 'none' || none);
}

/**
 * Every chip drawn pressed is All, as the status row's three are: with Not
 * recorded drawn whenever a trade has no platform, they are then every trade.
 * Asked on a click and again as the row is drawn: five apps pressed while a
 * trade had none were saved as five, and once `set-platform.mjs` gave it one
 * the row loaded with all five pressed and All not.
 */
const settlePlatforms = (list, chips = platformChips()) =>
  list.length > 0 && list.length === chips.length - 1 ? [] : list;

/** As `loadFilter`, for the platform row's old key. */
function loadPlatformFilter() {
  try {
    const saved = stored('platform-filter');
    if (typeof saved === 'string') return pickPlatforms(saved.split(','));
  } catch (e) {
    /* private browsing */
  }
  return [];
}

function savePlatformFilter() {
  saveYearFilters();
}

/**
 * History's two rows of chips are kept per year of the Trades tab, 'all'
 * included: Closed and Morpho picked on 2026 stay with 2026, and 2025 opens
 * on its own chips, or All and All for a year never filtered. `state.filter`
 * and `state.platformFilter` are the shown year's, so everything that reads
 * them is unchanged; `setTradesYear` swaps them in as the year changes.
 * Saved as one map, `ethroundtrip-year-filters`:
 * `{ "2026": { status: [...], platforms: [...] }, "all": ... }`.
 *
 * `readYearFilters` is that map as it stands, each entry read as the chips
 * read it: null when there is none yet, {} when what is there is nonsense.
 */
function readYearFilters() {
  const raw = stored('year-filters');
  if (typeof raw !== 'string') return null;
  let saved;
  try {
    saved = JSON.parse(raw);
  } catch (e) {
    return {};
  }
  const out = {};
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    for (const [y, v] of Object.entries(saved)) {
      if (!/^(\d{4}|all)$/.test(y) || !v || typeof v !== 'object') continue;
      out[y] = {
        status: Array.isArray(v.status) ? pickFilter(v.status.map(String)) : [],
        platforms: Array.isArray(v.platforms) ? pickPlatforms(v.platforms.map(String)) : [],
      };
    }
  }
  return out;
}

function loadYearFilters(year) {
  try {
    const saved = readYearFilters();
    if (saved) return saved;
  } catch (e) {
    /* private browsing: every year on All */
    return {};
  }
  // No map yet: the chips saved before they were kept per year become the
  // year shown at load, once. The map exists from then on, so those two old
  // keys are never read again - not even for a new year next January.
  const out = { [year]: { status: loadFilter(), platforms: loadPlatformFilter() } };
  try {
    store('year-filters', JSON.stringify(out));
  } catch (e) {
    /* read again next load, which is harmless */
  }
  return out;
}

function saveYearFilters() {
  const pair = { status: state.filter, platforms: state.platformFilter };
  try {
    // Over the map as saved now, not as this page read it at load: another
    // tab of the ledger may have set another year's chips since, and writing
    // this page's copy whole put that year back as it was.
    state.yearFilters = { ...state.yearFilters, ...readYearFilters(), [state.tradesYear]: pair };
    store('year-filters', JSON.stringify(state.yearFilters));
  } catch (e) {
    /* the filter simply will not persist; this page keeps it */
    state.yearFilters = { ...state.yearFilters, [state.tradesYear]: pair };
  }
}

/**
 * The one way the Trades tab's year changes: a tab, `showTrade` following a
 * trade, or `tradesView` falling back from a year with no trades left. The
 * chips go with it, so each year opens on its own.
 */
function setTradesYear(year) {
  if (year === state.tradesYear) return;
  state.tradesYear = year;
  try {
    // As saved now: another tab may have set this year's chips since load.
    state.yearFilters = { ...state.yearFilters, ...readYearFilters() };
  } catch (e) {
    /* this page's own copy stands */
  }
  const kept = state.yearFilters[year];
  state.filter = kept?.status ?? [];
  state.platformFilter = kept?.platforms ?? [];
}

/** Whether a trade's status is in a list of status chips ([] is All). */
function statusIn(t, keys) {
  const statuses = keys.flatMap((f) => FILTER_STATUSES[f] || []);
  return statuses.length === 0 || statuses.includes((t.derived || derive(t)).status);
}

/** Whether a trade's platform is in a list of platform chips ([] is All). */
const platformIn = (t, keys) => keys.length === 0 || keys.includes(platformKey(t));

/** Whether a trade is in the filter: both rows, as pressed, or as the chips'
 *  own counts ask them, one row's chip with the other row as it stands. */
function inFilter(t, status = state.filter, platforms = state.platformFilter) {
  return statusIn(t, status) && platformIn(t, platforms);
}

/**
 * Before following a trade to its page - a new one, or one whose save may
 * have changed its status - widen the filter if it would hide that trade.
 * Otherwise the row opened, the toast said saved, and the trade was nowhere
 * on screen.
 */
function showTrade(id) {
  const t = state.trades.find((x) => x.id === id);
  // First to a year it was active in, when the one shown would hide it: a new
  // trade dated in a past year and repaid then, or a repayment moved back. The
  // latest such year - this one while it is open, else the one it was repaid in.
  // Before the chips: a year brings its own (`setTradesYear`), so chips
  // widened first were swapped for ones that could hide the trade again.
  const today = todayISO();
  if (t && state.tradesYear !== 'all' && !activeInYear(t, state.tradesYear, today)) {
    const current = today.slice(0, 4);
    setTradesYear(
      activeInYear(t, current, today) || !stages(t).repaid ? current : String(t.repay_date).slice(0, 4),
    );
  }
  // Each row widened only if it is the one hiding the trade: a new Kamino
  // trade under Kamino and Closed lets Closed go and keeps Kamino.
  if (t && !statusIn(t, state.filter)) {
    state.filter = [];
    saveFilter();
  }
  if (t && !platformIn(t, state.platformFilter)) {
    state.platformFilter = [];
    savePlatformFilter();
  }
}

/**
 * The Trades tab's year, from `yearView` in lib/calc.js: `rows`, the trades
 * active in it, as they are now (the table, the chips, the pager); `snapshot`,
 * the same trades as they stood at `end` (the hero's tiles). Every part of the
 * tab reads it, so the table and the tiles cannot describe different years. A
 * year no longer in the ledger (its last trade deleted) falls back to the
 * current one, which is always there.
 */
function tradesView() {
  const today = todayISO();
  if (state.tradesYear !== 'all' && !tradeYears(state.trades, today).includes(state.tradesYear)) {
    setTradesYear(today.slice(0, 4));
  }
  return yearView(state.trades, state.tradesYear, today);
}

/** The year shown, in words: "2025", or "the ledger" on All. */
const tradesYearWords = () => (state.tradesYear === 'all' ? 'the ledger' : state.tradesYear);

/**
 * The trades in the order the table should show them.
 *
 * Works on a copy: state.trades stays exactly as the server sent it, because
 * summarize() and summaryReport() read it whole for the hero tiles and the
 * Stats view, and neither should notice this feature exists.
 *
 * A row with no value for the column sorts last in BOTH directions. Ascending
 * by net gain should not fill the first page with open trades that have no gain
 * to rank; they belong at the end either way.
 */
function sortedTrades() {
  const { key, dir } = state.sort;
  const read = SORT_KEYS[key] || SORT_KEYS.trade;
  const value = (t) => {
    const v = read(t, t.derived || derive(t));
    return v === undefined || v === null || (typeof v === 'number' && !Number.isFinite(v))
      ? null
      : v;
  };

  return [...state.trades].sort((a, b) => {
    const va = value(a);
    const vb = value(b);
    if (va === null && vb === null) return b.id - a.id;
    if (va === null) return 1;
    if (vb === null) return -1;
    const cmp = Array.isArray(va)
      ? va[0] - vb[0] || va[1] - vb[1]
      : typeof va === 'string'
        ? va < vb
          ? -1
          : va > vb
            ? 1
            : 0
        : va - vb;
    // Ties break on id so the order is stable and a re-render never reshuffles
    // rows that compare equal.
    return cmp === 0 ? b.id - a.id : dir === 'asc' ? cmp : -cmp;
  });
}

/** The History table's rows: sorted, then narrowed to the year shown and to
 *  both rows of chips, status and platform. The pager counts these, so its
 *  pages and "1-10 of N" are the filter's. */
const tableTrades = () => {
  const ids = new Set(tradesView().rows.map((t) => t.id));
  return sortedTrades().filter((t) => ids.has(t.id) && inFilter(t));
};

const pageCount = (total) => Math.max(1, Math.ceil(total / PAGE_SIZE));

/**
 * The page a given trade currently falls on. Creating a trade opens it, and
 * under any sort but the default it may not be on the page being looked at, so
 * the row would expand somewhere the user cannot see.
 */
function pageOfTrade(id) {
  const i = tableTrades().findIndex((t) => t.id === id);
  return i < 0 ? state.page : Math.floor(i / PAGE_SIZE) + 1;
}

/** Whether the open stage form's row is in the table, on the given page. */
function editorOnPage(page) {
  if (!state.editing) return false;
  const i = tableTrades().findIndex((t) => t.id === state.editing.id);
  return i >= 0 && Math.floor(i / PAGE_SIZE) + 1 === page;
}

/**
 * Back to page 1 once the table's rows or their order change - a sort, a
 * year, a chip - keeping an open stage form whose row is on it. A form whose
 * row has left that page closes rather than stranding its draft; closing it
 * whatever its row did threw away the figures typed into a row still on
 * screen, the first one under a new sort as under a chip.
 */
function toFirstPage() {
  state.page = 1;
  if (!editorOnPage(1)) state.editing = null;
}

/**
 * Two tables paginate now, and they sit on different views. The markup is
 * shared verbatim; only which counter it reads and what it scrolls back to
 * differ, so those are the two things named here.
 */
const PAGERS = {
  trades: { key: 'page', mount: 'table-mount', label: 'Trade pages' },
  alerts: { key: 'alertsPage', mount: 'alerts-mount', label: 'Alert pages' },
};

const pageOf = (scope) => state[PAGERS[scope].key];
const setPage = (scope, n) => {
  state[PAGERS[scope].key] = n;
};

/** Keep the page inside the range, so deleting the last row of the last page
 *  lands on the one before it rather than on an empty table. */
function clampPage(total, scope = 'trades') {
  setPage(scope, Math.min(Math.max(1, pageOf(scope)), pageCount(total)));
  return pageOf(scope);
}

/**
 * Which page numbers to draw. Beyond seven pages it keeps the first, the last
 * and the current with one either side, so the pager can never wrap onto a
 * second row however long the ledger gets.
 */
function pageItems(pages, current) {
  if (pages <= 7) return Array.from({ length: pages }, (_, i) => i + 1);
  const out = [1];
  const from = Math.max(2, current - 1);
  const to = Math.min(pages - 1, current + 1);
  if (from > 2) out.push('gap');
  for (let i = from; i <= to; i += 1) out.push(i);
  if (to < pages - 1) out.push('gap');
  out.push(pages);
  return out;
}

function pager(total, scope = 'trades') {
  const pages = pageCount(total);
  // Nothing appears until the table is actually long enough to need it.
  if (pages <= 1) return '';
  const current = pageOf(scope);
  const step = (to, label, glyph, disabled) =>
    `<button class="pager__btn" type="button" data-page="${to}" data-page-scope="${scope}" aria-label="${label}"${
      disabled ? ' disabled' : ''
    }>${glyph}</button>`;

  const numbers = pageItems(pages, current)
    .map((n) =>
      n === 'gap'
        ? '<span class="pager__gap" aria-hidden="true">&hellip;</span>'
        : `<button class="pager__btn ${n === current ? 'is-active' : ''}" type="button" data-page="${n}" data-page-scope="${scope}" aria-label="Page ${n}"${
            n === current ? ' aria-current="page"' : ''
          }>${n}</button>`,
    )
    .join('');

  const first = (current - 1) * PAGE_SIZE + 1;
  const last = Math.min(current * PAGE_SIZE, total);

  return `<nav class="pager" aria-label="${PAGERS[scope].label}">
    <span class="pager__count">${first}-${last} of ${total}</span>
    <span class="pager__nums">
      ${step(current - 1, 'Previous page', '&lsaquo;', current === 1)}
      ${numbers}
      ${step(current + 1, 'Next page', '&rsaquo;', current === pages)}
    </span>
  </nav>`;
}

/** A column header that can be clicked or tabbed to. */
function sortHeader(key, extraClass = '') {
  const active = state.sort.key === key;
  const aria = active ? (state.sort.dir === 'asc' ? 'ascending' : 'descending') : 'none';
  return `<th class="${extraClass}" aria-sort="${aria}">
    <button class="th-sort ${active ? 'is-active' : ''}" type="button" data-sort="${key}">
      ${SORT_LABELS[key]}<span class="th-sort__caret" aria-hidden="true"></span>
    </button>
  </th>`;
}

/**
 * Below 760px the table becomes cards and the header row is hidden, so the
 * sort buttons are unreachable. A plain select stands in for them there.
 */
function sortControl() {
  const opts = Object.keys(SORT_KEYS)
    .map((k) => `<option value="${k}"${k === state.sort.key ? ' selected' : ''}>${SORT_LABELS[k]}</option>`)
    .join('');
  return `<div class="sortbar">
    <label class="sortbar__label" for="sort-by">Sort by</label>
    <div class="control control--select"><select id="sort-by" data-sort-select>${opts}</select></div>
    <button class="btn btn--sm" type="button" data-sort-dir
      aria-label="${state.sort.dir === 'asc' ? 'Ascending' : 'Descending'} - reverse the sort order">
      ${state.sort.dir === 'asc' ? '&uarr; Ascending' : '&darr; Descending'}
    </button>
  </div>`;
}

/** Switching column starts descending, which is the useful way round for money
 *  and for dates. Clicking the column already sorted flips it. */
function applySort(key) {
  if (!SORT_KEYS[key]) return;
  state.sort =
    state.sort.key === key
      ? { key, dir: state.sort.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: 'desc' };
  saveSort();
  toFirstPage();
  render();
}

/* ------------------------------------------------------------------ state */

// The year the Trades tab opens on, and every year's chips, read before the
// state they seed.
const BOOT_YEAR = todayISO().slice(0, 4);
const BOOT_FILTERS = loadYearFilters(BOOT_YEAR);

const state = {
  view: 'trades',
  // Set when the first load of the ledger failed, so nothing draws it as empty.
  loadFailed: false,
  draft: null,
  trades: [],
  // False until the first load lands. Until then `trades` is empty because
  // nothing has been read, not because nothing is there, and the views said
  // "Nothing to summarize yet" and Closed trades 0 over a full ledger.
  loaded: false,
  // Every trade whose stages are showing. A set rather than one id: opening a
  // trade used to collapse whichever was open, so two could never be compared
  // side by side.
  openIds: new Set(),
  editing: null, // { id, stage }
  creating: false,
  // The column is remembered between visits, the page deliberately is not:
  // coming back to a ledger you have not looked at today and landing on page 4
  // of it is disorienting.
  sort: loadSort(),
  // History's two rows of chips, per year of the Trades tab (`loadYearFilters`):
  // the status row, its platform row under it, both the year shown's.
  yearFilters: BOOT_FILTERS,
  filter: BOOT_FILTERS[BOOT_YEAR]?.status ?? [],
  platformFilter: BOOT_FILTERS[BOOT_YEAR]?.platforms ?? [],
  // Which of the folding Stats cards are open (`FOLDING_CARDS`), remembered
  // in this browser. They start collapsed.
  statsOpen: loadStatsOpen(),
  // The summary tiles' figures hidden (`loadPrivacy`), on Trades and Stats.
  privacy: loadPrivacy(),
  page: 1,
  // Price alerts, keyed by trade id, plus what the server knows about where an
  // alert would go and what each market last cost (keyed by `MARKETS`). Every one
  // are fetched once at boot and kept in step by the writes themselves, so a
  // card can read them synchronously while it renders.
  alerts: {},
  alertConfig: null,
  alertPrices: {},
  // Every alert ever set, for the Alerts view. Null until that view has been
  // opened once, which is what lets the table tell "not fetched yet" from
  // "there are none".
  alertLog: null,
  alertLogError: null,
  alertsPage: 1,
  // What each market costs, keyed by `MARKETS`, for the ticker in the header
  // (BTC, ETH, SOL and PSOL only, `TICKER_MARKETS`) and every estimate. Deliberately not `alertPrices` above: that one belongs to
  // the alert window, is refreshed on its own by `loadAlerts({ refresh: true
  // })`, and arrives through a call that also rewrites `state.alerts`. Polling
  // for a header figure through that would put a second writer on the
  // armed-alert map for no reason.
  prices: {},
  // Today's exchange rate per borrowed coin that is not a dollar, for the
  // estimate under Open positions and nothing else: no stored figure is ever
  // converted with it. Filled by `loadFxNow`.
  fxNow: {},
  // The year tab open on the Stats view: '2026', 'all', or null for the newest
  // year. Kept for the session only, like the page number, and checked against
  // the ledger on every render because a delete can take a year's last trade.
  statsYear: null,
  // The Trades tab's year: '2026', or 'all'. The current year on every load,
  // as the brief asks, and the hero's tiles follow it on every view.
  tradesYear: BOOT_YEAR,
  // Each past year's close, from /api/year-end: `{ prices, fx, problems }`,
  // `{ loading }` while asked for, or `{ failed, at }`. The tiles value that
  // year's open positions at these, never at today's prices.
  yearEnd: {},
  // The day the Stats view was last drawn for, which Export CSV reuses.
  statsAsOf: null,
  // The addresses kept on the Wallets tab. Null until they are first read,
  // as `alertLog` is, so the table can tell "not read yet" from "none".
  wallets: null,
  walletsError: null,
  // The wallet being renamed: `{ id, value, base }`, what is typed and the name
  // it had when Rename was pressed. Kept here rather than read off the input,
  // because a price landing redraws the view and the input with it.
  walletRename: null,
  // Wallets > Onchain Data. The hash behind each stage, `{ [tradeId]: { [stage]:
  // { hash, source, found_at } } }`, null until read; the rows expanded there;
  // the searches on the wire and the last answer of one that found nothing (or
  // found one of several), by `tradeId:stage`; and a hash being pasted, by the
  // same key - in state, since a price landing redraws the view.
  stageTxs: null,
  // Get onchain data while it runs: counts, what was not found, and whether
  // Stop was pressed. Null when no scan is running.
  simScan: null,
  // The wallet groups opened there, by group key (`w<id>`, or `none`). They
  // start closed on every load, as asked, and stay as set across the redraw
  // every price triggers; unlike the Stats cards, nothing is remembered.
  simGroupsOpen: new Set(),
  simOpenIds: new Set(),
  txBusy: new Set(),
  txNote: {},
  txPaste: {},
  // A paste refused, by key, so its reason outlives the redraws a scan or a
  // price makes - written into the form alone, it was gone within a second.
  txPasteError: {},
  // Each stored hash checked against its transaction, by key: `{ hash, basis,
  // r }`, the server's answer for that hash and those figures (`txCheckOf`);
  // the checks on the wire; and the chain's figures being saved (Use).
  txCheck: {},
  txChecking: new Set(),
  txUsing: new Set(),
};

/* --------------------------------------------------------------- api calls */

// `background`: asked by a timer, not by the reader (the price poll and what
// rides it), so the server does not count it as use of the session: polled
// alive, a page left open on a screen was never signed out for being idle.
async function api(path, { background = false, ...options } = {}) {
  const who = accountId();
  let res;
  try {
    res = await fetch(path, {
      headers: {
        'Content-Type': 'application/json',
        ...(who == null ? {} : { 'X-Account': String(who) }),
        ...(background ? { 'X-Background': '1' } : {}),
      },
      // These are live figures. Never let the browser answer from its cache, or
      // the ledger can show numbers that were already superseded.
      cache: 'no-store',
      ...options,
    });
  } catch {
    // No answer at all: the browser's own words ("Failed to fetch", "Load
    // failed") were printed as they were under Settings' forms and cards.
    // Still no `status`, so a caller that words this case itself goes on
    // telling it from a refusal.
    throw new Error('Could not reach the server. Check your connection, then try again.');
  }
  // Whose session answered (`requireUser`), for a page that could not read it
  // from /api/me: see `accountId`.
  noteAccount(res.headers.get('X-Account'));
  if (res.status === 204) return null;
  const body = await res.json().catch(() => ({}));
  // Signed out underneath the page - the session expired, or was ended from
  // another device - so to sign-in, coming back to this view after.
  // Replaced, not assigned: Back to an entry of this page only came here again.
  // Another account signed in on another tab: this page is that one's now.
  if (res.status === 401 && body.switched) location.reload();
  else if (res.status === 401 && body.auth) {
    location.replace(`/login?next=${encodeURIComponent(location.pathname + location.hash)}`);
  }
  if (!res.ok) {
    // A reply with no words of the server's own - the proxy's page while the
    // app restarts - read "Request failed.", which says nothing of trying again.
    const err = new Error(body.error || (res.status >= 500 ? 'The server could not answer just now. Try again in a moment.' : 'Request failed.'));
    err.field = body.field;
    // Carried so a caller can tell "there was nothing there" from "the request
    // did not get through", which are the same sentence otherwise.
    err.status = res.status;
    // A 409 sends the row as it is now, for the form to be shown against.
    err.current = body.current;
    // A 403 that asks the reader to prove it is them again (Settings).
    err.reauth = Boolean(body.reauth);
    // Another account's session: the page is already reloading (above).
    err.switched = res.status === 401 && Boolean(body.switched);
    throw err;
  }
  return body;
}

// The server's `derived` block is a snapshot taken when the request was served.
// A tab left open across midnight kept showing the day count and the accrued
// interest from page load, so drop it and recompute from the shared module.
const withoutDerived = ({ derived, ...row }) => row;

/**
 * Reload the ledger, discarding a reply that is already out of date.
 *
 * Two of these can be in flight at once, and one of them can be older than
 * what is on screen: **Fetch rates** reloads the whole ledger, and a stage
 * saved while that is away answers first and writes itself into `state.trades`
 * directly. The reload was issued against the ledger as it stood before that
 * save, so letting it land put the row back the way it was and left it there
 * until the page was reloaded, with no error and nothing to suggest the save
 * had not taken. The server had it right the whole time.
 *
 * `loadSeq` drops a reply a newer load has overtaken; `writeSeq` drops one
 * that a write superseded while it was on the wire.
 */
let loadSeq = 0;
let writeSeq = 0;

async function loadTrades({ background = false } = {}) {
  const seq = ++loadSeq;
  const wroteAt = writeSeq;
  // The rows alone (`?derived=0`): the figures are worked out here, so the
  // server's were derived and sent only to be dropped.
  const rows = (await api('/api/trades?derived=0', { background })).map(withoutDerived);
  if (seq !== loadSeq || wroteAt !== writeSeq) return false;
  state.trades = rows;
  state.loaded = true;
  // A load that works ends a failed one. Left set, a trade created after a
  // failed boot was saved, toasted, and never drawn: every render still
  // returned early with "Could not load the ledger".
  state.loadFailed = false;
  // Not awaited: the ledger draws now and the estimate follows the rate. A new
  // euro position asks at once, anything else at most every half hour.
  loadFxNow().catch(() => {});
  return true;
}

/**
 * The alerts, in their own request rather than riding along on each trade row.
 *
 * `/api/trades` is fetched again after every single write, and an alert is
 * read by one card on one row; taxing every load for it would be the wrong
 * trade. The configuration and the prices have no home on a trade row at
 * all, and this is the only call that needs them.
 *
 * Nothing here is refetched after a save. The write answers with the alert it
 * just stored, which is put straight into `state.alerts`, so there is no
 * second reply that can arrive late and undo it.
 */
// Guarded as `loadAlertLog` is (below): the boot's read and a bell's can be
// in flight together, and a reply overtaken by a newer read, or landing
// after a save or delete wrote the map, would put back the goals it read.
let alertsSeq = 0;

async function loadAlerts({ refresh = false } = {}) {
  const seq = ++alertsSeq;
  const wroteAt = alertWriteSeq;
  const body = await api(`/api/alerts${refresh ? '?refresh=1' : ''}`);
  // The same quotes, so the header cannot disagree with the window in front of
  // it. Opening the bell asks for a price no more than a minute old while the
  // ticker settles for five, so this call is regularly the fresher of the two
  // - and the header was left showing the older figure until its next poll.
  // `adoptQuotes` keeps only what is newer, so even an overtaken reply may.
  adoptQuotes(body.prices);
  if (seq !== alertsSeq) return;
  state.alertConfig = body.config || null;
  state.alertPrices = body.prices || {};
  if (wroteAt !== alertWriteSeq) return;
  state.alerts = body.alerts || {};
}

/**
 * The whole log, for the Alerts view. Its own call: `/api/alerts` is fetched at
 * boot and every time the alert window opens, and with `refresh` it goes to the
 * price service - which a table of past alerts has no business triggering.
 *
 * Guarded the same way `loadTrades` is, and for the same reason. This runs on
 * every visit to the view, so one of these is in flight for as long as the
 * round trip takes, and a delete landing inside that window was undone by the
 * reply: the row came back on screen, deleted from the database, and pressing
 * Delete on it again answered 404 - which this app reads as "already gone" and
 * reports as a second successful removal.
 */
let alertLogSeq = 0;
let alertWriteSeq = 0;

async function loadAlertLog({ background = false } = {}) {
  const seq = ++alertLogSeq;
  const wroteAt = alertWriteSeq;
  try {
    const rows = (await api('/api/alerts/log', { background })).alerts || [];
    // Overtaken by a newer load, or superseded by a write made while this was
    // on the wire. Either way this answer describes a list that no longer is.
    if (seq !== alertLogSeq || wroteAt !== alertWriteSeq) return;
    state.alertLog = rows;
    // The log is a superset of the armed map, so rebuild that from the same
    // answer rather than leaving it as it was at boot. An alert that fired
    // while this tab sat open read FIRED here and a lit bell on the trade -
    // one page saying two things about one alert - until the window was
    // opened or the page reloaded.
    state.alerts = Object.fromEntries(
      rows.filter((a) => a.status === 'armed').map((a) => [a.tradeId, a]),
    );
    state.alertLogError = null;
  } catch (err) {
    // Whatever was on screen is left there. A refresh that could not get
    // through should not blank a table that is still true.
    if (seq !== alertLogSeq) return;
    // No status means the request never got a reply, and the browser's own
    // "Failed to fetch" says nothing useful - the wording removeAlert and
    // deleteAllAlerts already use for that case.
    state.alertLogError = err.status ? err.message : 'Could not reach the server.';
  }
}

/**
 * The addresses, for the Wallets tab, the Borrowed cards and the pickers. Read
 * at boot and on every visit to the tab, as the Alerts log is, and
 * guarded the same way: a delete or a rename landing while this is on the wire
 * would otherwise be undone on screen by its reply.
 */
let walletSeq = 0;
let walletWriteSeq = 0;

async function loadWallets() {
  const seq = ++walletSeq;
  const wroteAt = walletWriteSeq;
  try {
    const rows = (await api('/api/wallets')).wallets || [];
    if (seq !== walletSeq || wroteAt !== walletWriteSeq) return;
    state.wallets = rows;
    state.walletsError = null;
    // Deleted in another tab while it was being renamed here: its form goes too.
    if (state.walletRename && !rows.some((w) => w.id === state.walletRename.id)) state.walletRename = null;
  } catch (err) {
    // A list already on screen stays: a refresh that could not get through
    // does not make it untrue.
    if (seq !== walletSeq) return;
    state.walletsError = err.status ? err.message : 'Could not reach the server.';
  }
}

/**
 * The stored transaction hashes, for Onchain Data. Guarded as the wallets are:
 * a find, a paste or a clear landing while this is on the wire would
 * otherwise be undone on screen by its reply.
 */
let txSeq = 0;
let txWriteSeq = 0;

async function loadStageTxs() {
  const seq = ++txSeq;
  const wroteAt = txWriteSeq;
  try {
    const map = await api('/api/stage-txs');
    if (seq !== txSeq || wroteAt !== txWriteSeq) return;
    state.stageTxs = map || {};
  } catch {
    // A list on screen stays; with none yet, the cards offer the search.
    if (seq === txSeq && state.stageTxs === null) state.stageTxs = {};
  }
}

/* --------------------------------------------------------- price ticker */

/**
 * What BTC, ETH, SOL and PSOL cost (`TICKER_MARKETS`), in the header, on every tab.
 *
 * Its own endpoint and its own slice of state. `/api/alerts` carries the armed
 * alert map and the Telegram configuration and has no change windows on it at
 * all, so polling that for a price would fetch three things to read one - and
 * would put a repeating writer on `state.alerts`, which has no sequence guard.
 */
let priceSeq = 0;
let priceTimer = null;

/** The cadence the server asks for; replaced by the figure it serves. */
let pricePollMs = 300_000;

/**
 * How old a price may be and still count as fresh (`freshPrice` in alerts.js),
 * as /api/prices serves it; null until it has.
 */
let priceFreshMs = null;

/**
 * Whether a quote is too old to estimate on without saying so: the server's
 * `stale` when it answered, or its age since - counted on this page's clock from
 * when it arrived (`heldSince`), so a clock set apart from the server's moves
 * nothing - past the same window. `stale` alone held its answer for good: a page
 * whose polls stopped getting through estimated on an hours-old price with no
 * "old price" chip, while only the ticker's title said how old it was.
 */
function quoteStale(q) {
  if (q.stale) return true;
  const age = q.ageMs + (Date.now() - q.heldSince);
  return isNum(priceFreshMs) && Number.isFinite(age) && age > priceFreshMs;
}

/** When the figures on screen were fetched, for deciding whether to ask again. */
let quotesAt = 0;

/** What `t`'s market costs now, from the ticker's quotes, or null. */
const priceNow = (t) => {
  const p = state.prices[marketOf(t)]?.price;
  return isNum(p) ? p : null;
};

/** Every market's price as a plain number, keyed by `MARKETS`, for `openGainsUsd`. */
const priceMap = () => Object.fromEntries(MARKETS.map((m) => [m, state.prices[m]?.price ?? null]));

/**
 * Take each market's quote from whichever call brought it, keeping the newer.
 *
 * Both `/api/prices` and `/api/alerts` read the same server-side cache, so they
 * agree - except at boot, where they are in flight together and the first may
 * go to the price service while the second answers from the cache it has not
 * refreshed yet. Letting the older one land last put the header back to the
 * price it had a moment earlier. Market by market, since one can come back
 * while the other does not.
 */
function adoptQuotes(quotes) {
  if (!quotes) return;
  let changed = false;
  for (const market of MARKETS) {
    const quote = quotes[market];
    if (!quote) continue;
    const mine = state.prices[market];
    // A priced quote is never replaced by an unpriced one. On a database with
    // no cached price yet, /api/alerts reads the cache and answers with nothing
    // while /api/prices goes and fetches - so whichever way round the two land,
    // the figure wins over the blank.
    if (!isNum(quote.price) && isNum(mine?.price)) continue;
    const at = Date.parse(quote.fetchedAt ?? '');
    const held = Date.parse(mine?.fetchedAt ?? '');
    // "Older" as the server's clock has it: the incoming quote's fetch time
    // plus its age is the server's now. A held quote stamped later than that,
    // past `ageOf`'s minute of slack, was stamped ahead of the clock - a
    // database copied from a machine ahead, or a clock stepped back - and
    // used to win every comparison: the banner and every estimate froze on it
    // for as long as the tab stayed open.
    const serverNow = Number.isFinite(at) && Number.isFinite(quote.ageMs) ? at + quote.ageMs : null;
    const heldAhead = serverNow !== null && Number.isFinite(held) && held > serverNow + 60_000;
    if (Number.isFinite(at) && Number.isFinite(held) && at < held && !heldAhead) continue;
    state.prices[market] = { ...quote, heldSince: Date.now() };
    changed = true;
  }
  if (!changed) return;
  quotesAt = Date.now();
  renderTicker();
  redrawEstimates();
}

/**
 * Every figure estimated at the ticker's prices, and its "old price" note.
 * The Open positions tile values what is held at these prices, so a new quote
 * moves its estimate, and the first one is what fills it in at all. Only once
 * the tiles are up: a quote landing before the trades would otherwise draw a
 * ledger of zeros that the trades then replace.
 */
function redrawEstimates() {
  if (document.getElementById('hero-stats')?.childElementCount) renderHeroStats();
  refreshStatsOverview();
  refreshEstimateCells();
}

/**
 * Pick up rates the server filled in by itself (`startFxRefresher` in fx.js).
 *
 * Rides the price poll, at most every fifteen minutes, and only while some trade
 * is waiting on a rate - missing, or a stand-in the ECB may have replaced.
 * Redrawn only when a rate actually changed, and not under someone's hands
 * (`underUsersHands`): what is on screen stays, and the next render draws the
 * new figures anyway.
 */
let ratePollAt = 0;
const RATE_POLL_MS = 15 * 60_000;

const rateSignature = (trades) =>
  trades.map((t) => FX_STAGES.map((s) => `${t[`${s}_fx`]}@${t[`${s}_fx_date`]}`).join()).join('|');

async function pickUpServerRates() {
  if (state.loadFailed || Date.now() - ratePollAt < RATE_POLL_MS) return;
  const waiting = state.trades.some((t) => {
    const d = derive(t);
    return !d.fxComplete || d.fxProvisional?.length > 0;
  });
  if (!waiting) return;
  ratePollAt = Date.now();
  const before = rateSignature(state.trades);
  if (!(await loadTrades({ background: true }))) return;
  if (rateSignature(state.trades) === before) return;
  // Stats has nothing to type into - year tabs, fold buttons, the export
  // buttons, each kept by its key through the redraw (`setKeepingFocus`) - so
  // only an open dialog holds it back. Held back whenever focus was on a year
  // tab or a fold, which is nearly always, its cards stayed on the old rates
  // under a hero already showing the new ones, and nothing redrew them.
  if (state.view === 'stats' ? document.querySelector('dialog[open]') : underUsersHands()) return;
  render();
}

/**
 * While a goal is armed, read the alerts again on the price poll, so one
 * that fires shows as fired. Read only at boot, on a visit and on a return to
 * the tab, a tab left in view kept a fired goal ARMED in the Alerts table and
 * its bell lit on the trade until it was reloaded. Redrawn only when
 * something changed, and not under someone's hands (a form, a dialog, focus
 * in the table): then at the next poll that finds the page free.
 */
let alertsChanged = false;
const alertsSignature = () =>
  JSON.stringify((state.alertLog ?? []).map((a) => [a.id, a.status, a.firedAt, a.lastError]));

async function pickUpFiredAlerts() {
  if (!alertsChanged && Object.keys(state.alerts ?? {}).length === 0) return;
  const before = alertsSignature();
  await loadAlertLog({ background: true });
  if (alertsSignature() !== before) alertsChanged = true;
  if (!alertsChanged || document.querySelector('dialog[open]')) return;
  if (state.view === 'alerts') {
    alertsChanged = false;
    redrawAlerts();
    return;
  }
  // The bell and the Bought card's Alert line are only ever on screen inside
  // an open trade, which holds the full redraw back - so a goal fired while
  // its trade was open went on reading "Price alert at SOL $170.00" for good.
  // Those two are redrawn in place; the rest waits for the next render.
  if (underUsersHands()) {
    refreshAlertMarks();
    return;
  }
  alertsChanged = false;
  render();
}

/**
 * Each bell on screen, and the Alert line of the Bought card it sits on,
 * redrawn from `state.alerts` without touching the forms around them.
 */
function refreshAlertMarks() {
  for (const bell of document.querySelectorAll('[data-alert-trade]')) {
    const t = state.trades.find((x) => String(x.id) === bell.dataset.alertTrade);
    if (!t) continue;
    const d = derive(t);
    // The bell's own card: a long's Bought, a short's Sold. Always Bought's,
    // a short's Sold card was redrawn with its buy-back's rows - "no rate",
    // "not recorded" - and lost its sale and its Alert line.
    const rows = bell.closest('article.stage')?.querySelector(':scope > dl.stage__rows');
    if (rows) setKeepingFocus(rows, stageSummary(openingStage(t), t, d));
    const holder = document.createElement('div');
    holder.innerHTML = alertBell(t, d);
    const fresh = holder.firstElementChild;
    if (!fresh) continue;
    const focused = document.activeElement === bell;
    bell.replaceWith(fresh);
    if (focused) fresh.focus({ preventScroll: true });
  }
}

async function loadPrices() {
  const seq = ++priceSeq;
  try {
    const body = await api('/api/prices', { background: true });
    if (seq !== priceSeq) return;
    if (Number.isFinite(body?.pollMs) && body.pollMs >= 30_000) pricePollMs = body.pollMs;
    if (Number.isFinite(body?.freshMs) && body.freshMs > 0) priceFreshMs = body.freshMs;
    adoptQuotes(body?.prices);
    // Rides the same poll, so a tab left open past the ECB's publication
    // picks today's rate up. It throttles itself to every half hour.
    loadFxNow().catch(() => {});
    pickUpServerRates().catch(() => {});
    pickUpFiredAlerts().catch(() => {});
  } catch (err) {
    /*
     * The figure is left exactly as it was. A price lookup that could not get
     * through is not news, and a header that turns into an error message every
     * time the network hiccups is worse than one showing a figure from ten
     * minutes ago.
     *
     * Re-rendered all the same, which rewrites nothing but the tooltip: that
     * is where the age is stated, and a service that has stopped answering is
     * precisely when the age stops being what it was and starts mattering.
     * The estimates too, so one on a price aged past the freshness window
     * says "old price" (`quoteStale`): nothing else redraws them while no
     * quote gets through.
     */
    if (seq === priceSeq) {
      renderTicker();
      redrawEstimates();
    }
  }
}

/**
 * Today's rate for every coin an open position was borrowed in, so the estimate
 * under Open positions can mark a euro loan the way it marks the ETH or BTC: at today's
 * figure.
 *
 * The server resolves it, from the ECB's daily rate it already caches - there
 * is no live quote, and the estimate is rough enough not to want one. Asked at
 * most every half hour: today's rate is provisional until the ECB publishes, so
 * the server goes past its cache for it each time it is asked.
 *
 * A rate that could not be had keeps the one already held, and with none the
 * trade's own stored rates stand in (see `openGainsUsd`).
 */
let fxNowSeq = 0;
let fxNowAt = 0;
const FX_NOW_MS = 30 * 60_000;

async function loadFxNow() {
  const wanted = [
    ...new Set(
      state.trades
        .filter((t) => !isUsdPegged(t.borrow_currency) && hasEstimate(derive(t)))
        .map((t) => t.borrow_currency),
    ),
  ];
  const due = Date.now() - fxNowAt >= FX_NOW_MS;
  if (!wanted.length || (!due && wanted.every((c) => isNum(state.fxNow[c])))) return;
  const seq = ++fxNowSeq;
  fxNowAt = Date.now();
  const today = todayISO();
  const got = await Promise.all(
    wanted.map((c) =>
      api(`/api/fx/rate?currency=${encodeURIComponent(c)}&date=${today}`, { background: true })
        .then((body) => [c, body?.rate])
        .catch(() => [c, null]),
    ),
  );
  // A newer ask overtook this one; its answer is the one to keep.
  if (seq !== fxNowSeq) return;
  for (const [c, rate] of got) if (isNum(rate) && rate > 0) state.fxNow[c] = rate;
  if (document.getElementById('hero-stats')?.childElementCount) renderHeroStats();
  refreshStatsOverview();
  refreshEstimateCells();
}

/**
 * Only the windows that came back.
 *
 * CoinGecko leaves one null now and then, and an empty badge says less than a
 * shorter row - the same call `priceText` makes for the Telegram report.
 */
const TICKER_WINDOWS = [
  ['1h', 'change1h'],
  ['24h', 'change24h'],
  ['7d', 'change7d'],
];

/**
 * A row per market, in `TICKER_MARKETS` order (BTC, ETH, SOL, PSOL), each with its own windows. A market with no
 * price has no row; with neither the mount is emptied, and it is `display:
 * none` while it is empty, so a price that never arrives leaves no gap behind.
 */
function renderTicker() {
  const mount = document.getElementById('price-ticker');
  if (!mount) return;

  const rows = TICKER_MARKETS.map((market) => [market, state.prices[market]])
    .filter(([, q]) => q && isNum(q.price))
    .map(([market, q]) => {
      // Every space in here is real, not indentation: the gaps between these
      // are drawn by flex, so with the markup packed tight the whole row reads
      // as `ETH: $3,000.001h+1.4%24h-1.5%` when it is copied, and to a screen
      // reader. Flex drops whitespace between items and trims it inside them,
      // so none of it reaches the screen.
      const chips = TICKER_WINDOWS.filter(([, key]) => isNum(q[key]))
        .map(
          ([label, key]) =>
            `<span class="ticker__chip ticker__chip--${pctClass(q[key], 1)}" data-window="${label}"><span class="ticker__win">${label}</span> ${signedPct(q[key], 1)}</span>`,
        )
        .join(' ');
      // A native title, not the CSS tooltip: this is a footnote nobody needs
      // and the bubble would be drawn over the page on every hover of the
      // header.
      //
      // It states the age rather than promising a cadence. "Updates every few
      // minutes" is not something this can know: a hidden tab is not polling,
      // and a price service that has stopped answering leaves the figure where
      // it is. Measured from the timestamp against the clock now, not from the
      // `ageMs` the server put in the reply: that figure was true when it was
      // written and goes stale sitting in a tab, which is exactly the case the
      // title is for.
      // The tip on the price, not the row: the row is `display: contents`, so a
      // bubble of its own would be laid out as one more cell of the grid.
      return `<div class="ticker__row" data-market="${market}"><span class="ticker__price" data-tip="${esc(tickerTitle(market))}">${market}: ${usd(q.price)}</span> ${chips}</div>`;
    });

  mount.innerHTML = rows.join('');
}

/** A ticker row's tip: what the price is and how old, as of now. */
const tickerTitle = (market) => `${market} price, fetched ${fetchedAgo(state.prices[market]?.fetchedAt)}.`;

/**
 * Rewrite the ticker's titles just before one is shown. Written once per
 * poll, they went on saying "less than a minute ago" for the whole five
 * minutes - the staleness the age is measured from the clock to avoid.
 */
function refreshTickerTitles() {
  for (const row of document.querySelectorAll('#price-ticker .ticker__row[data-market]')) {
    const price = row.querySelector('.ticker__price');
    if (price) price.dataset.tip = tickerTitle(row.dataset.market);
  }
}

/**
 * "12 minutes ago", or "at an unknown time" for a fetch time ahead of the
 * clock by more than `ageOf`'s minute of slack: a negative age used to read
 * "less than a minute ago" on a figure hours off.
 */
function fetchedAgo(fetchedAt) {
  const ms = Date.now() - Date.parse(fetchedAt ?? '');
  if (!Number.isFinite(ms) || ms < -60_000) return 'at an unknown time';
  return `${ageWords(ms)} ago`;
}

/** "12 minutes", and "less than a minute" for one that has only just landed. */
function ageWords(ms) {
  if (!Number.isFinite(ms)) return 'a while';
  const mins = Math.round(ms / 60_000);
  if (mins < 1) return 'less than a minute';
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'}`;
  const hours = Math.round(mins / 60);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/**
 * Ask again on a timer, but only while somebody is looking.
 *
 * A hidden tab asking every few minutes forever is a request per tab per
 * interval spent on a header nobody can see, and they all land on one shared
 * rate limit - the same one the alert sweep depends on. So the timer is torn
 * down when the tab goes away and a fresh figure is fetched the moment it comes
 * back, which is also when it is most likely to be out of date.
 */
function startPricePoller() {
  stopPricePoller();
  if (document.visibilityState === 'hidden') return;
  // The first ask when the figure falls due, then every interval. Started
  // from zero on each return to the tab, a figure four minutes old was not
  // asked for again for another five: ten minutes between polls on screen.
  const wait = Math.max(0, pricePollMs - (Date.now() - quotesAt));
  priceTimer = setTimeout(() => {
    loadPrices();
    priceTimer = setInterval(loadPrices, pricePollMs);
  }, wait);
}

function stopPricePoller() {
  // A timeout and an interval share one pool of ids, so either clears it.
  clearTimeout(priceTimer);
  clearInterval(priceTimer);
  priceTimer = null;
}

/** Whether the figures on screen have been there longer than the poll interval. */
const quotesDue = () => Date.now() - quotesAt >= pricePollMs;

/* ----------------------------------------------------- input and validation */

// What the forms accept and how a typed figure is read - `sanitizeNumeric`,
// `validateField` and the labels - live in lib/input.js, where they are checked.

/* -------------------------------------------------------- field rendering */

/**
 * One rounded field. Everything the user types into goes through here so the
 * styling and the hint slot stay identical across the four stage forms.
 */
/* ------------------------------------------------------------ coin picker */

/*
 * The currency field, drawn as a list of coins with their artwork, which a
 * native <select> cannot show. A select-only combobox in the ARIA pattern: a
 * button holding the choice, a listbox that opens under it, and the active
 * option tracked with `aria-activedescendant` so focus never leaves the button.
 *
 * The value lives in a hidden input of the field's own name, so FormData, the
 * draft kept across re-renders and the validation all read it as they read a
 * select. A pick fires `input` on it, and the page's input handler does the
 * rest - the Amount field's ticker, the error line and the hints.
 */
const coinIcon = (c) =>
  COIN_ART[c]
    ? `<img class="coin coin--art coin--sm" src="${COIN_ART[c]}" alt="" width="20" height="20" />`
    : `<span class="coin coin--sm" aria-hidden="true">${esc(String(c).slice(0, 1))}</span>`;

// The full name beside the ticker, unless it is the ticker again.
const coinFace = (c) => {
  const label = CURRENCY_META[c]?.label ?? '';
  return (
    `${coinIcon(c)}<span class="coin-select__ticker">${esc(c)}</span>` +
    (label && label !== c ? `<span class="coin-select__name">${esc(label)}</span>` : '')
  );
};

// A platform: its logo and its name, or the prompt on a new trade, whose
// picker starts empty so that Create trade cannot guess one.
const platformFace = (p) => {
  const meta = PLATFORM_META[p];
  return meta
    ? `<img class="coin coin--art coin--sm platform-art" src="${meta.art}" alt="" width="20" height="20" />` +
        `<span class="coin-select__ticker">${esc(meta.label)}</span>`
    : '<span class="coin-select__placeholder">Pick a platform</span>';
};

// What a trade bought: its logo and its ticker, or a prompt while nothing is
// picked. A new purchase, and a new short's loan, start empty: started on ETH,
// a SOL purchase on Jupiter left on it was kept as ETH at $150 - inside ETH's
// range - and valued at ETH's price, +$189,960 for a -$40 position.
const assetFace = (a) => {
  const meta = ASSET_META[a];
  if (!meta) return '<span class="coin-select__placeholder">Pick an asset</span>';
  return (
    `<img class="coin coin--art coin--sm asset-art${meta.fill ? ' asset-mark--fill' : ''}" src="${meta.art}" alt="" width="20" height="20" />` +
    `<span class="coin-select__ticker">${esc(meta.ticker)}</span>`
  );
};

// A wallet: its name and its short address, or "No wallet" - it is optional
// on a trade, and a new trade starts there rather than on a guess. An id the
// list does not hold (a wallet added from another tab) is named by its id
// until the list is read again.
const walletFace = (id) => {
  if (id === '' || id == null) return '<span class="coin-select__placeholder">No wallet</span>';
  const w = walletById(id);
  return w
    ? `${chainMark(networkOf(w))}<span class="coin-select__ticker">${esc(w.name)}</span><span class="coin-select__name">${esc(shortAddress(w.address))}</span>`
    : `<span class="coin-select__ticker">Wallet #${esc(id)}</span>`;
};

/**
 * A chain's mark: Ethereum's logo, and for the rollups a letter on the
 * chain's colour (`.chain-mark--<id>`), no logo file being kept for them.
 */
function chainMark(network, size = 'sm') {
  const meta = NETWORK_META[network];
  if (!meta) return '';
  return meta.art
    ? `<img class="coin coin--art coin--${size} chain-art" src="${meta.art}" alt="" width="20" height="20" />`
    : `<span class="chain-mark chain-mark--${network} chain-mark--${size}" aria-hidden="true">${esc(meta.mark)}</span>`;
}

// A chain in the Add address form's picker, or its prompt: no chain is
// guessed, as no platform is on a new trade.
const networkPickFace = (n) =>
  NETWORK_META[n]
    ? `${chainMark(n)}<span class="coin-select__ticker">${esc(NETWORK_META[n].label)}</span>`
    : '<span class="coin-select__placeholder">Pick a chain</span>';

/**
 * The side a trade was opened as: an arrow, green and up for a long, red and
 * down for a short. Drawn in the picker, before the coin on the Trades table,
 * and in Stats' By Long/Short.
 */
function sideArrow(side) {
  if (!SIDES.includes(side)) return '';
  const path = side === 'long' ? 'M12 19V5M5.5 11.5L12 5l6.5 6.5' : 'M12 5v14M5.5 12.5L12 19l6.5-6.5';
  return `<svg class="side-arrow side-arrow--${side}" width="16" height="16" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}" /></svg>`;
}

// Long or Short in the picker, or its prompt: a new trade's starts empty, so
// Create trade cannot guess one, as it cannot a platform.
const sideFace = (s) =>
  SIDE_META[s]
    ? `${sideArrow(s)}<span class="coin-select__ticker">${esc(SIDE_META[s].label)}</span>`
    : '<span class="coin-select__placeholder">Pick a side</span>';

/**
 * The Trades table's mark of a trade's side, with its name as a tip on hover
 * and for a screen reader; nothing when none is recorded. Not a tab stop: one
 * on every row doubled the Tabs it takes to cross the table, and the arrow's
 * direction and colour already say it.
 */
const sideMark = (t) =>
  SIDE_META[t.side]
    ? `<span class="side-mark side-mark--${t.side}" data-tip="${esc(SIDE_META[t.side].label)}">${sideArrow(t.side)}<span class="sr-only">${esc(SIDE_META[t.side].label)}</span></span>`
    : '';

// What each kind of picker draws on its button and in its list.
const FACES = { coin: coinFace, platform: platformFace, asset: assetFace, wallet: walletFace, network: networkPickFace, side: sideFace };
const faceOf = (box) => FACES[box.dataset.kind] ?? coinFace;

const CHECK_SVG = `<svg class="coin-select__check" width="16" height="16" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M5 12.5l4.5 4.5L19 7.5" /></svg>`;

/*
 * The platform picker is this same control with another face (`kind`), so the
 * keys, the placement and the closing rules are written once. `form` ties the
 * hidden input to a form it does not sit inside: the new trade's platform is
 * picked in the card's heading, above the form.
 */
function coinSelect({ id, name, value, options, req, kind = 'coin', form = '', label = '' }) {
  const face = FACES[kind];
  const items = options
    .map(
      (c, i) => `<li class="coin-select__option" role="option" id="${id}-opt-${i}" data-value="${esc(c)}"
        aria-selected="${c === value}">${face(c)}${CHECK_SVG}</li>`,
    )
    .join('');
  return `<div class="control control--select coin-select" data-coin-select data-kind="${kind}">
    <input type="hidden" name="${name}" value="${esc(value)}"${form ? ` form="${form}"` : ''} />
    <button class="coin-select__trigger" type="button" id="${id}" role="combobox" aria-haspopup="listbox"
      aria-expanded="false" aria-controls="${id}-list"${label ? ` aria-label="${esc(label)}"` : ''}${req}>${face(value)}</button>
    <ul class="coin-select__list" id="${id}-list" role="listbox" hidden>${items}</ul>
  </div>`;
}

/** The picker whose list is open, if any. One at a time, like a native select. */
let coinOpen = null;

const coinParts = (box) => ({
  input: box.querySelector('input[type="hidden"]'),
  trigger: box.querySelector('.coin-select__trigger'),
  list: box.querySelector('.coin-select__list'),
  options: [...box.querySelectorAll('.coin-select__option')],
});

/**
 * Fixed to the viewport, from the button's position, and flipped above it when
 * there is no room below. The Borrowed editor sits inside the trades table,
 * whose scrolling wrapper clips anything positioned inside it.
 */
function placeCoinList(box) {
  const { trigger, list } = coinParts(box);
  const r = trigger.getBoundingClientRect();
  // At least as wide as the button, wider when the names need it, and kept
  // inside the window on the right.
  list.style.minWidth = `${r.width}px`;
  list.style.left = `${Math.max(Math.min(r.left, window.innerWidth - list.offsetWidth - 8), 8)}px`;
  // Below the button, or above it when there is more room there, and never
  // taller than the side it opens on: in a short window - a phone on its side
  // - it ran off the bottom, and scrolling the page to reach the last coins
  // closed it. It scrolls within itself instead.
  list.style.maxHeight = '';
  const below = window.innerHeight - r.bottom - 14;
  const above = r.top - 14;
  const up = list.offsetHeight > below && above > below;
  list.style.maxHeight = `${Math.min(280, Math.max(up ? above : below, 80))}px`;
  list.style.top = up ? `${Math.max(r.top - list.offsetHeight - 6, 8)}px` : `${r.bottom + 6}px`;
}

function setCoinActive(box, option) {
  const { trigger, options } = coinParts(box);
  for (const o of options) o.classList.toggle('is-active', o === option);
  if (option) {
    trigger.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  } else {
    trigger.removeAttribute('aria-activedescendant');
  }
}

function openCoinSelect(box) {
  if (coinOpen && coinOpen !== box) closeCoinSelect(coinOpen);
  const { input, trigger, list, options } = coinParts(box);
  list.hidden = false;
  trigger.setAttribute('aria-expanded', 'true');
  // Safari and Firefox on a Mac do not focus a button that is clicked, and the
  // keys the list answers to are read from the button. Without this, Escape
  // meant for the list reached the page and threw away the stage editor.
  trigger.focus({ preventScroll: true });
  placeCoinList(box);
  setCoinActive(box, options.find((o) => o.dataset.value === input.value) ?? options[0]);
  coinOpen = box;
}

function closeCoinSelect(box) {
  const { trigger, list } = coinParts(box);
  list.hidden = true;
  trigger.setAttribute('aria-expanded', 'false');
  setCoinActive(box, null);
  if (coinOpen === box) coinOpen = null;
}

/** Draw the button and the ticks from the hidden input's value. */
function syncCoinSelect(box) {
  const { input, trigger, options } = coinParts(box);
  trigger.innerHTML = faceOf(box)(input.value);
  for (const o of options) o.setAttribute('aria-selected', String(o.dataset.value === input.value));
}

function pickCoin(box, value) {
  const { input, trigger } = coinParts(box);
  closeCoinSelect(box);
  trigger.focus();
  if (input.value === value) return;
  input.value = value;
  syncCoinSelect(box);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** Keys on the button: open, move, type a ticker's first letter, pick, close. */
function coinKeydown(e, box) {
  const open = !box.querySelector('.coin-select__list').hidden;
  const { options } = coinParts(box);
  const active = options.findIndex((o) => o.classList.contains('is-active'));
  const move = (i) => setCoinActive(box, options[(i + options.length) % options.length]);

  if (!open) {
    if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(e.key)) {
      e.preventDefault();
      openCoinSelect(box);
    }
    return;
  }
  if (e.key === 'ArrowDown') move(active + 1);
  else if (e.key === 'ArrowUp') move(active - 1);
  else if (e.key === 'Home') move(0);
  else if (e.key === 'End') move(options.length - 1);
  else if (e.key === 'Enter' || e.key === ' ') {
    if (options[active]) pickCoin(box, options[active].dataset.value);
  } else if (e.key === 'Escape') {
    // The list only. Reaching the page, Escape closes the stage editor and
    // throws away what was typed into it.
    e.stopPropagation();
    closeCoinSelect(box);
  } else if (e.key === 'Tab') {
    closeCoinSelect(box);
    return;
  } else if (/^[a-z]$/i.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
    // A letter on its own; with Cmd, Ctrl or Alt it is the browser's shortcut.
    // Matched against the name the option shows, not its value: a wallet's
    // value is its id, so "S" never reached Savings, and the letter did
    // nothing in that picker at all.
    const letter = e.key.toUpperCase();
    const order = [...options.slice(active + 1), ...options.slice(0, active + 1)];
    const shown = (o) => (o.querySelector('.coin-select__ticker, .coin-select__placeholder') ?? o).textContent.trim();
    const hit = order.find((o) => shown(o).toUpperCase().startsWith(letter));
    if (hit) setCoinActive(box, hit);
  } else {
    return;
  }
  e.preventDefault();
}

function field({
  name,
  label,
  type = 'text',
  value = '',
  prefix = '',
  suffix = '',
  step = 'any',
  placeholder = '',
  hint = '',
  options = null,
  autofocus = false,
  auto = false,
  tip = '',
  required = true,
  signed = false,
}) {
  const id = `f-${name}-${Math.random().toString(36).slice(2, 7)}`;
  // The hint line under the control carries its errors too, so the control
  // names it: an error was shown and focused with nothing to tie it to the
  // field, and a screen reader read the label and not the reason.
  const req = `${required ? ' aria-required="true"' : ''} aria-describedby="${id}-hint"`;
  let control;

  if (options && name === 'borrow_currency') {
    control = coinSelect({ id, name, value, options, req });
  } else if (options && name === 'platform') {
    control = coinSelect({ id, name, value, options, req, kind: 'platform' });
  } else if (options && name === 'wallet_id') {
    control = coinSelect({ id, name, value, options, req, kind: 'wallet' });
  } else if (options && name === 'side') {
    control = coinSelect({ id, name, value, options, req, kind: 'side' });
  } else if (options && name === 'asset') {
    control = coinSelect({ id, name, value, options, req, kind: 'asset' });
  } else if (options && name === 'wallet_network') {
    control = coinSelect({ id, name, value, options, req, kind: 'network' });
  } else if (options) {
    const opts = options
      .map((o) => `<option value="${esc(o)}"${o === value ? ' selected' : ''}>${esc(o)}</option>`)
      .join('');
    control = `<div class="control control--select"><select id="${id}" name="${name}"${req}>${opts}</select></div>`;
  } else {
    const cls = ['control', prefix && 'control--prefix', suffix && 'control--suffix']
      .filter(Boolean)
      .join(' ');

    // Numbers are collected as text with a decimal keypad rather than
    // type="number". A number input silently throws away anything it cannot
    // parse, so pasting "12,000" or "$12000" straight out of a wallet left the
    // field blank with no explanation. As text we keep what was typed, tidy it
    // up, and say what is wrong.
    const isNumeric = type === 'number';
    // A figure that can be below nought - a gain goal set as a loss - is typed
    // on the full keyboard: a phone's decimal pad has no minus key.
    const attrs = isNumeric
      ? `type="text" inputmode="${signed ? 'text' : 'decimal'}" data-numeric="1"`
      : `type="${type}"${type === 'date' ? ` min="${EARLIEST_DATE}" max="${todayISO()}"` : ''}`;

    control = `<div class="${cls}">
      ${prefix ? `<span class="control__prefix">${esc(prefix)}</span>` : ''}
      <input id="${id}" name="${name}" ${attrs} value="${esc(value)}"
        placeholder="${esc(placeholder)}" ${autofocus ? 'autofocus' : ''}
        ${auto ? 'data-auto="1"' : ''}${req} autocomplete="off" spellcheck="false" />
      ${suffix ? `<span class="control__suffix">${esc(suffix)}</span>` : ''}
    </div>`;
  }

  // The marker sits outside the label, so tapping it shows the sentence
  // rather than focusing the input. The red dot is decoration: aria-required
  // on the control is what a screen reader is told.
  return `<div class="field" data-field="${name}">
    <div class="field__head">
      <label class="field__label" for="${id}">${esc(label)}</label>${
        required ? '<span class="field__req" aria-hidden="true"></span>' : ''
      }${hintMark(tip)}
    </div>
    ${control}
    <div class="field__hint" id="${id}-hint" data-hint="${name}">${hint}</div>
  </div>`;
}

const actions = (submitLabel, cancelAttr) => `
  <div class="form__actions">
    <span class="form__error" data-form-error role="alert"></span>
    <button class="btn btn--ghost btn--sm" type="button" ${cancelAttr}>Cancel</button>
    <button class="btn btn--primary btn--sm" type="submit">${esc(submitLabel)}</button>
  </div>`;

/* ------------------------------------------------------------- stage forms */

// Amounts on a trade are denominated in the coin that was borrowed, so the
// fields carry that ticker rather than a dollar sign.

// The one figure on a stage that is not in the borrowed coin: gas is what the
// transaction cost, typed in dollars whatever was borrowed, so it carries a
// dollar sign where its neighbours carry a ticker.
/**
 * A gas field. Drawn hidden on a trade whose platform records no gas (Solana's,
 * `tracksGas`), and marked `data-gas` so picking a platform in the same form
 * shows or hides it there and then (`syncGasFields`). Hidden, a stored fee is
 * still sent back as it was, so changing the platform back finds it again.
 */
const gasField = (t, name, label, tip, required = false) =>
  field({ name, label, tip, required, type: 'number', value: t[name] ?? '', prefix: '$', placeholder: '3.20' }).replace(
    '<div class="field"',
    `<div class="field"${tracksGas(t) ? '' : ' hidden'} data-gas`,
  );

/** Show or hide a form's gas fields for the platform picked in it, if it has one. */
function syncGasFields(form) {
  const picked = form?.elements?.platform;
  if (!picked) return;
  const off = !tracksGas({ platform: picked.value });
  const saved = state.trades.find((t) => String(t.id) === form.dataset.trade) ?? {};
  for (const wrap of form.querySelectorAll('[data-gas]')) {
    wrap.hidden = off;
    if (!off) continue;
    // Hidden, it goes back to what is saved and drops any flag: "1..2" typed
    // before Jupiter was picked kept its error out of sight, and Create trade
    // then did nothing at all, with nothing on screen to say why.
    const name = wrap.dataset.field;
    const input = form.elements[name];
    if (input) input.value = saved[name] ?? '';
    clearFieldError(form, name);
  }
}

/**
 * The new trade's platform, for the card's heading. Its input belongs to the
 * borrow form through `form=`, so the form's FormData, its validation and its
 * input handler all see it although it sits above the form.
 */
function platformHeadPicker() {
  return `<div class="field new-trade__platform" data-field="platform" data-field-of="borrow-form">
    ${coinSelect({ id: 'f-platform-new', name: 'platform', value: '', options: PLATFORMS, req: ' aria-required="true"', kind: 'platform', form: 'borrow-form', label: 'Platform' })}
  </div>`;
}

/**
 * The new trade's side, last in the card's heading ("open as"), tied to the
 * borrow form by `form=` as the platform is. Starts empty and is required.
 */
function sideHeadPicker() {
  return `<span class="new-trade__on" aria-hidden="true">open as</span>
    <div class="field new-trade__platform new-trade__side" data-field="side" data-field-of="borrow-form">
    ${coinSelect({ id: 'f-side-new', name: 'side', value: '', options: SIDES, req: ' aria-required="true"', kind: 'side', form: 'borrow-form', label: 'Open as' })}
  </div>`;
}

/** The saved wallet with this id, or undefined. Ids arrive as text from a form. */
const walletById = (id) => (state.wallets ?? []).find((w) => String(w.id) === String(id));

// Ids a card named that the list on hand did not hold, each read for once:
// a wallet added and linked from another tab. Once, so a list that still
// lacks it - the read failed - does not ask again on every redraw.
const walletsAskedFor = new Set();

/**
 * The Borrowed card's Wallet: its name, with the short address beside it and
 * the whole one as its tip, or a dash when the trade names none.
 */
function walletCell(id) {
  if (id == null) return '<span class="muted">-</span>';
  const w = walletById(id);
  if (w) {
    const chain = NETWORK_META[networkOf(w)];
    // The chain's mark and the name; the address is in its tip.
    return `<span class="wallet-ref" tabindex="0" data-tip="${esc(`${w.address} on ${chain.label}`)}">${chainMark(networkOf(w))}` +
      `<span class="wallet-ref__name">${esc(w.name)}</span></span>`;
  }
  if (!walletsAskedFor.has(id)) {
    walletsAskedFor.add(id);
    loadWallets().then(() => {
      if (walletById(id)) render();
    });
  }
  return `<span class="muted">Wallet #${esc(id)}</span>`;
}

/**
 * What the wallet picker offers: "No wallet", then the saved ones by name, as
 * the Wallets tab lists them. The trade's own stays on offer even when the
 * list on hand does not hold it, so opening the editor cannot unlink it.
 */
function walletChoices(t = {}) {
  const ids = [...(state.wallets ?? [])].sort(byWalletName).map((w) => String(w.id));
  const own = t.wallet_id == null ? '' : String(t.wallet_id);
  return ['', ...ids, ...(own && !ids.includes(own) ? [own] : [])];
}

/**
 * The new trade's wallet, after its platform in the card's heading, tied to
 * the borrow form by `form=` as the platform is. Nothing at all while no
 * wallet is saved: a picker holding only "No wallet" asks nothing.
 */
function walletHeadPicker(options, value = '') {
  if (options.length < 2) return '';
  return `<span class="new-trade__on" aria-hidden="true">from</span>
    <div class="field new-trade__platform new-trade__wallet" data-field="wallet_id" data-field-of="borrow-form">
    ${coinSelect({ id: 'f-wallet-new', name: 'wallet_id', value, options, req: '', kind: 'wallet', form: 'borrow-form', label: 'Wallet' })}
  </div>`;
}

/**
 * Draw the new trade's wallet picker over the list as it is now, keeping the
 * pick while it is still on offer. Run when the card opens and on every
 * render: drawn only on opening, a card left open while a wallet was added on
 * the Wallets tab never offered it - nor any picker at all, when it was the
 * first - and one deleted there stayed on offer, to be refused on Create.
 * Redrawn only when the list changed, so a price landing leaves it alone.
 */
function syncNewTradeWallet({ fresh = false } = {}) {
  const mount = document.getElementById('new-trade-wallet');
  if (!mount || (!fresh && !state.creating)) return;
  const options = walletChoices();
  const key = options.join(',');
  if (!fresh && mount.dataset.options === key) return;
  const picked = fresh ? '' : (mount.querySelector('input[name="wallet_id"]')?.value ?? '');
  mount.innerHTML = walletHeadPicker(options, options.includes(picked) ? picked : '');
  mount.dataset.options = key;
}

// `platform` is for the Borrowed stage's editor, with the wallet after it. A
// new trade picks both in the heading instead (`platformHeadPicker`,
// `walletHeadPicker`).
function borrowFields(t = {}, { platform = false } = {}) {
  const wallets = platform ? walletChoices(t) : [];
  return `<div class="grid">${
    platform
      ? field({ name: 'platform', label: 'Platform', tip: `Where the loop was run: ${PLATFORM_WORDS}.`, value: t.platform ?? '', options: PLATFORMS })
      : ''
  }${
    wallets.length > 1
      ? field({ name: 'wallet_id', label: 'Wallet', tip: 'The wallet the loop was run from, one of those under Wallets, in the account menu. Optional.', value: t.wallet_id == null ? '' : String(t.wallet_id), options: wallets, required: false })
      : ''
  }${
    platform
      ? field({ name: 'side', label: 'Open as', tip: 'The side the trade was opened as: long or short.', value: t.side ?? '', options: SIDES })
      : ''
  }
    ${field({ name: 'borrow_date', label: 'Borrow date', tip: 'Day the loan was opened.', type: 'date', value: t.borrow_date || todayISO(), autofocus: true })}
    ${isShort(t) ? shortLoanFields(t) : `${field({ name: 'borrow_currency', label: 'Currency', tip: 'The stablecoin you borrowed.', value: unitOf(t), options: CURRENCIES })}
    ${field({ name: 'borrow_amount', label: 'Amount borrowed', tip: 'Stablecoins borrowed.', type: 'number', value: t.borrow_amount ?? '', suffix: unitOf(t), placeholder: '25000' })}
    ${field({ name: 'borrow_apr', label: 'Borrow APR', tip: 'Borrow rate on the day, as a percent.', type: 'number', value: t.borrow_apr ?? '', suffix: '%', placeholder: '4.27' })}`}
    ${gasField(t, 'borrow_gas_usd', 'Gas fee', 'Gas paid to borrow, in USD. Optional.')}
  </div>`;
}

/**
 * A short's loan: the asset borrowed, its quantity and the asset's borrow
 * rate, and nothing else. No stablecoin moves until the sale, so the coin is
 * asked for there (`sellFields`), not here.
 */
function shortLoanFields(t) {
  // A new short's asset starts where a new purchase's does (`startingAsset`):
  // SOL on Jupiter or Kamino, none elsewhere; a saved one's is its own. Its
  // words name none until one is picked.
  if (!ASSETS.includes(t.asset)) t = { ...t, asset: startingAsset(t) };
  const picked = ASSETS.includes(t.asset);
  const { ticker, placeholder } = ASSET_META[assetOf(t)];
  return `${field({ name: 'asset', label: 'Asset borrowed', tip: `What was borrowed, to sell: ${ASSET_WORDS}.`, value: picked ? t.asset : '', options: ASSETS })}
    ${field({ name: 'borrow_amount', label: picked ? `${ticker} borrowed` : 'Quantity borrowed', tip: picked ? `${ticker} borrowed, to sell for a stablecoin.` : 'The asset borrowed, to sell for a stablecoin: pick the asset above.', type: 'number', value: t.borrow_amount ?? '', suffix: picked ? ticker : '', placeholder: picked ? placeholder : '' })}
    ${field({ name: 'borrow_apr', label: 'Borrow APR', tip: `Borrow rate on the ${picked ? ticker : 'asset'} on the day, as a percent.`, type: 'number', value: t.borrow_apr ?? '', suffix: '%', placeholder: '2.10' })}`;
}

/**
 * What a borrow form keeps on itself while the side redraws its fields: the
 * coin picked while Long showed (`coin`), the asset while Short did (`asset`),
 * the side the fields are drawn for (`drawn`) and the loan figure typed for
 * each side (`amountLong`, `amountShort`). The draft carries them across a
 * redraw, and the new trade card lets them go when it opens afresh.
 */
const SIDE_KEPT = ['coin', 'asset', 'drawn', 'amountLong', 'amountShort'];

/**
 * Redraw a borrow form's fields for the side, or a short's asset, picked: a
 * short's loan is a quantity of its asset, with the asset picked beside it,
 * where a long's is the coin. Everything typed is kept, as `applyAsset` keeps
 * it, but the loan figure, which is in the side's unit: a switch puts back the
 * figure typed for the new side, or nothing. 25,000 USDC left in the field was
 * saved as 25,000 ETH once Short was picked - nothing bounds a short's
 * quantity, and the server's demand that it be sent again (`checkSideChange`)
 * is met by a form that sends every field - and a 5 ETH short switched to
 * Long as a 5 DAI loan. The amount is judged again for a short's asset picked.
 */
function applySide(form, trade = {}) {
  const grid = form.querySelector('.grid');
  const editor = form.dataset.stageForm === 'borrow';
  if (!grid || !(editor || form.id === 'borrow-form')) return;
  const back = keepingFocus(form);
  // The coin picked while Long was showing, kept on the form while Short hides
  // its picker: Long, Short, then Long again came back on the first coin, the
  // EURC picked gone.
  const picked = form.elements.borrow_currency?.value;
  if (picked) form.dataset.coin = picked;
  const kept = form.dataset.coin ? { borrow_currency: form.dataset.coin } : {};
  // And a short's asset while Long hides its picker: Short, PSOL, Long, then
  // Short again came back on SOL, where Jupiter starts.
  const pickedAsset = form.elements.asset?.value;
  if (pickedAsset) form.dataset.asset = pickedAsset;
  // Short picked on a saved long's Borrowed editor: its row's asset is the
  // column's default ETH, no choice anybody made, and the short's picker
  // started on it - a SOL short on Jupiter saved as ETH at $150, inside ETH's
  // range, then locked there by its sale. It starts where a new short's does
  // (`startingAsset`); a saved short's own asset is kept.
  const keptAsset = form.elements.asset
    ? {}
    : form.dataset.asset
      ? { asset: form.dataset.asset }
      : isShort(trade)
        ? {}
        : { asset: '' };
  const side = form.elements.side?.value === 'short' ? 'Short' : 'Long';
  const drawn = form.dataset.drawn ?? (isShort(trade) ? 'Short' : 'Long');
  const typed = {};
  if (side !== drawn && form.elements.borrow_amount) {
    form.dataset[`amount${drawn}`] = form.elements.borrow_amount.value;
    typed.borrow_amount = form.dataset[`amount${side}`] ?? '';
  }
  form.dataset.drawn = side;
  grid.outerHTML = borrowFields({ ...trade, ...kept, ...keptAsset, ...payloadOf(form), ...typed }, { platform: editor });
  syncGasFields(form);
  back();
  const amount = form.elements.borrow_amount?.value ?? '';
  if (amount.trim() !== '') {
    const error = validateField('borrow_amount', amount, formContext(form, trade, 'borrow_amount'));
    if (error) showFormError(form, error, 'borrow_amount', { focus: false });
  }
  // The side itself, the moment it is picked: once a swap is recorded it
  // cannot change, and was refused only at Save.
  const sidePicked = form.elements.side?.value ?? '';
  if (editor && sidePicked) {
    const error = validateField('side', sidePicked, formContext(form, trade, 'side'));
    if (error) showFormError(form, error, 'side', { focus: false });
  }
  // And a short's asset, against the sale and buy-back already recorded, the
  // moment it is picked, as `applyAsset` judges a long's quantity.
  const asset = form.elements.asset?.value ?? '';
  if (asset) {
    const error = validateField('asset', asset, formContext(form, trade, 'asset'));
    if (error) showFormError(form, error, 'asset', { focus: false });
  }
}

/**
 * The asset picker, for the Bought card's heading while its form is open. Its
 * input belongs to that form through `form=`, as the new trade's platform
 * does, so FormData, the draft, the validation and the input handler all see
 * it. `value` is what the form holds now, which a draft can have moved off the
 * saved asset.
 */
function assetHeadPicker(t, formId, value = assetOf(t)) {
  return `<div class="field stage__asset" data-field="asset" data-field-of="${formId}">
    ${coinSelect({ id: `f-asset-${t.id}`, name: 'asset', value, options: ASSETS, req: ' aria-required="true"', kind: 'asset', form: formId, label: 'Asset bought' })}
  </div>`;
}

/** The asset a filled Bought or Sold card is about, logo and ticker, read only. */
const assetBadge = (t) =>
  `<span class="stage__asset-badge">${assetMark(t, 18)}<span>${esc(tickerOf(t))}</span></span>`;

// Every label, unit, tip and placeholder here is the asset's: `t.asset` is the
// picked one while the form is open (`applyAsset`), the saved one otherwise.
function buyFields(t, saved = t) {
  const { ticker, placeholder } = ASSET_META[assetOf(t)];
  // No asset picked yet on a long's purchase: its words name none.
  const picked = ASSETS.includes(t.asset);
  // A short buys its asset back: what the repayment needs, the loan and its
  // interest to the day, is where the quantity starts.
  if (isShort(t)) {
    const date = t.buy_date || todayISO();
    return `<div class="grid">
    ${field({ name: 'buy_date', label: 'Rebought date', tip: `Day you bought the ${ticker} back.`, type: 'date', value: date, autofocus: true })}
    ${field({ name: 'buy_eth', label: `${ticker} rebought`, tip: `${ticker} received: what the repayment needs, the loan and its interest, less any of the loan never sold.`, type: 'number', value: t.buy_eth ?? rebuyOn(t, date), suffix: ticker, placeholder, auto: t.buy_eth == null })}
    ${field({ name: 'buy_amount', label: 'Amount spent', tip: `Stablecoins spent buying the ${ticker} back.`, type: 'number', value: t.buy_amount ?? '', suffix: unitOf(t) })}
    ${gasField(t, 'buy_gas_usd', SWAP_FEE, `What the swap back into ${ticker} cost, in USD: gas plus any swap or aggregator fee.`, true)}
  </div>`;
  }
  // A sold trade picked over to another asset: its sale's quantity is of the
  // old one, and the server re-reads both for the new (`checkUnitPrice`). Its
  // field joins the form, so both change in one save. Without it the Bought
  // save was refused for the sale, a field it did not show, and the Sold save
  // for the old asset - neither could go first.
  const resold = assetOf(t) !== assetOf(saved) && saved.sell_date != null && saved.sell_eth != null;
  return `<div class="grid">
    ${field({ name: 'buy_date', label: 'Purchase date', tip: `Day you swapped the loan into ${picked ? ticker : 'the asset'}.`, type: 'date', value: t.buy_date ?? t.borrow_date, autofocus: true })}
    ${field({ name: 'buy_amount', label: 'Amount spent', tip: 'Stablecoins spent on the swap.', type: 'number', value: t.buy_amount ?? t.borrow_amount, suffix: unitOf(t), placeholder: String(t.borrow_amount ?? '') })}
    ${field({ name: 'buy_eth', label: picked ? `${ticker} purchased` : 'Quantity purchased', tip: picked ? `${ticker} received from the swap.` : 'The asset received from the swap: pick the asset above.', type: 'number', value: t.buy_eth ?? '', suffix: picked ? ticker : '', placeholder: picked ? placeholder : '' })}
    ${resold ? field({ name: 'sell_eth', label: `${ticker} sold`, tip: `The sale's quantity, in ${ticker}: the sale was recorded in ${ASSET_META[assetOf(saved)].ticker}, and changes with the asset.`, type: 'number', value: t.sell_eth ?? '', suffix: ticker }) : ''}
    ${gasField(t, 'buy_gas_usd', SWAP_FEE, `What the swap into ${picked ? ticker : 'the asset'} cost, in USD: gas plus any swap or aggregator fee.`, true)}
    ${gasField(t, 'buy_lend_gas_usd', 'Gas fee to lend', `Gas paid to supply the ${picked ? ticker : 'asset'} to the lending platform, in USD. Optional.`)}
  </div>`;
}

function sellFields(t) {
  const { ticker } = ASSET_META[assetOf(t)];
  // A short's sale is its first swap: the asset borrowed, sold the day it was.
  if (isShort(t)) {
    return `<div class="grid">
    ${field({ name: 'sell_date', label: 'Sale date', tip: `Day you sold the borrowed ${ticker}.`, type: 'date', value: t.sell_date || t.borrow_date || todayISO(), autofocus: true })}
    ${field({ name: 'sell_eth', label: `${ticker} sold`, tip: `${ticker} swapped to stablecoins: the loan, or part of it.`, type: 'number', value: t.sell_eth ?? t.borrow_amount ?? '', suffix: ticker })}
    ${field({ name: 'borrow_currency', label: 'Settled in', tip: `The stablecoin received for the ${ticker}, a dollar one (USDC, USDT, DAI, GHO) or a euro one (EURC). The buy-back is paid in it too.`, value: unitOf(t), options: CURRENCIES })}
    ${field({ name: 'sell_amount', label: 'Amount received', tip: 'Stablecoins received from the sale.', type: 'number', value: t.sell_amount ?? '', suffix: unitOf(t) })}
    ${gasField(t, 'sell_gas_usd', SWAP_FEE, `What the swap out of ${ticker} cost, in USD: gas plus any swap or aggregator fee.`, true)}
  </div>`;
  }
  return `<div class="grid">
    ${field({ name: 'sell_date', label: 'Sale date', tip: `Day you swapped the ${ticker} back.`, type: 'date', value: t.sell_date || todayISO(), autofocus: true })}
    ${field({ name: 'sell_amount', label: 'Amount received', tip: 'Stablecoins received from the sale.', type: 'number', value: t.sell_amount ?? '', suffix: unitOf(t) })}
    ${field({ name: 'sell_eth', label: `${ticker} sold`, tip: `${ticker} swapped back to stablecoins.`, type: 'number', value: t.sell_eth ?? t.buy_eth ?? '', suffix: ticker })}
    ${gasField(t, 'sell_unstake_gas_usd', 'Gas fee to unstake', `Gas paid to withdraw the ${ticker} from the lending platform, in USD. Optional.`)}
    ${gasField(t, 'sell_gas_usd', SWAP_FEE, `What the swap out of ${ticker} cost, in USD: gas plus any swap or aggregator fee.`, true)}
  </div>`;
}

/**
 * Redraw the Bought form's fields for the asset now picked in its heading,
 * keeping everything typed: "cbBTC purchased", its unit, its placeholder and
 * the tips all follow the pick before anything is saved. The fields are
 * rebuilt rather than patched, so no label can be left behind in the old
 * asset's words.
 */
function applyAsset(form, trade) {
  const grid = form.querySelector('.grid');
  if (!grid || form.dataset.stageForm !== 'buy') return;
  const flagged = flaggedField(form);
  grid.outerHTML = buyFields({ ...trade, ...payloadOf(form) }, trade ?? {});
  // A flagged field comes back flagged, judged again for the asset now picked:
  // rebuilt bare, 0.001 refused "per ETH" lost its error, and its hint priced
  // the purchase from the rejected figure.
  if (flagged && flagged.name !== 'asset') {
    const value = form.elements[flagged.name]?.value ?? '';
    const error = validateField(flagged.name, value, formContext(form, trade ?? {}, flagged.name));
    if (error) showFormError(form, error, flagged.name, { focus: false });
    return;
  }
  // And a quantity that was fine for the asset before the pick: typed for ETH
  // and left there, 2.9 is $3,448 a WBTC, outside WBTC's range, and said so
  // only at Save - while the hint under it read "WBTC price $3,448.28" as if
  // that were a price.
  const qty = form.elements.buy_eth?.value ?? '';
  if (qty.trim() !== '') {
    const error = validateField('buy_eth', qty, formContext(form, trade ?? {}, 'buy_eth'));
    if (error) showFormError(form, error, 'buy_eth', { focus: false });
  }
  // And the pick itself, the moment it is made: never between ETH and SOL or
  // PSOL once the purchase is recorded (`assetSwitchError`).
  const asset = form.elements.asset?.value ?? '';
  if (asset) {
    const error = validateField('asset', asset, formContext(form, trade ?? {}, 'asset'));
    if (error) showFormError(form, error, 'asset', { focus: false });
  }
}

/**
 * Where a purchase not recorded yet, or a new short's loan, starts: SOL on a
 * Solana platform (Jupiter, Kamino), where it is what is mostly traded, and no
 * asset elsewhere, to be picked. Never the column's ETH: a SOL purchase left
 * on it was kept as ETH at $150. An ETH purchase left on SOL is refused (ETH's
 * price is outside SOL's range).
 */
const startingAsset = (t) => (PLATFORM_META[t?.platform]?.chain === 'solana' ? 'sol' : '');

/**
 * What a short has to buy back on `dateISO`: the repayment then, less any of
 * the loan never sold, which goes back as it is. Started on the whole
 * repayment, a short that sold 9.5 of 10 ETH was offered 10.0164 to buy.
 */
function rebuyOn(t, dateISO) {
  const repay = suggestedRepayOn(t, dateISO);
  if (repay === '' || !isNum(t.sell_eth)) return repay;
  const unsold = Math.max(t.borrow_amount - t.sell_eth, 0);
  return qtyAsPrinted(Math.max(repay - unsold, 0), assetOf(t));
}

function suggestedRepayOn(t, dateISO) {
  const interest = accruedInterest(t.borrow_amount, t.borrow_apr, daysBetween(t.borrow_date, dateISO));
  if (!isNum(interest)) return '';
  // A short repays its asset, to the asset's places.
  return isShort(t) ? qtyAsPrinted(t.borrow_amount + interest, assetOf(t)) : Math.round((t.borrow_amount + interest) * 100) / 100;
}

function repayFields(t) {
  // Loans are almost always repaid the day the ETH is sold, so start there:
  // a short's the day it is bought back.
  const short = isShort(t);
  const date = t.repay_date || (short ? t.buy_date : t.sell_date) || todayISO();
  const amount = t.repay_amount ?? suggestedRepayOn(t, date);
  return `<div class="grid">
    ${field({ name: 'repay_date', label: 'Repayment date', tip: 'Day the loan was repaid.', type: 'date', value: date, autofocus: true })}
    ${field({
      name: 'repay_amount',
      label: short ? `${tickerOf(t)} repaid` : 'Amount repaid',
      tip: short ? `The ${tickerOf(t)} paid back: the loan and its interest.` : 'Principal plus interest paid back.',
      type: 'number',
      value: amount,
      suffix: short ? tickerOf(t) : unitOf(t),
      // Stays in step with the date until the user types their own figure.
      auto: t.repay_amount == null,
    })}
    ${gasField(t, 'repay_gas_usd', 'Gas fee', 'Gas paid to repay, in USD. Optional.')}
  </div>`;
}

/* ------------------------------------------------- live hints while typing */

/**
 * Recompute the helper text under the fields from whatever is currently typed,
 * merged over the saved trade. Uses the same calc module as the server.
 */
function refreshHints(form, trade, stage) {
  const data = Object.fromEntries(new FormData(form).entries());
  // An empty field means "not filled in". A typed 0 is a real value: a 0% APR
  // borrow is accepted, and treating it as absent hid the preview entirely.
  const merged = {
    ...trade,
    ...Object.fromEntries(
      Object.entries(data).map(([k, v]) => [
        k,
        k.endsWith('_date') || TEXT_FIELDS.has(k) ? v || null : parseAmount(v),
      ]),
    ),
  };
  // A rate belongs to a date. Once the form moves a stage to another day, the
  // rate stored against that stage is no longer its rate, and converting at it
  // showed a dollar figure the save would not produce: moving a repayment from
  // 17 May to 15 July left the net gain at +$1,937.36, still converted at the
  // rate published on 15 May. Dropping it is what the server does on the same
  // edit, and it makes the preview fall back to the coin with "(converted on
  // save)" underneath, which is the honest answer.
  const saved = trade || {};
  // A value the form has rejected feeds no hint, not even a neighbour's: only
  // the field's own slot was protected, so a repayment of 1 left the date's
  // hint reading "interest -17,999.00 USDT", and 100 ETH sold priced the sale
  // at $410.00. The saved value stands in until the field is put right.
  for (const wrap of form.querySelectorAll('.field.is-invalid[data-field]')) {
    const k = wrap.dataset.field;
    if (k in merged) merged[k] = saved[k] ?? null;
  }
  for (const s of FX_STAGES) {
    if (merged[`${s}_date`] !== saved[`${s}_date`]) {
      merged[`${s}_fx`] = null;
      merged[`${s}_fx_date`] = null;
    }
  }

  // A short's rebought quantity starts as what the buy-back needs on its date
  // (`rebuyOn`) and follows the date until a figure is typed, as the
  // repayment's amount does: worked out for today and left there, a buy-back
  // dated three weeks back started 0.0115 ETH of interest over what was owed.
  if (stage === 'buy' && isShort(merged)) {
    const qtyInput = form.querySelector('input[name="buy_eth"]');
    if (qtyInput?.dataset.auto === '1') {
      const fresh = rebuyOn(saved, merged.buy_date);
      if (fresh !== '' && String(fresh) !== qtyInput.value) {
        qtyInput.value = fresh;
        merged.buy_eth = fresh;
      }
    }
  }

  const d = derive(merged);
  const set = (name, html) => {
    // A field still flagged invalid is showing its error in this very slot.
    // Typing in a sibling field used to paint a hint over it, leaving a red
    // field explaining nothing, and the hint was computed from the value that
    // had just been rejected: a repayment of 1 against a 52,500 loan read
    // "Net gain +57,224.00". The error stays until that field is edited, at
    // which point the input handler clears it before this runs.
    const wrap = form.querySelector(`[data-field="${name}"]`);
    if (wrap && wrap.classList.contains('is-invalid')) return;
    const el = form.querySelector(`[data-hint="${name}"]`);
    if (el) el.innerHTML = html;
  };

  // What the stored transaction cost in gas, under the field it informs.
  if (TX_FIELDS[stage]) set(`${stage}_gas_usd`, gasHint(trade, stage));

  // Declared before the first branch that reads it. The borrow branch below
  // used `c` while the `const` still sat further down, so every keystroke in a
  // borrow form with both an amount and an APR threw a ReferenceError and the
  // interest-per-day hint never appeared at all.
  const c = unitOf(merged);

  const short = isShort(merged);
  if (stage === 'borrow') {
    const days = daysBetween(merged.borrow_date, todayISO());
    // A short's interest runs in its asset.
    const perDay = isNum(merged.borrow_amount) && isNum(merged.borrow_apr) ? (merged.borrow_amount * merged.borrow_apr) / 100 / 365 : null;
    // A short's interest is in its asset, so it waits for one to be picked.
    set('borrow_apr', perDay !== null && (!short || ASSETS.includes(merged.asset))
      ? `About <strong>${short ? assetAmount(perDay, merged) : money(perDay, c)}</strong> of interest per day`
      : '');
    set('borrow_date', isNum(days) && days > 0 ? `${days} day${days === 1 ? '' : 's'} ago` : '');
  }

  // The preview runs before anything is saved, so a brand new trade in another
  // currency has no rate on it yet. Rather than convert with a rate invented in
  // the browser, the preview stays in the coin being spent and says where the
  // dollar figure comes from. It appears as soon as the stage is saved.
  const previewPrice = (usdValue, nativeValue) =>
    isNum(usdValue) ? `<strong>${usd(usdValue)}</strong>` : `<strong>${money(nativeValue, c)}</strong>`;
  const asSaved = isUsdPegged(c) ? '' : ' <span class="muted">(converted on save)</span>';

  // A short sells first and buys back second: its sale's hint is the price,
  // its buy-back's the price and the gross gain, as a long's sale is.
  if (short && stage === 'sell') {
    set('sell_amount', isNum(d.sellPrice)
      ? `${tickerOf(merged)} price ${previewPrice(d.sellPriceUsd, d.sellPrice)}${isNum(d.sellPriceUsd) ? '' : asSaved}`
      : '');
  }
  if (short && stage === 'buy') {
    const grossInCoin = !isUsdPegged(c) && isNum(d.grossGain) && !isNum(d.grossGainUsd);
    const gross = !isUsdPegged(c) && isNum(d.grossGainUsd) ? signedUsd(d.grossGainUsd) : signedMoney(d.grossGain, c);
    set('buy_amount', isNum(d.buyPrice)
      ? `${tickerOf(merged)} price ${previewPrice(d.buyPriceUsd, d.buyPrice)}${isNum(d.grossGain) ? `<br>Gross ${gross}` : ''}${
          isNum(d.buyPriceUsd) && !grossInCoin ? '' : asSaved
        }`
      : '');
  }

  if (stage === 'buy' && !short) {
    set('buy_eth', isNum(d.buyPrice)
      ? `${ASSETS.includes(merged.asset) ? tickerOf(merged) : 'Unit'} price ${previewPrice(d.buyPriceUsd, d.buyPrice)}${isNum(d.buyPriceUsd) ? '' : asSaved}`
      : '');
  }

  if (stage === 'sell' && !short) {
    // The gross gain the way the Sold card prints it: dollars first for a coin
    // that is not one, once both rates are there. In the coin it previewed
    // "ETH price $2,083.03, gross +306.00 EURC" while the card under the form
    // said +$313.79 - a dollar price beside a euro gain, and a figure the save
    // would not show.
    //
    // The note follows either figure falling back to the coin, not just the
    // price: with the sale's rate known and the purchase's missing, the price
    // has dollars and the gross does not, and "ETH price $3,080.00, gross
    // +1,000.00 EURC" with no marker read as two measured figures.
    const pegged = isUsdPegged(c);
    const grossInCoin = !pegged && isNum(d.grossGain) && !isNum(d.grossGainUsd);
    const gross = !pegged && isNum(d.grossGainUsd)
      ? signedUsd(d.grossGainUsd)
      : signedMoney(d.grossGain, c);
    set('sell_amount', isNum(d.sellPrice)
      ? `${tickerOf(merged)} price ${previewPrice(d.sellPriceUsd, d.sellPrice)}${
          // Its own line: run on after the price, it was wider than a stage
          // card and ran off the edge.
          isNum(d.grossGain) ? `<br>Gross ${gross}` : ''
        }${isNum(d.sellPriceUsd) && !grossInCoin ? '' : asSaved}`
      : '');
  }

  if (stage === 'repay') {
    const amountInput = form.querySelector('input[name="repay_amount"]');
    if (amountInput && amountInput.dataset.auto === '1') {
      const fresh = suggestedRepayOn(trade, merged.repay_date);
      if (fresh !== '' && String(fresh) !== amountInput.value) {
        amountInput.value = fresh;
        merged.repay_amount = fresh;
      }
    }

    // Recompute from the shared module rather than re-deriving here. A local
    // `sell_amount - repay_amount` disagreed with what the server stored: on a
    // partial sale the preview read -4,028.77 where the saved result was
    // +971.23.
    // Derived on the repayment date in the form. With the amount still blank
    // the loan is not repaid yet and runs to `asOf`, so on today's date the
    // hints said "36 days of loan" and suggested 30,118.36 beside a date
    // giving 19 days and the 30,062.47 the box had just been filled with.
    const after = derive(
      { ...merged, repay_date: merged.repay_date, repay_amount: merged.repay_amount },
      merged.repay_date || todayISO(),
    );
    const days = after.days;

    set('repay_date', isNum(days)
      ? `${days} day${days === 1 ? '' : 's'} of loan${
          isNum(after.interestPaid) ? `, interest ${money(after.interestPaid, c)}` : ''
        }`
      : '');

    // After fees, dollars first for a coin that is not one, the way the Repaid
    // card prints it (see `resultRow`). A euro preview with no rate yet falls
    // back to the coin when it can be had; a fee on a stage with no rate
    // leaves even that unknown, and it says when there will be a figure rather
    // than printing a euro gain that skipped the fees.
    // On its own line, as the sale's gross is: run on after the net gain it
    // was wider than a stage card and ran off the edge.
    const annual = isNum(after.pct) ? `<br><strong>${pct(after.pct)}</strong> annualized` : '';
    const realized = after.stages.repaid && isNum(after.grossGain);
    set('repay_amount', isUsdPegged(c) && isNum(after.netGain)
      ? `Net gain <strong class="${gainClass(after.netGain)}">${signedMoney(after.netGain, c)}</strong>${
          isNum(after.netGainUsd) ? ` (${signedUsd(after.netGainUsd)})` : ''
        }${annual}`
      : realized && isNum(after.netGainUsd)
        ? `Net gain <strong class="${gainClass(after.netGainUsd)}">${signedUsd(after.netGainUsd)}</strong>${
            isNum(after.netGain) ? ` (${signedMoney(after.netGain, c)})` : ''
          }${annual}`
        : realized && isNum(after.netGain)
          ? `Net gain <strong class="${gainClass(after.netGain)}">${signedMoney(after.netGain, c)}</strong>${asSaved}`
          : realized
            ? 'Net gain <span class="muted">worked out in dollars on save</span>'
          : isNum(after.suggestedRepay)
            ? `Suggested ${short ? assetAmount(after.suggestedRepay, merged) : money(after.suggestedRepay, c)} from the APR`
            : '');
  }
}

/* ---------------------------------------------------------- price alerts */

/**
 * The alert on a trade, or null. Read from the state directly rather than
 * passed down, the same way the stage cards already read `state.editing`.
 */
const alertFor = (id) => state.alerts?.[id] ?? null;

/**
 * Whether the trade's position is open, from the stage flags the cards have: a
 * long bought and not sold, a short sold and not bought back. The bell and the
 * Alert row show only then, on the card that opened it (Bought, or a short's
 * Sold), as `derive` calls it HOLDING.
 */
const positionOpen = (d) => (d.side === 'short' ? d.stages.sold && !d.stages.bought : d.stages.bought && !d.stages.sold);

/** The card a trade's position opens on: Bought, or a short's Sold. */
const openingStage = (t) => (isShort(t) ? 'sell' : 'buy');

/**
 * The summary row the Bought card grows once an alert is set.
 *
 * Armed only, because `state.alerts` is armed only. A fired or failed alert
 * lives in the Alerts view; the card is about what is being waited for.
 */
function alertRow(row, t, d) {
  // The same test the bell applies, and for the same reason. Recording the
  // sale does not delete the alert - that is deliberate, so undoing the sale
  // brings it back - but it does take the trade out of the sweep's reach, and
  // a card still naming the goal was the one thing on screen presenting a
  // suspended alert as a live one. The bell is gone by then, so there was not
  // even a way to clear it from here.
  if (!positionOpen(d)) return '';
  const a = alertFor(t.id);
  // The goal is a price of the market, which for cbBTC is BTC, so it says so.
  return a ? row('Alert', `${a.market ?? 'ETH'} ${usd(a.goalPrice)} goal`) : '';
}

const BELL_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.7 21a2 2 0 0 1-3.4 0" />
  </svg>`;

/**
 * The bell, beside Edit on the Bought card.
 *
 * Shown only while the asset is held, which is the only time a target price is
 * a question: before the purchase there is nothing to watch and after the sale
 * there is nothing to decide. That is the same test `derive` applies to call a
 * trade HOLDING, written from the stage flags the card already has.
 */
function alertBell(t, d) {
  if (!positionOpen(d)) return '';
  const a = alertFor(t.id);
  // The goal's own market, which the alert carries: the trade's could have
  // changed since it was set.
  const label = a ? `Price alert at ${a.market ?? 'ETH'} ${usd(a.goalPrice)}` : 'Set a price alert';

  return `<button class="btn btn--ghost btn--sm alert-bell ${a ? 'is-armed' : ''}" type="button"
    data-alert-trade="${t.id}" aria-label="${esc(label)}" data-tip="${esc(label)}">${BELL_SVG}</button>`;
}

/* ------------------------------------------------------------ stage cards */

const STAGES = [
  { key: 'borrow', name: 'Borrowed', done: (s) => s.borrowed, fields: (t) => borrowFields(t, { platform: true }) },
  // What was bought is in the card's heading - a picker on Bought while it is
  // being filled in, the asset's logo and ticker once it is - not in the name.
  { key: 'buy', name: 'Bought', done: (s) => s.bought, fields: buyFields },
  { key: 'sell', name: 'Sold', done: (s) => s.sold, fields: sellFields },
  { key: 'repay', name: 'Repaid', done: (s) => s.repaid, fields: repayFields },
];

/** A trade's stage cards in the order they happen (`stageOrder`), a short's buy-back named so. */
const stagesOf = (t) =>
  stageOrder(t).map((key) => {
    const s = STAGES.find((x) => x.key === key);
    return isShort(t) && key === 'buy' ? { ...s, name: 'Rebought' } : s;
  });

/** A stage's name on this trade's card. */
const stageName = (t, key) => stagesOf(t).find((s) => s.key === key)?.name ?? key;

const NOT_RECORDED = '<span class="muted">not recorded</span>';

/**
 * Every fee on the trade, in dollars. The stages with none recorded are named
 * as a count rather than counted as free, so a total that is short says so.
 */
function feesText(d) {
  const missing = d.feesMissing.length;
  const note = missing
    ? `<small class="fx-note">${missing} stage${missing === 1 ? '' : 's'} not recorded</small>`
    : '';
  return isNum(d.feesUsd) ? `${usd(d.feesUsd)}${note}` : NOT_RECORDED;
}

/**
 * A result that is built from more than one rate, so it names none. For a
 * dollar coin, in the coin as it always was. For any other, dollars lead and
 * the coin sits underneath: the ledger reports in dollars, and every total on
 * the page adds up the dollar figure. The colour comes from whichever figure
 * is printed on top.
 */
function resultRow(row, row2, d, label, native, usdValue, c, rowCls = '') {
  // Right aligned, both lines: left to itself the short dollar figure started
  // flush with the longer coin figure under it, short of the card's edge.
  const cls = ['stage__row--result', rowCls].filter(Boolean).join(' ');
  if (d.isUsdPegged) return row(label, signedMoney(native, c), gainClass(native), cls);
  const under = isNum(native) ? signedMoney(native, c) : '';
  // Only reached on a card whose stage is done, so a missing dollar figure is a
  // missing rate, and the coin figure underneath still stands when it is known.
  if (!isNum(usdValue)) return row2(label, RATE_MISSING, under, '', cls);
  return row2(label, signedUsd(usdValue), under, gainClass(usdValue), cls);
}

function stageSummary(stage, t, d) {
  // `rowCls` styles the row itself rather than its figure: `stage__row--gap`
  // opens the space that ends each card's date and amount block.
  const row = (label, value, cls = '', rowCls = '') =>
    value === '' || value == null
      ? ''
      : `<div class="stage__row${rowCls ? ` ${rowCls}` : ''}"><dt>${label}</dt><dd class="${cls}">${value}</dd></div>`;

  // The same row with the dollar equivalent underneath. A dollar coin has no
  // equivalent to state, so those cards stay exactly as they always were.
  const row2 = (label, value, sub, cls = '', rowCls = '') => {
    if (value === '' || value == null) return '';
    const under = d.isUsdPegged || !sub ? '' : `<small class="fx-note">${sub}</small>`;
    return `<div class="stage__row${rowCls ? ` ${rowCls}` : ''}"><dt>${label}</dt><dd class="${cls}">${value}${under}</dd></div>`;
  };

  // A row with a dollar figure and no native counterpart: the two parts a loan
  // cost in another currency splits into. They explain the figure above them
  // rather than standing on their own, so they are set quieter.
  const rowUsd = (label, value, cls = '') =>
    value === '' || value == null
      ? ''
      : `<div class="stage__row stage__row--sub"><dt>${label}</dt><dd class="${cls}">${value}</dd></div>`;

  // Every card puts the money on the second line, in the coin that was
  // borrowed, so the four cards can be read straight down.
  const c = t.borrow_currency;

  // Last on every card, in dollars whatever was borrowed. A stage saved before
  // fees were asked for has none, and says so: hiding the row would look like
  // the fee was never wanted, and $0.00 would state a fee nobody measured.
  // On a Solana platform no gas is recorded (`d.gasless`), so no gas row is
  // drawn at all: "not recorded" would say a fee was due that nobody asks for.
  const gasRow = (key, label = 'Gas fee', rowCls = '') => {
    if (d.gasless) return '';
    const fee = t[gasKey(key)];
    return row(label, isNum(fee) ? usd(fee) : NOT_RECORDED, '', rowCls);
  };
  // An optional Aave fee left blank is a leg that was not taken, not one that
  // went unrecorded, so it gets no row rather than a "not recorded" one.
  const optionalGasRow = (key, label) => (!d.gasless && isNum(t[key]) ? row(label, usd(t[key])) : '');

  if (isShort(t)) return shortSummary(stage, t, d, { row, row2, gasRow, c });

  switch (stage) {
    case 'borrow':
      return (
        row('Platform', PLATFORM_META[t.platform]
          ? `<span class="platform-name">${platformMark(t.platform)}${esc(PLATFORM_META[t.platform].label)}</span>`
          : '<span class="muted">-</span>') +
        // What its editor holds, so the side can be read without opening it.
        row('Open as', SIDE_META[t.side]
          ? `<span class="platform-name">${sideArrow(t.side)}${esc(SIDE_META[t.side].label)}</span>`
          : '<span class="muted">-</span>') +
        row('Wallet', walletCell(t.wallet_id)) +
        row('Date', fmtDate(t.borrow_date)) +
        row2('Amount', money(t.borrow_amount, c), fxNote(d.borrowUsd, d.fx.borrow)) +
        row('APR', pct(t.borrow_apr), '', 'stage__row--gap') +
        row(d.stages.repaid ? 'Loan length' : 'Running for', runningDays(t, d)) +
        gasRow('borrow')
      );
    case 'buy':
      return (
        row('Date', fmtDate(t.buy_date)) +
        row2('Spent', money(t.buy_amount, c), fxNote(d.buyUsd, d.fx.buy)) +
        row('Bought', assetAmount(t.buy_eth, t), '', 'stage__row--gap') +
        // ETH and cbBTC are quoted in dollars, so this column is converted.
        // Dividing a euro amount by a quantity of ETH gives euros per ETH,
        // which this used to print under a dollar sign.
        row(`${tickerOf(t)} price`, isNum(d.buyPriceUsd) ? usd(d.buyPriceUsd) : RATE_MISSING) +
        // Only when there is one. A card that says "Alert: none" on every
        // trade nobody set one on is four words of noise per row.
        alertRow(row, t, d) +
        gasRow('buy', esc(SWAP_FEE)) +
        optionalGasRow('buy_lend_gas_usd', 'Gas fee to lend')
      );
    case 'sell':
      return (
        row('Date', fmtDate(t.sell_date)) +
        row2('Received', money(t.sell_amount, c), fxNote(d.sellUsd, d.fx.sell)) +
        row('Sold', assetAmount(t.sell_eth, t), '', 'stage__row--gap') +
        row(`${tickerOf(t)} price`, isNum(d.sellPriceUsd) ? usd(d.sellPriceUsd) : RATE_MISSING) +
        (d.isPartialSale
          ? row2(`Cost of ${tickerOf(t)} sold`, money(d.costOfSoldEth, c), fxNote(d.costOfSoldEthUsd, d.fx.buy))
          : '') +
        (d.isPartialSale ? row('Still held', assetAmount(d.retainedEth, t)) : '') +
        // No single rate to name: the proceeds are converted at the sale's
        // rate and the cost basis at the purchase's, so quoting the sale rate
        // here invited a reader to multiply by it and get a different number.
        // Net gain and Loan cost, the other figures built from more than one
        // rate, already pass null for the same reason.
        resultRow(row, row2, d, 'Gross gain', d.grossGain, d.grossGainUsd, c) +
        optionalGasRow('sell_unstake_gas_usd', 'Gas fee to unstake') +
        gasRow('sell', esc(SWAP_FEE))
      );
    case 'repay':
      // The interest the loan actually cost, which is what the net gain is
      // computed from. Showing the theoretical accrual here meant the card did
      // not add up: gross minus the interest shown missed the net by cents.
      //
      // For a loan in another currency the dollar cost is the interest plus
      // whatever the currency itself did to the principal, so it is labelled
      // for what it is and the two parts are shown separately.
      return (
        row('Date', fmtDate(t.repay_date)) +
        row2('Repaid', money(t.repay_amount, c), fxNote(d.repayUsd, d.fx.repay)) +
        row2(
          d.isUsdPegged ? 'Interest' : 'Loan cost',
          money(d.interestPaid ?? d.accruedInterest, c),
          fxNote(d.loanCostUsd, null),
          '',
          'stage__row--gap',
        ) +
        // Only for a loan in another currency, and only once it is repaid. The
        // dollar cost can come out negative when the currency fell, and these
        // two rows are the whole explanation of how: crammed onto one line they
        // ran off the card, which is the one figure a reader most needs to see.
        (!d.isUsdPegged && isNum(d.principalFxUsd)
          ? rowUsd('of which interest', usd(d.interestPaidUsd)) +
            // Coloured by what it did to you, not by its sign. It is part of a
            // cost, so a positive figure (the euro rose, the loan cost more in
            // dollars) is the bad case and was being shown green, and the
            // favourable one - the reason a loan cost comes out negative - red.
            rowUsd('of which currency', signedUsd(d.principalFxUsd), gainClass(-d.principalFxUsd))
          : '') +
        // Spaced from the loan cost above it and, at Net gain, from the fees:
        // the Repaid card reads as three blocks, the loan, its fees, the result,
        // and the result is ruled off from the rest like a total under a sum,
        // and set bold like one.
        gasRow('repay', 'Gas fee', 'stage__row--gap') +
        (d.gasless ? '' : row('Total fees paid', feesText(d))) +
        resultRow(row, row2, d, 'Net gain', d.netGain, d.netGainUsd, c, 'stage__row--gap stage__row--rule stage__row--strong') +
        // Coloured from the rate it prints, not from the dollar gain behind
        // it. A cent made on a 30,000 loan is a real gain and a green
        // +$0.01, but annualized it is 0.0002%, which prints 0.00% - and a
        // green nothing is a claim the digits do not make.
        row('Annualized', pct(d.pct), pctClass(d.pct), 'stage__row--strong')
      );
    default:
      return '';
  }
}

/**
 * A short's cards: the loan in its asset, the sale, the buy-back with the
 * gross gain - the sale less buying back what was sold - and the repayment
 * with the interest in the asset and what it cost at the buy-back's price.
 * Gross gain less that cost and the fees is the Net gain under it.
 */
function shortSummary(stage, t, d, { row, row2, gasRow, c }) {
  const ticker = tickerOf(t);
  const priceRow = (v) => row(`${ticker} price`, isNum(v) ? usd(v) : RATE_MISSING);
  switch (stage) {
    case 'borrow':
      return (
        row('Platform', PLATFORM_META[t.platform]
          ? `<span class="platform-name">${platformMark(t.platform)}${esc(PLATFORM_META[t.platform].label)}</span>`
          : '<span class="muted">-</span>') +
        row('Open as', `<span class="platform-name">${sideArrow(t.side)}${esc(SIDE_META[t.side].label)}</span>`) +
        row('Wallet', walletCell(t.wallet_id)) +
        row('Date', fmtDate(t.borrow_date)) +
        row('Amount', assetAmount(t.borrow_amount, t)) +
        row('APR', pct(t.borrow_apr), '', 'stage__row--gap') +
        row(d.stages.repaid ? 'Loan length' : 'Running for', runningDays(t, d)) +
        (isNum(d.owed) ? row('Owed now', assetAmount(d.owed, t)) : '') +
        gasRow('borrow')
      );
    case 'sell':
      return (
        row('Date', fmtDate(t.sell_date)) +
        row2('Received', money(t.sell_amount, c), fxNote(d.sellUsd, d.fx.sell)) +
        row('Sold', assetAmount(t.sell_eth, t), '', 'stage__row--gap') +
        priceRow(d.sellPriceUsd) +
        (d.unsoldQty > 0 ? row('Not sold', assetAmount(d.unsoldQty, t)) : '') +
        alertRow(row, t, d) +
        gasRow('sell', esc(SWAP_FEE))
      );
    case 'buy':
      return (
        row('Date', fmtDate(t.buy_date)) +
        row2('Spent', money(t.buy_amount, c), fxNote(d.buyUsd, d.fx.buy)) +
        row('Rebought', assetAmount(t.buy_eth, t), '', 'stage__row--gap') +
        priceRow(d.buyPriceUsd) +
        // What buying back the quantity sold cost: Received on the Sold card
        // less this is the Gross gain under it.
        row2(`Cost of ${ticker} sold`, money(d.coverCost, c), fxNote(d.coverCostUsd, d.fx.buy)) +
        resultRow(row, row2, d, 'Gross gain', d.grossGain, d.grossGainUsd, c) +
        gasRow('buy', esc(SWAP_FEE))
      );
    case 'repay': {
      const interestQty = qtyAsPrinted(t.repay_amount, assetOf(t)) - qtyAsPrinted(t.borrow_amount, assetOf(t));
      return (
        row('Date', fmtDate(t.repay_date)) +
        row('Repaid', assetAmount(t.repay_amount, t)) +
        row('Interest', assetAmount(interestQty, t)) +
        // The interest at the buy-back's price: the rest of what was spent.
        row2('Interest cost', money(d.interestPaid, c), fxNote(d.interestPaidUsd, null), '', 'stage__row--gap') +
        gasRow('repay', 'Gas fee', 'stage__row--gap') +
        (d.gasless ? '' : row('Total fees paid', feesText(d))) +
        resultRow(row, row2, d, 'Net gain', d.netGain, d.netGainUsd, c, 'stage__row--gap stage__row--rule stage__row--strong') +
        row('Annualized', pct(d.pct), pctClass(d.pct), 'stage__row--strong')
      );
    }
    default:
      return '';
  }
}

function stageCard(stage, t, d) {
  const done = stage.done(d.stages);
  const editing = state.editing && state.editing.id === t.id && state.editing.stage === stage.key;

  // An id, so the asset picker in the heading can join the form by `form=`.
  // Stable across re-renders, like `submitKey`, which reads it first.
  const formId = `stage-${t.id}-${stage.key}`;
  let body;
  if (editing) {
    body = `<form id="${formId}" data-stage-form="${stage.key}" data-trade="${t.id}" novalidate>
      ${
        // A purchase not recorded yet is drawn for no asset, as its picker
        // starts: the column's default ETH is no choice anybody made.
        stage.fields(stage.key === 'buy' && !isShort(t) && !d.stages.bought ? { ...t, asset: startingAsset(t) } : t)
      }
      ${actions('Save', `data-cancel-stage`)}
    </form>`;
  } else if (done) {
    body = `<dl class="stage__rows">${stageSummary(stage.key, t, d)}</dl>`;
  } else {
    body = `<p class="stage__empty">Not yet.</p>`;
  }

  const canEdit = stage.key === 'borrow' || done || prerequisiteMet(stage.key, d.stages, isShort(t));

  return `<article class="stage ${done ? 'is-done' : ''}">
    <header class="stage__head">
      <span class="stage__marker">&#10003;</span>
      <span class="stage__name">${stage.name}</span>
      ${stageAsset(stage.key, t, d, editing, formId)}
      ${
        editing || !canEdit
          ? ''
          : `<button class="btn btn--ghost btn--sm" type="button" data-edit-stage="${stage.key}" data-trade="${t.id}">${done ? 'Edit' : '+ Add'}</button>`
      }
      ${stage.key === openingStage(t) && !editing ? alertBell(t, d) : ''}
    </header>
    ${body}
  </article>`;
}

/**
 * What the Bought and Sold headings say was bought: the picker while Bought is
 * being filled in, and the asset's logo and ticker on either card once the
 * purchase is recorded. Nothing before then - "Bought ETH" over "Not yet."
 * would state a choice nobody has made.
 */
function stageAsset(key, t, d, editing, formId) {
  // A short's asset is its loan's, picked on Borrowed: named on every swap card.
  if (isShort(t)) return key === 'buy' || key === 'sell' ? assetBadge(t) : '';
  if (key === 'buy' && editing) return assetHeadPicker(t, formId, d.stages.bought ? assetOf(t) : startingAsset(t));
  if ((key === 'buy' || key === 'sell') && d.stages.bought) return assetBadge(t);
  return '';
}

/** A stage only opens once the one before it is filled in: a short sells first. */
function prerequisiteMet(key, s, short = false) {
  if (short) {
    if (key === 'sell') return s.borrowed;
    if (key === 'buy') return s.sold;
    if (key === 'repay') return s.bought;
    return true;
  }
  if (key === 'buy') return s.borrowed;
  if (key === 'sell') return s.bought;
  if (key === 'repay') return s.sold;
  return true;
}

/* ---------------------------------------------------------- table render */

/**
 * The figure the Net gain column shows: the result once there is one,
 * otherwise the same estimate as the header's Open positions tile, at today's
 * price of the trade's market - ETH, or BTC for cbBTC - and exchange rate. The
 * sort reads it too, so the column orders by what is on screen.
 */
function shownGain(t, d) {
  return isNum(d.netGainUsd) ? d.netGainUsd : estimatedGainUsd(t, d, priceNow(t), state.fxNow);
}

/**
 * A Net gain cell's two parts: the figure (or a dash, or nothing) and the
 * chips that qualify it (or nothing). The figure is the dollars and, while the
 * trade is HOLDING and only then (the owner's choice), in brackets beneath, the
 * same gain as a percentage (`estimatedGainPct`, the alert's Gain (%)), in one
 * colour: the dollars', so +$0.40 (0.00%) is not half green and half grey.
 * Beneath, since beside them it made the table 90px wider than its panel. An estimate
 * carries no chip of its own: the row's pill and its empty Annualized already
 * say the trade is open.
 */
function gainParts(t, d) {
  const gain = shownGain(t, d);
  if (isNum(gain)) {
    const share = d.status === 'HOLDING' ? estimatedGainPct(t, d, priceNow(t), state.fxNow) : null;
    const fig = `<span class="gain-fig ${gainClass(gain)}">${signedUsd(gain)}${isNum(share) ? `<small>(${signedPct(share)})</small>` : ''}</span>`;
    if (isNum(d.netGainUsd)) return { fig, chips: '' };
    // Both, when both hold: hidden by "old price", a euro estimate on a
    // stand-in rate was marked nowhere (Onchain Data's totals had the same
    // fault).
    return { fig, chips: [priceNote(t, d), standInChip(t, d)].filter(Boolean).join(' ') };
  }
  // The chip only where a rate is what stands between the row and a figure.
  // A position waiting on its market's price would be sent to fetch rates that
  // cannot help it, so it says the price is missing instead; with the price
  // in, a missing rate is the only thing left, and the header tile already
  // says "no rate" for it. A trade with nothing to estimate keeps the old
  // rule, once the ETH is sold.
  const dash = '<span class="muted">-</span>';
  if (hasEstimate(d)) {
    if (estimateNeedsPrice(d) && priceNow(t) === null) return { fig: dash, chips: priceNote(t, d) };
    return d.fxComplete ? { fig: dash, chips: '' } : { fig: '', chips: RATE_MISSING };
  }
  return d.stages.sold && !d.fxComplete ? { fig: '', chips: RATE_MISSING } : { fig: dash, chips: '' };
}

/** Chips as room: their width, without their focus, tip or spoken sentence. */
const ghostChips = (html) =>
  html.replace(/ tabindex="0"| data-tip="[^"]*"/g, '').replace(/<span class="sr-only">[^<]*<\/span>/g, '');

/**
 * Every set of chips the Net gain cells of `trades` carry, as room: drawn
 * invisibly under each cell's own chips, they make every cell's chip slot as
 * wide as the widest in the table, so every figure ends on one line. Without
 * it a figure beside "old price" or "no price" (no fresh price) ended short of
 * the rest by the chip's width.
 */
function gainRoom(trades) {
  return [...new Set(trades.map((t) => ghostChips(gainParts(t, t.derived || derive(t)).chips)).filter(Boolean))];
}

/**
 * The figure, then a slot holding the cell's chips over the table's room
 * (`gainRoom`), left aligned, so the chips start where the figures end. One
 * span around the lot: below 760px the cell is a flex row, and as two items
 * the figure floated mid-row with its chip pinned to the far edge, apart from the
 * number it qualifies. A cell with no figure ("no rate") has its chip in the
 * slot, where the other rows' chips are.
 */
function gainCellHtml(t, d, room = []) {
  const { fig, chips } = gainParts(t, d);
  if (!chips && !room.length) return `<span>${fig}</span>`;
  const layers = room.map((r) => `<span class="gain-slot__room" aria-hidden="true">${r}</span>`).join('');
  return `<span>${fig} <span class="gain-slot">${layers}${chips ? `<span class="gain-slot__chips">${chips}</span>` : ''}</span></span>`;
}

/**
 * The server closes a trade's armed alert when the save leaves it holding
 * nothing (`closeUnwatched` in alerts.js), or changes what it bought
 * (`closeForAssetChange`): the goal was a price of the other market. The same
 * here, so the bell and the Alerts list agree with it without a reload.
 */
function closeAlertsOnSale(id, { assetChanged = false } = {}) {
  const t = state.trades.find((x) => x.id === id);
  if (!t || (positionOpen(derive(t)) && !assetChanged)) return;
  if (!state.alerts[id]) return;
  delete state.alerts[id];
  if (state.alertLog) {
    state.alertLog = state.alertLog.map((a) =>
      a.tradeId === id && a.status === 'armed' ? { ...a, status: 'closed' } : a,
    );
  }
  alertWriteSeq += 1;
}

/**
 * "no rate" beside an estimate whose trade is missing a rate of its own, with
 * today's standing in: the figure is fine as a rough guide, but the trade still
 * needs its own rate before it can close with a real result. Empty otherwise.
 */
function standInChip(t, d) {
  return !d.fxComplete && estimateRate(t, d, state.fxNow) !== null ? warnChip('no rate', TIPS.estToday) : '';
}

/**
 * Rewrite the estimate cells in place when the ETH price or today's rate moves.
 *
 * Not a re-render of the table: this runs on every quote, every five minutes,
 * and redrawing the table would take focus out of a stage form being typed
 * into. The rows keep their order until the next render, which re-sorts.
 */
/**
 * A container's markup rewritten, keeping keyboard focus on the same control
 * in the new markup. The "no rate" and "old price" chips are focusable for their
 * tooltips, and a price landing every five minutes rewrote the hero and the
 * Net gain cells under them: a keyboard or screen-reader user reading one was
 * dropped to the page, the next Tab starting from the top.
 */
const FOCUSABLE = '[tabindex], button, a[href], input, select, textarea';
function setKeepingFocus(el, html) {
  if (!el) return;
  const back = keepingFocus(el);
  el.innerHTML = html;
  back();
}

/**
 * What `setKeepingFocus` does around its write, for a container redrawn some
 * other way (the Alerts tab by `render`): read where focus is in `el` now, and
 * answer a function that puts it back on the same control once it is redrawn.
 */
function keepingFocus(el) {
  const active = document.activeElement;
  const inside = el.contains(active) && active !== el;
  const index = inside ? [...el.querySelectorAll(FOCUSABLE)].indexOf(active) : -1;
  // Only keys that find this control now: `data-numeric` is on every figure
  // in a form, and focus on a stage's gas fee came back on its amount, the
  // caret with it, when another trade's save redrew the table.
  const keys = inside ? focusKeys(active).filter((sel) => el.querySelector(sel) === active) : [];
  let caret = null;
  try {
    if (inside && typeof active.selectionStart === 'number') caret = [active.selectionStart, active.selectionEnd];
  } catch {
    /* a control with no caret */
  }
  const place = inside ? focusPlace(active, el) : null;
  return () => {
    if (!inside) return;
    // The same control by what it is, then by its kind and place within the
    // nearest row or card known by what it is, then what stands in for it there
    // (`data-focus-default`), and only then by its place in the whole container.
    // By place alone, a card's "Paste a hash" turning into "Searching…" during a
    // scan moved every control after it by one: focus left the hash being typed
    // for Cancel, a hash link for its ×, and a chip for the next one along.
    const takes = (n) => n && !n.disabled;
    let target = null;
    for (const sel of keys) {
      target = el.querySelector(sel);
      if (target) break;
    }
    if (!takes(target) && place) {
      const scope = place.scope.map((sel) => el.querySelector(sel)).find(Boolean) ?? (place.scope.length ? null : el);
      target = scope?.querySelectorAll(place.kind)[place.nth] ?? null;
      // Gone from its card - the magnifier once its hash is found, "Paste a
      // hash" while the stage is searched - focus stays in the card, on what
      // replaced it, rather than falling to the page.
      if (!takes(target) && scope && scope !== el) {
        target =
          [...scope.querySelectorAll('[data-focus-default]')].find(takes) ?? (scope.matches(FOCUSABLE) ? scope : null);
        // Else the control that opens and closes it: a Stats card's fold button
        // for its body. New rates took the "no rate" chip a reader was on out of
        // By wallet, the card had nothing else in that place, and focus fell to
        // the page, the reader sent back to the top.
        if (!takes(target) && scope.id) target = el.querySelector(`[aria-controls="${CSS.escape(scope.id)}"]`);
      }
    }
    if (!takes(target)) target = index >= 0 ? el.querySelectorAll(FOCUSABLE)[index] : null;
    if (!takes(target)) return;
    target.focus({ preventScroll: true });
    if (caret) {
      try {
        target.setSelectionRange(...caret);
      } catch {
        /* not a text control */
      }
    }
  };
}

/**
 * Selectors that find `el` again in markup drawn anew: its id, its own
 * data-* attributes, or its name within a form known by id or data-*.
 * Field ids carry a random part (`field`), so an id may not be found again.
 */
function focusKeys(el) {
  const q = (v) => CSS.escape(v);
  const data = (node) =>
    [...node.attributes]
      .filter((a) => a.name.startsWith('data-') && a.name !== 'data-tip')
      .map((a) => `[${a.name}="${q(a.value)}"]`)
      .join('');
  const keys = [];
  if (el.id) keys.push(`#${q(el.id)}`);
  const own = data(el);
  if (own) keys.push(`${el.tagName.toLowerCase()}${own}`);
  const form = el.form ?? el.closest('form');
  if (el.name && form) {
    const formSel = form.id ? `#${q(form.id)}` : data(form) ? `form${data(form)}` : '';
    if (formSel) keys.push(`${formSel} [name="${q(el.name)}"]`);
  }
  return keys;
}

/**
 * Where a control without keys of its own sits: the nearest ancestor below
 * `root` that has keys (a trade's row, a stage's card), what kind of control
 * it is - its tag, classes and tooltip, as the "no rate" chips have nothing
 * else - and which of that kind within the ancestor. Controls coming and
 * going elsewhere in a card or the container then no longer move it.
 */
function focusPlace(active, root) {
  let scope = [];
  let within = root;
  // Keys that name only this ancestor: a Net gain cell's `data-label` is on
  // every row's, and found again it was the first row's.
  for (let n = active.parentElement; n && n !== root && !scope.length; n = n.parentElement) {
    scope = focusKeys(n).filter((sel) => root.querySelectorAll(sel).length === 1);
    if (scope.length) within = n;
  }
  const tip = active.getAttribute('data-tip');
  const kind =
    active.tagName.toLowerCase() +
    [...active.classList].filter((c) => !c.startsWith('is-')).map((c) => `.${CSS.escape(c)}`).join('') +
    (tip ? `[data-tip="${CSS.escape(tip)}"]` : '');
  return { scope, kind, nth: [...within.querySelectorAll(kind)].indexOf(active) };
}

/**
 * Focus a control and bring it out from under the sticky header: a plain
 * `focus()` does not scroll an element already in the viewport, and on a phone
 * the header covers the top 160px of it - a field flagged by Save, or the
 * Edit button after it, took focus there unseen. `scroll-padding-top` on the
 * page (styles.css) is what `nearest` keeps it clear of.
 */
function focusInView(el) {
  if (!el) return;
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: 'nearest' });
}

/** The day the trades table was last drawn on (`refreshEstimateCells`). */
let tableDay = null;

/** "1 day", "19 days". */
const daysText = (n) => `${n} day${n === 1 ? '' : 's'}`;

/** The Borrowed card's length of the loan, found again on a new day. */
const runningDays = (t, d) => (isNum(d.days) ? `<span data-running="${t.id}">${daysText(d.days)}</span>` : '');

function refreshEstimateCells() {
  // Onchain Data's rows and each wallet's Est. gain are drawn from the same
  // price and rate; drawn only on a visit, they kept the price they were
  // first drawn at while the header moved on.
  if (state.view === 'wallets') renderOnchainData();
  // A new day since the table was drawn: its days count one more, and only the
  // Net gain cells were drawn again, so a tab left open overnight had today's
  // interest beside yesterday's Days until something else redrew the table.
  const newDay = state.view === 'trades' && tableDay !== null && tableDay !== todayISO();
  if (newDay && !underUsersHands()) {
    render();
    return;
  }
  if (resortByEstimate()) return;
  // Every row's cell, not only the estimates: a price going stale puts "old
  // price" on some and widens the table's chip slot (`gainRoom`), which a
  // closed trade's figure has to keep in line with too.
  const rows = [...document.querySelectorAll('#table-mount tr.row[data-trade]')]
    .map((tr) => [tr, state.trades.find((x) => String(x.id) === tr.dataset.trade)])
    .filter(([, t]) => t);
  const room = gainRoom(rows.map(([, t]) => t));
  for (const [tr, t] of rows) {
    const cell = tr.querySelector(':scope > td[data-label="Net gain"]');
    if (cell) setKeepingFocus(cell, gainCellHtml(t, derive(t), room));
    // Under someone's hands the days alone, where they are printed.
    if (!newDay) continue;
    const { days } = derive(t);
    if (!isNum(days)) continue;
    const dayCell = tr.querySelector(':scope > td[data-label="Days"]');
    if (dayCell) dayCell.textContent = days;
    const running = document.querySelector(`#table-mount [data-running="${t.id}"]`);
    if (running) running.textContent = daysText(days);
  }
}

/**
 * Redraw the table when it is sorted by Net gain and a new price or rate has
 * changed the order. True when it did, since the redraw rewrote every cell.
 *
 * The page loads before the first ETH price, so a held trade sorted as having
 * no figure, sat last - often on another page - and stayed there once its cell
 * filled in. Only when the order actually moved, and never under someone's
 * hands: an open stage form, focus anywhere in the table, an expanded row on
 * this page or an open dialog means the rows stay put until the next render,
 * which sorts them anyway. An expanded row is checked by itself because a save
 * leaves focus on the page: a euro trade's first quote at today's rate moved
 * one from +$2,888 to -$723 and sent it, open, to another page. A dialog
 * because Cancel hands focus back to the button that opened it, and a redraw
 * underneath had replaced that button, so focus fell to the top of the page.
 */
function resortByEstimate() {
  if (state.view !== 'trades' || state.sort.key !== 'gain') return false;
  const mount = document.getElementById('table-mount');
  if (!mount || underUsersHands()) return false;
  const rows = tableTrades();
  const page = clampPage(rows.length);
  const want = rows
    .slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
    .map((t) => String(t.id));
  const have = [...mount.querySelectorAll('tr.row[data-trade]')].map((tr) => tr.dataset.trade);
  // No rows drawn yet means boot has not rendered the table; that render sorts.
  if (!have.length || want.join() === have.join()) return false;
  renderTable();
  return true;
}

/**
 * Whether a redraw nobody asked for would land under someone's hands: a row
 * expanded, a stage form or a dialog open, or focus anywhere in the page's
 * main area. Shared by the two redraws that arrive on their
 * own - a re-sort by a new estimate and new rates from the server - because the
 * second was written with a narrower copy of the first's checks and moved an
 * expanded row to another page, and took focus off a year tab or a Delete.
 */
function underUsersHands() {
  // Any expanded row, not only one on the page drawn: read from state rather
  // than the table, which a new order may already have moved it out of. A row
  // left open on another page only delays the redraw to the next render.
  // But not one the History filter hides, nor one of another year: no page
  // shows it, and no price or rate brings it back, so it held the Net gain
  // order and new rates back until something else redrew the table - a 2025
  // row left open, then the 2026 tab picked, kept a -$8,093 row above the
  // +$1,107 ones.
  if (tableTrades().some((t) => state.openIds.has(t.id))) return true;
  if (document.querySelector('[data-stage-form], dialog[open]')) return true;
  return !!document.querySelector('main')?.contains(document.activeElement);
}

/** The quantity the Amount column shows: what a long bought, what a short borrowed. */
const rowQty = (t) => (isShort(t) ? t.borrow_amount : t.buy_eth);

function tradeRow(t, index, total, { readOnly = false, room = [] } = {}) {
  const d = t.derived || derive(t);
  // A read-only row (the Wallets tab's Onchain Data) never opens the stage
  // editors: its trade is edited on the Trades tab, and two open copies of one
  // stage form would fight over `captureDraft`. It opens there into its slim
  // cards instead (`simStageCards`), by its own set and attribute - any trade,
  // a holding one's loan and purchase as much as a closed one's four stages.
  const isOpen = !readOnly && state.openIds.has(t.id);
  const simToggle = readOnly;
  const simOpen = simToggle && state.simOpenIds.has(t.id);

  // A trade has an end date only once the loan is repaid, so that is the only
  // time a range is shown. While it is still running the borrow date stands
  // alone rather than being paired with today, which would put a date on the
  // row that nobody entered and that changes by itself overnight.
  //
  // Gated on stages.repaid rather than on repay_date being set: that flag also
  // requires a repayment amount, and it is what the rest of the app means by
  // closed, so the range can never appear on a row the table does not call CLOSED.
  //
  // fmtDate escapes its own output, so nothing here is escaped a second time.
  const dates = d.stages.repaid
    ? `<span class="row__date">${fmtDate(t.borrow_date)}</span><span class="row__arrow" aria-hidden="true">&rarr;</span>` +
      // <wbr>: with each date kept whole, the range had no place left to break.
      `<span class="sr-only"> to </span><wbr><span class="row__date">${fmtDate(t.repay_date)}</span>`
    : `<span class="row__date">${fmtDate(t.borrow_date)}</span>`;

  const gainCell = gainCellHtml(t, d, room);

  return `
  ${
    // Not `.row` and no `data-trade` when read-only: the body's click handler
    // opens any `.row`, and would expand the trade on the Trades tab instead.
    simToggle
      ? `<tr class="row-static row-static--toggle ${simOpen ? 'is-open' : ''}" data-sim-trade="${t.id}" tabindex="0" aria-expanded="${simOpen}">`
      : readOnly
        ? '<tr class="row-static">'
        : `<tr class="row ${isOpen ? 'is-open' : ''}" data-trade="${t.id}" tabindex="0" aria-expanded="${isOpen}">`
  }
    <td data-label="Trade date">
      <div class="row__asset">
        ${readOnly && !simToggle ? '' : '<span class="caret"></span>'}
        ${sideMark(t)}${isShort(t) ? assetMark(t, 26) : coin(t.borrow_currency)}
        <span class="row__stack">
          <span>${isNum(d.borrowUsd) ? usd(d.borrowUsd) : unsizedShort(d) ? '<span class="muted">-</span>' : RATE_MISSING}</span>
          ${
            // Only for a coin that is not a dollar. On a dollar stablecoin the
            // native amount and the line above it are the same number, and
            // printing it twice is noise. A short's loan is its asset, said
            // always: its dollars are only known from the sale.
            isShort(t)
              ? `<small class="row__native">${assetAmount(t.borrow_amount, t)}</small>`
              : d.isUsdPegged
                ? ''
                : `<small class="row__native">${money(t.borrow_amount, t.borrow_currency)}</small>`
          }
          <small>${dates}</small>
          ${
            // Onchain Data: its stages a check found differing from the chain,
            // kept up to date in place (`refreshCheckCounts`).
            simToggle
              ? (() => {
                  const n = differingStages([t]);
                  return `<small class="row__differs" data-differs-trade="${t.id}"${n ? '' : ' hidden'}>${n ? differsText(n) : ''}</small>`;
                })()
              : ''
          }
        </span>
      </div>
    </td>
    <td data-label="Amount" class="num col-qty">${
      // The logo says which asset; the ticker is there for a screen reader
      // and on hover, since 0.1000 cbBTC and 8.0773 ETH are not one scale.
      // Four places here (`tableQty`); the hover carries the asset's own.
      // A short's is what it borrowed, from the start.
      isNum(rowQty(t))
        ? `<span class="asset-cell" data-tip="${esc(assetAmount(rowQty(t), t))}">${assetMark(t)}${tableQty(rowQty(t), t)}<span class="sr-only"> ${esc(tickerOf(t))}</span></span>`
        : '<span class="muted">-</span>'
    }</td>
    <td data-label="Buy price" class="num">${isNum(d.buyPriceUsd) ? usd(d.buyPriceUsd) : '<span class="muted">-</span>'}</td>
    <td data-label="Sell price" class="num">${isNum(d.sellPriceUsd) ? usd(d.sellPriceUsd) : '<span class="muted">-</span>'}</td>
    <td data-label="Sell date">${d.stages.sold ? fmtDate(t.sell_date) : '<span class="muted">-</span>'}</td>
    <td data-label="Days" class="num">${isNum(d.days) ? d.days : ''}</td>
    <td data-label="Net gain" class="num">${gainCell}</td>
    <td data-label="Annualized" class="num">${isNum(d.pct) ? `<span class="${pctClass(d.pct)}">${pct(d.pct)}</span>` : '<span class="muted">-</span>'}</td>
    <td data-label="Status"><span class="pill pill--${d.status}">${statusLabel(d)}</span></td>
  </tr>
  ${simOpen ? `<tr class="detail"><td colspan="9"><div class="stages stages--sim">${simStageCards(t, d)}</div></td></tr>` : ''}
  ${
    isOpen
      ? `<tr class="detail"><td colspan="9">
          <div class="stages">${stagesOf(t).map((s) => stageCard(s, t, d)).join('')}</div>
          <div class="detail__foot">
            <span class="detail__note">${
              // The id first, and the position said in words. `#N` is the
              // trade's own id everywhere else in this app - the Alerts table,
              // every Telegram message - and here it was the row's place in
              // the current sort, so one trade called itself #4, #9 or #2
              // depending on which column the table happened to be ordered by.
              `Trade #${t.id} &middot; row ${index} of ${total} &middot; added ${fmtDate(localDay(t.created_at))}`
            }</span>
            <button class="btn btn--sm btn--danger" type="button" data-delete="${t.id}">Delete trade</button>
          </div>
        </td></tr>`
      : ''
  }`;
}

/**
 * Capture what is typed into the open stage form so a re-render does not throw
 * it away. Switching to Summary and back used to silently reset the fields to
 * the stored values.
 */
function captureDraft() {
  const form = document.querySelector('[data-stage-form]');
  if (!form) return null;
  return {
    id: Number(form.dataset.trade),
    stage: form.dataset.stageForm,
    values: payloadOf(form),
    // What a borrow form keeps on itself across a switch of side
    // (`SIDE_KEPT`): drawn afresh from the saved trade, a coin picked before
    // Short came back as the saved one, and Long again as the figure typed.
    kept: Object.fromEntries(SIDE_KEPT.filter((k) => k in form.dataset).map((k) => [k, form.dataset[k]])),
    // The fields still following their date (`data-auto`): the repayment's
    // amount, a short's rebought quantity.
    auto: [...form.querySelectorAll('input[data-auto="1"]')].map((i) => i.name),
    // The flagged field too. Only the values came back across a redraw, so a
    // refused repayment of 1 returned unflagged, and its hints were worked
    // out from it: "Net gain +10,494.00 USDC".
    flagged: flaggedField(form),
  };
}

/**
 * The open form's figures while its row is off the page drawn: a slow save
 * that landed while another trade's form was being typed into follows its own
 * trade to that one's page - widening the History filter on the way, say -
 * and the form left behind lost what was typed, silently, at the next redraw.
 * Kept while that form stays open, and put back when its page is drawn again.
 */
const keptDraft = () =>
  state.editing && state.draft?.id === state.editing.id && state.draft.stage === state.editing.stage
    ? state.draft
    : null;

/** True when the draft belonged to the form on screen and was put back. */
function restoreDraft(draft) {
  if (!draft) return false;
  const form = document.querySelector('[data-stage-form]');
  if (!form || Number(form.dataset.trade) !== draft.id || form.dataset.stageForm !== draft.stage) {
    return false;
  }
  for (const [name, value] of Object.entries(draft.values)) {
    const input = form.elements[name];
    if (input && input.value !== value) input.value = value;
  }
  // An asset picked but not saved: the fields were drawn for the saved one,
  // so they are drawn again for the pick, with the values just put back.
  const trade = state.trades.find((t) => t.id === draft.id);
  // Any pick on a purchase not recorded yet too: drawn for no asset, its
  // fields would keep the neutral words beside ETH picked.
  if (trade && form.dataset.stageForm === 'buy' && draft.values.asset && (draft.values.asset !== assetOf(trade) || !derive(trade).stages.bought)) {
    applyAsset(form, trade);
    // And what was typed into a field the pick drew - the sale's quantity.
    for (const [name, value] of Object.entries(draft.values)) {
      const input = form.elements[name];
      if (input && input.value !== value) input.value = value;
    }
  }
  // The amount's ticker is drawn from the saved trade, and only the input
  // handler ever updated it. A currency changed in the form and then carried
  // across a re-render came back labelled with the old coin, beside a hint
  // already in the new one.
  // A side or a short's asset picked but not saved: the loan's fields drawn
  // again for it, with the values put back.
  const resided =
    form.dataset.stageForm === 'borrow' &&
    ((draft.values.side ?? '') !== (trade?.side ?? '') ||
      (draft.values.side === 'short' && draft.values.asset && draft.values.asset !== assetOf(trade ?? {})));
  // What the switches of side kept, back on the form; its fields hold the
  // draft's figures, typed for the draft's side, so `applySide` has no switch
  // to make. And the asset the draft picked: drawn from the saved long, the
  // form had no asset picker to put it back into, so its fields came back for
  // the one a short starts on, "SOL borrowed" beside PSOL picked.
  // And the coin kept while Short hid its picker: drawn from the saved long,
  // the picker came back on the saved coin, which `applySide` took for a
  // pick, and Long came back on USDC with EURC picked.
  if (form.dataset.stageForm === 'borrow') {
    Object.assign(form.dataset, draft.kept, { drawn: draft.values.side === 'short' ? 'Short' : 'Long' });
    if (draft.values.asset) form.dataset.asset = draft.values.asset;
    const coin = form.elements.borrow_currency;
    if (coin && draft.kept?.coin && !('borrow_currency' in draft.values)) coin.value = draft.kept.coin;
  }
  if (trade && resided) {
    applySide(form, trade);
    for (const [name, value] of Object.entries(draft.values)) {
      const input = form.elements[name];
      if (input && input.value !== value) input.value = value;
    }
  }
  const unit = form.querySelector('[data-field="borrow_amount"] .control__suffix');
  if (unit && draft.values.borrow_currency && draft.values.side !== 'short') unit.textContent = draft.values.borrow_currency;
  // A short's Sold form picks its coin (Settled in) above the amount received,
  // whose unit the input handler follows; across a redraw it came back in the
  // saved coin, "34,500 USDC" beside EURC picked.
  const received = form.querySelector('[data-field="sell_amount"] .control__suffix');
  if (received && draft.values.borrow_currency) received.textContent = draft.values.borrow_currency;
  // And the pickers, whose buttons are drawn from the saved trade too - the
  // asset's among them, in the heading outside the form.
  const outside = form.id ? document.querySelectorAll(`[data-field-of="${form.id}"] [data-coin-select]`) : [];
  for (const box of [...form.querySelectorAll('[data-coin-select]'), ...outside]) syncCoinSelect(box);
  // A platform picked but not saved: its gas field as the pick says.
  syncGasFields(form);
  for (const input of form.querySelectorAll('input[data-auto="1"]')) {
    if (!draft.auto.includes(input.name)) delete input.dataset.auto;
  }
  if (draft.flagged?.message) {
    showFormError(form, draft.flagged.message, draft.flagged.name, { focus: false, refused: draft.flagged.refused });
  }
  return true;
}

/**
 * The status chips beside History, each with how many trades it would show,
 * so an empty one reads as empty before it is pressed, and the platform chips
 * under them (`PLATFORM_FILTERS`). Each count is what the table would show
 * with that chip, so it takes the other row as it stands: Closed under Kamino
 * counts closed Kamino trades. Nothing until the ledger has loaded and holds
 * a trade: counts of a ledger not yet read would say 0, and on an empty one
 * there is nothing to narrow.
 */
function renderFilterBar() {
  const mount = document.getElementById('trade-filter');
  const platformMount = document.getElementById('platform-filter');
  if (!mount) return;
  if (!state.loaded || state.trades.length === 0) {
    mount.innerHTML = '';
    if (platformMount) platformMount.innerHTML = '';
    return;
  }
  const settled = settlePlatforms(state.platformFilter);
  if (settled !== state.platformFilter) {
    state.platformFilter = settled;
    savePlatformFilter();
  }
  // Within the year shown, each trade by its status now, as its row shows it.
  const rows = tradesView().rows;
  const only = (f) => (f === 'all' ? [] : [f]);
  const count = (f) => rows.filter((t) => inFilter(t, only(f), state.platformFilter)).length;
  const pressed = (list, f) => (f === 'all' ? list.length === 0 : list.includes(f));
  const trades = (n) => `${n} ${n === 1 ? 'trade' : 'trades'}`;
  // Named in words, not by its content: label and count ran together as
  // "Closed12" for a screen reader. The aria-label overrides the bubble's
  // CSS text, so the tip reaches a screen reader as a description instead,
  // from a hidden copy (aria-describedby reads hidden elements).
  mount.innerHTML = `<div class="filterbar" role="group" aria-label="Show trades by status">${TRADE_FILTERS.map((f) => {
    const n = count(f);
    return `<button class="fchip fchip--${f}" type="button" data-trade-filter="${f}" aria-pressed="${pressed(
      state.filter,
      f,
    )}" aria-label="${f === 'all' ? 'All statuses' : FILTER_LABELS[f]}, ${trades(n)}" data-tip="${esc(FILTER_TIPS[f])}" aria-describedby="fchip-tip-${f}">${FILTER_LABELS[f]} <span class="fchip__count" aria-hidden="true">${n}</span></button>`;
  }).join('')}${TRADE_FILTERS.map((f) => `<span id="fchip-tip-${f}" hidden>${esc(FILTER_TIPS[f])}</span>`).join('')}</div>`;
  if (!platformMount) return;
  // The apps' logos stand where the status chips' dots are; Not recorded has
  // the dashed circle a trade with no platform shows on its Borrowed card.
  const onPlatform = (p) => rows.filter((t) => inFilter(t, state.filter, only(p))).length;
  platformMount.innerHTML = `<div class="filterbar" role="group" aria-label="Show trades by platform">${platformChips()
    .map((p) => {
      const n = onPlatform(p);
      const label = platformFilterLabel(p);
      const tip =
        p === 'none' ? ` data-tip="${esc(PLATFORM_NONE_TIP)}" aria-describedby="fchip-tip-platform-none"` : '';
      return `<button class="fchip fchip--platform" type="button" data-platform-filter="${p}" aria-pressed="${pressed(
        state.platformFilter,
        p,
      )}" aria-label="${p === 'all' ? 'All platforms' : esc(label)}, ${trades(n)}"${tip}>${
        p === 'all' ? '' : platformLogo(p === 'none' ? null : p)
      }${esc(label)} <span class="fchip__count" aria-hidden="true">${n}</span></button>`;
    })
    .join('')}${
    platformChips().includes('none') ? `<span id="fchip-tip-platform-none" hidden>${esc(PLATFORM_NONE_TIP)}</span>` : ''
  }</div>`;
}

/**
 * The empty table's words when the chips leave nothing: what each row asks,
 * then why nothing answers it. "No closed trades on Aave or Kamino".
 */
function filterEmptyWords() {
  const year = esc(tradesYearWords());
  const statuses = state.filter.map((f) => FILTER_LABELS[f].toLowerCase()).join(' or ');
  const apps = state.platformFilter.filter((p) => p !== 'none').map(platformFilterLabel);
  const where = [
    ...(apps.length ? [`on ${apps.join(' or ')}`] : []),
    ...(state.platformFilter.includes('none') ? ['with no platform recorded'] : []),
  ].join(' or ');
  const head = `No ${statuses ? `${statuses} ` : ''}trades${where ? ` ${where}` : ''}`;
  const status = state.filter.length > 1 ? 'any of those statuses' : 'that status';
  // Not recorded is no platform, so never "on that platform": it was said
  // of Closed with Not recorded alone.
  const none = state.platformFilter.includes('none');
  const on = apps.length > 1 ? 'any of those platforms' : 'that platform';
  let why;
  if (!state.platformFilter.length) why = `Nothing in ${year} has ${status} right now.`;
  else if (!state.filter.length) {
    why = !apps.length
      ? `Every trade in ${year} has its platform recorded.`
      : `Nothing in ${year} was run on ${on}${none ? ' or is without a platform' : ''}.`;
  } else {
    why = !apps.length
      ? `Nothing in ${year} without a platform has ${status} right now.`
      : `Nothing in ${year} has ${status} on ${on}${none ? ' or without a platform' : ''} right now.`;
  }
  return { head: esc(head), why };
}

function renderTable() {
  const mount = document.getElementById('table-mount');
  tableDay = todayISO();
  renderFilterBar();
  if (!state.loaded) {
    mount.innerHTML = LOADING;
    return;
  }

  if (state.trades.length === 0) {
    mount.innerHTML = `<div class="empty">
      <h3>No trades yet</h3>
      <p>Start with the stablecoin you borrowed, on ${esc(PLATFORM_WORDS)}, then add each stage as it happens.</p>
    </div>`;
    return;
  }

  if (tradesView().rows.length === 0) {
    mount.innerHTML = `<div class="empty">
      <h3>No trades in ${esc(state.tradesYear)} yet</h3>
      <p>No loan was open in ${esc(state.tradesYear)}. Start one with New trade, or look at another year.</p>
      <button class="btn btn--sm" type="button" data-trades-year="all">Show all years</button>
    </div>`;
    state.draft = keptDraft();
    return;
  }

  const rows = tableTrades();
  if (rows.length === 0) {
    const empty = filterEmptyWords();
    mount.innerHTML = `<div class="empty">
      <h3>${empty.head}</h3>
      <p>${empty.why}</p>
      <button class="btn btn--sm" type="button" data-clear-filters>Show all trades</button>
    </div>`;
    state.draft = keptDraft();
    return;
  }
  const total = rows.length;
  const page = clampPage(total);
  const start = (page - 1) * PAGE_SIZE;
  const shown = rows.slice(start, start + PAGE_SIZE);

  mount.innerHTML = `${sortControl()}
  <div class="table-scroll">
  <table class="table">
    <thead>
      <tr>
        ${sortHeader('trade')}${sortHeader('eth', 'num col-qty')}${sortHeader('buy', 'num')}${sortHeader('sell', 'num')}${sortHeader('sold')}
        ${sortHeader('days', 'num')}${sortHeader('gain', 'num')}${sortHeader('pct', 'num')}${sortHeader('status')}
      </tr>
    </thead>
    <tbody>
      ${(() => {
        const room = gainRoom(shown);
        return shown.map((t, i) => tradeRow(t, start + i + 1, total, { room })).join('');
      })()}
    </tbody>
  </table>
  </div>
  ${pager(total)}`;

  const openForm = mount.querySelector('[data-stage-form]');
  if (openForm) {
    const restored = restoreDraft(state.draft);
    const trade = state.trades.find((t) => t.id === Number(openForm.dataset.trade));
    refreshHints(openForm, trade, openForm.dataset.stageForm);
    // Only take focus when the form has just been opened. Stealing it on every
    // re-render pulls the caret away from whatever else is being typed in.
    // Asked of the restore rather than of `state.draft`: moving from one
    // stage's editor to another leaves the old form's draft behind, unused,
    // and the new form opened with focus on the body.
    // `[autofocus]` first, then the first control that can take focus: the
    // Borrowed editor opens with the platform picker, whose input is hidden,
    // and focusing that left focus on the body.
    if (!restored) {
      (
        openForm.querySelector('[autofocus]') ??
        openForm.querySelector('input:not([type="hidden"]), select, .coin-select__trigger')
      )?.focus();
    }
  }
  // Spent once its form is drawn; kept while that form's row is off this page.
  state.draft = openForm ? null : keptDraft();
}

/* ---------------------------------------------------------------- summary */

const dash = '<span class="muted">-</span>';

function statRow(label, value, cls = '', hint = '') {
  return `<div class="kv">
    <dt>${label}${hintMark(hint)}</dt>
    <dd class="${cls}">${value || dash}</dd>
  </div>`;
}

/**
 * One figure on the Performance card, as a tile.
 *
 * The two figures that used to head this card, the realized gain and the
 * blended rate, are the first two tiles above the table on every view, so they
 * were being stated twice on the same screen. On a year tab those tiles are
 * all-time, so the year's own pair is drawn by the overview card above this one. What is left is the eight that
 * are only here, and they read better as a grid than as two columns of a list.
 */
function perfTile(label, value, cls = '', hint = '', sub = '', tileCls = '') {
  return `<div class="perf${tileCls ? ` ${tileCls}` : ''}">
    <div class="perf__label">${label}${hintMark(hint)}</div>
    <div class="perf__value ${cls}">${value || dash}</div>
    ${sub ? `<div class="perf__sub muted">${sub}</div>` : ''}
  </div>`;
}

/**
 * The biggest gain and its opposite, in the same tile shape.
 *
 * `by` picks which figure is being ranked and therefore which one is the
 * headline: the dollar tiles put the rate on the second line and the rate tiles
 * put the dollars there, so a pair read side by side answers "how much" and
 * "how fast" without either looking like the other's ranking key.
 *
 * The second line is built from whichever part is actually a number. The value
 * slot falls back to a dash on its own, but the sub-line does not, and an empty
 * `pct()` left it reading "USDC, 3 Feb 2026 &middot;  annualized" with a hole
 * in the middle of it.
 */
/**
 * What to call the second tile of a pair.
 *
 * "Biggest loss" is a claim, and it was being made on the strength of `< 0`
 * alone. That is wrong twice over: on a ledger with nothing closed the entry
 * is null and the expression fell through to the loss label anyway, so a fresh
 * ledger announced a biggest loss it had never had; and a trade that came out
 * level to within half a cent is printed `$0.00` by the same tile that calls
 * it the biggest loss. The label now agrees with the digits beside it.
 */
/**
 * The mirror of `worstLabel`. On a ledger, or a year, that only lost money the
 * best trade is the smallest loss, and calling it the biggest gain printed a
 * red -$554.00 under the word "gain" - on the same trade the tile beside it
 * called the biggest loss.
 */
function bestLabel(entry, key, unit) {
  const v = entry ? entry[key] : null;
  return isNum(v) && v < 0 && !printsZero(v, 2)
    ? `Smallest loss in ${unit}`
    : `Biggest gain in ${unit}`;
}

function worstLabel(entry, key, unit) {
  const v = entry ? entry[key] : null;
  return isNum(v) && v < 0 && !printsZero(v, 2)
    ? `Biggest loss in ${unit}`
    : `Smallest gain in ${unit}`;
}

function perfExtreme(label, entry, hint = '', by = 'usd', tileCls = '') {
  if (!entry) return perfTile(label, '', '', hint, '', tileCls);

  const rate = isNum(entry.pct) ? `${signedPct(entry.pct)} annualized` : '';
  const money = isNum(entry.netGain) ? signedUsd(entry.netGain) : '';
  const headline = by === 'pct' ? entry.pct : entry.netGain;
  const second = by === 'pct' ? money : rate;

  return perfTile(
    label,
    by === 'pct' ? signedPct(entry.pct) : signedUsd(entry.netGain),
    gainClass(headline),
    hint,
    [`${esc(entry.currency)}, ${fmtDate(entry.date)}`, second].filter(Boolean).join(' &middot; '),
    tileCls,
  );
}

function summaryCard(title, body, note = '') {
  return `<section class="card">
    <div class="card__head"><h3 class="card__title">${title}</h3>${
      note ? `<span class="muted">${note}</span>` : ''
    }</div>
    <div class="card__body">${body}</div>
  </section>`;
}

/**
 * A card whose body can be folded away: the breakdown tables on Stats. (It
 * once drew a Performance card per platform too; By Platform's Interest paid,
 * Fees paid and Avg hold columns replaced them.)
 * The head is one button carrying `aria-expanded`, so the whole bar is the
 * target and a keyboard reaches it like any other button. Toggled in place by
 * `toggleCollapse`, not by a re-render, and remembered by `key`.
 */
function collapsibleCard({ key, title, note = '', body, open }) {
  const id = `collapse-${key}`;
  // The button inside the heading, as the ARIA accordion has it: a heading
  // cannot sit inside a button, and this way the card is still listed by name
  // among the page's headings. Named by its title alone: with the note inside
  // it, the heading read "Performance (Aave)no closed trades yet".
  return `<section class="card card--collapsible${open ? ' is-open' : ''}">
    <h3 class="card__heading"><button class="card__head card__toggle" type="button" data-collapse="${esc(key)}"
      aria-expanded="${open}" aria-controls="${id}" aria-labelledby="${id}-title">
      <span class="card__title" id="${id}-title">${title}</span>${note ? `<span class="muted">${note}</span>` : ''}
      <svg class="card__chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
    </button></h3>
    <div class="card__body" id="${id}"${open ? '' : ' hidden'}>${body}</div>
  </section>`;
}

function toggleCollapse(button) {
  const key = button.dataset.collapse;
  const open = button.getAttribute('aria-expanded') !== 'true';
  if (open) state.statsOpen.add(key);
  else state.statsOpen.delete(key);
  saveStatsOpen();
  button.setAttribute('aria-expanded', String(open));
  button.closest('.card')?.classList.toggle('is-open', open);
  const body = document.getElementById(button.getAttribute('aria-controls'));
  if (body) body.hidden = !open;
}

// A platform's logo and name, or a trade from before the platform was recorded.
// `extra` goes inside the flex row, as By currency places its `no rate` chip:
// after it, the chip fell to a line of its own, and on a phone it made the
// cell three flex items and floated the name into the middle.
function platformLabel(p, extra = '') {
  const meta = PLATFORM_META[p];
  const name = meta ? `<span>${esc(meta.label)}</span>` : '<span class="muted">Not recorded</span>';
  return `<span class="row__asset">${platformLogo(meta ? p : null)}${name}${extra}</span>`;
}

/**
 * By Platform: the tab's trades split by where they were run, in the shape of By
 * currency. Borrowed is dollars only - one app holds loans in several coins,
 * and their native sum would be a figure in no coin at all.
 */
/**
 * The Total line closing By Platform, By wallet, By asset and By currency: the columns
 * added up (`breakdownTotal`), under a ruled line. Dollars only, so By
 * currency's native line has no total: its coins cannot be added.
 */
/**
 * A breakdown row's Borrowed, with the "not sold" chip when it leaves out a
 * short not sold yet (`unsized`), as Total borrowed has it: a short has no
 * dollar size until its sale, and unsaid, By platform read "Open 2, Borrowed
 * $30,000.00" over a long and an unsold short. Not on By currency's Not sold
 * yet row, whose name says it. One span, as `gainCellHtml` has it: below 760px
 * the cell is a flex row, and as two items the figure floated mid-row, apart
 * from the chip at the far edge.
 */
const borrowedCell = (r, room = false, share = null) =>
  `<span>${withShare(isNum(r.borrowed) ? usd(r.borrowed) : dash, share)}${
    r.unsized ? notSold(r.unsized) : room ? NOT_SOLD_ROOM : ''
  }</span>`;

/**
 * A By Platform figure with its share of the column in brackets beneath it
 * (`closedShare`, `borrowedShare`, `interestShare`, `feesShare`, worked out in
 * `summaryReport`, each the figure over the Total, so the Statement prints
 * the same digits). On a second line, as By Currency's EURC total is:
 * four shares beside their figures needed about 1,150px, wider than the card
 * ever is. One box (`cell-stack`), so in the card layout's flex row the share
 * stays under its figure. With no share, the figure alone.
 */
const withShare = (fig, share) =>
  isNum(share) ? `<span class="cell-stack">${fig}<small class="fx-note">(${pct(share)})</small></span>` : fig;

/**
 * The room a "not sold" takes, held empty in a breakdown's Borrowed cells
 * that have none while another row of the table has one (`room`, the Total's
 * `unsized`, which counts every row's), so every figure in the column ends on
 * one line: "$97,500.00 not sold" over "$20,000.00" put the two 60px apart.
 * Hidden, and gone in the card layout, as the Net gain slot's room is.
 */
const NOT_SOLD_ROOM = ' <span class="chip chip--warn chip--room" aria-hidden="true">not sold</span>';

/**
 * By Platform's Fees paid: the fees recorded, and nothing more. It once
 * carried a "not recorded" chip when some of the row's trades had a fee left
 * blank, as the Total fees paid tile had a line for them; the owner leaves
 * the optional fees blank on purpose and had both taken off, on Stats and on
 * the Statement. A trade's own card still says "not recorded" for its stage.
 */
const feesCell = (r) => (isNum(r.feesPaid) ? usd(r.feesPaid) : dash);

/** Days held, to a tenth, as the Average hold tile and By Platform print them. */
const holdText = (v) => (isNum(v) ? `${amount(v, 1)} days` : '');

/**
 * By Platform's three cost cells - Interest paid, Fees paid, Avg hold - between
 * Borrowed and Net gain, the order the Performance card reads a loop's cost in.
 * They took the place of a Performance card per platform.
 */
const costCells = (r) => `
        <td data-label="Interest paid" class="num">${withShare(isNum(r.interestPaid) ? usd(r.interestPaid) : dash, r.interestShare)}</td>
        <td data-label="Fees paid" class="num">${withShare(feesCell(r), r.feesShare)}</td>
        <td data-label="Avg hold" class="num">${holdText(r.avgHoldDays) || dash}</td>`;

// The word and its "no rate" chip in one span, as `platformLabel` has them:
// in the card layout the cell is a flex row, and as two items beside its empty
// label the chip pushed "Total" into the middle of the row, where without one
// it sat at the edge.
// `costs` is By Platform's Total, the one that also carries each column's
// (100.00%) beneath it; every other table's Total has no shares.
function totalRow(total, { costs = false } = {}) {
  return `<tr class="table__total">
        <td data-label=""><span>Total${total.missingFx ? ` ${RATE_MISSING}` : ''}</span></td>
        <td data-label="Closed" class="num">${withShare(total.closed || dash, costs ? total.closedShare : null)}</td>
        <td data-label="Open" class="num">${total.open || dash}</td>
        <td data-label="Borrowed" class="num">${borrowedCell(total, false, costs ? total.borrowedShare : null)}</td>${
          costs ? costCells(total) : ''
        }
        <td data-label="Net gain" class="num ${gainClass(total.netGain)}">${signedUsd(total.netGain) || dash}</td>
        <td data-label="Avg annualized" class="num ${pctClass(total.avgPct)}">${pct(total.avgPct) || dash}</td>
      </tr>`;
}

function platformTable(rows, total) {
  if (rows.length === 0) return `<p class="muted">Nothing borrowed yet.</p>`;
  // `table--platform`: nine columns, so its chips sit under their figures and
  // its headers wrap, and below the width that still holds them it is cards,
  // as on a phone (styles.css). Inline chips took it to 1,126px, past its card
  // at any width, and a scroll box clipped the tooltips that explain them.
  return `<table class="table table--flush table--platform">
    <thead>
      <tr>
        ${hintHead('Platform', TIPS.platform.platform)}${hintHead('Closed', TIPS.platform.closed)}
        ${hintHead('Open', TIPS.platform.open)}${hintHead('Borrowed', TIPS.platform.borrowed)}
        ${hintHead('Interest paid', TIPS.platform.interestPaid)}${hintHead('Fees paid', TIPS.platform.feesPaid)}
        ${hintHead('Avg hold', TIPS.platform.avgHold)}
        ${hintHead('Net gain', TIPS.platform.netGain)}${hintHead('Avg annualized', TIPS.platform.avgPct)}
      </tr>
    </thead>
    <tbody>
      ${rows
        .map(
          (r) => `<tr>
        <td data-label="Platform">${platformLabel(r.platform, r.missingFx ? ` ${RATE_MISSING}` : '')}</td>
        <td data-label="Closed" class="num">${withShare(r.closed || dash, r.closedShare)}</td>
        <td data-label="Open" class="num">${r.open || dash}</td>
        <td data-label="Borrowed" class="num">${borrowedCell(r, total.unsized > 0, r.borrowedShare)}</td>${costCells(r)}
        <td data-label="Net gain" class="num ${gainClass(r.netGain)}">${signedUsd(r.netGain) || dash}</td>
        <td data-label="Avg annualized" class="num ${pctClass(r.avgPct)}">${pct(r.avgPct) || dash}</td>
      </tr>`,
        )
        .join('')}
      ${totalRow(total, { costs: true })}
    </tbody>
  </table>`;
}

/**
 * By wallet: the tab's trades split by the wallet they name (`byWallet` in
 * lib/calc.js), in the shape of By Platform and built by the same loop, so the
 * rows add up to the Total line. In the Wallets tab's order, by name; a wallet
 * the list on hand does not hold yet (added from another tab) after them, by
 * id, read for once by `walletCell`; No wallet last. Each wallet as the
 * Borrowed card names it, its chain's mark and name with the address as tip.
 */
function walletTable(rows, total) {
  if (rows.length === 0) return `<p class="muted">Nothing borrowed yet.</p>`;
  const rank = new Map([...(state.wallets ?? [])].sort(byWalletName).map((w, i) => [w.id, i]));
  const place = (r) => (r.wallet === null ? [2, 0] : rank.has(r.wallet) ? [0, rank.get(r.wallet)] : [1, r.wallet]);
  const ordered = [...rows].sort((a, b) => {
    const [x, y] = [place(a), place(b)];
    return x[0] - y[0] || x[1] - y[1];
  });
  // No wallet in the wallets' own box (`walletCell`), a 16px mark 6px from
  // its name: in a platform's 18px mark 10px away, its name sat 6px right of
  // every wallet's above it.
  const label = (id, extra) =>
    id === null
      ? `<span class="row__asset"><span class="wallet-ref"><span class="mark-none mark-none--16" aria-hidden="true"></span><span class="muted">No wallet</span></span>${extra}</span>`
      : `<span class="row__asset">${walletCell(id)}${extra}</span>`;
  return `<table class="table table--flush">
    <thead>
      <tr>
        ${hintHead('Wallet', TIPS.wallet.wallet)}${hintHead('Closed', TIPS.wallet.closed)}
        ${hintHead('Open', TIPS.wallet.open)}${hintHead('Borrowed', TIPS.wallet.borrowed)}
        ${hintHead('Net gain', TIPS.wallet.netGain)}${hintHead('Avg annualized', TIPS.wallet.avgPct)}
      </tr>
    </thead>
    <tbody>
      ${ordered
        .map(
          (r) => `<tr>
        <td data-label="Wallet">${label(r.wallet, r.missingFx ? ` ${RATE_MISSING}` : '')}</td>
        <td data-label="Closed" class="num">${r.closed || dash}</td>
        <td data-label="Open" class="num">${r.open || dash}</td>
        <td data-label="Borrowed" class="num">${borrowedCell(r, total.unsized > 0)}</td>
        <td data-label="Net gain" class="num ${gainClass(r.netGain)}">${signedUsd(r.netGain) || dash}</td>
        <td data-label="Avg annualized" class="num ${pctClass(r.avgPct)}">${pct(r.avgPct) || dash}</td>
      </tr>`,
        )
        .join('')}
      ${totalRow(total)}
    </tbody>
  </table>`;
}

/**
 * By asset: the tab's trades split by what the loan bought (`ASSETS`), in
 * the shape of By Platform and built by the same loop (`byAsset` in
 * lib/calc.js). A loan with nothing bought yet has a row of its own, so the
 * rows add up to Total borrowed. Dollars only, as By Platform is.
 */
function assetTable(rows, total) {
  if (rows.length === 0) return `<p class="muted">Nothing borrowed yet.</p>`;
  const label = (a, extra) =>
    a === null
      ? `<span class="row__asset"><span class="platform-mark" aria-hidden="true"><span class="platform-mark__none"></span></span><span class="muted">Nothing bought yet</span>${extra}</span>`
      : `<span class="row__asset">${assetMark({ asset: a }, 18)}<span>${esc(ASSET_META[a].ticker)}</span>${extra}</span>`;
  return `<table class="table table--flush">
    <thead>
      <tr>
        ${hintHead('Asset', TIPS.asset.asset)}${hintHead('Closed', TIPS.asset.closed)}
        ${hintHead('Open', TIPS.asset.open)}${hintHead('Borrowed', TIPS.asset.borrowed)}
        ${hintHead('Net gain', TIPS.asset.netGain)}${hintHead('Avg annualized', TIPS.asset.avgPct)}
      </tr>
    </thead>
    <tbody>
      ${rows
        .map(
          (r) => `<tr>
        <td data-label="Asset">${label(r.asset, r.missingFx ? ` ${RATE_MISSING}` : '')}</td>
        <td data-label="Closed" class="num">${r.closed || dash}</td>
        <td data-label="Open" class="num">${r.open || dash}</td>
        <td data-label="Borrowed" class="num">${borrowedCell(r, total.unsized > 0)}</td>
        <td data-label="Net gain" class="num ${gainClass(r.netGain)}">${signedUsd(r.netGain) || dash}</td>
        <td data-label="Avg annualized" class="num ${pctClass(r.avgPct)}">${pct(r.avgPct) || dash}</td>
      </tr>`,
        )
        .join('')}
      ${totalRow(total)}
    </tbody>
  </table>`;
}

function currencyTable(rows, total) {
  if (rows.length === 0) return `<p class="muted">Nothing borrowed yet.</p>`;
  // Borrowed is shown in dollars so the rows can be compared, with the native
  // total beneath it: unlike the totals above, a native figure means something
  // here, because the table is grouped by the currency it is denominated in.
  return `<table class="table table--flush">
    <thead>
      <tr>
        ${hintHead('Currency', TIPS.cur.currency)}${hintHead('Closed', TIPS.cur.closed)}
        ${hintHead('Open', TIPS.cur.open)}${hintHead('Borrowed', TIPS.cur.borrowed)}
        ${hintHead('Net gain', TIPS.cur.netGain)}${hintHead('Avg annualized', TIPS.cur.avgPct)}
      </tr>
    </thead>
    <tbody>
      ${rows
        .map(
          (r) => `<tr>
        <td data-label="Currency">${
          // In a coin's place, as By asset's Nothing bought yet stands in an
          // asset's: with none, Not sold yet sat 36px left of every coin's name.
          r.currency === null
            ? '<span class="row__asset"><span class="mark-none mark-none--26" aria-hidden="true"></span><span class="muted">Not sold yet</span></span>'
            : `<span class="row__asset">${coin(r.currency)}<span>${esc(r.currency)}</span>${r.missingFx ? ` ${RATE_MISSING}` : ''}</span>`
        }</td>
        <td data-label="Closed" class="num">${r.closed || dash}</td>
        <td data-label="Open" class="num">${r.open || dash}</td>
        <td data-label="Borrowed" class="num">${
          // One box for the figure and the coin line under it, as `borrowedCell`
          // is one span: below 760px the cell is a flex row, and as two items
          // "$32,400.00" floated mid-row beside "30,000.00 EURC", which ran
          // past the card's edge. A "not sold" room stands beside the box.
          `<span class="cell-stack">${
            isNum(r.borrowed)
              ? `${usd(r.borrowed)}${
                  isNum(r.borrowedNative) && r.currency !== null && !isUsdPegged(r.currency)
                    ? `<small class="fx-note">${money(r.borrowedNative, r.currency)}</small>`
                    : ''
                }`
              : dash
          }</span>${total.unsized > 0 ? NOT_SOLD_ROOM : ''}`
        }</td>
        <td data-label="Net gain" class="num ${gainClass(r.netGain)}">${signedUsd(r.netGain) || dash}</td>
        <td data-label="Avg annualized" class="num ${pctClass(r.avgPct)}">${pct(r.avgPct) || dash}</td>
      </tr>`,
        )
        .join('')}
      ${totalRow(total)}
    </tbody>
  </table>`;
}

/**
 * `closed` and `valued` are the tab's closed trades and those of them with a
 * dollar result. The months can only hold the second: "No trades have been
 * closed yet" under an overview reading Closed trades 1 was a claim about the
 * wrong set, and a month missing a closure said nothing at all.
 */
function monthTable(rows, { closed = 0, valued = 0 } = {}) {
  const short = closed - valued;
  if (rows.length === 0) {
    return short > 0
      ? `<p class="muted">${short} closed trade${short === 1 ? '' : 's'}, none with an exchange rate yet. ${RATE_MISSING}</p>`
      : `<p class="muted">No trades have been closed yet.</p>`;
  }
  const gap =
    short > 0
      ? `<p class="muted month-gap">${short} closed trade${short === 1 ? ' has' : 's have'} no exchange rate yet and ${
          short === 1 ? 'is' : 'are'
        } not in these months. ${RATE_MISSING}</p>`
      : '';
  // The largest month fills its bar, as the Share tooltip says. A floor of $1
  // drew every bar short on a ledger whose months all netted under a dollar -
  // +$0.40 at 40% - and a month that prints as $0.00 does not set the scale
  // either, or a ledger of them drew full-width bars beside "$0.00".
  const peak =
    Math.max(...rows.map((r) => (printsZero(r.netGain, USD_DP) ? 0 : Math.abs(r.netGain)))) || 1;
  return `<table class="table table--flush">
    <thead>
      <tr>
        ${hintHead('Month', TIPS.month.month)}${hintHead('Trades', TIPS.month.trades)}
        ${hintHead('Net gain', TIPS.month.netGain)}${hintHead('Share', TIPS.month.share, 'bar-col')}
      </tr>
    </thead>
    <tbody>
      ${rows
        .map(
          (r) => `<tr>
        <td data-label="Month">${r.label}</td>
        <td data-label="Trades" class="num">${r.trades}</td>
        <td data-label="Net gain" class="num ${gainClass(r.netGain)}">${signedUsd(r.netGain)}</td>
        <td data-label="Share" class="bar-col">
          <span class="bar"><span class="bar__fill bar__fill--${gainClass(r.netGain)}"
            style="width:${Math.max((Math.abs(r.netGain) / peak) * 100, 2)}%"></span></span>
        </td>
      </tr>`,
        )
        .join('')}
    </tbody>
  </table>${gap}`;
}

/**
 * Stats' By Long/Short: closed trades by the side they were opened as, laid
 * out as By month closed is, over the same trades, so its rows add up to the
 * same Realized net gain. A trade with no side recorded is a row of its own.
 */
function sideTable(rows, { closed = 0, valued = 0 } = {}) {
  const short = closed - valued;
  if (rows.length === 0) {
    return short > 0
      ? `<p class="muted">${short} closed trade${short === 1 ? '' : 's'}, none with an exchange rate yet. ${RATE_MISSING}</p>`
      : `<p class="muted">No trades have been closed yet.</p>`;
  }
  const gap =
    short > 0
      ? `<p class="muted month-gap">${short} closed trade${short === 1 ? ' has' : 's have'} no exchange rate yet and ${
          short === 1 ? 'is' : 'are'
        } not in these rows. ${RATE_MISSING}</p>`
      : '';
  // As in `monthTable`: the larger side fills its bar, and one that prints as
  // $0.00 does not set the scale.
  const peak =
    Math.max(...rows.map((r) => (printsZero(r.netGain, USD_DP) ? 0 : Math.abs(r.netGain)))) || 1;
  const name = (side) =>
    SIDE_META[side]
      ? `<span class="row__asset">${sideArrow(side)}<span>${esc(SIDE_META[side].label)}</span></span>`
      : '<span class="row__asset"><span class="side-arrow side-arrow--none" aria-hidden="true"></span><span class="muted">Not recorded</span></span>';
  return `<table class="table table--flush">
    <thead>
      <tr>
        ${hintHead('Side', TIPS.side.side)}${hintHead('Trades', TIPS.side.trades)}
        ${hintHead('Net gain', TIPS.side.netGain)}${hintHead('Share', TIPS.side.share, 'bar-col')}
      </tr>
    </thead>
    <tbody>
      ${rows
        .map(
          (r) => `<tr>
        <td data-label="Side">${name(r.side)}</td>
        <td data-label="Trades" class="num">${r.trades}</td>
        <td data-label="Net gain" class="num ${gainClass(r.netGain)}">${signedUsd(r.netGain)}</td>
        <td data-label="Share" class="bar-col">
          <span class="bar"><span class="bar__fill bar__fill--${gainClass(r.netGain)}"
            style="width:${Math.max((Math.abs(r.netGain) / peak) * 100, 2)}%"></span></span>
        </td>
      </tr>`,
        )
        .join('')}
    </tbody>
  </table>${gap}`;
}

/**
 * Says so out loud when some trades have no exchange rate yet, rather than
 * quietly leaving them out of the totals. The server looks missing rates up by
 * itself every hour (`startFxRefresher` in fx.js); the button asks now, for
 * when the network has just come back.
 *
 * Nothing is said any more about a stand-in rate - the day before's, used for
 * a trade saved before the ECB had published. It is a full answer, not an
 * omission from the totals, and the server replaces it by itself once the real
 * one is out, so a banner asking to press a button for it was asking for work
 * that is now done anyway.
 */
function fxBanner(count, tab = null) {
  if (!count) return '';
  const noun = count === 1 ? 'trade has' : 'trades have';
  const message = `${count} ${noun} no exchange rate yet, so ${
    count === 1 ? 'its result is' : 'their results are'
  } left out of the totals${missingOnTab(count, tab)}`;
  return `<section class="card card--warn">
    <div class="card__body fx-banner">
      <span>${message}</span>
      <button class="btn btn--sm btn--primary" type="button" id="fetch-rates">Fetch rates</button>
    </div>
  </section>`;
}

/**
 * How much of a ledger-wide count the year tab underneath actually contains.
 *
 * The count stays ledger-wide because the button beside it fills in every year
 * at once. But "left out of the totals below" was a claim about the figures on
 * screen, and on a year tab it was made about trades filed under another year:
 * a EURC trade repaid in December 2025 was said to be missing from 2026's
 * figures, which never included it.
 */
function missingOnTab(count, tab) {
  if (!tab || tab.count === count) return ' below.';
  if (tab.count === 0) {
    return count === 1 ? `. It is not in ${tab.year}.` : `. None of them is in ${tab.year}.`;
  }
  return `. ${tab.count} of them ${tab.count === 1 ? 'is' : 'are'} in ${tab.year}.`;
}

/**
 * Where these rates are published.
 *
 * Not where this app fetches them: the figures are ECB reference rates, but
 * they arrive by way of a mirror, and `ETHROUNDTRIP_FX_URL` can point the fetch
 * somewhere else again. So the claim the note makes is the one the README and
 * `fx.js` already make - that a conversion can be checked against the ECB's own
 * tables - and this page is the place to check it, because it carries the day's
 * rates and the history downloads together.
 */
const ECB_RATES_URL =
  'https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html';

/**
 * The note under the Stats view.
 *
 * One sentence, scoped. Four of the five currencies are pegged, and `rateOf`
 * in lib/calc.js hands a pegged coin a literal 1, so on a USDC ledger - the
 * default - no figure is converted at any rate at all. "Amounts in a currency
 * other than the dollar" is what keeps that true, and it is why the note does
 * not open by saying every figure is converted.
 *
 * "Or the last business day before it" is not a hedge: the ECB publishes on
 * business days only, and db.js stores Friday's rate against a Sunday trade.
 * Without it the link is an invitation to look up a date that has no row.
 *
 * Nothing in here is data, so nothing is escaped. The anchor's attributes
 * follow the one external link in index.html, and it says that it leaves the
 * app the way the theme toggle says what it does.
 */
const SUMMARY_FOOT = `<p class="summary__foot muted">
    Every figure is in US dollars, except the grey EURC total beneath its
    Borrowed figure. Amounts in a currency other than the dollar are
    converted at the
    <a href="${ECB_RATES_URL}" target="_blank" rel="noopener noreferrer">European
    Central Bank reference rate<span class="sr-only"> (opens in a new tab)</span></a>
    for the day of each transaction, or for the last business day before it.
  </p>`;

// A tray with an arrow into it, drawn like the bell: the file comes down to you.
const DOWNLOAD_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 4v11" /><path d="m7 10 5 5 5-5" /><path d="M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2" />
  </svg>`;

// A page with its corner folded and an arrow down its middle: a document that
// comes down to you, beside the tray the CSV drops into.
const STATEMENT_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" />
    <path d="M12 11v6" /><path d="m9.5 14.5 2.5 2.5 2.5-2.5" />
  </svg>`;

/**
 * The trades on the year tab being looked at, as the Stats cards count them:
 * the same `statsYear` filter over the same `asOf`, so the file and the cards
 * above the button can never describe different trades. All is every trade.
 */
function tradesForYear(year, asOf) {
  // The rows the cards were drawn from, not `state.trades` now: the rate
  // pick-up reloads the trades in the background without redrawing a tab
  // that has focus, and the Statement then read +$402.10 under cards still
  // saying "no rate" - or toasted that nothing had closed under one that had.
  const rows = state.statsTrades ?? state.trades;
  return year === 'all' ? rows : rows.filter((t) => statsYear(t, asOf) === year);
}

/**
 * A trade's wallet for the CSV: its name, address and chain, or the
 * "Wallet #id" the page shows for one the list on hand does not hold yet.
 */
function csvWallet(id) {
  const w = walletById(id);
  if (!w) return { name: `Wallet #${id}` };
  return { name: w.name, address: w.address, chain: NETWORK_META[networkOf(w)].label };
}

/**
 * Hand the CSV for a year tab to the browser as a download.
 *
 * Exported as of the day the tab was drawn, not the day of the click. Nothing
 * redraws Stats at midnight, so a tab drawn on 31 December and exported on 1
 * January filed every open trade under the new year: the 2026 tab listed it
 * and the 2026 file left it out.
 */
function exportCsv(year) {
  const asOf = state.statsAsOf ?? todayISO();
  const trades = tradesForYear(year, asOf);
  if (trades.length === 0) {
    toast('No trades to export.');
    return;
  }
  downloadBlob(new Blob([tradesCsv(trades, asOf, csvWallet)], { type: 'text/csv;charset=utf-8' }), csvFileName(year));
  toast(`Exported ${trades.length} trade${trades.length === 1 ? '' : 's'}.`);
}

/**
 * Hand a year tab's two-page statement to the browser as a PDF.
 *
 * Drawn from the same trades on the same `asOf` as the cards above the
 * button, for the reason `exportCsv` gives, less the open ones: a statement is
 * what the year closed. Never offered on All, which is not a year and has no
 * bound on its months, so could not be held to its two pages.
 */
function downloadStatement(year) {
  if (year === 'all') return;
  const asOf = state.statsAsOf ?? todayISO();
  const trades = closedTrades(tradesForYear(year, asOf), asOf);
  if (trades.length === 0) {
    toast(`No trades closed in ${year} yet.`);
    return;
  }
  let pdf;
  try {
    pdf = statementPdf(trades, year, asOf);
  } catch (err) {
    console.error(err);
    toast('Could not build the statement.');
    return;
  }
  downloadBlob(new Blob([pdf], { type: 'application/pdf' }), statementFileName(year));
  toast(`Downloaded the ${year} statement.`);
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  // Revoked on the next tick rather than at once: the click starts the
  // download asynchronously, and a URL revoked before it is read gives a
  // failed download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/**
 * The year tabs, newest first, with All last.
 *
 * Buttons carrying `aria-pressed` rather than an ARIA tablist: a tablist
 * promises arrow-key navigation between tabs, and a row of toggle buttons
 * promises only what a button does, which is all this is.
 */
// `variant` names a look of its own: 'folders' is the segmented control Trades
// and Stats both draw over their panel (styles.css, `.years--folders`, named
// for the file-folder tabs it was first). The same buttons and attributes either way.
/**
 * The year just picked fades into its segment (styles.css, `.is-chosen`). The
 * click's render draws the control anew, so the new segment is a fresh element
 * with nothing for a transition to start from. Only a click sets it, never a
 * redraw: Trades' bar is redrawn on every price, and would flash each time.
 */
function markChosen(selector) {
  document.querySelector(selector)?.classList.add('is-chosen');
}

function yearTabs(years, selected, attr = 'stats-year', variant = '') {
  const tab = (value, label) => `<button class="years__tab${
    value === selected ? ' is-active' : ''
  }" type="button" data-${attr}="${value}" aria-pressed="${value === selected}">${label}</button>`;
  return `<div class="years${variant ? ` years--${variant}` : ''}" role="group" aria-label="Year">
    ${years.map((y) => tab(y, y)).join('')}${tab('all', 'All')}
  </div>`;
}

/**
 * The Performance card's eight tiles, over the tab's `summaryReport`.
 */
function perfGrid(r) {
  const valuedAny = r.valuedCount > 0;
  // In a box of its own, which the grid's columns are measured against
  // (styles.css): a grid cannot ask its own width.
  return `<div class="perf-box"><div class="perf-grid">
    ${
      // Not gated on a closed trade, unlike every other tile here. This one
      // counts open trades too - the tooltip says so, and the Borrowed
      // column below and the Open positions tile above both state the same
      // money - so on a ledger with nothing repaid yet it was the only
      // place on the screen calling that figure unknown. Shown whenever
      // some trade contributed to it; zero means no trade has a rate.
      perfTile(
        'Total borrowed',
        r.totalBorrowed > 0
          ? `${usd(r.totalBorrowed)}${r.totalBorrowedMissingFx ? ` ${RATE_MISSING}` : ''}${notSold(r.totalBorrowedUnsized)}`
          : // Each reason the total is empty, both when both apply: a euro loan
            // waiting on its rate beside a short not sold yet read "no rate"
            // alone, as if the rate were all that was missing.
            [r.totalBorrowedMissingFx ? RATE_MISSING : '', r.totalBorrowedUnsized ? NOT_SOLD : ''].filter(Boolean).join(' '),
        '',
        TIPS.totalBorrowed,
      )
    }
    ${perfTile('Interest paid', valuedAny ? usd(r.interestPaid) : '', '', TIPS.interestPaid)}
    ${perfTile('Total fees paid', isNum(r.feesPaid) ? usd(r.feesPaid) : '', '', TIPS.feesPaid)}
    ${perfTile(
      'Average hold',
      holdText(r.avgHoldDays),
      '',
      TIPS.avgHold,
    )}
    ${
      // The four figures above stay together on the first row, in the
      // order a loop's cost is read - borrowed, interest, fees,
      // then how long it was held - and these
      // four take the second, reading gain, loss, gain, loss - so the
      // dollar pair and the rate pair sit one above the other and the same
      // trade can be found in both columns.
      //
      // Both pairs keep the label that flips: on a ledger that has lost
      // money the second of each pair is a loss, and calling it the
      // smallest gain would be the card lying about the worst thing on it.
      perfExtreme(bestLabel(r.best, 'netGain', 'USD'), r.best, TIPS.best, 'usd', 'perf--row-start')
    }
    ${perfExtreme(
      worstLabel(r.worst, 'netGain', 'USD'),
      r.worst,
      TIPS.worst,
    )}
    ${perfExtreme(bestLabel(r.bestPct, 'pct', '%'), r.bestPct, TIPS.bestPct, 'pct')}
    ${perfExtreme(
      worstLabel(r.worstPct, 'pct', '%'),
      r.worstPct,
      TIPS.worstPct,
      'pct',
    )}
  </div></div>`;
}

// What the Performance card says beside its title.
function perfNote(r) {
  if (r.valuedCount > 0) return `${r.closedCount} closed of ${r.tradeCount}`;
  return r.closedCount > 0
    ? `${r.closedCount} closed of ${r.tradeCount}, none with a rate yet`
    : 'no closed trades yet';
}

/**
 * The view's own "Stats" title, in index.html, shows only while the year bar
 * is not drawn: the bar carries the title beside its tabs, on one line, so
 * there is always exactly one heading - this one while loading or with an
 * empty ledger, the bar's once there are years to pick.
 */
function showStatsToolbar(show) {
  const bar = document.querySelector('#view-stats > .toolbar');
  if (bar) bar.hidden = !show;
}

function renderStatsView() {
  const mount = document.getElementById('stats-mount');
  // Redrawn directly too, not only through `render`.
  if (!state.loaded) {
    showStatsToolbar(true);
    mount.innerHTML = LOADING;
    return;
  }

  if (state.trades.length === 0) {
    showStatsToolbar(true);
    mount.innerHTML = `<section class="card"><div class="empty">
      <h3>Nothing to summarize yet</h3>
      <p>Add a trade and the totals will build up here.</p>
    </div></section>`;
    return;
  }

  // One `asOf` for the whole render, so a view drawn across midnight cannot
  // file an open trade under one year for the tabs and another for the cards.
  const asOf = todayISO();
  state.statsAsOf = asOf;
  // What the cards below are drawn from, for the buttons under them.
  state.statsTrades = state.trades;
  const years = statsYears(state.trades, asOf);
  // A year that has lost its last trade - deleted, or its repayment moved to
  // another year - falls back to the newest rather than rendering empty cards.
  if (state.statsYear !== 'all' && !years.includes(state.statsYear)) {
    state.statsYear = years[0] ?? 'all';
  }
  const year = state.statsYear;
  const trades = tradesForYear(year, asOf);

  const r = summaryReport(trades, asOf);

  // The banner is about the ledger, not the year: its button fetches every
  // missing rate at once, and a count scoped to 2025 above a button that also
  // fills in 2026 would be describing less than it does.
  const whole = summarize(state.trades, asOf);

  // Said once, under the tabs, because it is what every card below means by
  // "this year" and none of their labels can carry it. Not on All, where no
  // trade has been filed anywhere.
  const current = asOf.slice(0, 4);
  const scope =
    year === 'all'
      ? ''
      : `<p class="years__note muted">Trades count in the year they were repaid.${
          year === current ? ' Trades still open count here, in the current year.' : ''
        }</p>`;

  // The year's own realized gain and blended rate. The Performance card leaves
  // those two out, so without this a year tab stated neither: the one figure a
  // year view is for, computed in `summaryReport` and then drawn nowhere. Every
  // tab opens on its overview, All too, by the user's choice. Open positions
  // show on All, which holds them, as on the current year's tab.
  //
  // With its Est. gain under Open positions, the header's own line: the header
  // is not drawn on Stats, so this tile is the one place that estimate shows.
  // Over the tab's trades, at today's prices: open trades are filed under the
  // current year (and All), the only tabs with the tile.
  const openTab = year === current || year === 'all';
  statsOverview = { r, open: openTab, view: { snapshot: trades, end: asOf, past: false } };
  const overview = summaryCard(
    year === 'all' ? 'Overview (All years combined)' : `${year} overview`,
    `<div class="stats stats--year" id="stats-overview-tiles">${statsOverviewTiles()}</div>`,
  );

  // "This year" only on the current year's tab: on 2025 it would read as the
  // year on the calendar, not the one being looked at. A description rather
  // than a label, so a screen reader still names each button by what it says.
  const whose = year === current ? "this year's" : `the ${year}`;
  const statementTip = `Download ${whose} statement`;
  const csvTip = year === 'all' ? 'Download every trade as a CSV file' : `Download ${whose} trades as a CSV file`;
  // Not on a year with nothing closed in it: the current year's tab can hold
  // open trades only, and its statement was a page of dashes.
  const statement =
    year === 'all' || r.closedCount === 0
      ? ''
      : `<button class="btn btn--sm" type="button" data-statement data-tip="${esc(statementTip)}"
          aria-description="${esc(statementTip)}">${STATEMENT_SVG} Statement</button>`;

  // The breakdown tables fold too, closed until opened, so the page
  // opens on the overview and Performance rather than a long scroll of tables.
  const total = breakdownTotal(r);
  const breakdownCards = [
    ['by-platform', 'By Platform', platformTable(r.byPlatform, total)],
    // Only once some trade on the tab names a wallet: before then its one row,
    // No wallet, would repeat the Total line beneath it.
    r.byWallet.some((b) => b.wallet !== null) && ['by-wallet', 'By Wallet (All Platforms)', walletTable(r.byWallet, total)],
    ['by-asset', 'By Asset (All Platforms)', assetTable(r.byAsset, total)],
    ['by-currency', 'By Currency (All Platforms)', currencyTable(r.byCurrency, total)],
    ['by-month', 'By Month closed (All Platforms)', monthTable(r.byMonth, { closed: r.closedCount, valued: r.valuedCount })],
    ['by-side', 'By Long/Short (All Platforms)', sideTable(r.bySide, { closed: r.closedCount, valued: r.valuedCount })],
  ]
    .filter(Boolean)
    .map(([key, title, body]) => collapsibleCard({ key, title, body, open: state.statsOpen.has(key) }))
    .join('');

  // Through `setKeepingFocus`: a redraw from new rates lands while a year tab
  // or a fold button has focus.
  // The year as on Trades: its control over the panel, Statement and Export
  // CSV at the right of it, and every card for the year inside the panel.
  const scrolled = mount.querySelector('.years--folders')?.scrollLeft ?? 0;
  showStatsToolbar(false);
  // The title sits beside the tabs, "Stats 2026 2025 All" on one line: on a
  // line of its own above them it took a row for one word.
  setKeepingFocus(mount, `
    ${fxBanner(whole.missingFx, year === 'all' ? null : { year, count: r.missingFx })}
    <div class="years-bar years-bar--folders">
      <div class="years-bar__lead">
        <h2 class="toolbar__title">Stats</h2>
        ${yearTabs(years, year, 'stats-year', 'folders')}
      </div>
      <div class="years-bar__actions">
        ${statement}
        <button class="btn btn--sm" type="button" data-export-csv data-tip="${esc(csvTip)}"
          aria-description="${esc(csvTip)}">${DOWNLOAD_SVG} Export CSV</button>
      </div>
    </div>
    <div class="folder">
      ${scope}
      ${overview}
      ${summaryCard('Performance (All Platforms)', perfGrid(r), perfNote(r))}
      ${breakdownCards}
      ${SUMMARY_FOOT}
    </div>
  `);
  const row = mount.querySelector('.years--folders');
  if (row) row.scrollLeft = scrolled;
  syncYearsOverflow({ reveal: true });
}

/**
 * The four headline figures, from anything shaped like `summarize()`.
 *
 * The hero draws them for the whole ledger and a year tab draws them for its
 * year, from the one function, so the two cannot come to disagree about how a
 * missing rate or an open position is written. `open: false` drops the last
 * tile on a past year, where it could only ever read 0: open trades are filed
 * under the current year.
 */
function statTiles(s, { open = true, estimate = false, view } = {}) {
  const tiles = [
    {
      // Not "$0" when no closed trade has a rate yet. Those trades made a real
      // gain that simply is not known in dollars, and this tile shows on the
      // Trades view too, where the Stats view's banner is not there to explain it.
      label: 'Realized net gain',
      // Keyed on closed trades that have no dollar result, not on rates missing
      // anywhere. `missingFx` counts open trades too, so a ledger with nothing
      // closed read "no rate" here, and a total missing a closed euro trade
      // carried no chip at all. The chip goes beside a partial total the way
      // Open positions does it.
      value: isNum(s.netGain)
        ? `${signedUsd(s.netGain)}${s.closedCount > s.valuedCount ? ` ${RATE_MISSING}` : ''}`
        : s.closedCount > s.valuedCount
          ? RATE_MISSING
          : '-',
      cls: gainClass(s.netGain),
    },
    { label: 'Blended annualized', value: isNum(s.avgPct) ? pct(s.avgPct) : '-', cls: pctClass(s.avgPct) },
    { label: 'Closed trades', value: String(s.closedCount) },
    open && {
      label: 'Open positions',
      // The chip, not a quietly short total: the count includes every open
      // trade while the dollars can only include the ones with a rate.
      value: s.openCount
        ? `${s.openCount}${isNum(s.deployed) ? ` (${usd(s.deployed)})` : ''}${s.deployedMissingFx ? ` ${RATE_MISSING}` : ''}${notSold(s.deployedUnsized)}`
        : '0',
      // The header's and Stats' overview, each redrawn on every quote and rate
      // (`renderHeroStats`, `refreshStatsOverview`): drawn once with the rest of
      // Stats, the tile sat on its first estimate - a dash for good when it was
      // drawn before the first price arrived.
      sub: estimate && s.openCount ? openGainLines(view) : [],
    },
  ];
  const shown = tiles.filter(Boolean);
  return shown
    .map((t) =>
      // Privacy mode hides every figure, its colour too - green or red would
      // still say gain or loss - and the lines under Open positions, which are
      // the estimate and each position's share of it.
      state.privacy ? { label: t.label, value: PRIVACY_MASK } : t,
    )
    .map(
      (t, i) => `<div class="stat">
        <div class="stat__label">${t.label}</div>
        <div class="stat__value ${t.cls || ''}">${t.value}${i === shown.length - 1 ? privacyToggle() : ''}</div>
        ${(t.sub || [])
          .map((line) => (typeof line === 'string' ? { html: line } : line))
          .map((line) => `<div class="stat__sub${line.cls ? ` ${line.cls}` : ''}">${line.html}</div>`)
          .join('')}
      </div>`,
    )
    .join('');
}

// What a hidden figure reads as: dots for the eye, a word for a screen reader.
const PRIVACY_MASK = '<span class="stat__mask" aria-hidden="true">&bull;&bull;&bull;&bull;&bull;&bull;</span><span class="sr-only">hidden</span>';

const EYE_PATH = 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z';

/**
 * The eye that hides and shows the tiles' figures. After the last tile's
 * value, not Open positions' by name: a past year on Stats has no Open
 * positions tile, and the eye has to be somewhere on every summary it hides.
 * `data-privacy` is its key for `setKeepingFocus`, so a price's redraw leaves
 * focus on it.
 */
function privacyToggle() {
  const hidden = state.privacy;
  const tip = hidden ? 'Show the figures again' : 'Hide these figures. Remembered on this browser.';
  // One name with `aria-pressed` saying which way it is: a name that also
  // flipped read "Show the figures, pressed", which says the opposite.
  return `<button type="button" class="privacy-toggle" data-privacy aria-pressed="${hidden}"
      aria-label="Hide the figures" data-tip="${tip}">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2"
        stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">
        <path d="${EYE_PATH}"/><circle cx="12" cy="12" r="3"/>${hidden ? '<path d="M3 3l18 18"/>' : ''}
      </svg>
    </button>`;
}

/**
 * The estimated gain under Open positions: the total, then each position.
 *
 * Worked out here rather than in `summarize`, which is a function of the trades
 * alone and must stay one: this needs what ETH and BTC cost now, and that is
 * only in `state.prices`. Open trades are all filed under the current year, so the Stats
 * view's tile for this year reads the same figures from the whole ledger.
 *
 * The "no rate" chip only when every position that needs a price has one.
 * Without its market's price a held trade is unknown, a dollar loan included,
 * and blaming the exchange rate would name the wrong absence.
 */
function openGainLines(v = tradesView(), year = state.tradesYear) {
  // The year's open positions as they stood at its end: a past year's at the
  // prices and rates of its 31 Dec (`state.yearEnd`), the current year and
  // All at today's. `v` is the Trades year's view for the header, or Stats'
  // tab as one of the same shape (`statsOverview`).
  const ye = v.past ? state.yearEnd[year] : null;
  const prices = v.past ? (ye?.prices ?? {}) : priceMap();
  const fx = v.past ? (ye?.fx ?? {}) : state.fxNow;
  const derived = (t) => t.derived ?? derive(t, v.end);
  const priceOf = (t) => {
    const p = prices[marketOf(t)];
    return isNum(p) ? p : null;
  };
  const g = openGainsUsd(v.snapshot, prices, fx, v.end);
  if (!g.rows.length) return [];
  const priced = v.snapshot.every((t) => !estimateNeedsPrice(derived(t)) || priceOf(t) !== null);
  const fig = (v) => (isNum(v) ? `<span class="${gainClass(v)}">${signedUsd(v)}</span>` : '-');
  const lines = [
    `${v.past ? 'Est. gain at 31 Dec' : 'Est. gain'} ${fig(g.total)}${g.missing && priced ? ` ${RATE_MISSING}` : ''}`,
  ];
  // Which market's price is missing or old, and for how many positions: the
  // reason the total above is a dash or rough. Said here because WBTC, unlike
  // the followed markets, has no ticker row to show it.
  const byMarket = new Map();
  for (const t of v.snapshot) {
    if (!estimateNeedsPrice(derived(t))) continue;
    const market = marketOf(t);
    const q = state.prices[market];
    const kind = v.past ? (priceOf(t) === null ? 'none' : null) : !isNum(q?.price) ? 'none' : quoteStale(q) ? 'old' : null;
    if (!kind) continue;
    const entry = byMarket.get(market) ?? { kind, n: 0, fetchedAt: q?.fetchedAt };
    entry.n += 1;
    byMarket.set(market, entry);
  }
  if (v.past && (!ye || ye.loading)) {
    lines.push({ cls: 'stat__note', html: `Fetching the prices at 31 Dec ${esc(year)}.` });
  } else if (v.past && ye.failed) {
    lines.push({ cls: 'stat__note', html: `No prices for 31 Dec ${esc(year)}: ${esc(ye.failed)}` });
  } else {
    for (const [market, { kind, n, fetchedAt }] of byMarket) {
      const what = `${n} position${n === 1 ? '' : 's'}`;
      lines.push({
        cls: 'stat__note',
        html: v.past
          ? `No ${esc(market)} price for 31 Dec ${esc(year)}: ${what} not estimated.`
          : kind === 'none'
            ? `No ${esc(market)} price right now: ${what} not estimated.`
            : `${esc(market)} price from ${esc(fetchedAgo(fetchedAt))}: ${what} estimated on it.`,
      });
    }
  }
  // One position would only repeat the total above it. Two to a row, id and
  // figure in columns of their own: a flowing line wrapped after its separator
  // and left a dot dangling at the end of the first row from four positions on.
  // The spaces are real, for copying and screen readers; the grid draws none.
  if (g.rows.length > 1) {
    lines.push({
      cls: 'stat__grid',
      html: g.rows.map((r) => `<span>#${r.id}</span> <span>${fig(r.gain)}</span>`).join(' '),
    });
  }
  return lines;
}

/**
 * A past year's close, asked for once when its tab is first shown and kept
 * for the session; the hero is redrawn when it lands. A failure is asked
 * again a minute later at the earliest, so a redraw cannot become a loop. An
 * answer missing a price or a rate is asked again ten minutes on, the pace the
 * server asks the service at (`CLOSE_RETRY_MS`), showing what it has
 * meanwhile: kept for the session, a close not out yet when first asked - the
 * year over on the reader's calendar before 00:00 UTC - stayed missing.
 */
function loadYearEnd(year) {
  const have = state.yearEnd[year];
  if (have?.loading || have?.refreshing) return;
  if (have && !have.failed && !have.partial) return;
  if (have && Date.now() - have.at < (have.partial ? 600_000 : 60_000)) return;
  const token = {};
  state.yearEnd[year] = have?.partial ? { ...have, refreshing: true, token } : { loading: true, token };
  api(`/api/year-end?year=${encodeURIComponent(year)}`)
    .then((r) => {
      if (state.yearEnd[year]?.token !== token) return;
      const prices = r.prices ?? {};
      const fx = r.fx ?? {};
      const partial = [...Object.values(prices), ...Object.values(fx)].some((v) => !isNum(v));
      state.yearEnd[year] = { prices, fx, problems: r.problems ?? {}, partial, at: Date.now() };
    })
    .catch((err) => {
      if (state.yearEnd[year]?.token !== token) return;
      state.yearEnd[year] = have?.partial ? { ...have, at: Date.now() } : { failed: err.message, at: Date.now() };
    })
    .finally(() => {
      if (state.tradesYear === year) renderHeroStats();
    });
}

/**
 * The Trades tab's year bar, under the header: every year a trade was active
 * in, newest first, the current one always, then All. Shown on Trades only,
 * as is the hero below, which follows it.
 */
function renderTradesYears() {
  const bar = document.getElementById('trades-years');
  const mount = document.getElementById('trades-years-mount');
  if (!bar || !mount) return;
  const show = state.view === 'trades' && state.loaded && !state.loadFailed;
  bar.hidden = !show;
  // The folder around the tiles and History is drawn from this one class, so
  // its two halves come and go together (styles.css, `.trades-folder`).
  document.body.classList.toggle('trades-folder', show);
  if (!show) return;
  tradesView();
  // Redrawn on every price, so the row's scroll goes back where it was.
  const scrolled = mount.querySelector('.years--folders')?.scrollLeft ?? 0;
  setKeepingFocus(mount, yearTabs(tradeYears(state.trades, todayISO()), state.tradesYear, 'trades-year', 'folders'));
  const row = mount.querySelector('.years--folders');
  if (row) row.scrollLeft = scrolled;
  syncYearsOverflow({ reveal: true });
}

/**
 * The year control scrolls sideways when the years outgrow the width, with no
 * scrollbar: it would sit inside the track, under the segments. So the
 * row fades out at an edge that has more beyond it (`fade-left`,
 * `fade-right`), a mouse wheel scrolls it, and the open year is kept in view.
 */
function syncYearsOverflow({ reveal = false } = {}) {
  // Trades' and Stats' rows alike; one on a hidden view is left for its turn.
  for (const row of document.querySelectorAll('.years--folders')) {
    if (!row.closest('[hidden]')) syncYearsRow(row, reveal);
  }
}

// The year each row last brought into view, by the attribute its tabs carry.
const yearsRevealed = {};

/**
 * Scroll a year clear of the row's fades. An edge with more beyond it fades
 * over its last 48px (styles.css, `.fade-left`/`.fade-right`), and a year
 * brought only as far as the edge sat under it: 2021 picked on a phone was
 * chosen but faded, and one reached by Tab was left part past the edge. So
 * it is centred; the row's scroll stops at either end, where no fade is drawn.
 * Measured on screen: `offsetLeft` counts from the page, not the row.
 */
const YEARS_FADE = 48;

function keepYearClear(row, tab) {
  const box = row.getBoundingClientRect();
  const r = tab.getBoundingClientRect();
  if (r.left >= box.left + YEARS_FADE && r.right <= box.right - YEARS_FADE) return;
  row.scrollLeft += r.left + r.width / 2 - (box.left + box.width / 2);
}

function syncYearsRow(row, reveal) {
  const over = row.scrollWidth > row.clientWidth + 1;
  const open = row.querySelector('.is-active');
  // Only for a year newly chosen (or a resize): every redraw - each price,
  // each rate - scrolled a row someone had moved back to its open tab.
  const attr = open && [...open.attributes].find((a) => a.name.endsWith('-year'));
  const which = attr ? `${attr.name}=${attr.value}` : '';
  const kind = attr?.name ?? '';
  if (reveal !== 'force' && yearsRevealed[kind] === which) reveal = false;
  if (open) yearsRevealed[kind] = which;
  if (over && reveal && open) keepYearClear(row, open);
  row.classList.toggle('is-overflowing', over);
  row.classList.toggle('fade-left', over && row.scrollLeft > 1);
  row.classList.toggle('fade-right', over && row.scrollLeft + row.clientWidth < row.scrollWidth - 1);
}

/** What Stats' overview tiles were last drawn from, for redrawing their estimate. */
let statsOverview = null;

const statsOverviewTiles = () =>
  statTiles(statsOverview.r, { open: statsOverview.open, estimate: statsOverview.open, view: statsOverview.view });

/**
 * Redraw Stats' overview tiles alone when a price or a rate lands, as the
 * header's are: their Est. gain is the only figure on Stats that moves with
 * the market, and redrawing the whole view on every quote would be heavier
 * for nothing.
 */
function refreshStatsOverview() {
  const el = document.getElementById('stats-overview-tiles');
  if (!el || !statsOverview || state.view !== 'stats') return;
  setKeepingFocus(el, statsOverviewTiles());
}

/**
 * The hero's tiles, for the Trades tab's year: `summarize` over the year's
 * trades as they stood at its end, so a gain counts once, in the year it was
 * repaid, and a loan still open on 31 Dec is one of that year's open
 * positions. All is the whole ledger, live, as before years.
 */
function renderHeroStats() {
  if (state.loadFailed || !state.loaded) return;
  const v = tradesView();
  if (v.past) loadYearEnd(state.tradesYear);
  setKeepingFocus(document.getElementById('hero-stats'), statTiles(summarize(v.snapshot, v.end), { estimate: true }));
}

/* ------------------------------------------------------------ alerts view */

const ALERT_DIRECTION = { above: 'rises to', below: 'falls to' };

/**
 * One alert.
 *
 * Deliberately not `class="row"` carrying a `data-trade`: the handler that
 * opens a trade's stages matches any `.row` outside a button, so a row here
 * wearing those would silently expand a trade on the other view.
 */
function alertLogRow(a) {
  const t = state.trades.find((x) => x.id === a.tradeId);
  const d0 = t ? derive(t) : null;
  const trade = t
    ? // A short by its asset, as its table row draws it: until its sale its
      // coin is only the stand-in, and one whose sale was undone was listed
      // with a DAI logo nobody picked.
      `<span class="row__asset">${isShort(t) ? assetMark(t, 26) : coin(t.borrow_currency)}<span class="row__stack">
         <span>Trade #${t.id}</span><small>${fmtDate(t.borrow_date)}${
           // A short borrowed its asset, so it names one before any buy.
           d0.stages.bought || isShort(t) ? ` &middot; ${esc(tickerOf(t))}` : ''
         }</small></span></span>`
    : `Trade #${a.tradeId}`;

  // Derived from the error rather than from the status, because the case that
  // matters most is not a status of its own: a FIRED alert whose message
  // Telegram refused reached its goal and was never sent.
  //
  // Under the pill rather than beside it, the same way the fired price sits
  // under the fired date. Side by side it made Status the widest column in the
  // table, and the table then ran past the right edge of a tablet held upright
  // - taking the Delete button with it, which is the only control in here.
  //
  // Focusable, and with the reason in the text a screen reader reads: on
  // hover alone, why a message did not go was out of reach by keyboard.
  const notSent = a.lastError
    ? `<span class="cell-note"><span class="chip chip--warn" tabindex="0"
         data-tip="${esc(a.lastError)}">not sent<span class="sr-only">: ${esc(a.lastError)}</span></span></span>`
    : '';

  // Read from the firing itself, not the status. A reached goal Telegram
  // would not take - a setup fault, or a send that is being retried - goes
  // back to ARMED with its firing time and price kept (`fire` in alerts.js),
  // and judged by the status this column showed a dash beside "not sent": the
  // one row with something to report hid when, and at what price, its goal
  // was reached. A goal reached and then closed by a sale before it could be
  // sent keeps them too.
  const unfired = !a.firedAt;
  const when = unfired ? dash : fmtDate(localDay(a.firedAt));
  const under =
    unfired
      ? ''
      : `<small class="cell-note">${esc(localTime(a.firedAt))}${
          isNum(a.firedPrice) ? ` &middot; ${usd(a.firedPrice)}` : ''
        }</small>`;

  // Armed, but on a trade that is no longer holding anything, so the sweep passes
  // over it. Brief now: such an alert is closed by the next save or sweep (see
  // `closeUnwatched` in alerts.js), but until then ARMED on its own would claim
  // a watch that is not happening. Asked of `positionOpen`, both sides: on the
  // long's own test, "bought and not sold", every armed alert on an open short
  // - sold, nothing bought yet - read "not watched" while the sweep watched it.
  const suspended =
    a.status === 'armed' && d0 && !positionOpen(d0)
      ? `<span class="cell-note"><span class="chip chip--warn" tabindex="0"
           data-tip="${esc(TIPS.alerts.suspended)}">not watched<span class="sr-only">: ${esc(
             TIPS.alerts.suspended,
           )}</span></span></span>`
      : '';

  const status = esc(String(a.status).toUpperCase());

  return `<tr>
    <td data-label="Trade">${trade}</td>
    <td data-label="Goal" class="num"><span class="cell-stack">${usd(a.goalPrice)}<small class="cell-note">${esc(a.market ?? 'ETH')}</small></span></td>
    <td data-label="Direction">${ALERT_DIRECTION[a.direction] || esc(a.direction)}</td>
    <td data-label="Status"><span class="cell-stack"><span class="pill pill--${status}">${status}</span>${notSent}${suspended}</span></td>
    <td data-label="Set" class="num">${fmtDate(localDay(a.createdAt))}</td>
    <td data-label="Fired at" class="num"><span class="cell-stack">${when}${under}</span></td>
    <td data-label="" class="num alerts-table__act">
      <button class="btn btn--ghost btn--sm btn--danger" type="button"
        data-alert-delete="${a.id}" aria-label="Delete this alert">Delete</button>
    </td>
  </tr>`;
}

function renderAlerts() {
  const mount = document.getElementById('alerts-mount');
  const all = document.getElementById('delete-all-alerts');
  all.hidden = true;

  if (state.alertLog === null) {
    mount.innerHTML = state.alertLogError
      ? `<div class="empty"><h3>Could not load the alerts</h3><p>${esc(state.alertLogError)}</p></div>`
      : `<div class="empty"><h3>Loading alerts</h3></div>`;
    return;
  }

  if (state.alertLog.length === 0) {
    mount.innerHTML = `<div class="empty">
      <h3>No alerts yet</h3>
      <p>Set a goal price from the bell on a trade that is still holding ${esc(ASSET_WORDS)}.
         Every alert is kept here, including the ones already sent.</p>
    </div>`;
    return;
  }

  all.hidden = false;

  const total = state.alertLog.length;
  const page = clampPage(total, 'alerts');
  const start = (page - 1) * PAGE_SIZE;

  // `table--flush`, not a plain `table`: below 760px the mobile card labels are
  // drawn by `.table--flush tbody td::before` and by nothing else, so a plain
  // table silently loses every one of them.
  mount.innerHTML = `<table class="table table--flush alerts-table">
    <thead><tr>
      ${hintHead('Trade', TIPS.alerts.trade)}
      ${hintHead('Goal', TIPS.alerts.goal)}
      ${hintHead('Direction', TIPS.alerts.direction)}
      ${hintHead('Status', TIPS.alerts.status)}
      ${hintHead('Set', TIPS.alerts.set)}
      ${hintHead('Fired at', TIPS.alerts.firedAt)}
      <th><span class="sr-only">Delete</span></th>
    </tr></thead>
    <tbody>${state.alertLog.slice(start, start + PAGE_SIZE).map(alertLogRow).join('')}</tbody>
  </table>
  ${
    // On a phone the header row, and the Status tip in it, is not drawn, so
    // what ARMED, FAILED or "not sent" mean is said under the table instead.
    `<p class="alerts-legend muted">${esc(TIPS.alerts.status)}</p>`
  }
  ${pager(total, 'alerts')}`;
}

/* ----------------------------------------------------------- wallets view */

// The server's order, `name COLLATE NOCASE, id`: SQLite's NOCASE folds ASCII
// letters only, so this does too, and a row added or renamed here lands where
// the next read would put it.
const nocase = (s) => String(s).replace(/[A-Z]/g, (c) => c.toLowerCase());
const byWalletName = (a, b) => {
  const [x, y] = [nocase(a.name), nocase(b.name)];
  return x < y ? -1 : x > y ? 1 : a.id - b.id;
};

const networkFace = (network) => {
  const meta = NETWORK_META[network];
  return meta ? `<span class="wallet-network">${chainMark(network)}${esc(meta.label)}</span>` : esc(network);
};

/**
 * The chain an Add form's address is read for: the one picked, or - the
 * picker sits after the address - the kind the address looks like, 0x for
 * the EVM chains and base58 for Solana, so it is judged as typed.
 */
function addressNetwork(form, value) {
  const picked = form?.elements?.wallet_network?.value;
  if (NETWORKS.includes(picked)) return picked;
  return /^\s*0x/i.test(value) ? 'ethereum' : 'solana';
}

/** What is wrong with a field of either wallet form, or null. */
function walletFieldError(name, value, form) {
  if (name === 'wallet_name') return walletNameError(value);
  if (name === 'wallet_address') return parseAddress(value, addressNetwork(form, value)).error ?? null;
  return null;
}

/**
 * The Add address form, drawn once and never by `render`: it sits above the
 * list's mount, so a price landing - which redraws the view - cannot take a
 * half-pasted address with it.
 */
/**
 * The Addresses card is in the page's own markup, drawn closed, so the saved
 * state is put on it once at boot; `toggleCollapse` does the rest, as it does
 * for the Stats cards.
 */
function syncAddressesFold() {
  const button = document.getElementById('addresses-toggle');
  if (!button) return;
  const open = state.statsOpen.has('addresses');
  button.setAttribute('aria-expanded', String(open));
  button.closest('.card')?.classList.toggle('is-open', open);
  const body = document.getElementById(button.getAttribute('aria-controls'));
  if (body) body.hidden = !open;
}

function fillWalletForm() {
  const form = document.getElementById('wallet-form');
  if (!form || form.childElementCount) return;
  form.innerHTML = `<div class="wallet-form__grid">
      ${field({ name: 'wallet_name', label: 'Name', tip: 'What this wallet is called here, for example Ledger or Rabby hot. Up to 40 characters.', placeholder: 'Ledger' })}
      ${field({ name: 'wallet_address', label: 'Address', tip: 'The address, pasted from your wallet: 0x on Ethereum and its rollups, whose capitals are checked against a checksum; base58 on Solana, kept exactly as pasted.', placeholder: '0x… or Solana address' })}
      ${field({ name: 'wallet_network', label: 'Chain', tip: 'The chain this address is used on. The same address on two chains is two wallets, each with its own name.', value: '', options: NETWORKS })}
      <div class="field wallet-form__submit">
        <div class="field__head" aria-hidden="true"><span class="field__label">&nbsp;</span></div>
        <button class="btn btn--primary" type="submit">Add address</button>
      </div>
    </div>
    <span class="form__error wallet-form__error" data-form-error role="alert"></span>`;
}

/**
 * One address. Deliberately not `class="row"`: the handler that opens a
 * trade's stages matches any `.row`, as the Alerts table notes.
 */
function walletRow(w) {
  const meta = NETWORK_META[w.network];
  const renaming = state.walletRename?.id === w.id;
  const hintId = `wallet-rename-${w.id}-hint`;
  const name = renaming
    ? `<form class="wallet-rename" id="wallet-rename-${w.id}" data-wallet-form="rename" data-wallet="${w.id}" novalidate>
        <div class="field" data-field="wallet_name">
          <div class="control"><input name="wallet_name" type="text" value="${esc(state.walletRename.value)}"
            aria-label="New name for ${esc(w.name)}" aria-describedby="${hintId}" autocomplete="off" spellcheck="false" /></div>
          <div class="field__hint" id="${hintId}" data-hint="wallet_name"></div>
        </div>
        <span class="form__error" data-form-error role="alert"></span>
        <span class="wallet-rename__buttons">
          <button class="btn btn--ghost btn--sm" type="button" data-wallet-cancel="${w.id}">Cancel</button>
          <button class="btn btn--primary btn--sm" type="submit">Save</button>
        </span>
      </form>`
    : `<span class="wallet-name">${esc(w.name)}</span>`;
  // Icons, not words: the two text buttons wrapped under the address and
  // doubled each row's height. The tooltip says what each does; the label
  // names the wallet and its explorer for a screen reader.
  const explorer = meta?.explorer
    ? `<a class="icon-act" href="${esc(meta.explorer + w.address)}" target="_blank" rel="noopener noreferrer"
        data-tip="View on block explorer" aria-label="View ${esc(w.name)} on ${esc(meta.explorerLabel)}">${EXTERNAL_SVG}</a>`
    : '';
  const copied = state.walletCopied === w.id;
  return `<tr>
    <td data-label="Name">${name}</td>
    <td data-label="Address"><span class="wallet-address">
      <code class="wallet-address__hex">${esc(w.address)}</code>
      <span class="wallet-address__actions">
        <button class="icon-act${copied ? ' is-copied' : ''}" type="button" data-wallet-copy="${w.id}"
          data-tip="${copied ? 'Copied' : 'Copy address'}" aria-label="Copy the address of ${esc(w.name)}">${copied ? COPIED_SVG : COPY_SVG}</button>${explorer}
      </span>
    </span></td>
    <td data-label="Network">${networkFace(w.network)}</td>
    <td data-label="Added" class="num">${fmtDate(localDay(w.created_at))}</td>
    <td data-label="Trades" class="num">${state.loaded ? linkedTrades(w.id).length : '<span class="muted">-</span>'}</td>
    <td data-label="" class="num wallets-table__act">${
      renaming
        ? ''
        : `<button class="btn btn--ghost btn--sm" type="button" data-wallet-rename="${w.id}" aria-label="Rename ${esc(w.name)}">Rename</button>`
    }<button class="btn btn--ghost btn--sm btn--danger" type="button" data-wallet-delete="${w.id}"
        aria-label="Delete ${esc(w.name)}">Delete</button></td>
  </tr>`;
}

/**
 * The Addresses list. Through `setKeepingFocus`, since a price landing redraws
 * the view: focus in the list - a rename half typed above all - stays where it
 * was.
 */
function renderWalletsView() {
  const mount = document.getElementById('wallets-mount');
  if (!mount) return;
  let html;
  if (state.wallets === null) {
    html = state.walletsError
      ? `<div class="empty"><h3>Could not load the addresses</h3><p>${esc(state.walletsError)}</p></div>`
      : '<div class="empty"><h3>Loading addresses</h3></div>';
  } else if (state.wallets.length === 0) {
    html = `<div class="empty">
      <h3>No addresses yet</h3>
      <p>Add the wallets you trade from, on Ethereum, its rollups or Solana, each under a name.</p>
    </div>`;
  } else {
    html = `<div class="table-scroll"><table class="table table--flush wallets-table">
      <thead><tr>
        ${hintHead('Name', TIPS.wallets.name)}
        ${hintHead('Address', TIPS.wallets.address)}
        ${hintHead('Network', TIPS.wallets.network)}
        ${hintHead('Added', TIPS.wallets.added)}
        ${hintHead('Trades', TIPS.wallets.trades, 'num')}
        <th><span class="sr-only">Rename or delete</span></th>
      </tr></thead>
      <tbody>${state.wallets.map(walletRow).join('')}</tbody>
    </table></div>`;
  }
  setKeepingFocus(mount, html);
  // How many there are, on the head, so a folded card still says it.
  const count = document.getElementById('addresses-count');
  if (count) count.textContent = state.wallets?.length ? `${state.wallets.length} ${state.wallets.length === 1 ? 'address' : 'addresses'}` : '';
  renderOnchainData();
}

/** Read the list again and draw it: on every visit, and on coming back to the tab. */
/**
 * Read the list again and draw it: on every visit, and on coming back to the
 * tab. The trades too, since the Trades column counts them and Delete is
 * refused by them: read only at boot and after this page's own saves, a trade
 * unlinked from the phone still counted, and its wallet could not be deleted
 * here although the server would have allowed it.
 */
/* ---------------------------------------------------- onchain data groups */

// The Addresses table's actions: copy (two squares), open the explorer (a
// box with an arrow out of it), and the tick a copy turns into.
const ICON_ATTRS = 'width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const COPY_SVG = `<svg ${ICON_ATTRS}><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>`;
const EXTERNAL_SVG = `<svg ${ICON_ATTRS}><path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>`;
const COPIED_SVG = `<svg ${ICON_ATTRS}><path d="M20 6 9 17l-5-5" /></svg>`;

const MAGNIFIER_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor"
  stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <circle cx="11" cy="11" r="6.5" /><path d="M20 20l-4.2-4.2" /></svg>`;

const txKey = (id, stage) => `${id}:${stage}`;
const shortHash = (h) => `${h.slice(0, 10)}…${h.slice(-6)}`;
const TX_NOUN = { borrow: 'loan', buy: 'purchase', sell: 'sale', repay: 'repayment' };
// The loan is found by way of the purchase, the repayment by way of the sale
// (`ANCHOR` in etherscan.js): a searched one goes when that hash changes.
const TX_DEPENDENT = { buy: 'borrow', sell: 'repay' };
const searchedDependent = (id, stage) => {
  const dep = TX_DEPENDENT[stage];
  return dep && state.stageTxs?.[id]?.[dep]?.source === 'search' ? dep : null;
};

// What a stage's search goes by, as `txBasis` in etherscan.js (server-only):
// its own date, amount and quantity, its anchor's, and the wallet, coin and
// asset. A search's note is about those figures and stands only while they do.
const TX_FIELDS = {
  borrow: ['borrow_date', 'borrow_amount'],
  buy: ['buy_date', 'buy_amount', 'buy_eth'],
  sell: ['sell_date', 'sell_amount', 'sell_eth'],
  repay: ['repay_date', 'repay_amount'],
};
// The stage a loan or repayment was searched against, as the server's
// `anchorsOf`: a long's purchase and sale, a short's sale and rebuy. With a
// long's for every trade, a short's loan note outlived an edit to the sale it
// was searched against, and went with an edit to the rebuy.
const TX_ANCHOR = { borrow: 'buy', repay: 'sell' };
const TX_SHORT_ANCHOR = { borrow: 'sell', repay: 'buy' };
const txBasisOf = (t, stage) =>
  JSON.stringify([
    ...[...TX_FIELDS[stage], ...(TX_FIELDS[(isShort(t) ? TX_SHORT_ANCHOR : TX_ANCHOR)[stage]] ?? []), 'wallet_id', 'borrow_currency', 'asset'].map(
      (k) => t?.[k] ?? null,
    ),
    isShort(t),
  ]);

/**
 * The last search's note for a stage - why nothing was found, or how many
 * transfers fitted equally - while the trade still reads as it was searched.
 * Corrected since (the amount a not-found prompted, another wallet), the card
 * said the new figure had been searched and named the old wallet.
 */
function txNoteOf(t, stage) {
  const note = state.txNote[txKey(t.id, stage)];
  return note && note.basis === txBasisOf(t, stage) ? note : null;
}

/**
 * A slim card's last line: the stage's transaction, linked to Etherscan, with
 * where it came from and a way to forget it; or the search on the wire; or
 * why the last one found nothing, with a field to paste the hash instead.
 */
function txLine(t, stage) {
  const key = txKey(t.id, stage);
  const stored = state.stageTxs?.[t.id]?.[stage];
  const note = txNoteOf(t, stage);
  if (stored) {
    // On the chain of the trade's wallet: a Base hash is no page on Etherscan.
    const chain = NETWORK_META[networkOf(walletById(t.wallet_id))];
    const url = `${chain.txExplorer}${stored.hash}`;
    const others = note?.others ? `<small class="tx-line__note">${note.others + 1} transfers fit equally; check it.</small>` : '';
    return `<div class="tx-line">
      <span class="tx-line__row">
        <a class="tx-line__hash" href="${esc(url)}" target="_blank" rel="noopener noreferrer" data-tx-link="${key}" data-focus-default
          aria-label="Open the ${TX_NOUN[stage]} transaction on ${esc(chain.explorerLabel)}">${esc(shortHash(stored.hash))}<span aria-hidden="true"> &#8599;</span></a>
        <span class="tx-line__source">${stored.source === 'manual' ? 'pasted' : 'found'}</span>
        <button class="btn btn--ghost btn--sm tx-line__clear" type="button" data-tx-clear="${key}"
          data-tip="Forget this hash" aria-label="Forget the ${TX_NOUN[stage]} transaction">&times;</button>
      </span>
      ${others}
      ${checkLine(t, stage)}
    </div>`;
  }
  if (state.txBusy.has(key)) return '<div class="tx-line"><span class="muted">Searching…</span></div>';
  // No wallet, no chain: a hash pasted here would be linked to a guessed one.
  if (t.wallet_id == null) {
    return '<div class="tx-line"><span class="muted">Link a wallet on the Borrowed card to find or paste its hash.</span></div>';
  }
  const reason = note?.reason ? `<p class="tx-line__reason">${esc(note.reason)}</p>` : '';
  if (state.txPaste[key] === undefined) {
    return `<div class="tx-line">${reason}<button class="link-btn" type="button" data-tx-paste="${key}" data-focus-default>Paste a hash</button></div>`;
  }
  const pasteError = state.txPasteError[key];
  return `<div class="tx-line">${reason}
    <form class="tx-paste" id="tx-paste-${key.replace(':', '-')}" data-tx-form="${key}" novalidate>
      <div class="field${pasteError ? ' is-invalid' : ''}" data-field="hash">
        <div class="control"><input name="hash" type="text" value="${esc(state.txPaste[key])}" placeholder="${isSolana(networkOf(walletById(t.wallet_id))) ? 'Signature' : '0x…'}"
          aria-label="Transaction hash of the ${TX_NOUN[stage]}" aria-describedby="tx-${key.replace(':', '-')}-hint"
          ${pasteError ? 'aria-invalid="true" ' : ''}autocomplete="off" spellcheck="false" /></div>
        <div class="field__hint" id="tx-${key.replace(':', '-')}-hint" data-hint="hash">${esc(pasteError ?? '')}</div>
      </div>
      <span class="form__error" data-form-error role="alert"></span>
      <span class="tx-paste__buttons">
        <button class="btn btn--ghost btn--sm" type="button" data-tx-paste-cancel="${key}">Cancel</button>
        <button class="btn btn--primary btn--sm" type="submit">Save</button>
      </span>
    </form>
  </div>`;
}

/**
 * A trade opened in Onchain Data: each recorded stage's few figures, and its
 * transaction. The figures are the stage cards' own, drawn by the same
 * formatters, so the two views read alike.
 */
function simStageCards(t, d, only = null) {
  const c = unitOf(t);
  const row = (label, value) => `<div class="stage__row"><dt>${label}</dt><dd>${value}</dd></div>`;
  const row2 = (label, value, sub) =>
    `<div class="stage__row"><dt>${label}</dt><dd>${value}${
      d.isUsdPegged || !sub ? '' : `<small class="fx-note">${sub}</small>`
    }</dd></div>`;
  const platform = PLATFORM_META[t.platform]
    ? `<span class="platform-name">${platformMark(t.platform)}${esc(PLATFORM_META[t.platform].label)}</span>`
    : '<span class="muted">-</span>';
  // A short's loan and repayment are quantities of its asset, and its cards
  // run in its own order (`stageOrder`).
  const short = isShort(t);
  const byKey = {
    borrow: ['borrow', 'Borrowed', row('Platform', platform) + row('Date', fmtDate(t.borrow_date)) +
      (short ? row('Amount', assetAmount(t.borrow_amount, t)) : row2('Amount', money(t.borrow_amount, c), fxNote(d.borrowUsd, d.fx.borrow)))],
    buy: ['buy', stageName(t, 'buy'), row('Date', fmtDate(t.buy_date)) +
      row2('Spent', money(t.buy_amount, c), fxNote(d.buyUsd, d.fx.buy)) + row(stageName(t, 'buy'), assetAmount(t.buy_eth, t))],
    sell: ['sell', 'Sold', row('Date', fmtDate(t.sell_date)) + row('Sold', assetAmount(t.sell_eth, t)) +
      row2('Received', money(t.sell_amount, c), fxNote(d.sellUsd, d.fx.sell))],
    repay: ['repay', 'Repaid', row('Date', fmtDate(t.repay_date)) +
      (short ? row('Repaid', assetAmount(t.repay_amount, t)) : row2('Repaid', money(t.repay_amount, c), fxNote(d.repayUsd, d.fx.repay)))],
  };
  const cards = stageOrder(t).map((key) => byKey[key]);
  const noWallet = t.wallet_id == null;
  return cards
    .filter(([stage]) => only === null || stage === only)
    .map(([stage, name, rows]) => {
      // A stage not yet recorded has nothing to show nor any transaction to
      // find: its card says so, as the Trades tab's does.
      if (!d.stages[STAGE_DONE[stage]]) {
        return `<article class="stage sim-card">
          <header class="stage__head">
            <span class="stage__marker">&#10003;</span>
            <span class="stage__name">${name}</span>
          </header>
          <p class="stage__empty">Not yet.</p>
        </article>`;
      }
      const key = txKey(t.id, stage);
      const tip = noWallet
        ? 'Link a wallet on the Borrowed card first'
        : `Find on ${NETWORK_META[networkOf(walletById(t.wallet_id))].explorerLabel}`;
      // Searching, it stays focusable (aria-disabled, not disabled): a scan
      // reaching the stage under a keyboard user's focus disabled the button
      // they were on, and focus fell to the page. A click on it then does
      // nothing (`findTx`).
      const find = state.stageTxs?.[t.id]?.[stage]
        ? ''
        : `<button class="btn btn--ghost btn--sm sim-find" type="button" data-tx-find="${key}" data-focus-default data-tip="${tip}"
            aria-label="${noWallet ? tip : `Find the ${TX_NOUN[stage]} on ${NETWORK_META[networkOf(walletById(t.wallet_id))].explorerLabel}`}"${
              noWallet ? ' disabled' : state.txBusy.has(key) ? ' aria-disabled="true"' : ''
            }>${MAGNIFIER_SVG}</button>`;
      return `<article class="stage is-done sim-card" data-tx-card="${key}">
        <header class="stage__head">
          <span class="stage__marker">&#10003;</span>
          <span class="stage__name">${name}</span>
          ${stage === 'buy' || stage === 'sell' ? assetBadge(t) : ''}
          ${find}
        </header>
        <dl class="stage__rows">${rows}</dl>
        ${txLine(t, stage)}
      </article>`;
    })
    .join('');
}

/** The magnifier: search Etherscan for one stage, and keep what it finds. */
/**
 * Search one stage and keep what comes back, in state and on its card. The
 * answer, whatever happened: `{ found, others }`, or `{ found: false, reason,
 * kind }` - `kind` 'setup' or 'busy' as etherscan.js tags them, none for a
 * stage simply not found. Moves no focus, so Get onchain data can run it
 * under someone typing elsewhere; the magnifier's `findTx` adds that.
 */
async function searchStage(key) {
  const [id, stage] = key.split(':');
  state.txBusy.add(key);
  delete state.txNote[key];
  // The trade as it is asked about: the note stands for these figures only.
  const basis = txBasisOf(state.trades.find((x) => String(x.id) === id), stage);
  renderTxCard(key);
  let r;
  try {
    r = await api(`/api/trades/${id}/tx/${stage}/find`, { method: 'POST', body: '{}' });
    if (r.found) {
      txWriteSeq += 1;
      state.stageTxs = { ...(state.stageTxs ?? {}), [id]: { ...(state.stageTxs?.[id] ?? {}), [stage]: { hash: r.hash, source: r.source, found_at: r.found_at } } };
      if (r.others) state.txNote[key] = { others: r.others, basis };
    } else {
      state.txNote[key] = { reason: r.reason, basis };
    }
  } catch (err) {
    // Refused (no wallet, a stage not recorded, a trade gone) is final for
    // this stage; no answer at all is the server or the network, and passes.
    // A 5xx is the ledger itself having trouble - busy, not "not found".
    r =
      err.status && err.status < 500
        ? { found: false, reason: err.message }
        : { found: false, reason: err.status ? err.message : 'Could not reach the server.', kind: 'busy', ledger: true };
    state.txNote[key] = { reason: r.reason, basis };
  } finally {
    state.txBusy.delete(key);
  }
  renderTxCard(key);
  return r;
}

/**
 * Redraw the one stage card a search changed, not the whole of Onchain Data.
 * Get onchain data searched a stage at a time and redrew every wallet group
 * twice for each - every row's coin, asset and chain logo made again as new
 * images - and the logos blinked as the scan ran (an image element that is
 * new can paint a frame before it is decoded, cached or not). A search
 * changes only its own card: the magnifier, the hash, the note. A card not
 * drawn (its row folded, another view) has nothing to redraw; focus on the
 * card goes back where it was (`keepingFocus`), as `setKeepingFocus` does.
 */
function renderTxCard(key) {
  const card = document.querySelector(`#onchain-mount [data-tx-card="${CSS.escape(key)}"]`);
  if (!card) return;
  const [id, stage] = key.split(':');
  const t = state.trades.find((x) => String(x.id) === id);
  if (!t) {
    renderOnchainData();
    return;
  }
  const holder = card.parentElement;
  const back = keepingFocus(holder);
  const next = document.createElement('div');
  next.innerHTML = simStageCards(t, t.derived || derive(t), stage);
  card.replaceWith(...next.childNodes);
  back();
}

/** The magnifier: search Etherscan for one stage, and keep what it finds. */
async function findTx(key) {
  if (state.txBusy.has(key)) return;
  await searchStage(key);
  // Focus to what replaced the magnifier - the link, or the reason's paste -
  // only while it is still on the magnifier (or the link the redraw moved it
  // to), or nowhere. A search takes seconds; someone who moved on meanwhile,
  // into the next card's paste, had focus pulled back here mid-word.
  const card = document.querySelector(`[data-tx-card="${key}"]`);
  const at = document.activeElement;
  const stayed =
    !at || at === document.body || (card?.contains(at) && at.matches(`[data-tx-find="${key}"], [data-tx-link="${key}"]`));
  if (stayed) card?.querySelector('.tx-line__hash, [data-tx-paste]')?.focus();
}

/* ------------------------------------------------- a stage against its chain */

// A check in flight, by key, with the hash and figures it asks about: a card
// drawn, Get onchain data and Check again share one request.
const checkRuns = new Map();
// Checks a card's drawing asked for, not yet started.
const checkQueued = new Set();

/**
 * The last check of a stage's transaction, while it stands for the hash stored
 * now and the trade's figures as they read now; otherwise null, and the card
 * asks again. An edit is checked again at once, from the server's cache.
 */
function txCheckOf(t, stage) {
  const stored = state.stageTxs?.[t.id]?.[stage];
  const c = state.txCheck[txKey(t.id, stage)];
  return stored && c && c.hash === stored.hash && c.basis === txBasisOf(t, stage) ? c.r : null;
}

/** The chain's day of a transaction on the reader's calendar, as the cards' dates are typed. */
const chainDay = (at) => localDay(at);

/** A day as `fmtDate` prints it, unescaped: for text escaped where it is drawn. */
const dayText = (iso) => {
  const [y, m, d] = String(iso ?? '').split('-');
  return y && m && d ? `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}` : '';
};

// The audit's notes are written lowercase, for its own report.
const sentence = (note) => {
  const s = String(note ?? '');
  return `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.?!]$/.test(s) ? '' : '.'}`;
};

/**
 * What a check found, for a card and the counts: `figures` the chain has
 * otherwise, `date` the chain's day when it is not the card's, `wrong` what the
 * audit's rules say cannot be this stage, `notes` what they only doubt (a loan
 * taken with its collateral, a native ETH swap whose quantity moves no token);
 * `differs` when any of the first three. `small` are figures the chain has
 * otherwise by under $1 (the server's `small`: a quantity typed as a swap's
 * page rounded it, a dollar typed without its cents), shown muted with their
 * Use and never counted, or they buried the few worth looking at. Null with
 * no check made.
 */
function checkFindings(t, stage, r) {
  if (!r?.checked || r.verdict === 'unchecked') return null;
  const figures = r.figures.filter((f) => f.differs && !f.small);
  const small = r.figures.filter((f) => f.differs && f.small);
  const day = r.at ? chainDay(r.at) : null;
  const date = day && day !== t[TX_FIELDS[stage][0]] ? day : null;
  const wrong = r.issues.filter((i) => i.level === 'wrong');
  const notes = r.issues.filter((i) => i.level !== 'wrong');
  return { figures, small, date, wrong, notes, differs: Boolean(figures.length || date || wrong.length) };
}

/** A figure of a check as its card prints it: a coin with its ticker, a quantity to its asset's places. */
const figureText = (v, f, t) => (f.unit === tickerOf(t) ? assetAmount(v, t) : money(v, f.unit));
const figureNum = (v, f) => amount(v, f.dp);

/** One line per way a stage differs from its transaction, as the card and the scan's report say it. */
function findingLines(t, stage, f) {
  return [
    ...f.figures.map((x) => ({
      field: x.field,
      chain: x.chain,
      text: `${labelOf(x.field, t)}: chain ${figureText(x.chain, x, t)}, you typed ${figureNum(x.typed, x)}`,
    })),
    ...(f.date ? [{ text: `Date: chain ${dayText(f.date)}, you typed ${dayText(t[TX_FIELDS[stage][0]])}` }] : []),
    ...f.wrong.map((i) => ({ text: sentence(i.note) })),
  ];
}

/**
 * The check's lines under a stored hash: "Matches the chain", or each figure
 * the chain has otherwise with a button to take it, the chain's day when it is
 * not the card's (said, never offered: the chain keeps UTC, and a day moved
 * moves the stage's rate and interest), and anything that cannot be this
 * stage. Nothing is changed unasked. A stage not checked yet asks once.
 */
function checkLine(t, stage) {
  const key = txKey(t.id, stage);
  const r = txCheckOf(t, stage);
  if (!r) {
    if (!state.txChecking.has(key)) queueCheck(key);
    return '<p class="tx-check tx-check--muted">Checking against the chain…</p>';
  }
  if (!r.checked) {
    return `<p class="tx-check tx-check--muted">Not checked against the chain: ${esc(r.reason)}
      <button class="link-btn" type="button" data-tx-check="${key}"${state.txChecking.has(key) ? ' aria-disabled="true"' : ''}>Check again</button></p>`;
  }
  if (r.verdict === 'unchecked') {
    return `<p class="tx-check tx-check--muted">${esc(sentence(r.issues[0]?.note ?? 'It cannot be checked'))}</p>`;
  }
  const f = checkFindings(t, stage, r);
  const busy = state.txUsing.has(key) ? ' aria-disabled="true"' : '';
  const use = (field, chain) => {
    const fig = r.figures.find((x) => x.field === field);
    return ` <button class="btn btn--ghost btn--sm tx-check__use" type="button" data-tx-use="${key}" data-use-field="${field}"${busy}
            aria-label="Use the chain's ${esc(figureText(chain, fig, t))} as ${esc(labelOf(field, t))}">Use ${esc(figureNum(chain, fig))}</button>`;
  };
  const lines = findingLines(t, stage, f).map(
    (line) => `<p class="tx-check tx-check--differs">${esc(line.text)}${line.field ? use(line.field, line.chain) : ''}</p>`,
  );
  if (!f.differs) {
    // Said for what was compared: a native ETH sale's quantity moves no token.
    const unread = r.figures.filter((x) => x.chain === null);
    const what = unread.length ? `${r.figures.filter((x) => x.chain !== null).map((x) => labelOf(x.field, t)).join(' and ')} matches` : 'Matches';
    lines.unshift(`<p class="tx-check tx-check--ok"><span aria-hidden="true">&#10003;</span> ${esc(what)} the chain${f.small.length ? ', within $1' : ''}</p>`);
  }
  for (const x of f.small) {
    lines.push(`<p class="tx-check tx-check--muted">${esc(
      `${labelOf(x.field, t)}: chain ${figureText(x.chain, x, t)}, you typed ${figureNum(x.typed, x)}, ${usd(x.worthUsd)} apart`,
    )}${use(x.field, x.chain)}</p>`);
  }
  for (const i of f.notes) lines.push(`<p class="tx-check tx-check--muted">${esc(sentence(i.note))}</p>`);
  return lines.join('');
}

/** Ask for a check after the drawing that found none: a render does no fetching itself. */
function queueCheck(key) {
  if (checkQueued.has(key) || checkRuns.has(key)) return;
  checkQueued.add(key);
  setTimeout(() => {
    checkQueued.delete(key);
    const [id, stage] = key.split(':');
    const t = state.trades.find((x) => String(x.id) === id);
    if (t && !txCheckOf(t, stage)) checkStage(key);
  }, 0);
}

/**
 * Check one stage's stored hash against its transaction, and keep the answer
 * for that hash and those figures. A check that stands is answered as it is;
 * one that could not be made is asked again. Moves no focus, as `searchStage`
 * does not. The answer: the server's, or `{ checked: false, reason, kind }`
 * with `ledger` when the ledger's own server did not answer.
 */
function checkStage(key) {
  const [id, stage] = key.split(':');
  const t = state.trades.find((x) => String(x.id) === id);
  const stored = state.stageTxs?.[id]?.[stage];
  if (!t || !stored) return Promise.resolve(null);
  const standing = txCheckOf(t, stage);
  if (standing?.checked) return Promise.resolve(standing);
  const basis = txBasisOf(t, stage);
  const run = checkRuns.get(key);
  if (run && run.hash === stored.hash && run.basis === basis) return run.promise;
  state.txChecking.add(key);
  renderTxCard(key);
  const promise = (async () => {
    let r;
    try {
      r = await api(`/api/trades/${id}/tx/${stage}/check`);
    } catch (err) {
      r =
        err.status && err.status < 500
          ? { checked: false, reason: err.message }
          : { checked: false, reason: err.status ? err.message : 'Could not reach the server.', kind: 'busy', ledger: true };
    }
    // Answered for another hash, or refused for none stored: changed from
    // elsewhere. Kept for the one asked about, so the card does not ask again
    // in a loop, and the hashes read again, which asks for the new one.
    const elsewhere = r.hash ? r.hash !== stored.hash : !r.ledger;
    if (elsewhere) loadStageTxs().then(() => state.view === 'wallets' && renderOnchainData());
    state.txCheck[key] = { hash: stored.hash, basis, r };
    return r;
  })().finally(() => {
    state.txChecking.delete(key);
    if (checkRuns.get(key)?.promise === promise) checkRuns.delete(key);
    renderTxCard(key);
    refreshCheckCounts();
    refreshGasHint(key);
  });
  checkRuns.set(key, { hash: stored.hash, basis, promise });
  return promise;
}

/**
 * What a stage's stored transaction cost the wallet in gas, as its check read
 * it, for the hint under that stage's gas field: never typed in for the reader,
 * since a swap's Costs & Fees also hold the DEX's own fee, which no receipt
 * states. Empty with no hash, on a platform that records no gas, or when the
 * wallet did not pay it (a relayer did); a stage with a hash not checked yet
 * asks once (`queueCheck`), and the hint is written when the answer lands.
 */
function gasHint(t, stage) {
  if (!t?.id || !TX_FIELDS[stage] || !tracksGas(t) || t.wallet_id == null) return '';
  // The hashes are read with the Wallets tab; a stage form on Trades opened
  // before it asks for them once, and is written again when they land.
  if (state.stageTxs === null) {
    if (!stageTxsAsked) {
      stageTxsAsked = true;
      loadStageTxs().then(() => refreshGasHint(txKey(t.id, stage)));
    }
    return '';
  }
  const stored = state.stageTxs[t.id]?.[stage];
  if (!stored) return '';
  const key = txKey(t.id, stage);
  const c = state.txCheck[key];
  // The gas is the transaction's alone, so any check of this hash will do,
  // whatever figures it was judged against.
  const r = c && c.hash === stored.hash ? c.r : null;
  if (!r) {
    if (!state.txChecking.has(key)) queueCheck(key);
    return '';
  }
  const gas = r.gas;
  if (!gas || !isNum(gas.eth)) return '';
  const eth = `${gas.eth.toLocaleString('en-US', { maximumSignificantDigits: 2 })} ETH`;
  const dollars = !isNum(gas.usd) ? null : printsZero(gas.usd, USD_DP) ? 'under $0.01' : usd(gas.usd);
  const swap = stage === 'buy' || stage === 'sell';
  return esc(`Gas on chain: ${dollars ? `${dollars} (${eth})` : eth}${swap ? ", plus the swap's own fee" : ''}`);
}

let stageTxsAsked = false;

/** Write a stage form's gas hint once its check lands, if that form is open and its field not flagged. */
function refreshGasHint(key) {
  const [id, stage] = key.split(':');
  const form = document.querySelector(`[data-stage-form="${CSS.escape(stage)}"][data-trade="${CSS.escape(id)}"]`);
  if (!form) return;
  const name = `${stage}_gas_usd`;
  if (form.querySelector(`[data-field="${name}"]`)?.classList.contains('is-invalid')) return;
  const el = form.querySelector(`[data-hint="${name}"]`);
  const t = state.trades.find((x) => String(x.id) === id);
  if (el && t) el.innerHTML = gasHint(t, stage);
}

/** The stages of `trades` whose check found them differing from their chain. */
function differingStages(trades) {
  let n = 0;
  for (const t of trades) {
    for (const stage of Object.keys(TX_FIELDS)) {
      if (checkFindings(t, stage, txCheckOf(t, stage))?.differs) n += 1;
    }
  }
  return n;
}

const differsText = (n) => (n ? `${n} ${n === 1 ? "doesn't" : "don't"} match the chain` : '');

/**
 * The counts a check changes, in place: each wallet's heading and each trade's
 * row in Onchain Data. Not the whole view, which a check per stage would
 * redraw dozens of times in a scan, every logo blinking (`renderTxCard`).
 */
function refreshCheckCounts() {
  for (const el of document.querySelectorAll('#onchain-mount [data-differs-group]')) {
    const id = Number(el.dataset.differsGroup);
    const n = differingStages(state.trades.filter((t) => t.wallet_id === id));
    el.textContent = n ? `, ${differsText(n)}` : '';
  }
  for (const el of document.querySelectorAll('#onchain-mount [data-differs-trade]')) {
    const t = state.trades.find((x) => x.id === Number(el.dataset.differsTrade));
    const n = t ? differingStages([t]) : 0;
    el.hidden = !n;
    el.textContent = n ? differsText(n) : '';
  }
}

/**
 * Use: save the chain's figure as the stage's, as its editor would - against
 * the figure the card showed (`base`), so a change made elsewhere meanwhile is
 * not written over. The hash it came from stays (`keepsChainHash` in
 * server.js); a loan or repayment found by way of this stage's figures goes
 * with the edit, as with any, and is searched again here.
 */
async function useChainFigure(key, field) {
  if (state.txUsing.has(key)) return;
  const [id, stage] = key.split(':');
  const t = state.trades.find((x) => String(x.id) === id);
  const fig = t && txCheckOf(t, stage)?.figures?.find((f) => f.field === field && f.differs && f.chain !== null);
  if (!fig) return;
  state.txUsing.add(key);
  renderTxCard(key);
  const had = { ...(state.stageTxs?.[id] ?? {}) };
  let lost = [];
  try {
    const updated = await api(`/api/trades/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ [field]: String(fig.chain), base: { [field]: t[field] ?? null } }),
    });
    state.trades = state.trades.map((x) => (x.id === t.id && !(x.updated_at > updated.updated_at) ? withoutDerived(updated) : x));
    writeSeq += 1;
    await loadStageTxs();
    lost = Object.keys(had).filter((st) => st !== stage && had[st].source === 'search' && !state.stageTxs?.[id]?.[st]);
    toast(`${labelOf(field, updated)} saved as on chain: ${figureText(fig.chain, fig, updated)}.`);
  } catch (err) {
    if (err.status === 409 && err.current) {
      state.trades = state.trades.map((x) => (x.id === t.id ? withoutDerived(err.current) : x));
      writeSeq += 1;
      toast(`${labelOf(field, err.current)} was changed elsewhere meanwhile, so nothing was saved; the card shows it as it is now.`);
    } else {
      toast(err.status ? err.message : 'Could not reach the server, so nothing was saved.');
    }
  } finally {
    state.txUsing.delete(key);
  }
  // Every figure of the trade moves with it: its row, its group's totals, the header.
  render();
  for (const st of lost) await searchStage(txKey(id, st));
}

/* -------------------------------------------------------- get onchain data */

const TX_CARD = { borrow: 'Borrowed', buy: 'Bought', sell: 'Sold', repay: 'Repaid' };
// The `derive(t).stages` flag that says a stage is recorded.
const STAGE_DONE = { borrow: 'borrowed', buy: 'bought', sell: 'sold', repay: 'repaid' };
const SCAN_TIP = 'Gather transaction hashes for each activity';
// How long to wait before trying a stage again when Etherscan is busy, in
// seconds. Its free tier allows three calls a second and 100,000 a day; the
// server already spaces calls and retries a refusal twice, so reaching the
// page means a longer pause is wanted, and after these the scan stops.
const SCAN_WAITS = [10, 30];

/** The button, the count beside it and the bar along the divider. */
function renderScanHead() {
  const scan = state.simScan;
  const btn = document.querySelector('[data-sim-scan]');
  const count = document.getElementById('sim-scan-count');
  const bar = document.getElementById('sim-progress');
  if (!btn || !count || !bar) return;
  const label = btn.querySelector('.sim-scan__label');
  if (!scan?.running) {
    label.textContent = 'Get onchain data';
    btn.dataset.tip = SCAN_TIP;
    btn.removeAttribute('aria-pressed');
    count.textContent = '';
    bar.hidden = true;
    return;
  }
  label.textContent = scan.stopRequested ? 'Stopping…' : 'Stop';
  btn.dataset.tip = 'Stop after the search in progress';
  btn.setAttribute('aria-pressed', 'true');
  // Whoever is not answering - Etherscan, a chain's node or the ledger - is
  // named in the report; here it is only waited for.
  count.textContent = scan.waiting
    ? `No answer, waiting ${scan.waiting} s… ${scan.done} of ${scan.total}`
    : `${scan.done} of ${scan.total}`;
  const pct = scan.total ? Math.round((scan.done / scan.total) * 100) : 0;
  bar.hidden = false;
  bar.setAttribute('aria-valuenow', String(pct));
  bar.querySelector('.sim-progress__bar').style.width = `${pct}%`;
}

// A wait the Stop button can cut short.
function scanPause(ms, scan) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => (scan.stopRequested || Date.now() - started >= ms ? resolve() : setTimeout(tick, 250));
    tick();
  });
}

/**
 * Get onchain data: every recorded stage of every trade that has no hash yet,
 * searched one at a time - wallet by wallet, as Onchain Data lists them - and
 * kept as found, then a report. Run again, it picks up only what is still
 * empty. Pressed while running, it stops after the search in flight.
 */
/**
 * Whether a stage's hash is being pasted by hand, so Get onchain data leaves
 * it be: its field is on screen, or holds text kept for when its trade is
 * opened again. An empty field folded away with its trade is no paste - it
 * kept that stage out of every scan, with "1 left to the hash being pasted"
 * and no field anywhere - and is dropped, so the search can draw its result.
 */
function pastingInto(key) {
  if (state.txPaste[key] === undefined) return false;
  // On screen, not merely in the page: a folded wallet group keeps its table
  // in the markup, `hidden`, and the empty field inside it held its stage out
  // of every scan as the folded trade's once did.
  const field = document.querySelector(`[data-tx-form="${key}"]`);
  if (state.txPaste[key] || (field && !field.closest('[hidden]'))) return true;
  delete state.txPaste[key];
  return false;
}

async function scanOnchain() {
  if (state.simScan?.running) {
    // The second click of a double click is not Stop.
    if (Date.now() - state.simScan.startedAt < 600) return;
    state.simScan.stopRequested = true;
    renderScanHead();
    return;
  }
  if (state.loaded && state.wallets === null && state.walletsError) {
    toast(`Could not load the wallets, so there is nothing to search with: ${state.walletsError}`);
    return;
  }
  if (!state.loaded || state.wallets === null) {
    toast('The ledger is still loading. Try again in a moment.');
    return;
  }
  // Claimed before the first wait: a double click otherwise started a second
  // scan beside the first during that read, and Stop reached only one of them.
  const scan = {
    running: true,
    startedAt: Date.now(),
    total: 0,
    done: 0,
    found: 0,
    flagged: [],
    notFound: [],
    had: 0,
    pasting: 0,
    skipped: 0,
    closed: 0,
    // Hashes checked against their chain (`scanCheck`): how many, those that
    // differ and what with, and those that could not be read and why.
    checked: 0,
    differs: [],
    unchecked: [],
    uncovered: {},
    // Chains whose key or node is missing or refused (`kind: 'setup'`), or
    // still busy after the waits, by label: skipped for the rest of the scan
    // rather than ending it.
    closedChains: new Map(),
    stopped: null,
  };
  state.simScan = scan;
  renderScanHead();
  // Once, and only if the reread found a hash another tab stored: each search
  // below redraws its own card alone (`renderTxCard`), so a card the scan
  // skips as already found would otherwise keep offering its magnifier.
  const before = JSON.stringify(state.stageTxs);
  await loadStageTxs();
  if (JSON.stringify(state.stageTxs) !== before) renderOnchainData();
  const rank = new Map([...state.wallets].sort(byWalletName).map((w, i) => [w.id, i]));
  // Every trade, open, holding or closed: each stage it has recorded.
  const trades = sortedTrades().sort(
    (a, b) => (rank.get(a.wallet_id) ?? Infinity) - (rank.get(b.wallet_id) ?? Infinity),
  );
  scan.skipped = trades.filter((t) => t.wallet_id == null).length;
  scan.closed = trades.length - scan.skipped;
  // A stage with a hash is checked against its chain, one without searched
  // for (and checked once found), in the order Onchain Data lists them.
  const queue = [];
  for (const t of trades.filter((x) => x.wallet_id != null)) {
    const recorded = derive(t).stages;
    for (const stage of Object.keys(TX_CARD)) {
      if (!recorded[STAGE_DONE[stage]]) continue;
      if (state.stageTxs?.[t.id]?.[stage]) {
        scan.had += 1;
        queue.push({ id: t.id, stage, check: true });
      } else queue.push({ id: t.id, stage });
    }
  }
  scan.total = queue.length;
  if (!queue.length || scan.stopRequested) {
    if (scan.stopRequested && queue.length) scan.stopped = { kind: 'stop' };
    scan.running = false;
    state.simScan = null;
    renderScanHead();
    await scanReport(scan);
    return;
  }
  renderScanHead();

  for (const { id, stage, check } of queue) {
    if (scan.stopRequested) break;
    // Found or pasted meanwhile, by a magnifier or the other tab: checked, as
    // one stored before the scan is.
    if (check || state.stageTxs?.[id]?.[stage]) {
      if (!check) scan.had += 1;
      const out = await scanCheck(scan, id, stage);
      scan.done += 1;
      renderScanHead();
      if (out === 'stop') break;
      continue;
    }
    const key = txKey(id, stage);
    // Its hash is being typed into its paste field: left to the hand pasting
    // it. Searched, the field gave way to "Searching…" under the typing.
    if (pastingInto(key)) {
      scan.pasting += 1;
      scan.done += 1;
      renderScanHead();
      continue;
    }
    const chainOf = () => NETWORK_META[networkOf(walletById(state.trades.find((x) => x.id === id)?.wallet_id))].label;
    const uncover = (reason) => {
      const chain = chainOf();
      scan.uncovered[chain] = scan.uncovered[chain] ?? { n: 0, reasons: new Set() };
      scan.uncovered[chain].n += 1;
      scan.uncovered[chain].reasons.add(reason);
      scan.done += 1;
      renderScanHead();
    };
    // A chain already found to have no key or node: not asked again.
    if (scan.closedChains.has(chainOf())) {
      uncover(scan.closedChains.get(chainOf()));
      continue;
    }
    let r = await searchStage(key);
    let leftTo = null;
    for (const wait of SCAN_WAITS) {
      if (r.kind !== 'busy' || scan.stopRequested) break;
      scan.waiting = wait;
      renderScanHead();
      await scanPause(wait * 1000, scan);
      scan.waiting = null;
      if (scan.stopRequested) break;
      // Asked again as at the top: during the wait the card offers "Paste a
      // hash", and searched again regardless, the field being typed into gave
      // way to "Searching…", and a hash saved by hand was counted as found.
      if (state.stageTxs?.[id]?.[stage]) leftTo = 'had';
      else if (pastingInto(key)) leftTo = 'pasting';
      if (leftTo) break;
      r = await searchStage(key);
    }
    if (leftTo) {
      scan[leftTo] += 1;
      scan.done += 1;
      renderScanHead();
      continue;
    }
    if (r.kind === 'busy' && scan.stopRequested) break;
    // The ledger's own server not answering ends the scan: every stage would
    // wait the same 40 s for it.
    if (r.kind === 'busy' && r.ledger) {
      scan.stopped = { kind: r.kind, reason: r.reason };
      break;
    }
    // Still busy after the waits - a node that is down, Etherscan's daily
    // limit, a Solana node rate-limiting - is that chain's trouble: skipped
    // from here on, as a missing key is, and the other chains carry on. It
    // ended the whole scan, and an Optimism wallet whose node was down, named
    // first, left every Ethereum stage unsearched on every run.
    if (r.kind === 'busy') {
      scan.closedChains.set(chainOf(), r.reason);
      uncover(r.reason);
      continue;
    }
    // No key or node for this stage's chain (Solana with no HELIUS_API_KEY,
    // Ethereum with no ETHERSCAN_API_KEY), or one refused: that chain is
    // skipped from here on and the others carry on. It ended the whole scan,
    // and a Solana wallet named first left every Ethereum stage unsearched
    // though their key worked.
    if (r.kind === 'setup') {
      scan.closedChains.set(chainOf(), r.reason);
      uncover(r.reason);
      continue;
    }
    if (r.found) {
      scan.found += 1;
      if (r.others) scan.flagged.push({ id, stage, others: r.others });
      if ((await scanCheck(scan, id, stage)) === 'stop') {
        scan.done += 1;
        break;
      }
    } else if (r.kind === 'unsupported') {
      // A chain the key's plan does not cover: counted per chain, and the
      // scan carries on with the other wallets.
      uncover(r.reason);
      continue;
    } else {
      scan.notFound.push({ id, stage, reason: r.reason });
    }
    scan.done += 1;
    renderScanHead();
  }
  if (scan.stopRequested && !scan.stopped) scan.stopped = { kind: 'stop' };
  scan.running = false;
  state.simScan = null;
  renderScanHead();
  await scanReport(scan);
}

/**
 * Get onchain data's check of one stored hash, counted as checked (and as
 * differing, with what) or as not checked (with why). A chain that could not
 * be read for want of a key, or still busy after the waits, is left for the
 * rest of the scan, its searches with it, as a search's failure leaves it.
 * 'stop' when the ledger's own server does not answer.
 */
async function scanCheck(scan, id, stage) {
  const key = txKey(id, stage);
  const trade = () => state.trades.find((x) => x.id === id);
  const chain = NETWORK_META[networkOf(walletById(trade()?.wallet_id))].label;
  if (scan.closedChains.has(chain)) {
    scan.unchecked.push({ id, stage, reason: scan.closedChains.get(chain) });
    return null;
  }
  let r = await checkStage(key);
  for (const wait of SCAN_WAITS) {
    if (r?.checked !== false || r.kind !== 'busy' || r.ledger || scan.stopRequested) break;
    scan.waiting = wait;
    renderScanHead();
    await scanPause(wait * 1000, scan);
    scan.waiting = null;
    if (scan.stopRequested) break;
    r = await checkStage(key);
  }
  // Its hash forgotten meanwhile: nothing to check.
  if (!r || !trade()) return null;
  if (!r.checked) {
    if (r.ledger) {
      scan.stopped = { kind: 'busy', reason: r.reason };
      return 'stop';
    }
    if (r.kind === 'setup' || r.kind === 'busy') scan.closedChains.set(chain, r.reason);
    scan.unchecked.push({ id, stage, reason: r.reason });
    return null;
  }
  if (r.verdict === 'unchecked') {
    scan.unchecked.push({ id, stage, reason: sentence(r.issues[0]?.note ?? 'It cannot be checked') });
    return null;
  }
  scan.checked += 1;
  const f = checkFindings(trade(), stage, r);
  if (f?.differs) scan.differs.push({ id, stage, lines: findingLines(trade(), stage, f).map((l) => l.text) });
  return null;
}

/** What a scan did, in the window it ends with. */
async function scanReport(scan) {
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const item = (x, text) => `<li>Trade #${esc(x.id)} &middot; ${TX_CARD[x.stage]}: ${esc(text)}</li>`;
  const left = scan.total - scan.done;
  // Said as it happened: a stage on a chain that cannot be searched was not
  // searched, and "busy" is whatever kept answering no - Etherscan's limit,
  // a node, or the ledger itself - in its own words.
  const searched = scan.found + scan.notFound.length;
  const uncovered = Object.values(scan.uncovered).reduce((n, u) => n + u.n, 0);
  let title;
  let lead;
  if (!scan.total) {
    title = 'Nothing to gather';
    lead = scan.closed
      ? 'Every recorded stage of every trade with a wallet already has its transaction hash.'
      : scan.skipped
        ? 'No trade names a wallet yet: link one on its Borrowed card.'
        : 'There is no trade yet.';
  } else if (scan.stopped?.kind === 'busy') {
    title = 'Stopped: no answer';
    lead = `${esc(scan.stopped.reason)} Waiting 10 s and then 30 s did not clear it, so the scan stopped with ${plural(left, 'stage')} left. Run it again later; it carries on from there.`;
  } else if (scan.stopped?.kind === 'stop') {
    title = 'Stopped';
    lead = `Stopped with ${plural(left, 'stage')} left. Run it again to carry on.`;
  } else if (!searched && uncovered && !scan.checked) {
    title = 'Nothing could be searched';
    lead = `All ${plural(uncovered, 'stage')} still missing a hash are on chains that could not be searched, for the reasons below; paste their hashes, set what is missing, or try again later.`;
  } else {
    title = 'Onchain data gathered';
    const did = [
      searched ? `searched ${plural(searched, 'stage')}` : '',
      scan.checked ? `checked ${plural(scan.checked, 'hash', 'hashes')} against the chain` : '',
    ].filter(Boolean);
    const said = did.length ? did.join(' and ') : 'searched nothing';
    lead = `${said.charAt(0).toUpperCase()}${said.slice(1)}, over ${plural(scan.closed, 'trade')} with a wallet.`;
  }
  // Reasons a hash was not checked, each once with how many it kept back.
  const notChecked = new Map();
  for (const u of scan.unchecked) notChecked.set(u.reason, (notChecked.get(u.reason) ?? 0) + 1);
  const totals = [
    scan.total ? `<li><strong>${scan.found}</strong> found${scan.flagged.length ? `, ${scan.flagged.length} to check` : ''}</li>` : '',
    scan.total ? `<li><strong>${scan.notFound.length}</strong> not found</li>` : '',
    scan.had ? `<li><strong>${scan.had}</strong> already had a hash</li>` : '',
    scan.checked
      ? `<li><strong>${scan.checked}</strong> checked against the chain, ${
          scan.differs.length ? `${scan.differs.length} ${scan.differs.length === 1 ? "doesn't" : "don't"} match` : 'all match'
        }</li>`
      : '',
    scan.unchecked.length ? `<li><strong>${scan.unchecked.length}</strong> not checked</li>` : '',
    scan.pasting ? `<li><strong>${scan.pasting}</strong> left to the hash being pasted</li>` : '',
    scan.skipped ? `<li><strong>${scan.skipped}</strong> ${scan.skipped === 1 ? 'trade' : 'trades'} skipped: no wallet</li>` : '',
    ...Object.entries(scan.uncovered).map(
      ([chain, { n }]) => `<li><strong>${n}</strong> on ${esc(chain)} not searched</li>`,
    ),
  ].join('');
  const lists = [
    scan.differs.length
      ? `<h4 class="scan-report__head">Don't match the chain</h4><ul class="scan-report__list">${scan.differs
          .map((x) => item(x, x.lines.join('; ')))
          .join('')}</ul>`
      : '',
    scan.flagged.length
      ? `<h4 class="scan-report__head">To check</h4><ul class="scan-report__list">${scan.flagged
          .map((x) => item(x, `${x.others + 1} transfers fit equally; check the one linked.`))
          .join('')}</ul>`
      : '',
    Object.keys(scan.uncovered).length
      ? `<h4 class="scan-report__head">Not searched</h4><ul class="scan-report__list">${Object.values(scan.uncovered)
          .flatMap((u) => [...u.reasons])
          .map((reason) => `<li>${esc(reason)}</li>`)
          .join('')}</ul>`
      : '',
    scan.notFound.length
      ? `<h4 class="scan-report__head">Not found</h4><ul class="scan-report__list">${scan.notFound
          .map((x) => item(x, x.reason))
          .join('')}</ul>`
      : '',
    notChecked.size
      ? `<h4 class="scan-report__head">Not checked</h4><ul class="scan-report__list">${[...notChecked]
          .map(([reason, n]) => `<li>${plural(n, 'hash', 'hashes')}: ${esc(reason)}</li>`)
          .join('')}</ul>`
      : '',
  ].join('');
  const body = `<p class="modal__note modal__note--lead">${lead}</p>${totals ? `<ul class="scan-report__totals">${totals}</ul>` : ''}${lists}`;
  await dialogFree();
  await reportDialog({ title, body });
  // Closing hands focus back to what had it before the report: gone by then
  // if the question it waited for removed it (Forget), so to the button that
  // ran the scan rather than the top of the page.
  if (!document.activeElement || document.activeElement === document.body) {
    document.querySelector('[data-sim-scan]')?.focus({ preventScroll: true });
  }
}

/**
 * Forget a stage's hash, so it can be searched for again or pasted. Asked
 * first: a found one costs a search to get back, and a pasted one was looked
 * up by hand.
 */
async function clearTx(key) {
  const [id, stage] = key.split(':');
  const stored = state.stageTxs?.[id]?.[stage];
  if (!stored) return;
  const ok = await confirmDialog({
    title: `Forget the ${TX_NOUN[stage]} transaction?`,
    body:
      `<code class="wallet-address__hex">${esc(stored.hash)}</code> is no longer linked to trade #${esc(id)}. ` +
      (stored.source === 'manual'
        ? 'It was pasted by hand, so paste it again to get it back.'
        : 'The magnifier can find it again.') +
      (searchedDependent(id, stage) ? ` The ${TX_NOUN[searchedDependent(id, stage)]} found by way of it is forgotten too.` : ''),
    confirmLabel: 'Forget',
  });
  if (!ok) {
    document.querySelector(`[data-tx-clear="${key}"]`)?.focus();
    return;
  }
  try {
    // The hash asked about: replaced from another tab meanwhile, the server
    // keeps the new one rather than forget it unseen.
    await api(`/api/trades/${id}/tx/${stage}?hash=${encodeURIComponent(stored.hash)}`, { method: 'DELETE' });
  } catch (err) {
    if (err.status === 409) {
      txWriteSeq += 1;
      if (err.current) state.stageTxs = { ...state.stageTxs, [id]: { ...state.stageTxs?.[id], [stage]: err.current } };
      delete state.txNote[key];
      renderOnchainData();
      document.querySelector(`[data-tx-clear="${key}"]`)?.focus();
      toast(err.message);
      return;
    }
    if (err.status !== 404) {
      toast(err.status ? err.message : 'Could not reach the server, so the hash is still kept.');
      return;
    }
  }
  // Still on this card once the server answered, or nowhere: see `pasteTx`.
  const stayed = stillIn(document.querySelector(`[data-tx-card="${key}"]`));
  txWriteSeq += 1;
  const dep = searchedDependent(id, stage);
  dropStageTx(id, stage);
  // The server forgets a searched loan or repayment found by way of this one
  // too, so the page does, here: a reload to learn it was dropped whenever a
  // scan's find landed first, and the card kept showing it.
  if (dep) dropStageTx(id, dep);
  delete state.txNote[key];
  renderOnchainData();
  if (stayed) document.querySelector(`[data-tx-find="${key}"]`)?.focus();
}

/** Whether focus is still inside `el`, or on nothing, after a wait. */
function stillIn(el) {
  const at = document.activeElement;
  return !at || at === document.body || Boolean(el?.contains(at));
}

/** Forget a stage's hash on the page, as the server has. */
function dropStageTx(id, stage) {
  if (!state.stageTxs?.[id]?.[stage]) return;
  const { [stage]: _gone, ...rest } = state.stageTxs[id];
  state.stageTxs = { ...state.stageTxs, [id]: rest };
}

async function pasteTx(form) {
  const key = form.dataset.txForm;
  const [id, stage] = key.split(':');
  // Read for the trade's chain, as the server reads it: a Solana signature
  // is base58 and kept as pasted.
  const t = state.trades.find((x) => String(x.id) === id);
  const read = parseTxHash(form.elements.hash.value, networkOf(walletById(t?.wallet_id)));
  if (read.error) {
    state.txPasteError[key] = read.error;
    showFormError(form, state.txPasteError[key], 'hash');
    return;
  }
  const { hash } = read;
  const done = beginSubmit(form);
  if (!done) return;
  try {
    const before = state.stageTxs?.[id]?.[stage]?.hash;
    const dep = searchedDependent(id, stage);
    // A purchase or sale pasted onto the hash a search stored as the trade's
    // loan or repayment: the server forgets that one, as the page does.
    const dups =
      stage === 'buy' || stage === 'sell'
        ? Object.entries(state.stageTxs?.[id] ?? {})
            .filter(([s, r]) => (s === 'borrow' || s === 'repay') && r?.source === 'search' && r.hash === hash)
            .map(([s]) => [s, searchedDependent(id, s)])
        : [];
    const row = await api(`/api/trades/${id}/tx/${stage}`, { method: 'PUT', body: JSON.stringify({ hash }) });
    // Read before the redraw replaces the form: was the reader still in it?
    // The save takes a moment; one who moved on meanwhile, into the next
    // card's paste, had focus pulled back to this hash mid-word, as `findTx`
    // once did.
    const stayed = stillIn(document.querySelector(`[data-tx-form="${key}"]`) ?? form);
    txWriteSeq += 1;
    state.stageTxs = { ...(state.stageTxs ?? {}), [id]: { ...(state.stageTxs?.[id] ?? {}), [stage]: row } };
    // A new purchase or sale: the server dropped the searched loan or
    // repayment found by way of the old one, and so does the page.
    if (dep && before !== row.hash) dropStageTx(id, dep);
    for (const [s, d] of dups) {
      dropStageTx(id, s);
      if (d) dropStageTx(id, d);
    }
    delete state.txPaste[key];
    delete state.txPasteError[key];
    delete state.txNote[key];
    renderOnchainData();
    if (stayed) document.querySelector(`[data-tx-clear="${key}"]`)?.closest('.sim-card')?.querySelector('.tx-line__hash')?.focus();
  } catch (err) {
    state.txPasteError[key] = err.status ? err.message : 'Could not reach the server.';
    // Into the form on screen now: a redraw while the paste was on the wire
    // replaced the one it was sent from, and the error went into that.
    const live = document.querySelector(`[data-tx-form="${key}"]`) ?? form;
    showFormError(live, state.txPasteError[key], 'hash');
  } finally {
    done();
  }
}

// The Trades table's columns, as plain headings: these tables do not sort,
// they follow the Trades tab's order.
const SIM_HEAD = `<thead><tr>
  <th>Trade date</th><th class="num col-qty">Amount</th><th class="num">Buy price</th><th class="num">Sell price</th><th>Sell date</th>
  <th class="num">Days</th><th class="num">Net gain</th><th class="num">Annualized</th><th>Status</th>
</tr></thead>`;

/**
 * One wallet's figures, over its trades only: what the header's tiles say of
 * the whole ledger. `summarize` and `openGainsUsd` add in cents as printed, so
 * the groups add up to the header. Never `openGainLines`, which is the ledger's.
 */
function simTotals(trades) {
  const s = summarize(trades);
  const g = s.openCount ? openGainsUsd(trades, priceMap(), state.fxNow) : null;
  const fig = (v) => (isNum(v) ? `<span class="${gainClass(v)}">${signedUsd(v)}</span>` : '<span class="muted">-</span>');
  const realized = isNum(s.netGain)
    ? `${fig(s.netGain)}${s.closedCount > s.valuedCount ? ` ${RATE_MISSING}` : ''}`
    : s.closedCount > s.valuedCount
      ? RATE_MISSING
      : '<span class="muted">-</span>';
  const parts = [
    `<span>Realized net gain ${realized}</span>`,
    `<span>Closed ${s.closedCount}</span>`,
    `<span>Open ${s.openCount}${isNum(s.deployed) ? ` (${usd(s.deployed)})` : ''}${s.deployedMissingFx ? ` ${RATE_MISSING}` : ''}${notSold(s.deployedUnsized)}</span>`,
  ];
  if (g?.rows.length) {
    // Marked as the header marks it: a position with no price, or an old one,
    // says so, and a sum that leaves a position out for want of a rate
    // carries the chip - bare, a partial sum read as the wallet's whole.
    const notes = [...new Set(trades.map((t) => priceNote(t, derive(t))).filter(Boolean))].join(' ');
    // Every position priced - an old price is a price - so what is missing
    // is a rate, as the header asks (`openGainLines`). Asked of the chips
    // instead, an "old price" one hid the "no rate" one, and a sum leaving a
    // euro position out read as the wallet's whole.
    const priced = trades.every((t) => !estimateNeedsPrice(derive(t)) || priceNow(t) !== null);
    const rateGap = g.missing && priced ? ` ${RATE_MISSING}` : '';
    parts.push(`<span>Est. gain ${fig(g.total)}${rateGap}${notes ? ` ${notes}` : ''}</span>`);
  }
  return parts.join('');
}

/**
 * One wallet's group: its heading - a hardware wallet drawn in CSS, the name,
 * the short address, the count - then its figures, then its trades, which
 * fold away under the heading. Closed until opened. A wallet with no trades
 * has nothing to fold, so its heading is no button.
 */
function simGroup({ key, title, sub, network, trades }) {
  const icon = `<span class="wallet-icon${key === 'none' ? ' wallet-icon--none' : ''}" aria-hidden="true"></span>`;
  // One span per column, empty ones too: every group's heading lays its
  // parts in the same columns (`.wallet-groups`), so the chains, addresses
  // and counts stand one under another whatever each name's length.
  const chain = `<span class="wallet-group__chain">${network ? networkFace(network) : ''}</span>`;
  // How many of its stages a check found differing from the chain, kept up
  // to date in place as checks land (`refreshCheckCounts`).
  const differing = differingStages(trades);
  const differs = key === 'none' ? '' : `<span class="wallet-group__differs" data-differs-group="${esc(key.slice(1))}">${differing ? `, ${differsText(differing)}` : ''}</span>`;
  const label = `${icon}<span class="wallet-group__title">${title}</span><span class="wallet-ref__short wallet-group__addr">${sub || ''}</span>${chain}
      <span class="wallet-group__count">${trades.length} trade${trades.length === 1 ? '' : 's'}${differs}</span>`;
  if (!trades.length) {
    return `<section class="wallet-group">
      <h4 class="wallet-group__head">${label}</h4>
      <p class="muted wallet-group__empty">No trades linked yet.</p>
    </section>`;
  }
  const open = state.simGroupsOpen.has(key);
  const id = `sim-group-${key}`;
  return `<section class="wallet-group${open ? ' is-open' : ''}">
    <h4 class="wallet-group__heading"><button class="wallet-group__head wallet-group__toggle" type="button"
      data-sim-group="${key}" aria-expanded="${open}" aria-controls="${id}">${label}
      <svg class="card__chevron wallet-group__chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
    </button></h4>
    <div class="wallet-group__totals">${simTotals(trades)}</div>
    <div class="table-scroll" id="${id}"${open ? '' : ' hidden'}><table class="table wallet-group__table">${SIM_HEAD}
      <tbody>${(() => {
        const room = gainRoom(trades);
        return trades.map((t, i) => tradeRow(t, i + 1, trades.length, { readOnly: true, room })).join('');
      })()}</tbody>
    </table></div>
  </section>`;
}

/**
 * Wallets > Onchain Data: every trade under the wallet it names, read-only, in
 * the Trades table's order. Saved wallets by name, then any id the list does
 * not hold yet, then No wallet, so every trade is in exactly one group and the
 * groups add up to the ledger.
 */
function renderOnchainData() {
  const mount = document.getElementById('onchain-mount');
  if (!mount) return;
  let html;
  if (state.loadFailed) html = LOAD_FAILED;
  // The wallets could not be read: said, as the Addresses card above says it.
  // Drawn as loading, it read "Reading your trades" for good, and Get onchain
  // data answered that the ledger was still loading.
  else if (state.loaded && state.wallets === null && state.walletsError) {
    html = `<div class="empty"><h3>Could not load the wallets</h3><p>${esc(state.walletsError)} Trades are grouped by wallet here, so they show once the wallets can be read.</p></div>`;
  } else if (!state.loaded || state.wallets === null) html = LOADING;
  else if (!state.trades.length) {
    html = '<div class="empty"><h3>No trades yet</h3><p>Trades show here under the wallet they name.</p></div>';
  } else {
    const rows = sortedTrades();
    const saved = [...state.wallets].sort(byWalletName);
    const known = new Set(saved.map((w) => w.id));
    const groups = saved.map((w) => ({
      key: `w${w.id}`,
      title: esc(w.name),
      sub: esc(shortAddress(w.address)),
      network: networkOf(w),
      trades: rows.filter((t) => t.wallet_id === w.id),
    }));
    // Linked from another tab to a wallet this list has not read yet: named by
    // its id, and the list read again once (`walletCell` asks the same way).
    const unknown = [...new Set(rows.map((t) => t.wallet_id).filter((id) => id != null && !known.has(id)))];
    for (const id of unknown) {
      walletCell(id);
      groups.push({ key: `w${id}`, title: `Wallet #${esc(id)}`, sub: '', trades: rows.filter((t) => t.wallet_id === id) });
    }
    const none = rows.filter((t) => t.wallet_id == null);
    if (none.length) groups.push({ key: 'none', title: 'No wallet', sub: '', trades: none });
    html = `<div class="wallet-groups">${groups.map(simGroup).join('')}</div>`;
  }
  setKeepingFocus(mount, html);
}

async function refreshWalletsView() {
  await Promise.all([loadWallets(), loadTrades().catch(() => false), loadStageTxs()]);
  // `render`, not the view alone: the trades just read feed the header's
  // tiles too, and redrawn below them only, the wallets' groups no longer
  // added up to the header above.
  if (state.view === 'wallets') render();
}

async function submitWallet(form) {
  const name = form.elements.wallet_name.value;
  const nameError = walletNameError(name);
  if (nameError) return showFormError(form, nameError, 'wallet_name');
  const address = form.elements.wallet_address.value;
  const parsed = parseAddress(address, addressNetwork(form, address));
  if (parsed.error) return showFormError(form, parsed.error, 'wallet_address');
  const network = form.elements.wallet_network.value;
  if (!NETWORKS.includes(network)) return showFormError(form, 'Pick a chain.', 'wallet_network');

  const done = beginSubmit(form);
  if (!done) return;
  try {
    const row = await api('/api/wallets', {
      method: 'POST',
      body: JSON.stringify({ name, address: parsed.address, network }),
    });
    walletWriteSeq += 1;
    state.wallets = [...(state.wallets ?? []).filter((w) => w.id !== row.id), row].sort(byWalletName);
    form.reset();
    // The chain is a hidden input, which reset() leaves as it was: the next
    // address was judged for the last one picked, against the rule that no
    // chain is guessed.
    form.elements.wallet_network.value = '';
    const picker = form.querySelector('[data-field="wallet_network"] [data-coin-select]');
    if (picker) syncCoinSelect(picker);
    for (const f of ['wallet_name', 'wallet_address', 'wallet_network']) clearFieldError(form, f);
    form.querySelector('[data-form-error]').textContent = '';
    renderWalletsView();
    form.elements.wallet_name.focus();
    toast(`${row.name} saved: ${shortAddress(row.address)} on ${NETWORK_META[networkOf(row)].label}.`);
  } catch (err) {
    const field = { name: 'wallet_name', address: 'wallet_address', network: 'wallet_network' }[err.field] ?? null;
    showFormError(form, err.status ? err.message : 'Could not reach the server, so the address was not saved.', field);
  } finally {
    done();
  }
}

function startWalletRename(id) {
  const w = state.wallets?.find((x) => x.id === id);
  if (!w) return;
  state.walletRename = { id, value: w.name, base: w.name };
  renderWalletsView();
  const input = document.querySelector(`#wallet-rename-${id} input[name="wallet_name"]`);
  if (input) {
    focusInView(input);
    input.select();
  }
}

function endWalletRename() {
  const id = state.walletRename?.id;
  state.walletRename = null;
  renderWalletsView();
  if (id != null) document.querySelector(`[data-wallet-rename="${id}"]`)?.focus();
}

/**
 * Save a new name. Sends the name the wallet had when Rename was pressed, and
 * a 409 - renamed meanwhile in another tab - shows the name it has now and
 * keeps what was typed, so a second Save replaces it knowingly.
 */
async function submitWalletRename(form) {
  const id = Number(form.dataset.wallet);
  const typed = form.elements.wallet_name.value;
  const error = walletNameError(typed);
  if (error) return showFormError(form, error, 'wallet_name');
  const current = state.wallets?.find((w) => w.id === id);
  if (current && walletName(typed) === current.name) return endWalletRename();

  const done = beginSubmit(form);
  if (!done) return;
  const base = state.walletRename?.id === id ? state.walletRename.base : current?.name;
  try {
    const row = await api(`/api/wallets/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: typed, base: { name: base } }),
    });
    walletWriteSeq += 1;
    state.wallets = (state.wallets ?? []).map((w) => (w.id === id ? row : w)).sort(byWalletName);
    state.walletRename = null;
    renderWalletsView();
    document.querySelector(`[data-wallet-rename="${id}"]`)?.focus();
    toast(`Renamed to ${row.name}.`);
  } catch (err) {
    if (err.status === 409 && err.current) {
      walletWriteSeq += 1;
      state.wallets = (state.wallets ?? []).map((w) => (w.id === id ? err.current : w)).sort(byWalletName);
      state.walletRename = { id, value: typed, base: err.current.name };
      renderWalletsView();
      const again = document.getElementById(`wallet-rename-${id}`);
      if (again) showFormError(again, err.message, 'wallet_name');
      return;
    }
    if (err.status === 404) {
      walletWriteSeq += 1;
      state.wallets = (state.wallets ?? []).filter((w) => w.id !== id);
      state.walletRename = null;
      renderWalletsView();
      toast('That address was deleted elsewhere.');
      return;
    }
    showFormError(
      form,
      err.status ? err.message : 'Could not reach the server, so the name was not changed.',
      err.field === 'name' ? 'wallet_name' : null,
    );
  } finally {
    done();
  }
}

/** The trades on hand linked to this wallet, newest id first. */
const linkedTrades = (walletId) => state.trades.filter((t) => t.wallet_id === walletId).sort((a, b) => b.id - a.id);

async function removeWallet(id) {
  const w = state.wallets?.find((x) => x.id === id);
  if (!w) return;
  // In use: said at once, rather than after a confirmation the server would
  // refuse anyway. The server refuses it all the same (its 409 below), for a
  // link this page has not read yet. What the page holds can be older than
  // that, so a refusal is asked of the trades as they are now.
  let used = state.loaded ? linkedTrades(id) : [];
  if (used.length && (await loadTrades().catch(() => false))) {
    used = linkedTrades(id);
    renderWalletsView();
  }
  if (used.length) {
    const shown = used.slice(0, 5).map((t) => `#${t.id}`).join(', ');
    const more = used.length > 5 ? ` and ${used.length - 5} more` : '';
    toast(
      `${w.name} is linked to ${used.length} trade${used.length === 1 ? '' : 's'} (${shown}${more}). ` +
        'Pick another wallet, or none, on their Borrowed card first.',
    );
    return;
  }
  const ok = await confirmDialog({
    title: `Delete ${w.name}?`,
    body: `<code class="wallet-address__hex">${esc(w.address)}</code> goes from your addresses. You can add it again later.`,
  });
  if (!ok) return;

  try {
    await api(`/api/wallets/${id}`, { method: 'DELETE' });
  } catch (err) {
    // A 404 is what was wanted: it is already gone.
    if (err.status !== 404) {
      toast(err.status ? err.message : 'Could not reach the server, so the address is still saved.');
      // Linked from elsewhere since the trades were read: count it now.
      if (err.status === 409) loadTrades().then((ok) => ok && renderWalletsView(), () => {});
      return;
    }
  }

  // Focus to the Delete that takes this one's place, or the heading when the
  // list is empty: the redraw takes the button pressed away.
  const at = [...document.querySelectorAll('[data-wallet-delete]')].findIndex(
    (b) => Number(b.dataset.walletDelete) === id,
  );
  state.wallets = (state.wallets ?? []).filter((x) => x.id !== id);
  if (state.walletRename?.id === id) state.walletRename = null;
  walletWriteSeq += 1;
  renderWalletsView();
  const left = document.querySelectorAll('[data-wallet-delete]');
  (left.length ? left[Math.min(Math.max(at, 0), left.length - 1)] : document.getElementById('addresses-toggle'))?.focus();
  toast(`${w.name} deleted.`);
}

async function copyAddress(id) {
  const w = state.wallets?.find((x) => x.id === id);
  if (!w) return;
  try {
    await navigator.clipboard.writeText(w.address);
    toast(`Copied ${shortAddress(w.address)}.`);
    // The icon turns to a tick for a moment, where the click was; drawn from
    // state, so a redraw meanwhile (a price landing) keeps it.
    state.walletCopied = id;
    renderWalletsView();
    setTimeout(() => {
      if (state.walletCopied !== id) return;
      state.walletCopied = null;
      renderWalletsView();
    }, 1500);
  } catch (err) {
    toast('Could not copy it: select the address and copy it by hand.');
  }
}

/**
 * What the Trades and Stats views say when the ledger never loaded.
 *
 * Kept up for as long as the page is, rather than drawn once by `boot`: the
 * next click on a tab rendered the empty ledger - "No trades yet", a hero of
 * zeros - over it, and the ETH poll redrew those zeros every five minutes.
 * Counts nobody measured. And not "could not reach": a server that answered
 * 500 was reached.
 */
const LOADING = `<div class="empty">
  <h3>Loading the ledger</h3>
  <p>Reading your trades.</p>
</div>`;

const LOAD_FAILED = `<div class="empty">
  <h3>Could not load the ledger</h3>
  <p>The server did not answer, or could not read the ledger. Check that it is running, then reload this page.</p>
</div>`;

function render() {
  // The New trade card sits above every view's mount and outlives a change of
  // view, so its wallet picker follows the list from here.
  syncNewTradeWallet();
  renderTradesYears();
  // On Trades only, under its year bar, by the user's choice. On Stats it put
  // the Trades year's figures above Stats' own folder and year; on Alerts and
  // Wallets it was not needed, and needed a line to say which year it showed.
  // And only once the ledger is read: until then its tiles are emptied, and
  // the band stood blank above "Reading your trades" - and above "Could not
  // load" for good - with the folder jumping in under it on load.
  document.querySelector('.hero').hidden = state.view !== 'trades' || !state.loaded || state.loadFailed;
  // Settings needs no ledger, and draws itself once per visit (account.js).
  if (state.view === 'account') {
    renderAccountView();
    return;
  }
  if (state.loadFailed) {
    document.getElementById('hero-stats').innerHTML = '';
    if (state.view === 'alerts') renderAlerts();
    else if (state.view === 'wallets') renderWalletsView();
    else document.getElementById(state.view === 'stats' ? 'stats-mount' : 'table-mount').innerHTML = LOAD_FAILED;
    return;
  }
  if (!state.loaded) {
    document.getElementById('hero-stats').innerHTML = '';
    if (state.view === 'alerts') renderAlerts();
    else if (state.view === 'wallets') renderWalletsView();
    else document.getElementById(state.view === 'stats' ? 'stats-mount' : 'table-mount').innerHTML = LOADING;
    return;
  }
  state.draft = captureDraft() ?? keptDraft();
  renderHeroStats();
  if (state.view === 'stats') renderStatsView();
  else if (state.view === 'alerts') renderAlerts();
  else if (state.view === 'wallets') renderWalletsView();
  else renderTable();
}

/* ------------------------------------------------------------- form submit */

/**
 * A field's wrapper: inside the form, or tied to it from outside with
 * `data-field-of`, as the new trade's platform is from the card's heading.
 */
const fieldWrap = (form, name) =>
  form.querySelector(`[data-field="${name}"]`) ??
  (form.id ? document.querySelector(`[data-field-of="${form.id}"][data-field="${name}"]`) : null);

// The control a field's error belongs to: a picker's input is hidden, so its
// button stands in.
const fieldControl = (wrap) => wrap?.querySelector('input:not([type="hidden"]), select, .coin-select__trigger');

function clearFieldError(form, fieldName) {
  const wrap = fieldWrap(form, fieldName);
  if (wrap && wrap.classList.contains('is-invalid')) {
    wrap.classList.remove('is-invalid');
    delete wrap.dataset.refused;
    fieldControl(wrap)?.removeAttribute('aria-invalid');
    const hint = wrap.querySelector('[data-hint]');
    if (hint) hint.textContent = '';
  }
}

/**
 * Judge the flagged field again once another field of its form is edited. Two
 * figures are often at fault together - "That is 32,500 USDT per ETH. Check
 * the amount and the ETH." - and only an edit to the flagged one cleared it:
 * the amount put right left the quantity red, still naming the old price.
 */
function rejudgeFlag(form, trade, edited) {
  const flagged = flaggedField(form);
  if (!flagged || flagged.name === edited || flagged.refused) return;
  const error = validateField(flagged.name, form.elements[flagged.name]?.value ?? '', formContext(form, trade ?? {}, flagged.name));
  if (!error) {
    clearFieldError(form, flagged.name);
    // A field in the card's heading says it on the form's own line.
    form.querySelector('[data-form-error]').textContent = '';
  } else if (error !== flagged.message) {
    showFormError(form, error, flagged.name, { focus: false });
  }
}

// `refused` marks the server's own refusal, which the form cannot judge again
// (`rejudgeFlag`): it stands until its field is edited.
function showFormError(form, message, fieldName, { focus = true, refused = false } = {}) {
  const outside = form.id ? [...document.querySelectorAll(`[data-field-of="${form.id}"]`)] : [];
  [...form.querySelectorAll('.field.is-invalid'), ...outside].forEach((f) => {
    f.classList.remove('is-invalid');
    delete f.dataset.refused;
    fieldControl(f)?.removeAttribute('aria-invalid');
    const hint = f.querySelector('[data-hint]');
    if (hint) hint.textContent = '';
  });
  const target = fieldName && fieldWrap(form, fieldName);
  if (target) {
    target.classList.add('is-invalid');
    if (refused) target.dataset.refused = '1';
    fieldControl(target)?.setAttribute('aria-invalid', 'true');
    // A field in the card's heading has no hint line of its own, so its
    // message goes where the form's own errors do.
    const hint = target.querySelector('[data-hint]');
    if (hint) hint.textContent = message;
    form.querySelector('[data-form-error]').textContent = hint ? '' : message;
    // Not when the error came from leaving the field: refocusing what the user
    // just tabbed out of traps them there until the value is acceptable. A
    // picker's input is hidden, so its button takes the focus.
    if (focus) focusInView(fieldControl(target));
  } else {
    form.querySelector('[data-form-error]').textContent = message;
  }
  // The hints beside it are worked out again now the value is flagged, which
  // `refreshHints` reads to leave it out. They were drawn from it on the last
  // keystroke, before blur or Save judged it, and stayed: a repayment of 1,
  // refused, sat over "interest -9,999.00 USDC".
  rehint(form);
}

/** `refreshHints` for whichever form this is: a stage's, or New trade's. */
function rehint(form) {
  const stageForm = form.closest('[data-stage-form]');
  if (stageForm) {
    const trade = state.trades.find((t) => t.id === Number(stageForm.dataset.trade));
    refreshHints(stageForm, trade, stageForm.dataset.stageForm);
  } else if (form.id === 'borrow-form') {
    refreshHints(form, {}, 'borrow');
  }
}

/**
 * The field a form has flagged, and what it says, or null: one at a time, as
 * `showFormError` keeps it. Read before a redraw so the flag can be put back.
 */
function flaggedField(form) {
  const outside = form.id ? [...document.querySelectorAll(`[data-field-of="${form.id}"]`)] : [];
  const wrap = [...form.querySelectorAll('.field.is-invalid[data-field]'), ...outside].find((w) =>
    w.classList.contains('is-invalid'),
  );
  if (!wrap) return null;
  const message =
    wrap.querySelector('[data-hint]')?.textContent || form.querySelector('[data-form-error]')?.textContent || '';
  return { name: wrap.dataset.field, message, refused: wrap.dataset.refused === '1' };
}

/**
 * Check every field before anything is sent. Without this the only validation
 * was the server's, so a blank form made a round trip just to be told the
 * first thing it disliked.
 */
/** `contextFrom` (lib/input.js) over what is typed in this form. */
const formContext = (form, trade, except) => contextFrom(trade, payloadOf(form), except);

function validateForm(form, trade = {}) {
  const data = payloadOf(form);
  // The field already flagged first: an asset switched under its quantity flags
  // the quantity, and judged in the form's order the error moved to the amount.
  const flagged = flaggedField(form)?.name;
  const fields = Object.entries(data).sort(([a], [b]) => (b === flagged) - (a === flagged));
  for (const [name, raw] of fields) {
    if (name === 'borrow_currency' || name === 'notes') continue;
    const error = validateField(name, raw, formContext(form, trade, name));
    if (error) {
      showFormError(form, error, name);
      return false;
    }
  }
  form.querySelector('[data-form-error]').textContent = '';
  return true;
}

function payloadOf(form) {
  const out = {};
  for (const [k, v] of new FormData(form).entries()) out[k] = v;
  return out;
}

/**
 * Neither form disabled its button while a request was in flight, so a double
 * click on Create trade posted the same borrow twice and the duplicate then
 * double counted in every total. Returns null when that form is already
 * submitting.
 *
 * One lock per form, not one for the page. A single flag silently ignored
 * Save on any form while another was saving - the alert window's while a
 * euro stage waited on its rate. Keyed by what the form saves rather than by
 * the element, which a re-render replaces mid-request.
 */
const submitting = new Set();

const submitKey = (form) =>
  form.id ||
  (form.dataset.stageForm ? `stage:${form.dataset.trade}:${form.dataset.stageForm}` : '') ||
  (form.dataset.alertForm ? `alert:${form.dataset.alertForm}` : '') ||
  'form';

function beginSubmit(form) {
  const key = submitKey(form);
  if (submitting.has(key)) return null;
  submitting.add(key);
  const btn = form.querySelector('button[type="submit"]');
  if (btn) btn.disabled = true;
  return () => {
    submitting.delete(key);
    if (btn) btn.disabled = false;
  };
}

/**
 * What the fields being saved held when their form was opened, sent beside
 * them so the server can refuse a save over a change made elsewhere meanwhile
 * (`changedSince` in server.js). Last write won: a Sold card left open on the
 * Mac saved over the same sale corrected on the phone, with nothing said. Null
 * when the form's opening was not recorded, and then the save is not checked.
 */
function baseOf(id, stage, values) {
  const base = state.editing?.id === id && state.editing?.stage === stage ? state.editing.base : null;
  if (!base) return null;
  return Object.fromEntries(Object.keys(values).map((k) => [k, base[k] ?? null]));
}

async function submitStage(form) {
  const id = Number(form.dataset.trade);
  const stage = form.dataset.stageForm;
  const trade = state.trades.find((t) => t.id === id) || {};
  if (!validateForm(form, trade)) return;
  const done = beginSubmit(form);
  if (!done) return;
  try {
    const values = payloadOf(form);
    const base = baseOf(id, stage, values);
    const updated = await api(`/api/trades/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(base ? { ...values, base } : values),
    });
    const assetChanged = assetOf(updated) !== assetOf(trade);
    // Two stages of one trade can now be saved at once. The server writes them
    // in turn, and a reply overtaken on the way back by the later one must not
    // put the row back as it was before that write.
    state.trades = state.trades.map((t) =>
      t.id === id && !(t.updated_at > updated.updated_at) ? withoutDerived(updated) : t,
    );
    writeSeq += 1;
    // Only the editor this save came from. A slow save - a euro rate being
    // looked up - closed whatever was open when it landed, and took a sale
    // typed into another card in the meantime with it.
    const mine = state.editing?.id === id && state.editing?.stage === stage;
    if (mine) {
      state.editing = null;
      state.draft = null;
    }
    // The save can move the row: adding a sale gives a trade a net gain it did
    // not have, and under any sort but the default that can be a different
    // page. The row stays open, so follow it - otherwise the toast says saved
    // while the row and its open detail vanish off the screen. `submitBorrow`
    // has done this since paging arrived; editing never did.
    showTrade(id);
    state.page = pageOfTrade(id);
    closeAlertsOnSale(id, { assetChanged });
    // Another trade's editor, open while this save was on its way, keeps its
    // figures across the redraw (`render` keeps the draft) and keeps focus
    // too: the field being typed into was drawn anew and the caret fell to
    // the page, the next keystroke lost.
    const back = mine ? () => {} : keepingFocus(document.getElementById('table-mount'));
    render();
    back();
    if (mine) {
      state.draft = null;
      focusStageButton(id, stage);
    }
    // A purchase is what makes an open position, and this save is the only
    // way one is recorded, with no reload behind it to ask for today's rate.
    // Without this a new euro position sat at its stored rates until the
    // next ETH poll, five minutes on, then jumped.
    loadFxNow().catch(() => {});
    // The asset a purchase or sale was of is in the card's heading now, not
    // its name, so the toast says it: "Bought cbBTC saved."
    const name = stageName(updated, stage);
    toast(`${stage === 'buy' || stage === 'sell' ? `${name} ${tickerOf(updated)}` : name} saved.`);
  } catch (err) {
    // Changed elsewhere since the form was opened: the card behind it is
    // redrawn as the trade now is, the figures typed here stay in the form
    // (`render` keeps the draft), and the form now stands on that change, so
    // saving again replaces it knowingly rather than unseen.
    if (err.status === 409 && err.current) {
      const now = withoutDerived(err.current);
      state.trades = state.trades.map((t) => (t.id === id ? now : t));
      writeSeq += 1;
      const open = state.editing?.id === id && state.editing?.stage === stage;
      if (open) state.editing.base = { ...now };
      // The change elsewhere may have moved it out of the filter, and the
      // form with the figures typed into it would go with the row. And to the
      // row's page, as a save that lands does: widened to All, or re-sorted by
      // the change, it sat on another page, the toast said "your figures are
      // still here", and the next page turn closed the form and lost them.
      showTrade(id);
      if (open) state.page = pageOfTrade(id);
      render();
    }
    // On the form as it is now. A re-render while the save was away replaces
    // the one captured at the click, and the error went into that detached
    // copy: nothing on screen said the save had failed.
    const live = document.querySelector(`[data-stage-form="${stage}"][data-trade="${id}"]`);
    if (live) showFormError(live, err.message, err.field, { refused: true });
    else toast(err.message || 'Could not save that stage.');
  } finally {
    done();
  }
}

/**
 * Put focus back on the stage's Edit button once its form has gone, rather
 * than leave it on the page body, the way the sort and pager controls do since
 * 1.3.5. Only when focus has fallen to the body: a user who has moved on to
 * another control keeps it.
 */
function focusStageButton(id, stage) {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  focusInView(document.querySelector(`[data-edit-stage="${stage}"][data-trade="${id}"]`));
}

async function submitBorrow(form) {
  if (!validateForm(form)) return;
  const done = beginSubmit(form);
  if (!done) return;
  let created;
  try {
    created = await api('/api/trades', {
      method: 'POST',
      body: JSON.stringify(payloadOf(form)),
    });
  } catch (err) {
    showFormError(form, err.message, err.field, { refused: true });
    done();
    return;
  }
  // Saved, whatever happens to the reload. The POST and the reload used to
  // share one try, so a reload that failed showed its error on a form still
  // filled in, Create trade pressed again, and the trade was written twice.
  // A reload overtaken by another write answers false the same way; either
  // way the new row goes in from the POST's own answer until the next load.
  let reloaded = false;
  try {
    reloaded = await loadTrades();
  } catch (err) {
    /* said in the toast below */
  }
  if (!state.trades.some((t) => t.id === created.id)) {
    state.trades = [...state.trades, withoutDerived(created)];
  }
  state.creating = false;
  state.openIds.add(created.id);
  // Go to wherever the new trade landed, so the row that just opened is on
  // screen whatever the table is sorted by.
  showTrade(created.id);
  state.page = pageOfTrade(created.id);
  // Another trade's open editor stays open, as a stage save leaves it: this
  // used to close it, and the sale typed into it went too. When its row is not
  // on the page turned to, what was typed is kept (`keptDraft`) and back when
  // its page is: it used to be let go here, the figures with it.
  document.getElementById('new-trade-card').hidden = true;
  syncNewTradeButton();
  // A field of another trade's editor being typed into while this was saved
  // keeps focus, as a stage save leaves it (`submitStage`): it fell to the
  // page, and `focusStageButton` below took that for nowhere and moved it to
  // the new trade.
  const back = keepingFocus(document.getElementById('table-mount'));
  render();
  back();
  // Focus to the next thing to do, rather than the body: the card it was in
  // has gone, and the next Tab went to the top of the table. A browser may
  // still report the hidden Create trade button as focused, which
  // `focusStageButton` would take for a choice the user made, so let it go.
  const newCard = document.getElementById('new-trade-card');
  if (newCard.contains(document.activeElement)) document.activeElement.blur();
  // A short's next step is its sale: its Rebought card has no Add until then,
  // so the focus found nothing and fell to the page, under a toast that
  // pointed at a purchase.
  const short = isShort(created);
  focusStageButton(created.id, short ? 'sell' : 'buy');
  done();
  toast(
    reloaded
      ? `Trade created. Add the ${short ? 'sale' : 'purchase'} next.`
      : 'Trade created. The ledger could not be reloaded; it will catch up on the next change.',
  );
}

// The New trade button says whether its card is open, for a screen reader.
function syncNewTradeButton() {
  document.getElementById('new-trade')?.setAttribute('aria-expanded', String(state.creating));
}

/* ----------------------------------------------------------- alert window */

/*
 * The window that sets a goal price.
 *
 * It lives in the page shell rather than inside the card that opens it. The
 * trades table is rebuilt from scratch on every render, and a render can be
 * triggered by a save in another tab landing while this is open; anything
 * inside that table would vanish mid-sentence. The toast has sat outside it
 * for the same reason since the beginning.
 */
const alertDialog = () => document.getElementById('alert-dialog');

// A round goal in each market's own range, for the empty field.
const GOAL_PLACEHOLDER = { ETH: '3000', BTC: '100000', WBTC: '100000', SOL: '200', PSOL: '220' };

/**
 * The ways a goal can be typed (`GOAL_KINDS`): the market's price, or the
 * trade's gain as a percentage or in dollars, which the server turns into the
 * price that reaches it. What was typed for each, while the window is open, so
 * a switch there and back gives it back; and the kind last saved, which a new
 * goal opens on.
 */
let alertGoal = { kind: 'price', values: {} };

function savedAlertKind() {
  try {
    const kind = stored('alert-kind');
    return GOAL_KINDS.includes(kind) ? kind : 'price';
  } catch (err) {
    return 'price';
  }
}

/** The field a goal of `kind` is typed in, named as the form rules know it. */
const goalFieldName = (kind) => (kind === 'price' ? 'goal_price' : kind);

function goalField(t, kind, value) {
  const market = marketOf(t);
  if (kind === 'gain_pct') {
    return field({
      name: 'gain_pct',
      label: 'Gain goal',
      tip: `The trade's net gain, after interest and fees, as a percentage of ${isShort(t) ? 'what its sale brought in' : 'what was spent'}: the Gain (%) the message reads. A loss works too, as a stop.`,
      type: 'number',
      value,
      suffix: '%',
      placeholder: '10',
      signed: true,
    });
  }
  if (kind === 'gain_usd') {
    return field({
      name: 'gain_usd',
      label: 'Gain goal',
      tip: "The trade's net gain in dollars, after interest and fees: the Gain ($) the message reads. A loss works too, as a stop.",
      type: 'number',
      value,
      prefix: '$',
      placeholder: '500',
      signed: true,
    });
  }
  return field({
    name: 'goal_price',
    label: `${market} goal price`,
    tip: `${market} price in USD that triggers the alert.`,
    type: 'number',
    value,
    prefix: '$',
    // A round figure in the market's own range: $100,000 suggested for SOL.
    placeholder: GOAL_PLACEHOLDER[market] ?? '3000',
  });
}

function goalKinds(t, kind) {
  const names = { price: `${marketOf(t)} price`, gain_pct: 'Gain %', gain_usd: 'Gain $' };
  return `<div class="alert-kinds" role="group" aria-label="Set the goal as">${GOAL_KINDS.map(
    (k) =>
      `<button class="fchip fchip--goal" type="button" data-alert-kind="${k}" aria-pressed="${k === kind}">${esc(names[k])}</button>`,
  ).join('')}</div>`;
}

function alertDialogBody(t, d, a) {
  const c = t.borrow_currency;
  const cfg = state.alertConfig;
  const kind = alertGoal.kind;
  // The goal is a price of the trade's market - BTC's for cbBTC - and the
  // purchase price beside it is per unit of what was bought.
  const market = marketOf(t);
  const ticker = tickerOf(t);
  // "Now" only for a price the save will use (`stale` is the server's
  // `freshPrice` test). An older one is shown with its age, and the direction
  // is said to come from the purchase price, as the save then takes it: shown
  // as "now" while the save ignored it, a goal below it was saved to wait for
  // a rise from the purchase price and fired at once.
  const q = state.alertPrices?.[market];
  const now = isNum(q?.price) && !q.stale ? q.price : null;
  const old = isNum(q?.price) && q.stale ? q : null;

  // The figures the goal is being judged against: the Bought card's, in
  // its order. Named for the purchase, because out of that card "Trade date"
  // and "Trade amount" read as the table's Trade date column - the borrow's -
  // and the two differ whenever the ETH was bought another day or for another
  // amount than was borrowed.
  // A short's position opened on its sale, and its goal is judged against the
  // sale's price (`referenceFor` in alerts.js): shown its empty purchase, the
  // window read "Bought on", a blank "Spent" and a "no rate" chip.
  const short = isShort(t);
  const basis = short ? d.sellPriceUsd : d.buyPriceUsd;
  const basisName = short ? 'sale price' : 'purchase price';
  const rows = [
    short ? ['Sold on', fmtDate(t.sell_date)] : ['Bought on', fmtDate(t.buy_date)],
    short ? ['Received', money(t.sell_amount, c)] : ['Spent', money(t.buy_amount, c)],
    [`${ticker} ${basisName}`, isNum(basis) ? usd(basis) : RATE_MISSING],
    [
      `${market} now`,
      isNum(now)
        ? usd(now)
        : old
          ? `${usd(old.price)}<small class="fx-note">fetched ${esc(fetchedAgo(old.fetchedAt))}</small>`
          : '<span class="muted">not known yet</span>',
    ],
  ]
    .map(([k, v]) => `<div class="stage__row"><dt>${k}</dt><dd>${v}</dd></div>`)
    .join('');

  // Which way the alert reads is settled against the market's current price,
  // and with neither that nor a purchase price to compare against it can only
  // read upward. Rare, and worth saying rather than leaving to be discovered.
  const noBasis =
    !isNum(now) && !isNum(basis)
      ? `<p class="modal__note">The ${market} price could not be fetched, so this will alert when ${market}
         <strong>rises</strong> to the goal.</p>`
      : !isNum(now)
        ? // Whether the price is old or there is none at all: with none, a goal
          // of 155 on SOL bought at 150 was saved to wait for a rise with no
          // word of it, and fired the moment SOL came back at 160.
          `<p class="modal__note">${old ? `That ${market} price is not recent` : `There is no recent ${market} price`},
           so whether this waits for a rise or a fall is set against the ${basisName}, ${usd(basis)}.</p>`
        : '';

  // A goal already reached whose message has not gone (a send refused, or
  // waiting on Telegram): the window said it would go "when ${market} reaches
  // this price", and Save gave the owed message up (closed as failed) and
  // armed a new goal, often the other way, with nothing said.
  const owed =
    a?.firedAt
      ? `<p class="modal__note"><span class="chip chip--warn">not sent</span>
          This goal was reached${isNum(a.firedPrice) ? ` at ${usd(a.firedPrice)}` : ''} on ${fmtDate(localDay(a.firedAt))}
          and its message has not gone yet${a.lastError ? `: ${esc(a.lastError)}` : ''}. It goes once Telegram takes it;
          saving a goal now gives that message up.</p>`
      : '';

  const note = cfg?.configured
    ? `<p class="modal__note">We will send this to
        <strong>${esc(cfg.chatName)}</strong> on Telegram once, when ${market} reaches the goal's price.
        It will read:</p>`
    : cfg?.bot && !cfg.linked
      ? // The bot works; this account has no chat for it yet, which the
        // reader fixes in Settings, not the server's owner in config.env.
        `<p class="modal__note"><span class="chip chip--warn">not linked</span>
        No Telegram chat is linked to your account. Save the goal as usual: it will be sent once you
        <a href="/app#account" target="_blank" rel="noopener">link a chat in Settings</a> (opens in a new tab,
        so what is typed here stays).</p>`
      : `<p class="modal__note"><span class="chip chip--warn">not connected</span>
        ${esc(cfg?.reason || 'Nothing is configured to send an alert.')}
        The goal is still saved, and will be sent once ${esc(cfg?.file || 'config.env')} is filled in.</p>`;

  const remove = a
    ? `<button class="btn btn--sm btn--danger modal__remove" type="button"
         data-alert-delete="${a.id}">Remove alert</button>`
    : '';

  return `<div class="modal__head">
      <h3 class="modal__title" id="alert-dialog-title">Price alert</h3>
    </div>
    <div class="modal__body">
      <dl class="stage__rows modal__rows">${rows}</dl>
      <form data-alert-form="${t.id}" data-market="${esc(market)}" novalidate>
        ${goalKinds(t, kind)}
        <div data-alert-goal>${goalField(t, kind, alertGoal.values[kind] ?? '')}</div>
        ${owed}
        ${noBasis}
        <p class="modal__trigger" data-alert-trigger hidden></p>
        ${note}
        <p class="modal__preview" data-alert-preview hidden></p>
        <div class="form__actions">
          ${remove}
          <span class="form__error" data-form-error role="alert"></span>
          <button class="btn btn--ghost btn--sm" type="button" data-close-alert>Cancel</button>
          <button class="btn btn--primary btn--sm" type="submit">Save alert</button>
        </div>
      </form>
    </div>`;
}

/**
 * Both figures this window turns on - what ETH costs and whether the alert has
 * already fired - were fetched once when the page loaded and never again. A
 * tab left open for an afternoon offered a goal to set against a morning
 * price, and went on calling a fired alert armed until it was reloaded. So the
 * window asks first, and asks for a price fetched now rather than a cached
 * one.
 *
 * Refused answers are ignored on purpose: a window opened against slightly old
 * figures is better than a bell that does nothing because the server is down.
 * Asked for before the markup is built rather than after, because rewriting it
 * underneath someone would take away whatever they had begun to type.
 */
/** The trade whose bell opened the window, so focus can go back to it. */
let alertDialogTrade = null;

/** Whether a trade can take a goal: the server's own test, HOLDING. */
const takesAlert = (t) => derive(t).status === 'HOLDING';

/**
 * Said in place of the window when the trade no longer holds its asset - sold
 * elsewhere, or its purchase undone - found as the window opens or as its
 * Save is refused. The trade kept on screen, as a save keeps its row, and
 * focus on that row, since the redraw took its bell away.
 */
function alertNotHeld(t) {
  showTrade(t.id);
  state.page = pageOfTrade(t.id);
  render();
  focusInView(document.querySelector(`#table-mount .row[data-trade="${t.id}"]`));
  // In the trade's side's words, as the server's refusal (`notHeldText`): a
  // short never holds its asset, and its position closes on the buy-back.
  toast(
    isShort(t)
      ? 'This short is no longer open: a price alert only applies between its sale and its buy-back.'
      : `This trade no longer holds its ${tickerOf(t)}: a price alert only applies while it is held.`,
  );
}

async function openAlertDialog(id) {
  // The trades too: the window is drawn in the trade's market, and a trade
  // switched to the other asset elsewhere was drawn from this tab's old copy -
  // every save refused as "the trade changed", and reopening drew it the same.
  await Promise.all([loadAlerts({ refresh: true }).catch(() => {}), loadTrades().catch(() => {})]);
  const t = state.trades.find((x) => x.id === id);
  if (!t) return;
  // Sold elsewhere (or its purchase undone) since the bell was drawn: the
  // window took a goal, and its preview and Save then refused it.
  if (!takesAlert(t)) return alertNotHeld(t);
  alertDialogTrade = id;

  // The card behind the window may have been saying the wrong thing too. And
  // kept on screen, as a save keeps its row: the reload can move the trade
  // out of the History filter or to another page, and closing the window then
  // had no bell or row to give focus back to.
  showTrade(id);
  state.page = pageOfTrade(id);
  render();

  const dlg = alertDialog();
  // A goal already set opens as the price it is watched at, the one thing
  // stored; a new one on the kind last saved.
  const a = alertFor(id);
  alertGoal = a ? { kind: 'price', values: { price: String(a.goalPrice) } } : { kind: savedAlertKind(), values: {} };
  // Deliberately not touching `state.editing`. Escape closes a dialog by
  // itself, and the page's own Escape handler collapses an open stage form, so
  // claiming to be editing would make one key do two things.
  dlg.innerHTML = alertDialogBody(t, derive(t), a);
  dlg.showModal();
  const input = dlg.querySelector('[data-alert-goal] input');
  input?.focus();
  input?.select();
  refreshAlertPreview(id);
}

/**
 * Another kind of goal picked: the field is swapped for that kind's, with what
 * was typed in it before, and the preview worked out again. Only the field: the
 * rest of the window, and anything said in it, stays.
 */
function pickAlertKind(kind) {
  const dlg = alertDialog();
  const form = dlg?.querySelector('[data-alert-form]');
  if (!form || !GOAL_KINDS.includes(kind) || kind === alertGoal.kind) return;
  const t = state.trades.find((x) => x.id === Number(form.dataset.alertForm));
  if (!t) return;
  const input = form.querySelector('[data-alert-goal] input');
  if (input) alertGoal.values[alertGoal.kind] = input.value;
  alertGoal.kind = kind;
  form.querySelectorAll('[data-alert-kind]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.alertKind === kind)));
  form.querySelector('[data-alert-goal]').innerHTML = goalField(t, kind, alertGoal.values[kind] ?? '');
  // A refusal of the other kind's figure says nothing about this one.
  const error = form.querySelector('[data-form-error]');
  if (error) error.textContent = '';
  const next = form.querySelector('[data-alert-goal] input');
  next?.focus();
  next?.select();
  refreshAlertPreview(t.id);
}

function closeAlertDialog() {
  const dlg = alertDialog();
  // Focus back on the bell, by hand. The window remembers what opened it, but
  // it is opened after a render that replaced that bell, and the callers below
  // render again after closing - so it handed focus to the top of the page.
  // After this task, once those renders have drawn the bell that will stay.
  if (dlg?.open && alertDialogTrade !== null) {
    const id = alertDialogTrade;
    setTimeout(() => {
      const active = document.activeElement;
      if (active && active !== document.body) return;
      // The row when the bell has gone: the reload found the trade sold.
      (
        document.querySelector(`[data-alert-trade="${id}"]`) ??
        document.querySelector(`#table-mount .row[data-trade="${id}"]`)
      )?.focus();
    }, 0);
  }
  alertDialogTrade = null;
  if (dlg?.open) dlg.close();
  // Emptied here rather than left to the `close` event, for the reason given
  // in `settleConfirm`: that event cannot be relied on, and leaning on it left
  // the goal somebody had typed sitting in the document after the window shut.
  if (dlg) dlg.innerHTML = '';
}

/**
 * The message as it will arrive, built by the server so that what is shown
 * here and what is sent cannot drift apart. Debounced, because it is rebuilt
 * as the price is typed.
 */
let previewTimer;
let previewSeq = 0;

function refreshAlertPreview(id, { delay = 0 } = {}) {
  clearTimeout(previewTimer);
  // Clearing the timer only stops a request that has not left yet. One already
  // on the wire arrives regardless, and `dlg.open` is true again by then if
  // the window has been closed and reopened on another trade, so the check
  // that used to guard this let one trade's figures be shown under another
  // trade's heading. Only the newest request may write.
  const seq = ++previewSeq;

  previewTimer = setTimeout(async () => {
    const dlg = alertDialog();
    const slot = dlg?.querySelector('[data-alert-preview]');
    const trigger = dlg?.querySelector('[data-alert-trigger]');
    const input = dlg?.querySelector('[data-alert-goal] input');
    if (!slot || !trigger || !input) return;
    const kind = alertGoal.kind;
    const value = input.value;
    const hide = () => {
      slot.hidden = true;
      trigger.hidden = true;
    };
    if (value.trim() === '') return hide();
    try {
      // With the market the window was drawn in, so a trade switched to the
      // other asset since is not previewed in words this window does not show.
      const market = dlg.querySelector('[data-alert-form]')?.dataset.market ?? '';
      const asked = kind === 'price' ? `goal=${encodeURIComponent(value)}` : `kind=${kind}&value=${encodeURIComponent(value)}`;
      const reply = await api(`/api/trades/${id}/alert/preview?${asked}&market=${encodeURIComponent(market)}`);
      if (seq !== previewSeq || !dlg.open) return;
      // Re-read the slots: the window may have been rebuilt while this was away.
      const live = dlg.querySelector('[data-alert-preview]');
      const head = dlg.querySelector('[data-alert-trigger]');
      if (!live || !head) return;
      head.innerHTML = triggerLine(market, kind, reply);
      head.classList.toggle('modal__trigger--warn', !isNum(reply.goal));
      head.hidden = head.innerHTML === '';
      live.innerHTML = reply.text ? previewHtml(reply.text) : '';
      live.hidden = !reply.text;
    } catch (err) {
      if (seq === previewSeq) hide();
    }
  }, delay);
}

/**
 * The message as it will arrive, its closing lines - what the position is
 * worth, owes and gains - set apart from the trade's details in the text's
 * own colour, and each Gain figure coloured by its sign as printed: green up,
 * red down (a stop), none at nought, as every figure on the page is. The text
 * is the server's, word for word; only how it is drawn changes here.
 */
function previewHtml(text) {
  const parts = text.split('\n\n');
  // Only the figures: a message without them (no price or rate to value the
  // position at) ends on the trade's details, which stay as they are.
  const tail = parts.length > 1 && /^(Worth|Owed|Buy back|Gain)/.test(parts.at(-1)) ? parts.pop() : null;
  const line = (l) => {
    const m = /^(Gain \([%$]\): )(\S+)/.exec(l);
    if (!m) return esc(l);
    const cls = m[2].startsWith('+') ? 'pos' : m[2].startsWith('-') ? 'neg' : 'flat';
    return `${esc(m[1])}<strong class="${cls}">${esc(m[2])}</strong>${esc(l.slice(m[0].length))}`;
  };
  const head = esc(parts.join('\n\n'));
  return tail === null
    ? head
    : `${head}<span class="modal__preview-sum">${tail.split('\n').map(line).join('\n')}</span>`;
}

/**
 * The line over the message: the price the goal is watched at and how far
 * that is from the market now, or why no price will do. For a gain, that it
 * is worked out on today's interest, which goes on running while it waits.
 */
function triggerLine(market, kind, reply) {
  if (!isNum(reply.goal)) return reply.reason ? esc(reply.reason) : '';
  const q = state.alertPrices?.[market];
  const now = isNum(q?.price) && !q.stale ? q.price : null;
  const way = reply.direction === 'below' ? 'a fall' : 'a rise';
  const move = isNum(now) && now > 0 ? (reply.goal - now) / now : null;
  const away =
    move === null
      ? ''
      : asDecimal(Math.abs(move) * 100).toFixed(1) === '0.0'
        ? ': about the price now'
        : `: ${(Math.abs(move) * 100).toFixed(1)}% ${move > 0 ? 'above' : 'below'} the price now`;
  const gain = kind === 'price' ? '' : `<small class="modal__trigger-note">Worked out on today's interest: each day the goal waits, the interest grows and the gain at that price is a little less.</small>`;
  return `Triggers when ${esc(market)} reaches <strong>${usd(reply.goal)}</strong>${away}, waiting for ${way}.${gain}`;
}

async function submitAlert(form) {
  const id = Number(form.dataset.alertForm);
  // Against the trade, so a cbBTC trade's error names a "BTC goal price".
  // With the market's price now, so a goal a thousand times off it is caught
  // here (`goalNearPrice`) as the server would catch it.
  const trade = state.trades.find((t) => t.id === id) || {};
  if (!validateForm(form, { ...trade, market_price: state.prices[marketOf(trade)]?.price ?? null })) return;
  const done = beginSubmit(form);
  if (!done) return;
  try {
    const kind = alertGoal.kind;
    const typed = form.querySelector(`input[name="${goalFieldName(kind)}"]`)?.value ?? '';
    const alert = await api(`/api/trades/${id}/alert`, {
      method: 'PUT',
      // The market the window was drawn in, for the server to hold the goal to
      // (see the route): typed as an ETH price, it is not to be saved as BTC's.
      // A gain goes as typed; the server turns it into the price that reaches it.
      body: JSON.stringify(
        kind === 'price'
          ? { goal_price: typed, market: form.dataset.market }
          : { kind, value: typed, market: form.dataset.market },
      ),
    });
    try {
      store('alert-kind', kind);
    } catch (err) {
      /* storage blocked: the next window opens on a price */
    }
    state.alerts = { ...state.alerts, [id]: alert };
    // The save replaces whatever armed alert was on this trade and adds this
    // one, which is exactly what this does. Same reasoning as the map above:
    // the write answers with what it stored, so there is no second reply that
    // can arrive late and undo it.
    if (state.alertLog) {
      // As the server does it: a goal not yet reached goes, one reached and
      // still unsent stays in the log as failed - it used to vanish here too.
      state.alertLog = [
        alert,
        ...state.alertLog
          .filter((a) => !(a.tradeId === id && a.status === 'armed' && !a.firedAt))
          .map((a) =>
            a.tradeId === id && a.status === 'armed'
              ? { ...a, status: 'failed', lastError: `${a.lastError ? `${a.lastError.replace(/\.?$/, '.')} ` : ''}Replaced by a new goal before it was sent.` }
              : a,
          ),
      ];
    }
    alertWriteSeq += 1;
    // Closed before the toast, which would otherwise be painted over: a
    // dialog renders in the browser's top layer, above everything. Only while
    // it still holds this form: a save that landed late, after Escape and
    // another trade's bell, closed that window and the goal being typed in it.
    if (alertDialog()?.contains(form)) closeAlertDialog();
    render();
    // Which way it waits, as saved: set against a price or the purchase the
    // window may not have shown as such, "Alert set for $3,400.00" hid that a
    // goal meant as a fall had been saved to wait for a rise.
    const way = alert.direction === 'below' ? 'fall' : 'rise';
    const mk = alert.market ?? marketOf(state.trades.find((x) => x.id === id) ?? {});
    const target = kind === 'price' ? null : parseAmount(typed);
    const gain = target === null ? '' : ` (a ${gainTargetText(kind, target)} gain)`;
    toast(`Alert set: waits for ${mk} to ${way} to ${usd(alert.goalPrice)}${gain}.`);
  } catch (err) {
    // Sold elsewhere while the window was open: the refusal said so in the
    // form, which stayed up for a goal no save could set. Asked of the ledger,
    // not read off the message, and only while this window is still the one
    // open - the reload takes a moment.
    if (err.status === 400) {
      await loadTrades().catch(() => false);
      const now = state.trades.find((t) => t.id === id);
      if (now && !takesAlert(now) && alertDialog()?.contains(form)) {
        closeAlertDialog();
        alertNotHeld(now);
        return;
      }
    }
    showFormError(form, err.message, err.field);
  } finally {
    done();
  }
}

/**
 * Delete one alert, by its own id. Called from the table and from the button
 * inside the alert window, which is why it closes that window too - a no-op
 * when it was not open.
 */
async function removeAlert(id) {
  const ok = await confirmDialog({
    title: 'Delete this alert?',
    body: 'It goes from the Alerts list as well. If it is still armed, nothing will be sent for it.',
  });
  if (!ok) return;

  try {
    await api(`/api/alerts/${id}`, { method: 'DELETE' });
  } catch (err) {
    // A 404 is the state we were after: it is already gone. Anything else -
    // a server that is not answering above all - is a delete that did not
    // happen, and saying it was removed would leave an armed alert behind.
    if (err.status !== 404) {
      // No status at all means `fetch` itself threw and the request never got
      // a reply, so the raw "Failed to fetch" would be both unhelpful and
      // ambiguous about whether the alert is still there. It is.
      const message = err.status ? err.message : 'Could not reach the server, so the alert is still set.';
      // In the window when the delete came from it: a toast is drawn under a
      // modal dialog, hidden behind it on a phone and silent to a screen
      // reader, so a failed Remove alert said nothing at all.
      const form = alertDialog()?.open ? alertDialog().querySelector('[data-alert-form]') : null;
      if (form) showFormError(form, message, null);
      else toast(message);
      return;
    }
  }

  // Both collections, since the same alert can appear in each: the map the bell
  // reads, keyed by trade, and the log the Alerts table renders.
  state.alerts = Object.fromEntries(Object.entries(state.alerts).filter(([, a]) => a.id !== id));
  if (state.alertLog) state.alertLog = state.alertLog.filter((a) => a.id !== id);
  alertWriteSeq += 1;

  // Where the row's Delete sat, so focus can go to the one that takes its
  // place - or to the heading when none is left. Rendering replaced the
  // button and dropped focus to the top of the page. Only from the table: the
  // alert window hands focus back on its own as it closes.
  const fromTable = [...document.querySelectorAll('[data-alert-delete]')];
  const at = fromTable.findIndex((b) => Number(b.dataset.alertDelete) === id);
  const pageBefore = state.alertsPage;

  closeAlertDialog();
  render();
  if (at >= 0) focusAlertRow(at, state.alertsPage !== pageBefore);
  toast('Alert removed.');
}

/**
 * Focus the Delete button at `at` on the page now drawn, the last one when the
 * page changed or is shorter, or the Alerts heading when the list is empty.
 */
function focusAlertRow(at, pageChanged = false) {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  const buttons = document.querySelectorAll('[data-alert-delete]');
  const i = pageChanged ? buttons.length - 1 : Math.min(at, buttons.length - 1);
  (buttons.length ? buttons[i] : document.getElementById('alerts-title'))?.focus();
}

/**
 * Every alert, armed ones included. The sentence names how many are still
 * being watched, because those are the ones whose deletion has a consequence
 * beyond the list.
 */
async function deleteAllAlerts() {
  // The list as the dialog counts it, taken once, before asking: up to its
  // newest alert and no further. Read after the answer, a list reloaded
  // behind the dialog (a visit back to the tab) took in a goal set
  // elsewhere meanwhile, and "Delete all 5 alerts?" deleted 6.
  const shown = state.alertLog ?? [];
  const total = shown.length;
  if (total === 0) return;
  const armed = shown.filter((a) => a.status === 'armed').length;
  const through = Math.max(...shown.map((a) => a.id));

  const ok = await confirmDialog({
    title: `Delete all ${total} alert${total === 1 ? '' : 's'}?`,
    body:
      armed > 0
        ? `This clears the whole list, including <strong>${armed}</strong> still armed and waiting.
           Those stop being watched and nothing will be sent for them. It cannot be undone.`
        : 'This clears the whole list. It cannot be undone.',
    confirmLabel: 'Delete all',
  });
  if (!ok) return;

  // A goal set since the list was read is not one the user agreed to delete.
  try {
    const { deleted } = await api(`/api/alerts?through=${through}`, { method: 'DELETE' });
    state.alertLog = state.alertLog.filter((a) => a.id > through);
    state.alerts = Object.fromEntries(
      state.alertLog.filter((a) => a.status === 'armed').map((a) => [a.tradeId, a]),
    );
    state.alertsPage = 1;
    alertWriteSeq += 1;
    render();
    toast(`${deleted} alert${deleted === 1 ? '' : 's'} deleted.`);
    // Then read the list again, which shows anything set since it was read.
    await loadAlertLog();
    render();
    // The button pressed is hidden now; focus the first row left, or the
    // heading, rather than leave it on nothing.
    focusAlertRow(0);
  } catch (err) {
    toast(err.status ? err.message : 'Could not reach the server, so nothing was deleted.');
  }
}

/* ----------------------------------------------------------- confirmation */

/*
 * A second dialog rather than a mode of the alert window.
 *
 * A delete can be confirmed from inside that window, and a dialog cannot be
 * opened on top of itself; rewriting its markup would destroy the form and the
 * goal already typed into it. Two dialogs stack in the top layer, which is the
 * right picture anyway.
 */
let confirmResolve = null;

const confirmEl = () => document.getElementById('confirm-dialog');

/**
 * Ask, and answer true or false. Everything that is not yes - Cancel, Escape,
 * the backdrop, a second question arriving on top of this one - is no.
 *
 * `body` is HTML the caller builds, so anything dynamic in it is escaped there.
 */
function confirmDialog({ title, body, confirmLabel = 'Delete', danger = true }) {
  const dlg = confirmEl();
  settleConfirm(false); // never leave an earlier promise pending
  dlg.innerHTML = `<div class="modal__head">
      <h3 class="modal__title" id="confirm-dialog-title">${esc(title)}</h3>
    </div>
    <div class="modal__body">
      <p class="modal__note modal__note--lead">${body}</p>
      <div class="form__actions">
        <span class="form__error"></span>
        <button class="btn btn--ghost btn--sm" type="button" data-confirm="no">Cancel</button>
        <button class="btn btn--sm ${danger ? 'btn--danger' : 'btn--primary'}" type="button"
          data-confirm="yes">${esc(confirmLabel)}</button>
      </div>
    </div>`;
  dlg.showModal();
  // Cancel takes the focus, so Enter on a window that appeared under someone's
  // hands does not delete anything.
  dlg.querySelector('[data-confirm="no"]')?.focus();
  return new Promise((resolve) => {
    confirmResolve = resolve;
  });
}

/**
 * Say something that needs reading, with only a Close button: the same
 * window as `confirmDialog`, settled the same way. `body` is HTML the caller
 * builds and escapes.
 */
function reportDialog({ title, body }) {
  const dlg = confirmEl();
  settleConfirm(false);
  dlg.innerHTML = `<div class="modal__head">
      <h3 class="modal__title" id="confirm-dialog-title">${esc(title)}</h3>
    </div>
    <div class="modal__body scan-report">
      <div class="scan-report__scroll">${body}</div>
      <div class="form__actions">
        <span class="form__error"></span>
        <button class="btn btn--primary btn--sm" type="button" data-confirm="no">Close</button>
      </div>
    </div>`;
  dlg.showModal();
  dlg.querySelector('[data-confirm="no"]')?.focus();
  return new Promise((resolve) => {
    confirmResolve = resolve;
  });
}

// Called once the window is free again: a scan's report waits here rather
// than taking the window from a question still open (`dialogFree`).
let confirmWaiters = [];

/**
 * Resolves when no question is open in the shared window. A report shown
 * over one settled it as no: a scan finishing while Forget or Delete was
 * being asked cancelled that, and the window it was answered in vanished.
 * Asked again in a loop, since the question's own caller may ask another.
 */
async function dialogFree() {
  while (confirmResolve) await new Promise((resolve) => confirmWaiters.push(resolve));
}

function settleConfirm(answer) {
  const resolve = confirmResolve;
  // Cleared before close(), in case the `close` listener runs and lands back
  // in here; with the slot already empty that second pass does nothing.
  confirmResolve = null;
  const dlg = confirmEl();
  if (dlg?.open) dlg.close();
  // Emptied here rather than left to the `close` event. That event is queued
  // rather than fired, and an engine may not dispatch it at all for a close()
  // from script - so a window that leans on it for cleanup simply keeps its
  // markup, and with it whatever was typed into the last one.
  if (dlg) dlg.innerHTML = '';
  resolve?.(answer);
  // After the answer, so the question's caller goes first and may ask again.
  if (resolve) for (const wake of confirmWaiters.splice(0)) wake();
}

/* ------------------------------------------------------------------ toast */

let toastTimer;
function toast(message) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-visible'), 2600);
}

/* ------------------------------------------------------------------ views */

// `account` is Settings, opened from the account menu rather than the nav.
const VIEWS = ['trades', 'stats', 'alerts', 'wallets', 'account'];

/**
 * `#summary` is what the Stats view was called before it had year tabs, and
 * `#settings` the Wallets tab for its first day. A bookmark to either should
 * land on the same page it always did, not on Trades.
 */
const VIEW_ALIASES = { summary: 'stats', settings: 'wallets' };

/**
 * Own keys only. `in` and a bare lookup both walk the prototype, so `#toString`
 * and `#constructor` counted as old names and were rewritten to `#trades`.
 */
const aliasOf = (raw) => (Object.hasOwn(VIEW_ALIASES, raw) ? VIEW_ALIASES[raw] : null);

function viewFromHash() {
  const raw = (location.hash || '').replace(/^#/, '');
  const name = aliasOf(raw) ?? raw;
  return VIEWS.includes(name) ? name : 'trades';
}

/**
 * Swap the visible view and move the nav underline with it. The hero band of
 * tiles belongs to both views, so only the panels below it change.
 */
function setView(view, { updateHash = true } = {}) {
  if (state.view === 'account' && view !== 'account') leaveAccountView();
  state.view = VIEWS.includes(view) ? view : 'trades';

  for (const name of VIEWS) {
    document.getElementById(`view-${name}`).hidden = name !== state.view;
  }
  // The underline says which view is showing; aria-current says it to a screen
  // reader, which the class alone never did - the pager has always marked its
  // current page this way.
  for (const link of document.querySelectorAll('.nav__link')) {
    const current = link.dataset.view === state.view;
    link.classList.toggle('is-active', current);
    if (current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  // Wallets and Settings are reached from the account menu, not the nav.
  markAccountView(state.view);

  // A move to another view is an entry of its own, so Back returns to the view
  // before it and Forward comes back: written over with `replaceState`, Back
  // left the app altogether. Traversing those entries changes only the hash, so
  // the `hashchange` listener below draws them, as it draws a typed hash.
  // An old name is rewritten in place even when the hash is otherwise left
  // alone, so the address bar agrees with the nav link that is now underlined.
  const aliased = aliasOf((location.hash || '').replace(/^#/, '')) !== null;
  if (updateHash && viewFromHash() !== state.view) {
    history.pushState(null, '', `#${state.view}`);
  } else if (aliased) {
    history.replaceState(null, '', `#${state.view}`);
  }

  render();

  // A view chosen from the nav or the account menu opens at its top. The page
  // is one document, so its scroll was the last view's: from halfway down
  // Settings, Wallets opened halfway down too, past its first cards. The view
  // already showing, chosen again, goes to its top too: its redraw shortened
  // the page for a moment and left the reader at some point between. Only a
  // choice (`updateHash`): Back and Forward come through `hashchange` with
  // `updateHash: false`, and there the browser puts each entry's own scroll
  // back, as a reader going back expects.
  if (updateHash) window.scrollTo({ top: 0, left: 0, behavior: 'instant' });

  // Asked for on every visit, not only the first. An alert can fire while this
  // tab sits open, and a table that goes on calling it ARMED until a reload is
  // worse than one request against a local file.
  // The trades too when the log names one this tab has not loaded - added in
  // another tab - or its row drew a bare "Trade #23" with no coin or date.
  if (state.view === 'alerts') refreshAlertsView();
  // The addresses likewise: one added or renamed in another tab shows here.
  if (state.view === 'wallets') refreshWalletsView();
}

/**
 * Read the Alerts list again and redraw it: on every visit, and on coming back
 * to a tab left on it. One path for both, which the return lacked twice over:
 * a goal set from another tab on a trade this one had not loaded drew as a
 * bare "Trade #13", no coin or date, and the redraw replaced the button that
 * had focus, so it fell to the page. `keepFocus` puts it back on the same
 * Delete, or the same pager button, when it was in the table.
 */
async function refreshAlertsView({ keepFocus = false } = {}) {
  await loadAlertLog();
  const known = new Set(state.trades.map((t) => t.id));
  if (state.alertLog?.some((a) => !known.has(a.tradeId))) await loadTrades().catch(() => {});
  redrawAlerts({ keepFocus });
}

/** `render`, putting focus back on the same row's control in the Alerts view. */
function redrawAlerts({ keepFocus = true } = {}) {
  const mount = document.getElementById('alerts-mount');
  // As every other redraw keeps it (`keepingFocus`): by key, then by kind and
  // place in its row. Found again by its Delete button or aria-label alone,
  // the "not sent" chip - focusable so its reason can be read by keyboard -
  // had neither, and a refresh on coming back to the tab dropped it to the page.
  const back = keepFocus && mount ? keepingFocus(mount) : () => {};
  render();
  back();
}

/* ------------------------------------------------------------------ theme */

const SUN = `<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2M12 19.5v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M2.5 12h2M19.5 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4"/>`;
const MOON = `<path d="M20 14.5A8.2 8.2 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>`;

/**
 * Set once the toggle is used in this tab: with storage blocked the choice is
 * not saved, and following the system would undo a click made a moment ago.
 */
let themePicked = false;

/**
 * `persist` is off at boot, where this runs only to draw the toggle's glyph:
 * the head script has already set the theme, and nobody has chosen anything.
 *
 * Writing the key there recorded a choice that was never made. The landing
 * page reads the same key and follows the system only while it is empty, so
 * one visit to the ledger left that page stuck in light on a dark machine,
 * with a toggle the visitor had never touched.
 */
function applyTheme(theme, { persist = true } = {}) {
  document.documentElement.dataset.theme = theme;
  document.getElementById('theme-icon').innerHTML = theme === 'dark' ? SUN : MOON;
  if (!persist) return;
  themePicked = true;
  try {
    store('theme', theme);
  } catch (e) {
    /* private browsing, the toggle simply will not persist */
  }
}

/**
 * Follow the system while nobody has chosen. The head script reads it once and
 * writes it into `data-theme`, which the stylesheet then obeys over its own
 * media query, so a Mac going dark at sunset left an open ledger light until
 * the next reload. A saved choice, here or on the landing page, still wins.
 */
function followSystemTheme() {
  let query;
  try {
    query = window.matchMedia('(prefers-color-scheme: dark)');
  } catch (e) {
    return;
  }
  query.addEventListener?.('change', (e) => {
    if (themePicked) return;
    // A choice saved meanwhile - in another tab, or on the landing page - is
    // the one to show. Returning when one was found left this tab on the theme
    // it was drawn with, which could match neither the choice nor the system.
    let saved = null;
    try {
      saved = stored('theme');
    } catch (err) {
      /* unreadable storage holds no choice */
    }
    applyTheme(saved === 'dark' || saved === 'light' ? saved : e.matches ? 'dark' : 'light', { persist: false });
  });
}

/* ------------------------------------------------------------------ events */

function wire() {
  for (const link of document.querySelectorAll('.nav__link')) {
    link.addEventListener('click', (e) => {
      // A Cmd, Ctrl, Shift or middle click asks the browser for a new tab or
      // window, and the link is a real #hash for it. Taken here as well, it
      // opened nothing and switched this tab's view instead.
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      setView(link.dataset.view);
    });
  }
  window.addEventListener('hashchange', () => {
    // Back or Forward hides the view focus may be in - a field half typed -
    // and focus fell to the page, so the next Tab started from the top. It
    // goes to the nav link of the view now showing, as a click would leave it.
    const next = viewFromHash();
    const leaving = next !== state.view ? document.getElementById(`view-${state.view}`) : null;
    const hadFocus = Boolean(leaving?.contains(document.activeElement));
    setView(next, { updateHash: false });
    // Wallets and Settings have no nav link: their place is the account button.
    if (hadFocus) (document.querySelector('.nav__link[aria-current="page"]') ?? document.getElementById('account-button'))?.focus();
  });

  // The ticker stops asking while the tab is hidden, and on the way back asks
  // again only if the figure it is holding is actually due.
  //
  // It used to ask unconditionally, which meant a request per switch: ten
  // alt-tabs in ten seconds were ten round trips, none of which could return
  // anything new, because the server serves the same cached figure for five
  // minutes. On the deployed app each of those goes through nginx and basic
  // auth to be told what the page already knew.
  // The ticker's titles say the price's age as of the moment they are read.
  document.getElementById('price-ticker')?.addEventListener('mouseover', refreshTickerTitles);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') return stopPricePoller();
    // Asks at once when the figure is due, and otherwise when it falls due.
    startPricePoller();
    // The Alerts table is read when the view is opened, and a tab left on it
    // never read it again: an alert that fired meanwhile still said ARMED,
    // and its bell stayed lit. Coming back to it is a visit too.
    if (state.view === 'alerts') refreshAlertsView({ keepFocus: true });
    if (state.view === 'wallets') refreshWalletsView();
  });

  document.getElementById('theme-toggle').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });

  const card = document.getElementById('new-trade-card');
  const borrowForm = document.getElementById('borrow-form');

  document.getElementById('delete-all-alerts').addEventListener('click', deleteAllAlerts);
  fillWalletForm();
  syncAddressesFold();

  document.getElementById('new-trade').addEventListener('click', () => {
    state.creating = !state.creating;
    card.hidden = !state.creating;
    syncNewTradeButton();
    if (state.creating) {
      document.getElementById('new-trade-platform').innerHTML = platformHeadPicker();
      syncNewTradeWallet({ fresh: true });
      document.getElementById('new-trade-side').innerHTML = sideHeadPicker();
      // The form element outlives its fields: a coin or asset kept by the last
      // trade's switch of side (`SIDE_KEPT`) is no pick made for this one.
      for (const key of SIDE_KEPT) delete borrowForm.dataset[key];
      borrowForm.innerHTML = borrowFields() + actions('Create trade', 'data-close-new');
      refreshHints(borrowForm, {}, 'borrow');
      borrowForm.querySelector('input')?.focus();
    }
  });

  borrowForm.addEventListener('submit', (e) => {
    e.preventDefault();
    submitBorrow(borrowForm);
  });

  // The currency picker. Clicks: the button toggles its list, an option picks,
  // anywhere else closes. A re-render can take an open list away with it, so
  // a picker no longer in the page is simply forgotten.
  document.addEventListener('click', (e) => {
    if (coinOpen && !coinOpen.isConnected) coinOpen = null;
    const box = e.target.closest('[data-coin-select]');
    if (coinOpen && coinOpen !== box) closeCoinSelect(coinOpen);
    if (!box) return;
    const option = e.target.closest('.coin-select__option');
    if (option) pickCoin(box, option.dataset.value);
    else if (e.target.closest('.coin-select__trigger')) {
      if (coinOpen === box) closeCoinSelect(box);
      else openCoinSelect(box);
    }
  });
  // Pressing an option must not take focus off the button first.
  document.addEventListener('mousedown', (e) => {
    if (e.target.closest('.coin-select__list')) e.preventDefault();
  });
  // Captured, so an Escape that closes the list never reaches the page's own.
  document.addEventListener(
    'keydown',
    (e) => {
      const trigger = e.target.closest?.('.coin-select__trigger');
      if (trigger) coinKeydown(e, trigger.closest('[data-coin-select]'));
    },
    true,
  );
  // A list fixed to the viewport would be left behind by a scroll.
  const dropCoinList = (e) => {
    if (!coinOpen) return;
    if (e?.target?.closest?.('.coin-select__list')) return;
    if (coinOpen.isConnected) closeCoinSelect(coinOpen);
    else coinOpen = null;
  };
  document.addEventListener('scroll', dropCoinList, true);
  // The year control's fades follow its own scroll, and the window's width.
  document.addEventListener(
    'scroll',
    (e) => {
      if (e.target?.classList?.contains('years--folders')) syncYearsOverflow();
    },
    true,
  );
  window.addEventListener('resize', () => syncYearsOverflow({ reveal: 'force' }));
  // A year reached by Tab, kept clear of the fades as a picked one is: the
  // browser scrolls a focused button only as far as the edge, or not at all.
  document.addEventListener('focusin', (e) => {
    const tab = e.target.closest?.('.years__tab');
    const row = tab?.closest('.years--folders.is-overflowing');
    if (row) keepYearClear(row, tab);
  });
  // A plain mouse wheel scrolls the tab row sideways while it overflows: with
  // no scrollbar, a mouse without a sideways wheel had no way to the years
  // past the edge.
  document.addEventListener(
    'wheel',
    (e) => {
      const row = e.target.closest?.('.years--folders.is-overflowing');
      if (!row || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      // At the end it is scrolling towards, the wheel is the page's again: kept
      // here, it stopped the page scrolling while the pointer was over the tabs.
      const end = row.scrollWidth - row.clientWidth;
      if ((e.deltaY > 0 && row.scrollLeft >= end - 1) || (e.deltaY < 0 && row.scrollLeft <= 0)) return;
      e.preventDefault();
      row.scrollLeft += e.deltaY;
    },
    { passive: false },
  );
  window.addEventListener('resize', dropCoinList);

  // Privacy mode set in another tab of this browser: a tab left open kept
  // showing every figure after the one in front hid them.
  window.addEventListener('storage', (e) => {
    if (e.key !== 'ethroundtrip-privacy' && e.key !== null) return;
    const hidden = loadPrivacy();
    if (hidden === state.privacy) return;
    state.privacy = hidden;
    renderHeroStats();
    refreshStatsOverview();
  });

  document.body.addEventListener('click', (e) => {
    if (e.target.closest('[data-privacy]')) {
      state.privacy = !state.privacy;
      savePrivacy();
      // Only the tiles: the hero's, and Stats' overview when that is showing.
      renderHeroStats();
      refreshStatsOverview();
      return;
    }

    if (e.target.closest('[data-close-new]')) {
      state.creating = false;
      card.hidden = true;
      syncNewTradeButton();
      // Back to the button that opened it, not left on a hidden Cancel.
      document.getElementById('new-trade').focus();
      return;
    }

    const edit = e.target.closest('[data-edit-stage]');
    if (edit) {
      // The trade as the form opens on it, for the save to say what it saw
      // (`baseOf`): a field changed elsewhere in the meantime is refused
      // rather than written over.
      const opened = state.trades.find((t) => t.id === Number(edit.dataset.trade));
      state.editing = { id: Number(edit.dataset.trade), stage: edit.dataset.editStage, base: opened ? { ...opened } : null };
      state.openIds.add(Number(edit.dataset.trade));
      render();
      return;
    }

    const bell = e.target.closest('[data-alert-trade]');
    if (bell) {
      openAlertDialog(Number(bell.dataset.alertTrade));
      return;
    }

    if (e.target.closest('[data-sim-scan]')) {
      scanOnchain();
      return;
    }

    const tx = e.target.closest('[data-tx-find], [data-tx-clear], [data-tx-paste], [data-tx-paste-cancel], [data-tx-check], [data-tx-use]');
    if (tx) {
      const { txFind, txClear, txPaste, txPasteCancel, txCheck, txUse } = tx.dataset;
      if (txFind) findTx(txFind);
      else if (txCheck) {
        if (!state.txChecking.has(txCheck)) checkStage(txCheck);
      } else if (txUse) useChainFigure(txUse, tx.dataset.useField);
      else if (txClear) clearTx(txClear);
      else if (txPaste) {
        state.txPaste[txPaste] = '';
        delete state.txPasteError[txPaste];
        renderOnchainData();
        document.querySelector(`[data-tx-form="${txPaste}"] input`)?.focus();
      } else if (txPasteCancel) {
        delete state.txPaste[txPasteCancel];
        delete state.txPasteError[txPasteCancel];
        renderOnchainData();
        document.querySelector(`[data-tx-paste="${txPasteCancel}"]`)?.focus();
      }
      return;
    }

    // A wallet's group in Onchain Data, folded or opened.
    const group = e.target.closest('[data-sim-group]');
    if (group) {
      const key = group.dataset.simGroup;
      if (state.simGroupsOpen.has(key)) state.simGroupsOpen.delete(key);
      else state.simGroupsOpen.add(key);
      renderOnchainData();
      document.querySelector(`[data-sim-group="${key}"]`)?.focus();
      return;
    }

    // A closed trade's row in Onchain Data: its slim cards, by its own set, so
    // the Trades tab's open rows are not touched. Not from a link or button
    // inside the cards, which sit in the next row anyway.
    const simRow = e.target.closest('[data-sim-trade]');
    if (simRow && !e.target.closest('button, a')) {
      const id = Number(simRow.dataset.simTrade);
      if (state.simOpenIds.has(id)) state.simOpenIds.delete(id);
      else state.simOpenIds.add(id);
      renderOnchainData();
      document.querySelector(`[data-sim-trade="${id}"]`)?.focus();
      return;
    }

    const wallet = e.target.closest('[data-wallet-rename], [data-wallet-cancel], [data-wallet-delete], [data-wallet-copy]');
    if (wallet) {
      const { walletRename, walletCancel, walletDelete, walletCopy } = wallet.dataset;
      if (walletRename) startWalletRename(Number(walletRename));
      else if (walletCancel) endWalletRename();
      else if (walletDelete) removeWallet(Number(walletDelete));
      else if (walletCopy) copyAddress(Number(walletCopy));
      return;
    }

    if (e.target.closest('[data-export-csv]')) {
      exportCsv(state.statsYear);
      return;
    }

    if (e.target.closest('[data-statement]')) {
      downloadStatement(state.statsYear);
      return;
    }

    const fold = e.target.closest('[data-collapse]');
    if (fold) {
      toggleCollapse(fold);
      return;
    }

    // A Trades year, from the bar or the empty year's Show all years: the
    // tiles, chips and table all follow it, on page 1, and an editor whose row
    // has left that page closes, as a filter change does (`toFirstPage`).
    const tradesYearTab = e.target.closest('[data-trades-year]');
    if (tradesYearTab) {
      const hadFocus = document.activeElement === tradesYearTab;
      // Asked of the year, not the button: the empty year's Show all years is
      // not a tab, and is never the year shown.
      const fresh = state.tradesYear !== tradesYearTab.dataset.tradesYear;
      setTradesYear(tradesYearTab.dataset.tradesYear);
      // Only a year that changes: the one already shown, pressed again,
      // changes no row, as a chip that takes none leaves the table alone.
      // Sent to page 1 regardless, it closed a stage form open on page 2 and
      // the figures typed into it went with it.
      if (fresh) toFirstPage();
      render();
      if (fresh) markChosen(`#trades-years [data-trades-year="${state.tradesYear}"]`);
      if (hadFocus || !tradesYearTab.isConnected) {
        document.querySelector(`#trades-years [data-trades-year="${state.tradesYear}"]`)?.focus();
      }
      return;
    }

    const yearTab = e.target.closest('[data-stats-year]');
    if (yearTab) {
      // The render replaces the button that was pressed, so focus fell back to
      // the body and a keyboard user choosing a year was sent to the top of
      // the page. Put it on the new copy - only if the old one had it, so a
      // browser that does not focus a clicked button is left as it was.
      const hadFocus = document.activeElement === yearTab;
      // Asked of the button: until a year is picked `statsYear` is null, the
      // current year, and pressing that year again replayed its fade-in.
      const fresh = !yearTab.classList.contains('is-active');
      state.statsYear = yearTab.dataset.statsYear;
      render();
      if (fresh) markChosen(`[data-stats-year="${state.statsYear}"]`);
      if (hadFocus) {
        document.querySelector(`[data-stats-year="${state.statsYear}"]`)?.focus();
      }
      return;
    }

    if (e.target.closest('[data-close-alert]')) {
      closeAlertDialog();
      return;
    }

    const goalKind = e.target.closest('[data-alert-kind]');
    if (goalKind) {
      pickAlertKind(goalKind.dataset.alertKind);
      return;
    }

    const del = e.target.closest('[data-alert-delete]');
    if (del) {
      removeAlert(Number(del.dataset.alertDelete));
      return;
    }

    if (e.target.closest('[data-cancel-stage]')) {
      const was = state.editing;
      state.editing = null;
      render();
      state.draft = null;
      if (was) focusStageButton(was.id, was.stage);
      return;
    }

    const sortBtn = e.target.closest('[data-sort]');
    if (sortBtn) {
      // The render replaces the header, as with the year tabs below: put focus
      // on the new copy so a keyboard user is not sent to the top of the page.
      const hadFocus = document.activeElement === sortBtn;
      applySort(sortBtn.dataset.sort);
      if (hadFocus) document.querySelector(`[data-sort="${state.sort.key}"]`)?.focus();
      return;
    }

    // History's chips, either row, and the empty table's Show all, which lets
    // both rows go.
    const filterBtn = e.target.closest('[data-trade-filter], [data-platform-filter], [data-clear-filters]');
    if (filterBtn) {
      // All clears its row; any other chip toggles, and the last one let go is
      // All again.
      const toggled = (list, key, pick) =>
        key === 'all' ? [] : pick(list.includes(key) ? list.filter((f) => f !== key) : [...list, key]);
      let status = state.filter;
      let platforms = state.platformFilter;
      let focusTo;
      let focusElse;
      if ('tradeFilter' in filterBtn.dataset) {
        const to = filterBtn.dataset.tradeFilter;
        if (!TRADE_FILTERS.includes(to)) return;
        // The third pressed is All too (pickFilter).
        status = toggled(status, to, pickFilter);
        focusTo = `.fchip[data-trade-filter="${to}"]`;
      } else if ('platformFilter' in filterBtn.dataset) {
        const to = filterBtn.dataset.platformFilter;
        // Any chip the row can draw, not only those it would draw now: a
        // reload that changed no figure redraws nothing, and a Not recorded
        // still on screen after set-platform.mjs filled in its last trade did
        // nothing however often it was pressed. Pressed, it shows that there
        // are none; the redraw settles the rest.
        if (!PLATFORM_FILTERS.includes(to)) return;
        const chips = platformChips();
        platforms = settlePlatforms(toggled(platforms, to, pickPlatforms), chips);
        focusTo = `.fchip[data-platform-filter="${to}"]`;
        // Or the row's All, when the chip let go is gone with it: Not
        // recorded, drawn only while pressed once no trade lacks a platform.
        focusElse = '.fchip[data-platform-filter="all"]';
      } else {
        status = [];
        platforms = [];
        // Show all's button is gone with the empty state: to the All chip.
        focusTo = '.fchip[data-trade-filter="all"]';
      }
      const statusChanged = status.join(',') !== state.filter.join(',');
      const platformsChanged = platforms.join(',') !== state.platformFilter.join(',');
      if (statusChanged || platformsChanged) {
        const before = tableTrades().map((t) => t.id).join();
        state.filter = status;
        state.platformFilter = platforms;
        if (statusChanged) saveFilter();
        if (platformsChanged) savePlatformFilter();
        // As a sort change: page 1, keeping a form whose row is on it
        // (`toFirstPage`). A chip that adds and takes no row (Open at 0 beside
        // Closed) leaves the table, its page and the form as they were.
        if (tableTrades().map((t) => t.id).join() !== before) toFirstPage();
        const hadFocus = filterBtn === document.activeElement;
        render();
        // The chips are redrawn; back to the pressed one.
        if (hadFocus) (document.querySelector(focusTo) ?? (focusElse && document.querySelector(focusElse)))?.focus();
      }
      return;
    }

    const pageBtn = e.target.closest('[data-page]');
    if (pageBtn && !pageBtn.disabled) {
      const scope = pageBtn.dataset.pageScope || 'trades';
      const to = Number(pageBtn.dataset.page);
      if (Number.isFinite(to) && to !== pageOf(scope)) {
        // Same reasoning as a sort change: an editor whose row is left behind
        // closes. Only one on the page being left: a form already off it, left
        // behind by a save that followed another trade, keeps its figures
        // until its own page is turned to. Only the trades table has one.
        const leaving = scope === 'trades' && editorOnPage(pageOf(scope));
        setPage(scope, to);
        if (leaving && !editorOnPage(to)) state.editing = null;
        // The render replaces the pager, so a keyboard user was sent to the
        // top of the page on every page turn. Back to the same button, or to
        // the current page's when that one is now disabled (Next on the last).
        const hadFocus = document.activeElement === pageBtn;
        const label = pageBtn.getAttribute('aria-label');
        render();
        document.getElementById(PAGERS[scope].mount)?.scrollIntoView({ block: 'start' });
        // Without scrolling: the pager sits under the table, and a plain focus
        // scrolled straight back down to it, undoing the scroll to the top.
        if (hadFocus) {
          const inScope = `[data-page-scope="${scope}"]`;
          const same = document.querySelector(`button${inScope}[aria-label="${label}"]:not(:disabled)`);
          (same || document.querySelector(`button${inScope}[aria-current="page"]`))?.focus({ preventScroll: true });
        }
      }
      return;
    }

    const dirBtn = e.target.closest('[data-sort-dir]');
    if (dirBtn) {
      const hadFocus = document.activeElement === dirBtn;
      applySort(state.sort.key);
      if (hadFocus) document.querySelector('[data-sort-dir]')?.focus();
      return;
    }

    if (e.target.closest('#fetch-rates')) {
      const btn = e.target.closest('#fetch-rates');
      // Busy, not disabled: `disabled` on the focused button dropped focus to
      // the page, and a failed fetch, which redraws nothing, left it there.
      if (btn.getAttribute('aria-disabled') === 'true') return;
      const hadFocus = document.activeElement === btn;
      btn.setAttribute('aria-disabled', 'true');
      btn.textContent = 'Fetching...';
      // With `refresh` the run also asks again about a rate that stood in for
      // one the ECB had not published yet. Nothing in the interface ever sent
      // it, so a stand-in was permanent however many times this was pressed,
      // and the server's whole replacement path was unreachable.
      api('/api/fx/backfill', { method: 'POST', body: JSON.stringify({ refresh: true }) })
        .then(async (out) => {
          await loadTrades();
          render();
          // The render replaced the button, and focus fell to the body. Back
          // to the new one, or to the year tab when every rate came in and
          // the banner went with it - Stats' own tab: a bare `.years__tab` found
          // the hidden Trades bar first, once Trades had been drawn, and focus
          // fell to the page.
          if (hadFocus) {
            (document.getElementById('fetch-rates') ?? document.querySelector('[data-stats-year].is-active'))?.focus();
          }
          // A run now stops at a time budget, so say when there is more to do
          // rather than letting the banner sit there looking stuck.
          const more = out.timedOut ? ' Press again for the rest.' : '';
          if (out.filled > 0) {
            toast(`Filled in ${out.filled} exchange rate${out.filled === 1 ? '' : 's'}.${more}`);
          } else if (out.offline) toast('Rate lookups are switched off.');
          else if (out.lastError) toast(out.lastError + more);
          // A run that reached the service and found nothing to change is not a
          // failure. It used to report one, because no rate filled in was read
          // as no rate fetched.
          else if (out.stillMissing > 0) toast(`No rate has been published yet for ${out.stillMissing === 1 ? 'that date' : 'those dates'}.`);
          else toast('Every rate is up to date.');
        })
        .catch((err) => {
          // The re-render that would have replaced this button never happened,
          // so put it back rather than leaving it busy for good.
          btn.removeAttribute('aria-disabled');
          btn.textContent = 'Fetch rates';
          toast(err.message || 'Could not reach the server.');
        });
      return;
    }

    const delTrade = e.target.closest('[data-delete]');
    if (delTrade) {
      const id = Number(delTrade.dataset.delete);
      confirmDeleteTrade(id);
      return;
    }

    const row = e.target.closest('.row');
    if (row && !e.target.closest('button')) {
      const id = Number(row.dataset.trade);
      if (state.openIds.has(id)) {
        state.openIds.delete(id);
        // Only the row being closed loses its editor. With several rows open,
        // clearing it on every click threw away a half typed form in one trade
        // because a different one was opened or closed; render() carries the
        // typed values of a form that stays.
        if (state.editing?.id === id) state.editing = null;
      } else {
        state.openIds.add(id);
      }
      // Enter on a row opened it and then lost focus with the row the render
      // replaced. Same remedy as the year tabs.
      const hadFocus = document.activeElement === row;
      render();
      if (hadFocus) document.querySelector(`.row[data-trade="${id}"]`)?.focus();
    }
  });

  async function confirmDeleteTrade(id) {
    const ok = await confirmDialog({
      title: 'Delete this trade?',
      body: 'Its whole history goes with it, alerts included. This cannot be undone.',
    });
    if (ok) {
      const drop = () => {
        // Where the row sat on screen, so focus can go to the one that takes
        // its place. Deleting replaced the Delete button and sent focus to the
        // top of the page, as Save and Cancel did before 1.5.0.
        const at = [...document.querySelectorAll('.row[data-trade]')].findIndex(
          (r) => Number(r.dataset.trade) === id,
        );
        state.trades = state.trades.filter((t) => t.id !== id);
        writeSeq += 1;
        state.openIds.delete(id);
        if (state.editing?.id === id) state.editing = null;
        // The trade's alerts went with it, so both collections lose them.
        state.alerts = Object.fromEntries(
          Object.entries(state.alerts).filter(([tradeId]) => Number(tradeId) !== id),
        );
        if (state.alertLog) state.alertLog = state.alertLog.filter((a) => a.tradeId !== id);
        alertWriteSeq += 1;
        const pageBefore = state.page;
        render();
        // The next row, the last one if this was last, or New trade when the
        // table is empty - and only if focus has nowhere better to be. When
        // the delete emptied the last page, the table moved to the page before
        // and `at` counted rows on the old one: focus went to that page's
        // first row instead of its last.
        const active = document.activeElement;
        if (!active || active === document.body) {
          const rows = document.querySelectorAll('.row[data-trade]');
          const i = state.page !== pageBefore ? rows.length - 1 : Math.min(Math.max(at, 0), rows.length - 1);
          const next = rows.length ? rows[i] : null;
          (next ?? document.getElementById('new-trade'))?.focus();
        }
        toast('Trade deleted.');
      };
      api(`/api/trades/${id}`, { method: 'DELETE' })
        .then(drop)
        // A 404 is the state we were after: another tab already deleted it.
        // Shown as an error, the row stayed on screen and in every total.
        .catch((err) => (err.status === 404 ? drop() : toast(err.message || 'Could not delete that trade.')));
    }
  }

  document.body.addEventListener('keydown', (e) => {
    // Escape in a rename puts the name back as it was.
    if (e.key === 'Escape' && state.walletRename && e.target.closest?.('[data-wallet-form="rename"]')) {
      e.preventDefault();
      endWalletRename();
      return;
    }
    // The row itself, not a chip inside it: Enter on a "no rate" chip opened
    // the row and dropped focus, the click handler refocusing only a row that
    // had it.
    const row = e.target.closest('.row, [data-sim-trade]');
    if (row && e.target === row && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      row.click();
    }
    // Only on the Trades view and outside the new trade card. From anywhere,
    // Escape on a Stats tab or in the new trade form threw away the stage
    // editor and whatever was typed into it.
    if (
      e.key === 'Escape' &&
      state.editing &&
      state.view === 'trades' &&
      !e.target.closest('#new-trade-card')
    ) {
      const was = state.editing;
      state.editing = null;
      render();
      state.draft = null;
      focusStageButton(was.id, was.stage);
    }
  });

  // The mobile stand-in for the column headers, which are hidden in card mode.
  document.body.addEventListener('change', (e) => {
    const select = e.target.closest('[data-sort-select]');
    if (!select) return;
    if (select.value !== state.sort.key) {
      state.sort = { key: select.value, dir: state.sort.dir };
      saveSort();
      toFirstPage();
      // Replaced by the render like the pager, so put focus back on it.
      const hadFocus = document.activeElement === select;
      render();
      if (hadFocus) document.querySelector('[data-sort-select]')?.focus();
    }
  });

  // Runs for every field in every form, including the new trade card.
  document.body.addEventListener('input', (e) => {
    const input = e.target;
    if (!input.matches('input, select')) return;

    // Keep a typed amount to digits, separators and a sign, preserving the
    // caret. Pasting "$12,000" leaves "12,000", which reads as 12000.
    if (input.dataset.numeric === '1') {
      const cleaned = sanitizeNumeric(input.value);
      if (cleaned !== input.value) {
        const caret = input.selectionStart - (input.value.length - cleaned.length);
        input.value = cleaned;
        try {
          input.setSelectionRange(Math.max(caret, 0), Math.max(caret, 0));
        } catch (err) {
          /* a detached or non text input has no selection to restore */
        }
      }
    }

    // `input.form` first: the new trade's platform sits in the card's heading,
    // outside its form, and is tied to it by `form=`.
    const form = input.form ?? input.closest('form');
    if (!form) return;

    // An error that has been addressed should stop shouting immediately. This
    // has to happen before the hints are recomputed, because clearing an error
    // empties the same slot the hint is written into.
    if (input.name) clearFieldError(form, input.name);
    // Not while a field outside the form is still wrong: the New trade
    // heading's platform has no hint line, so its message lives here, and a
    // keystroke in the APR emptied it while the picker stayed red.
    if (!(form.id && document.querySelector(`[data-field-of="${form.id}"].is-invalid`))) {
      form.querySelector('[data-form-error]').textContent = '';
    }

    // A hash being pasted lives in state too (`txLine`).
    if (form.dataset.txForm) {
      if (state.txPaste[form.dataset.txForm] !== undefined) state.txPaste[form.dataset.txForm] = input.value;
      delete state.txPasteError[form.dataset.txForm];
      return;
    }

    // A rename's text lives in state, so a redraw puts it back (`walletRow`).
    if (form.dataset.walletForm) {
      if (form.dataset.walletForm === 'rename' && state.walletRename?.id === Number(form.dataset.wallet)) {
        state.walletRename.value = input.value;
      }
      // A chain picked reads the address again, for that chain: "That is an
      // Ethereum address" stayed on a 0x address after Ethereum was picked.
      if (input.name === 'wallet_network') {
        const address = form.elements.wallet_address;
        if (address?.value.trim()) {
          const error = walletFieldError('wallet_address', address.value, form);
          if (error) showFormError(form, error, 'wallet_address', { focus: false });
          else clearFieldError(form, 'wallet_address');
        }
      }
      return;
    }

    // A short's amount is in its asset, whatever coin it is settled in.
    if (input.name === 'borrow_currency' && form.elements.side?.value !== 'short') {
      const unit = form.querySelector('[data-field="borrow_amount"] .control__suffix');
      if (unit) unit.textContent = input.value;
    }
    // A short picks its coin on the sale, whose amount is in it.
    if (input.name === 'borrow_currency') {
      const unit = form.querySelector('[data-field="sell_amount"] .control__suffix');
      if (unit) unit.textContent = input.value;
    }
    // Jupiter or Kamino picked: Solana records no gas, so its field goes.
    if (input.name === 'platform') syncGasFields(form);

    // The form's own, not the input's: the Bought card's asset picker sits in
    // the card's heading, outside its form, and `closest` on the input missed
    // it - the pick changed nothing on screen.
    const stageForm = form.closest('[data-stage-form]');
    // Long or short, or a short's asset, picked: the loan's fields are redrawn
    // in its unit.
    // And a platform picked for a new short with no asset yet: Jupiter or
    // Kamino starts it on SOL (`startingAsset`).
    const resides =
      input.name === 'side' ||
      (input.name === 'asset' && form.elements.side?.value === 'short') ||
      (input.name === 'platform' && form.elements.side?.value === 'short' && !form.elements.asset?.value);
    if (!stageForm) {
      if (form.id === 'borrow-form') {
        if (resides) applySide(form, {});
        else rejudgeFlag(form, {}, input.name);
        refreshHints(form, {}, 'borrow');
      }
      return;
    }
    if ((input.name === 'repay_amount' || input.name === 'buy_eth') && e.isTrusted) delete input.dataset.auto;
    const trade = state.trades.find((t) => t.id === Number(stageForm.dataset.trade));
    if (resides && stageForm.dataset.stageForm === 'borrow') applySide(stageForm, trade);
    // Every label, unit and tip on the form follows the asset picked.
    if (input.name === 'asset') applyAsset(stageForm, trade);
    if (!resides && input.name !== 'asset') rejudgeFlag(stageForm, trade, input.name);
    refreshHints(stageForm, trade, stageForm.dataset.stageForm);
  });

  // Flag a bad value as soon as the user leaves the field, rather than at submit.
  document.body.addEventListener(
    'blur',
    (e) => {
      const input = e.target;
      if (!input.matches('input[name]')) return;
      const form = input.closest('form');
      if (!form || input.value.trim() === '') return;
      // A pasted hash is judged on Save, not here: to `validateField` it is a
      // figure that is not a number.
      if (form.dataset.txForm) return;
      // A wallet form judges its own fields: to `validateField` a name is a
      // figure that is not a number.
      if (form.dataset.walletForm) {
        const error = walletFieldError(input.name, input.value, form);
        if (error) showFormError(form, error, input.name, { focus: false });
        return;
      }
      // The trade the form belongs to: a stage's, or the alert window's, whose
      // goal is named for the trade's market. Judged against nothing, a cbBTC
      // trade's goal was "ETH goal price" on blur and "BTC goal price" on Save.
      const owner = input.closest('[data-stage-form]') ?? input.closest('[data-alert-form]');
      const ownerId = Number(owner?.dataset.trade ?? owner?.dataset.alertForm);
      const trade = owner ? state.trades.find((t) => t.id === ownerId) || {} : {};
      // Against the form as typed, as Save judges it. Against the saved trade
      // alone, ETH purchased was checked against the old amount spent, and a
      // warning the save would not give appeared mid-edit.
      const error = validateField(input.name, input.value, formContext(form, trade, input.name));
      if (error) showFormError(form, error, input.name, { focus: false });
    },
    true,
  );

  document.body.addEventListener('submit', (e) => {
    const txForm = e.target.closest('[data-tx-form]');
    if (txForm) {
      e.preventDefault();
      pasteTx(txForm);
      return;
    }
    const walletForm = e.target.closest('[data-wallet-form]');
    if (walletForm) {
      e.preventDefault();
      if (walletForm.dataset.walletForm === 'rename') submitWalletRename(walletForm);
      else submitWallet(walletForm);
      return;
    }
    const alertForm = e.target.closest('[data-alert-form]');
    if (alertForm) {
      e.preventDefault();
      submitAlert(alertForm);
      return;
    }
    const form = e.target.closest('[data-stage-form]');
    if (!form) return;
    e.preventDefault();
    submitStage(form);
  });

  const dlg = document.getElementById('alert-dialog');

  // A click on the backdrop lands on the dialog element itself rather than on
  // anything inside it, which is the only way to tell the two apart. And it has
  // to have started there: a click goes to the nearest element both ends share,
  // so selecting the typed goal and letting go past the edge of the window was
  // a click on the dialog too, and closed it with the goal thrown away.
  // Both ends, since the same holds the other way: pressed on the backdrop and
  // let go over the goal field is also a click on the dialog.
  let pressedBackdrop = false;
  let releasedBackdrop = false;
  dlg.addEventListener('pointerdown', (e) => {
    pressedBackdrop = e.target === dlg;
  });
  dlg.addEventListener('pointerup', (e) => {
    releasedBackdrop = e.target === dlg;
  });
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg && pressedBackdrop && releasedBackdrop) closeAlertDialog();
    pressedBackdrop = false;
    releasedBackdrop = false;
  });

  // A second line of defence for a close that did not come through
  // `closeAlertDialog` - the form submitting, say. Not the only one, because
  // this event is not dispatched everywhere.
  dlg.addEventListener('close', () => {
    if (!dlg.open) dlg.innerHTML = '';
  });

  // Escape closes a modal dialog by itself in a browser, but only while the
  // focus is inside it, and the page's own Escape handler is listening on the
  // body for the stage editor. Closing it here makes the key do one thing
  // wherever the focus happens to be.
  //
  // Stopped as well as prevented, as the confirmation below is. The bell sits
  // on the Bought ETH card while another stage on the same trade is being
  // edited - the two cards are side by side - so Escape closed this window and
  // then went on to the body, where it threw away the half filled form behind
  // it and whatever had been typed into it.
  dlg.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeAlertDialog();
  });

  const confirmDlg = document.getElementById('confirm-dialog');

  confirmDlg.addEventListener('click', (e) => {
    if (e.target === confirmDlg) return settleConfirm(false); // the backdrop
    const btn = e.target.closest('[data-confirm]');
    if (btn) settleConfirm(btn.dataset.confirm === 'yes');
  });

  confirmDlg.addEventListener('close', () => {
    // `close()` queues this rather than firing it, so by the time it runs the
    // dialog may already have been reopened for a second question - which is
    // what two clicks on Delete in one tick does. Clearing then wiped the
    // window that was on screen and closed it again, leaving no confirmation
    // at all and nothing to say why.
    if (confirmDlg.open) return;
    confirmDlg.innerHTML = '';
    settleConfirm(false);
  });

  confirmDlg.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    // Stopped as well as prevented, unlike the alert window above: the body's
    // own Escape handler collapses an open stage form, and a confirmation
    // raised over the table must not close the editor behind it.
    e.stopPropagation();
    settleConfirm(false);
  });

  // The message is rebuilt as the goal is typed, a beat behind the keystrokes.
  dlg.addEventListener('input', (e) => {
    const form = e.target.closest('[data-alert-form]');
    if (form && e.target.closest('[data-alert-goal]')) {
      refreshAlertPreview(Number(form.dataset.alertForm), { delay: 350 });
    }
  });
}

/**
 * The sticky header's height as `--header-h`, which the pagers' scroll offset
 * reads on a phone. Measured, not assumed: a ticker row that wraps - a
 * six-figure BTC with two-digit moves on a narrow screen - made the header
 * 195px against a fixed 180, and a page turn left the table's first rows
 * under it.
 */
function trackHeaderHeight() {
  const header = document.querySelector('header');
  if (!header || typeof ResizeObserver !== 'function') return;
  const set = () =>
    document.documentElement.style.setProperty('--header-h', `${Math.ceil(header.getBoundingClientRect().height)}px`);
  new ResizeObserver(set).observe(header);
  set();
}

/* ------------------------------------------------------------------- boot */

async function boot() {
  // A page put back from the back-forward cache runs no script and asks the
  // server nothing: Back after Log out could show the ledger as it was, to
  // whoever used the browser next. Loaded again instead, it asks for its
  // session and goes to sign in without one, or draws whoever's it is now.
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) location.reload();
  });
  applyTheme(document.documentElement.dataset.theme || 'light', { persist: false });
  followSystemTheme();
  trackHeaderHeight();
  // Who is signed in, first: a different account from the last one here
  // means this page read that one's saved sort and filters, and starts over
  // without them. A 401 has already sent the page to sign in.
  // A failure other than a 401 does not stop the ledger: initAccount keeps
  // trying and the menu works meanwhile.
  if (!(await initAccount({ api, toast, setView, confirmDialog, settleConfirm }))) return;
  wireAccountView();
  wire();
  // Not awaited, for the same reason the ticker below is not: the number in
  // the markup is stamped at release and is already right, so this only ever
  // corrects a page served from an older build than the server it is talking
  // to. Nothing on screen should wait on it.
  api('/api/version')
    .then(({ version }) => {
      document.getElementById('version').textContent = `v${version}`;
    })
    .catch(() => {
      /* keep the fallback already in the markup */
    });
  // Alerts ride alongside the ledger rather than gating it: the trades are
  // worth showing even when the alert subsystem cannot be reached, and asking
  // for both at once means one render rather than two.
  const alerts = loadAlerts().catch(() => {});
  // The wallets too, for the Borrowed cards' names and the pickers. Not
  // gating either: `loadWallets` keeps its own failure, and a card then names
  // a wallet by its id.
  const wallets = loadWallets();

  // The header ticker is not awaited at all. It draws itself when it has
  // something to draw, and a price service that never answers must not hold up
  // a ledger that is already on disk. `loadEth` swallows its own failures.
  loadPrices().then(startPricePoller);

  try {
    await loadTrades();
  } catch (err) {
    state.loadFailed = true;
    // Through setView rather than render, so #alerts or #stats is the view
    // shown and underlined - the Alerts view needs no ledger at all.
    setView(viewFromHash(), { updateHash: false });
    return;
  }

  await Promise.all([alerts, wallets]);
  setView(viewFromHash(), { updateHash: false });
}

boot();

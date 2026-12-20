/**
 * What the forms accept, and how a typed figure is read: the input half of the
 * interface, out of public/app.js so it can be checked.
 *
 * Served to the browser from /lib/input.js exactly as Node imports it, like
 * csv.js, so `npm run check` (scripts/check-input.mjs) runs the very code the
 * forms do. Several of the worst bugs this ledger has had lived here - a typed
 * "3,20" saved as a $320 fee, a pasted "1.5 ETH ($5175)" saved as 1.55175 ETH -
 * and none of them could be caught while it sat in a file nothing can import.
 *
 * Pure: no DOM, no fetch. It imports calc.js, which imports nothing, ever.
 */
import {
  todayISO,
  parseAmount,
  goalInRange,
  goalNearPrice,
  goalFarText,
  gainTargetError,
  MINUS_LIKE,
  unitPriceInRange,
  swapPriceText,
  assetSwitchError,
  sideSwitchError,
  rebuyRange,
  FIGURE_MAX,
  qtyAsPrinted,
  SELL_OVER_BUY,
  CURRENCIES,
  PLATFORMS,
  SIDES,
  ASSETS,
  ASSET_META,
  assetOf,
  marketOf,
  gasKey,
  OPTIONAL_GAS,
  tracksGas,
  cents,
} from './calc.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// The page's own figure formatting for the few numbers a message quotes: to the
// cent, and a quantity to its asset's own places (four for ETH, eight for
// cbBTC), grouped the way the cards group them.
const USD_DP = 2;
const amount = (v, dp) =>
  Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
const assetQty = (v, t) => (isNum(v) ? amount(v, ASSET_META[assetOf(t)].dp) : '');

/**
 * The coin a trade's amounts are in. A new trade starts on the first coin in
 * the picker, so its Amount field carries that ticker until another is picked.
 */
/**
 * An email address as it is stored and compared: trimmed, NFC, lowercase.
 * Lowercasing the local part is not what the RFC allows, but it is what every
 * real mailbox does, and two accounts for Ana@ and ana@ would be one person
 * locked out of the other. Null when it does not look like an address.
 *
 * Here rather than in auth.js so every script reads an address as the server
 * does: scripts/audit-hashes.mjs opens the ledger read-only and cannot load
 * auth.js, which opens it through db.js, and matched an NFD address as typed.
 */
export function normalEmail(raw) {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().normalize('NFC').toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@.]+$/.test(email)) return null;
  return email;
}

export const unitOf = (t) => t.borrow_currency || CURRENCIES[0];

/**
 * The trade a field is judged against: the saved one, with the values typed in
 * the form's other fields laid over it, so a sale is checked against the ETH
 * bought and the ETH against the amount as they stand in the form. `values` is
 * the form's fields as text, by name; `except` is the field being judged.
 */
// Fields that are words, not figures: read as typed rather than as a number.
export const TEXT_FIELDS = new Set(['borrow_currency', 'platform', 'side', 'asset', 'notes']);

export function contextFrom(trade, values, except) {
  return {
    // The saved row as it is, under the typed values: what an asset pick is
    // judged against (`assetSwitchError`), since the form's own purchase
    // fields would make a first purchase read as one recorded.
    savedRow: trade,
    ...trade,
    ...Object.fromEntries(
      Object.entries(values)
        .filter(([k]) => k !== except)
        .map(([k, v]) => [k, k.endsWith('_date') || TEXT_FIELDS.has(k) ? v || null : parseAmount(v)]),
    ),
  };
}

// Ethereum's genesis block. Nothing in this ledger can predate it.
export const EARLIEST_DATE = '2015-07-30';

/**
 * Strip what can never belong in a number, as the user types: anything but
 * digits, the two separators and a sign. The separators stay as typed, and
 * `parseAmount` - the server's own parser - reads the finished text, at blur,
 * at submit and on the save.
 *
 * Reading them here, a keystroke at a time, was the bug. "1,5" on its way to
 * "1,500" cannot be told from a decimal comma mid-typing, so commas were
 * dropped: typing "3,20" saved a $320 fee, "32.000,00" a loan of 32, and on a
 * phone whose decimal keypad offers only "," every decimal was multiplied. And
 * a paste the parser refuses was cut down to a different number that it then
 * accepted: "1.5 ETH ($5,175.00)" saved 1.55175 ETH, where the server, handed
 * the same text, says it is not a number.
 */
export function sanitizeNumeric(text) {
  // A pasted typographic minus or dash is a minus, kept as one: stripped like
  // any other mark, "\u22125" in a gain goal became 5, a stop saved as a target.
  const s = String(text ?? '').replace(MINUS_LIKE, '-');
  // Anything else between two runs of digits is left whole, for the parser to
  // refuse. Stripped, it glued two numbers into one it accepts: a pasted
  // "1.5 ETH ($5175)" saved 1.55175 ETH and "3 (≈$3.20)" saved 33.20. Spaces
  // alone do not count, so "1 234,56" still reads as 1234.56.
  if (/\d[^\d.,+\-\s]+[\s\S]*\d/.test(s.replace(/\s+/g, ''))) return s;
  // An exponent stays, so the parser can refuse it as the server does.
  // Stripped like any other letter, "1e5" became 15 and was saved. Only an
  // "e" straight after a digit - "1e", "1e5", "2E-3" - so the "E" of a pasted
  // "12,000 EURC" still goes. A trailing one is kept because the digit after
  // it has not been typed yet.
  const exponent = /\d[eE][+-]?(?:\d|$)/.test(s);
  return s.replace(exponent ? /[^0-9.,+\-eE]/g : /[^0-9.,+-]/g, '');
}

// A swap's cost is more than its gas: the DEX or aggregator takes a fee too,
// and both are typed as one dollar figure.
export const SWAP_FEE = 'Costs & Fees (swap)';

export const FIELD_LABELS = {
  goal_price: 'ETH goal price',
  gain_pct: 'Gain goal',
  gain_usd: 'Gain goal',
  asset: 'Asset',
  borrow_date: 'Borrow date',
  borrow_amount: 'Amount borrowed',
  borrow_apr: 'Borrow APR',
  buy_date: 'Purchase date',
  buy_amount: 'Amount spent',
  buy_eth: 'ETH purchased',
  sell_date: 'Sale date',
  sell_eth: 'ETH sold',
  sell_amount: 'Amount received',
  repay_date: 'Repayment date',
  repay_amount: 'Amount repaid',
  borrow_gas_usd: 'Gas fee',
  buy_gas_usd: SWAP_FEE,
  sell_gas_usd: SWAP_FEE,
  repay_gas_usd: 'Gas fee',
  buy_lend_gas_usd: 'Gas fee to lend',
  sell_unstake_gas_usd: 'Gas fee to unstake',
  platform: 'Platform',
  side: 'Long or short',
  wallet_id: 'Wallet',
  borrow_currency: 'Currency',
  notes: 'Notes',
};

// Gas on the borrow and the repayment, and the Aave legs of a loop, are the
// only stage fields that may be left empty. Blank on the first two is "not
// recorded", which the card says rather than printing $0.00; blank on an Aave
// leg, which not every trade takes, is "none paid". The swaps' costs are
// required: a swap always costs something, and it is most of what a loop pays.
export const OPTIONAL_FIELDS = new Set([gasKey('borrow'), gasKey('repay'), ...Object.values(OPTIONAL_GAS).flat()]);

/**
 * A form whose asset picker is drawn but not picked: a purchase not recorded
 * yet, a new short. Absent from the context, the asset is the saved one.
 */
const unpickedAsset = (trade) => 'asset' in trade && !ASSETS.includes(trade.asset);

/**
 * A field's label for the trade it is on. The quantities and the goal are
 * named for what the trade bought - "cbBTC purchased", and a "BTC goal price",
 * since a cbBTC goal is a BTC price - and everything else as `FIELD_LABELS`
 * has it, which is the ETH trade's wording.
 */
export function labelOf(name, trade = {}) {
  const { ticker, market } = ASSET_META[assetOf(trade)];
  // With no asset picked yet - a purchase and a new short start on none - a
  // quantity names none, as its field does: on the ETH `assetOf` falls back
  // to, 0.00001 typed first was "ETH borrowed must be at least 0.0001." under
  // a field reading Quantity borrowed.
  const what = unpickedAsset(trade) ? 'Quantity' : ticker;
  // A short borrows and repays its asset, and buys it back (`deriveShort`).
  if (trade.side === 'short') {
    if (name === 'borrow_amount') return `${what} borrowed`;
    if (name === 'repay_amount') return `${what} repaid`;
    if (name === 'buy_eth') return `${what} rebought`;
    if (name === 'buy_date') return 'Rebought date';
    if (name === 'borrow_currency') return 'Settled in';
  }
  if (name === 'buy_eth') return `${what} purchased`;
  if (name === 'sell_eth') return `${what} sold`;
  if (name === 'goal_price') return `${market} goal price`;
  return FIELD_LABELS[name] || name;
}

/**
 * A short's figures checked against each other, as `checkShortChronology` in
 * server.js does: the sale no more than was borrowed, the repayment no less
 * than it and not past double, each compared as printed to the asset's places.
 * The swaps' prices are held to the asset's range as a long's are.
 */
function shortQtyError(name, value, trade, ticker) {
  const asset = assetOf(trade);
  const dp = ASSET_META[asset].dp;
  const q = (v) => qtyAsPrinted(v, asset);
  const spent = name === 'buy_eth' ? trade.buy_amount : name === 'sell_eth' ? trade.sell_amount : null;
  // And from the amount: on a short's Sold and Rebought forms it comes after
  // the quantity, so a slipped digit in it - 345000 received for 10 ETH - was
  // judged only at Save, the error landing on the quantity above it.
  const units = name === 'buy_amount' ? trade.buy_eth : name === 'sell_amount' ? trade.sell_eth : null;
  const price = isNum(spent) ? cents(spent) / 100 / value : isNum(units) && units > 0 ? cents(value) / 100 / units : null;
  if (price !== null && !unpickedAsset(trade) && !unitPriceInRange(price, asset)) {
    const shown = price.toLocaleString('en-US', { maximumSignificantDigits: 4 });
    return `That is ${shown} ${unitOf(trade)} per ${ticker}. Check the amount and the ${ticker}.`;
  }
  if (name === 'sell_eth' && isNum(trade.borrow_amount) && q(value) > q(trade.borrow_amount)) {
    return `That is more than the ${amount(trade.borrow_amount, dp)} ${ticker} borrowed.`;
  }
  if (name === 'borrow_amount' && isNum(trade.sell_eth) && q(trade.sell_eth) > q(value)) {
    return `You already sold ${amount(trade.sell_eth, dp)} ${ticker}.`;
  }
  // Bought back in full, within a tenth of what was sold and what was owed
  // (`rebuyRange`), judged from whichever of the three is being typed.
  const back = rebuyRange({ ...trade, [name]: value });
  const rebought = name === 'buy_eth' ? value : trade.buy_eth;
  if (isNum(rebought) && (name === 'buy_eth' || name === 'sell_eth' || name === 'borrow_amount')) {
    if (name === 'buy_eth' && back.max !== null && value > back.max) {
      return `That is more than 10% above the ${amount(back.owed, dp)} ${ticker} owed on that day.`;
    }
    if (name === 'buy_eth' && back.min !== null && value < back.min) {
      return `That is more than 10% below the ${amount(back.sold, dp)} ${ticker} sold.`;
    }
    if (name === 'sell_eth' && back.min !== null && rebought < back.min) {
      return `You rebought ${amount(rebought, dp)} ${ticker}, more than 10% below this.`;
    }
    if (name === 'borrow_amount' && back.max !== null && rebought > back.max) {
      return `You rebought ${amount(rebought, dp)} ${ticker}, more than 10% above what this owed then.`;
    }
  }
  if (name === 'borrow_amount' && isNum(trade.repay_amount)) {
    if (q(trade.repay_amount) < q(value)) return `You repaid ${amount(trade.repay_amount, dp)} ${ticker}, which is less than this.`;
    if (trade.repay_amount > value * 2) return `You repaid ${amount(trade.repay_amount, dp)} ${ticker}, more than double this.`;
  }
  if (name === 'repay_amount' && isNum(trade.borrow_amount)) {
    if (q(value) < q(trade.borrow_amount)) {
      return `A repayment cannot be less than the ${amount(trade.borrow_amount, dp)} ${ticker} borrowed.`;
    }
    if (value > trade.borrow_amount * 2) return `That is a long way above the ${amount(trade.borrow_amount, dp)} ${ticker} borrowed.`;
  }
  return null;
}

/**
 * Check one field in the context of the trade it belongs to.
 * Returns an error string, or null when the value is acceptable.
 */
export function validateField(name, raw, trade = {}) {
  const label = labelOf(name, trade);
  const ticker = ASSET_META[assetOf(trade)].ticker;
  const text = String(raw ?? '').trim();

  // Optional, and an id from the picker, never typed: the server checks it is
  // a saved wallet. Before the blank test, which would call it required.
  if (name === 'wallet_id') return text === '' || /^[1-9]\d*$/.test(text) ? null : 'Pick one of your saved wallets.';
  // A Solana platform's trade records no gas, so no fee of it is required.
  if (text === '') return OPTIONAL_FIELDS.has(name) || (name.endsWith('_gas_usd') && !tracksGas(trade)) ? null : `${label} is required.`;

  // A word, not a figure: one of the platforms by id, as the server checks it.
  if (name === 'platform') return PLATFORMS.includes(text.toLowerCase()) ? null : 'Pick a platform.';
  if (name === 'side') {
    const side = text.toLowerCase();
    if (!SIDES.includes(side)) return 'Pick long or short.';
    // The Borrowed editor offers the other side on a trade already swapped, and
    // the switch was refused only at Save, by the server, after the loan's
    // fields had been drawn and typed in for it.
    return trade.savedRow ? sideSwitchError(trade.savedRow, side) : null;
  }
  if (name === 'asset') {
    const asset = text.toLowerCase();
    if (!ASSETS.includes(asset)) return 'Pick an asset.';
    const locked = trade.savedRow ? assetSwitchError(trade.savedRow, asset) : null;
    if (locked) return locked;
    // A short's asset is picked on its Borrowed card, away from its sale and
    // buy-back, so it is judged against them here, as the server judges it
    // (`checkUnitPrice`): a cbBTC short switched to ETH was refused only at
    // Save, "86,730 USDT per ETH", the error naming the Rebought quantity, a
    // field not on the card. A long's sits beside its quantities, which
    // `applyAsset` judges again.
    if (trade.side === 'short') {
      for (const [stage, noun] of [['sell', 'sale'], ['buy', 'buy-back']]) {
        const spent = trade[`${stage}_amount`];
        const units = trade[`${stage}_eth`];
        if (!isNum(spent) || !isNum(units) || units <= 0) continue;
        const price = cents(spent) / 100 / units;
        if (!unitPriceInRange(price, asset)) return swapPriceText(noun, price, unitOf(trade), ASSET_META[asset].ticker);
      }
    }
    return null;
  }

  const short = trade.side === 'short';

  if (name.endsWith('_date')) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return `${label} must be a valid date.`;
    if (text > todayISO()) return `${label} cannot be in the future.`;
    if (text < EARLIEST_DATE) return `${label} is before Ethereum existed. Check the year.`;

    const after = (other, otherLabel) =>
      trade[other] && text < trade[other] ? `${label} cannot be before the ${otherLabel}.` : null;
    // The mirror of `after`. Moving an early stage forward past a later one is
    // exactly as wrong as dragging a late stage back, but only the server
    // caught it, and its message names the stage it collided with rather than
    // the one being edited. That field is not in the form on screen, so the
    // message fell through to the form's error line with no field marked.
    const before = (other, otherLabel) =>
      trade[other] && text > trade[other] ? `${label} cannot be after the ${otherLabel}.` : null;
    // A short runs borrow, sale, buy-back, repayment, as the server has it.
    if (short) {
      if (name === 'borrow_date') return before('sell_date', 'sale') || before('buy_date', 'buy-back') || before('repay_date', 'repayment');
      if (name === 'sell_date') return after('borrow_date', 'borrow') || before('buy_date', 'buy-back') || before('repay_date', 'repayment');
      if (name === 'buy_date') return after('sell_date', 'sale') || after('borrow_date', 'borrow') || before('repay_date', 'repayment');
      if (name === 'repay_date') return after('buy_date', 'buy-back') || after('borrow_date', 'borrow');
      return null;
    }
    if (name === 'borrow_date') {
      return before('buy_date', 'purchase') || before('sell_date', 'sale') || before('repay_date', 'repayment');
    }
    if (name === 'buy_date') {
      return after('borrow_date', 'borrow') || before('sell_date', 'sale') || before('repay_date', 'repayment');
    }
    if (name === 'sell_date') {
      return (
        after('buy_date', 'purchase') || after('borrow_date', 'borrow') || before('repay_date', 'repayment')
      );
    }
    if (name === 'repay_date') return after('sell_date', 'sale') || after('borrow_date', 'borrow');
    return null;
  }

  const value = parseAmount(text);
  if (value === null) return `${label} must be a number.`;
  // The server's ceiling on every figure (`FIGURE_MAX`).
  if (value > FIGURE_MAX) return 'That looks like a slipped digit.';

  if (name === 'borrow_apr') {
    if (value < 0) return 'APR cannot be negative.';
    if (value > 100) return 'APR looks too high. Enter it as a percent, for example 4.27.';
    return null;
  }

  // Gas can be nothing at all - a sponsored transaction - so 0 is a figure
  // here, the way 0% is for an APR. Blank is let through above, and stored as
  // NULL: an unrecorded fee, not a free one.
  if (name.endsWith('_gas_usd')) {
    return value < 0 ? 'A gas fee cannot be negative.' : null;
  }

  // A gain goal can be a loss, a stop, or nought, break-even: the server's
  // own rule (`gainTargetError`). Whether a price reaches it is the server's
  // to say, which the preview does as it is typed.
  if (name === 'gain_pct' || name === 'gain_usd') return gainTargetError(name, value, trade.side);

  if (value <= 0) return `${label} must be greater than zero.`;
  // A short's loan and repayment are quantities of its asset, read as a
  // purchase's is: to its places, not to the cent.
  const loanQty = short && (name === 'borrow_amount' || name === 'repay_amount');
  // A quantity that prints as all zeros, as the server refuses it - to the
  // places of the asset picked, so not before one is: 0.00001 is nothing in
  // ETH but a cbBTC figure. The pick judges it again (`applyAsset`, `applySide`).
  if ((name === 'buy_eth' || name === 'sell_eth' || loanQty) && !unpickedAsset(trade) && qtyAsPrinted(value, assetOf(trade)) === 0) {
    const dp = ASSET_META[assetOf(trade)].dp;
    return `${label} must be at least ${(10 ** -dp).toFixed(dp)}.`;
  }
  // An amount of the coin prints to the cent, so one that prints as 0.00 is
  // refused as the server refuses it.
  if (name.endsWith('_amount') && !loanQty && cents(value) === 0) return `${label} must be at least 0.01.`;
  // The server's own bounds, both ends, so a slipped digit is caught here
  // rather than after a round trip. Only the ceiling was matched, so a goal of
  // $0.50 passed, its preview vanished, and Save was refused.
  // On the goal as the server takes it, to the cent: on the raw figure, 0.999
  // was previewed as a $1.00 goal and saved by the server, but refused here.
  // Before a short's own rules, which know no goal: judged after them, a
  // short's price goal was never checked here, and "3.500" waited for Save.
  if (name === 'goal_price') {
    // In the goal's market's own range (`goalInRange`), and near its price now
    // when the caller knows it (`market_price`), so "3.500" is not a $3.50 ETH goal.
    const goal = cents(value) / 100;
    if (!goalInRange(goal, marketOf(trade))) return 'That looks like a slipped digit. The price is in dollars.';
    return goalNearPrice(goal, trade.market_price) ? null : goalFarText(marketOf(trade), trade.market_price);
  }

  if (short) return shortQtyError(name, value, trade, ticker);

  // The price the purchase or sale implies, as the server checks it.
  const spent = name === 'buy_eth' ? trade.buy_amount : name === 'sell_eth' ? trade.sell_amount : null;
  // And from the amount, as a short's is: the Sold form asks it before the
  // quantity, which starts filled in and is never left, so 65,000 received for
  // 2 ETH was priced at $32,500 in the hint and refused only at Save, on the
  // quantity.
  const units = name === 'buy_amount' ? trade.buy_eth : name === 'sell_amount' ? trade.sell_eth : null;
  // From the amount as printed, as the server and `derive` work it out.
  const price = isNum(spent) ? cents(spent) / 100 / value : isNum(units) && units > 0 ? cents(value) / 100 / units : null;
  // Judged against the asset picked, and only once one is: a purchase starts
  // on none, and against the ETH `assetOf` falls back to, a cbBTC quantity
  // typed before the pick was flagged as ETH at $97,000.
  if (price !== null && !unpickedAsset(trade) && !unitPriceInRange(price, assetOf(trade))) {
    const shown = price.toLocaleString('en-US', { maximumSignificantDigits: 4 });
    return `That is ${shown} ${unitOf(trade)} per ${ticker}. Check the amount and the ${ticker}.`;
  }

  if (name === 'sell_eth' && isNum(trade.buy_eth) && value > trade.buy_eth * SELL_OVER_BUY) {
    return `That is more than 10% above the ${assetQty(trade.buy_eth, trade)} ${ticker} you bought.`;
  }
  // The same pair from the other side: cutting the purchase below what has
  // already been sold, or the loan below what has already been repaid.
  if (name === 'buy_eth' && isNum(trade.sell_eth) && value * SELL_OVER_BUY < trade.sell_eth) {
    return `You already sold ${assetQty(trade.sell_eth, trade)} ${ticker}.`;
  }
  if (name === 'borrow_amount' && isNum(trade.repay_amount)) {
    // In cents as printed, as the server and `derive` compare them.
    if (cents(trade.repay_amount) < cents(value)) {
      return `You repaid ${amount(trade.repay_amount, USD_DP)}, which is less than this.`;
    }
    if (trade.repay_amount > value * 2) {
      return `You repaid ${amount(trade.repay_amount, USD_DP)}, more than double this.`;
    }
  }
  if (name === 'repay_amount' && isNum(trade.borrow_amount)) {
    if (cents(value) < cents(trade.borrow_amount)) {
      return `A repayment cannot be less than the ${amount(trade.borrow_amount, USD_DP)} borrowed.`;
    }
    if (value > trade.borrow_amount * 2) {
      return `That is a long way above the ${amount(trade.borrow_amount, USD_DP)} borrowed.`;
    }
  }
  return null;
}

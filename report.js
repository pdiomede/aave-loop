/**
 * What the bot says when it is asked.
 *
 * The builders are pure functions of data that is handed to them, and the
 * fetching lives in the thin wrappers underneath. That split is the same one
 * that lets the alert window in the browser render the exact message an alert
 * will send: a message you can print with `node -e` is a message you can check
 * before anyone receives it.
 *
 * Every builder returns HTML and is sent with `parse_mode: 'HTML'`, so every
 * value that reaches the text goes through `escHtml` first.
 */
import { db, prepare } from './db.js';
import {
  derive,
  derivedOn,
  summarize,
  estimatedGainUsd,
  isUsdPegged,
  todayISO,
  cents,
  asPrinted,
  ethHeldNow,
  shortNow,
  PLATFORM_META,
  PLATFORMS,
  ASSETS,
  ASSET_META,
  MARKETS,
  TICKER_MARKETS,
  ASSET_WORDS,
  TICKER_WORDS,
  inWords,
  assetOf,
  marketOf,
  priceFor,
} from './lib/calc.js';
import { marketPrices, priceStatus } from './prices.js';
import { resolveRate } from './fx.js';
import { priceFreshMs } from './alerts.js';
import { units, usd, signedUsd, pct1, pct2, padLeft, padRight, escHtml, MISSING } from './format.js';

/**
 * Telegram refuses a message over 4096 characters, counted after its HTML is
 * parsed - tags gone, entities one character each. The table is trimmed to
 * what is left once the lines above it are counted, with room to spare.
 */
const TELEGRAM_MAX = 4096;
const MARGIN = 100;

/** A message's length as Telegram counts it. */
const visibleLength = (html) => html.replace(/<[^>]+>/g, '').replace(/&(?:lt|gt|amp|quot|#\d+);/g, '_').length;

/* ------------------------------------------------------------------- price */

/** "12 minutes" - only ever said about a figure old enough to be worth doubting. */
function ageWords(ms) {
  const mins = Math.round(ms / 60_000);
  // Not "0 minutes", which a short poll could print, as the page never does.
  if (mins < 1) return 'less than a minute';
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'}`;
  const hours = Math.round(mins / 60);
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}

/**
 * Whether a price's age is worth saying: older than the alert window calls
 * stale, or not known at all. `ageOf` in prices.js answers Infinity for a
 * fetch time ahead of the clock - the clock stepped back, or a database copied
 * from a machine ahead - which is "unknown", not "fresh", and was printed as
 * fresh, with no line under it. Undefined is "not given" and says nothing.
 */
//
// The same age the window calls stale: `freshPrice`'s, two refreshes at most.
// Measured against one alert poll instead, a price 10 to 15 minutes old was
// "not recent" in the alert window and printed as current by /price, /holding
// and /summary in the same minute.
const worthSaying = (age) => age === Infinity || (Number.isFinite(age) && age > priceFreshMs);

/** "3 hours ago", or "at an unknown time" for an age nobody can tell. */
const fetchedWhen = (age) => (age === Infinity ? 'at an unknown time' : `${ageWords(age)} ago`);

/**
 * The followed markets' prices (`TICKER_MARKETS`), BTC, ETH, SOL then PSOL, a block
 * each; WBTC, fetched only to value its trades, is not among them. `quotes` is keyed by `MARKETS`
 * as `marketPrices` answers it. A market with no price is named once at the
 * end with the reason, rather than leaving the other's figure unsaid.
 */
export function priceText(quotes) {
  const blocks = [];
  const missing = [];
  for (const market of TICKER_MARKETS) {
    const quote = quotes?.[market];
    if (!quote || !Number.isFinite(quote.price)) {
      missing.push(market);
      continue;
    }

    const lines = [`<b>${market} ${escHtml(usd(quote.price))}</b>`];

    // Only the windows that came back. CoinGecko leaves one null now and then,
    // and a row of dashes says less than a shorter row.
    const windows = [
      ['24h', quote.change24h],
      ['7d', quote.change7d],
      ['30d', quote.change30d],
    ].filter(([, v]) => Number.isFinite(v));

    if (windows.length) {
      lines.push(windows.map(([label, v]) => `${label} ${escHtml(pct1(v))}`).join('   '));
    }

    // The same threshold the alert window uses to call a price stale. Below it
    // nothing is said, because the age of a fresh figure is not news.
    if (worthSaying(quote.ageMs)) {
      lines.push(`<i>Last fetched ${escHtml(fetchedWhen(quote.ageMs))}.</i>`);
    }

    blocks.push(lines.join('\n'));
  }

  if (missing.length) {
    // The missing markets' own problems, when the last answer named them; the
    // whole request's error otherwise. Never another market's: `lastError`
    // joins every market's, and a missing BTC was explained as "The BTC price
    // did not come back. The WBTC price did not come back." under a /price
    // that shows no WBTC.
    const { lastError, problems = {} } = priceStatus();
    const own = missing.map((m) => problems[m]).filter(Boolean);
    const why =
      own.length > 0
        ? own.join(' ')
        : Object.keys(problems).length === 0 && lastError
          ? lastError
          : 'No price has come back yet.';
    // Listed as a sentence lists them: joined by "or" alone, three missing read
    // "Could not get the BTC or SOL or PSOL price".
    blocks.push(`Could not get the ${inWords(missing)} price.\n${escHtml(why)}`);
  }

  return blocks.join('\n\n');
}

/**
 * What the rows hold of each asset, in `ASSETS` order: `[{ asset, ticker,
 * market, total }]`, assets with nothing held left out.
 *
 * Each row's quantity is added as it prints, to its asset's own decimals, so a
 * total is the sum of the rows under it: 1.23455 and 2.23455 ETH print 1.2346
 * and 2.2346, and summed raw they were headed 3.4691. Kept per asset, because
 * ETH and cbBTC added together are a figure in no coin.
 */
function heldTotals(rows, amountOf = ethHeldNow) {
  const sums = new Map();
  for (const t of rows) {
    const asset = assetOf(t);
    const { dp } = ASSET_META[asset];
    const held = amountOf(derive(t, derivedOn(t)));
    // In units of the last printed place: ten-thousandths of an ETH,
    // hundred-millionths (satoshis) of a cbBTC.
    const printed = Math.round(Number(units(held, t).replace(/,/g, '')) * 10 ** dp);
    sums.set(asset, (sums.get(asset) ?? 0) + printed);
  }
  return ASSETS.filter((a) => sums.get(a) > 0).map((asset) => {
    const { ticker, market, dp } = ASSET_META[asset];
    return { asset, ticker, market, total: sums.get(asset) / 10 ** dp };
  });
}

/** "3.4691 ETH", a total from `heldTotals`, to its asset's decimals. */
const totalText = (h) => `${units(h.total, { asset: h.asset })} ${h.ticker}`;

/* ----------------------------------------------------------------- holding */

/**
 * The trades still holding what they bought, with the alert on each where there is
 * one.
 *
 * Not every open position: a trade whose ETH is all sold but whose loan is not
 * repaid is open - /summary and the page count it - and holds no ETH, so it is
 * not here, and /help says so rather than calling this the open positions. A
 * trade sold in part holds what it kept until it is repaid, and is here.
 *
 * The query reads every trade that could hold ETH - bought, not repaid, with
 * all three purchase columns as `stages()` asks - and `ethHeldNow` decides
 * which do, so a partial sale is judged as its card judges it. Only an armed
 * alert earns a bell; a fired one is not something still being waited for.
 *
 * Oldest first, which is the opposite of the table on the page. A chat report
 * is read downwards from the position you have held longest.
 */
// Bought and not repaid: every trade that can hold ETH. Which of them do is
// `derive`'s answer (`ethHeldNow`), not SQL's - HOLDING, the alerts' test,
// counts a partial sale as holding nothing, and the bot left those out.
// The wallet's name comes along, so the table can say which wallet holds what.
const selectHolding = () =>
  prepare(`
    SELECT t.*, a.goal_price AS alert_goal, w.name AS wallet_name
      FROM trades t
      LEFT JOIN alerts a ON a.trade_id = t.id AND a.status = 'armed'
      LEFT JOIN wallets w ON w.id = t.wallet_id
     WHERE t.user_id = @user
       AND ((COALESCE(t.side, 'long') <> 'short'
              AND t.buy_date IS NOT NULL AND t.buy_amount IS NOT NULL AND t.buy_eth IS NOT NULL)
            OR (t.side = 'short'
              AND t.sell_date IS NOT NULL AND t.sell_amount IS NOT NULL AND t.sell_eth IS NOT NULL))
       AND (t.repay_date IS NULL OR t.repay_amount IS NULL OR t.repay_amount <= 0)
     ORDER BY t.borrow_date, t.id
  `);

// An open short is here too, sold and not bought back (`shortNow`): what it
// owes is a position as much as what a long holds, and /watch is for it too.
// One account's: the chat that asked is linked to it (bot.js).
const heldRows = (userId) =>
  selectHolding()
    .all({ user: userId })
    .filter((t) => {
      const d = derive(t, derivedOn(t));
      return ethHeldNow(d) > 0 || shortNow(d) > 0;
    });

/**
 * `prices` is keyed by `MARKETS`, in dollars, and each row is valued at its own
 * asset's market (`priceFor`): a cbBTC position at BTC, a WBTC one at WBTC. `ages` is
 * how old each of those prices is. `fxNow` is today's rate per borrowed coin,
 * the one the page's Open positions tile uses, so a euro position reads the
 * same figure in the chat as on the page (see `estimatedGainUsd`).
 */
export function holdingText(rows, prices = {}, fxNow = {}, { ages = {} } = {}) {
  if (!rows.length) return 'Nothing is being held right now.';
  const priceOf = (t) => priceFor(t, prices);
  // The markets the rows are valued at, in `MARKETS` order.
  const markets = MARKETS.filter((m) => rows.some((t) => marketOf(t) === m));
  // In whole cents as each row prints it (see `cents` in lib/calc.js), so the
  // Unrealised total is the sum of the gains listed under it. Summed raw, three
  // rows of +$96.71 sat under a total of +$290.14.
  let gain = 0;
  let gainKnown = 0;
  // Two different absences, kept apart so each is named for what it is: a row
  // whose market has no price, and a row whose exchange rate is not known.
  let noRate = 0;
  const noPrice = new Map();
  let gassed = 0;
  const marked = new Set();
  // What the euro's move since each purchase did to the total, for the same
  // reason the alert line names it: "paid" is at the purchase's rate.
  let moved = 0;
  let movedKnown = false;
  // A marked trade whose purchase rate is not known has a move nobody can
  // state. Then the move is not given at all: "(-$1,200.00 of it from the
  // move)" under a total of two euro trades named one trade's move as the
  // whole of it.
  let moveGap = false;
  // What the move is since: a long's purchase, an open short's sale, or both.
  const since = new Set();
  // The rows by platform, in cents as printed like the total, for the line
  // per platform under it. A trade from before the platform was asked for is
  // filed under null, "Not recorded", so the lines still add up.
  const byPlatform = new Map();
  // The same by wallet, keyed by its id; null is a trade naming none.
  const byWallet = new Map();
  const tally = (groups, key, t, g) => {
    if (!groups.has(key)) groups.set(key, { rows: [], gain: 0, known: 0 });
    const mine = groups.get(key);
    mine.rows.push(t);
    if (g !== null) {
      mine.gain += cents(g);
      mine.known += 1;
    }
  };

  const cells = rows.map((t) => {
    const d = derive(t, derivedOn(t));
    const short = d.side === 'short';
    // A short's quantity is what it owes, signed so it is never read as held.
    const held = short ? shortNow(d) : ethHeldNow(d);

    const price = priceOf(t);
    const g = price === null ? null : estimatedGainUsd(t, d, price, fxNow);
    tally(byPlatform, PLATFORMS.includes(t.platform) ? t.platform : null, t, g);
    tally(byWallet, t.wallet_id ?? null, t, g);
    if (g === null) {
      if (price === null) noPrice.set(marketOf(t), (noPrice.get(marketOf(t)) ?? 0) + 1);
      else noRate += 1;
    } else {
      gain += cents(g);
      gainKnown += 1;
      if (Number.isFinite(d.feesUsd)) gassed += 1;
      const today = fxNow?.[t.borrow_currency];
      if (!d.isUsdPegged && Number.isFinite(today)) {
        marked.add(t.borrow_currency);
        // In cents as each alert prints it, which is also how each gain took
        // it (`markedUsd`): summed raw, two moves printed -$1,207.24 and
        // -$1,207.66 were called -$2,414.91. A partial sale's gain is marked
        // otherwise, so no move is claimed for it.
        if (Number.isFinite(t.buy_fx) && Number.isFinite(d.ethHeld)) {
          moved += cents(-asPrinted(t.buy_amount) * (today - t.buy_fx));
          movedKnown = true;
          since.add('purchase');
        } else if (shortNow(d) > 0 && Number.isFinite(d.sellUsd)) {
          // An open short's sale is marked at today's rate (`shortProceedsUsd`),
          // so its move is that less the sale at its own day's, as each is
          // printed. Counted as a gap, a euro short beside a euro long hid
          // the long's move as well as its own.
          moved += cents(asPrinted(asPrinted(t.sell_amount) * today)) - cents(d.sellUsd);
          movedKnown = true;
          since.add('sale');
        } else moveGap = true;
      }
    }

    return {
      id: `#${t.id}`,
      // Where the trade runs. A trade from before it was asked for has none,
      // and a dash says so rather than calling it Aave.
      platform: PLATFORM_META[t.platform]?.label ?? MISSING,
      // The wallet it runs from, by name, a dash for none; cut to a phone's
      // share of the line, since a name is as long as its owner typed it.
      wallet: walletLabel(t),
      // To the asset's own decimals, its ticker in a column of its own.
      qty: `${short ? '-' : ''}${units(held, t)}`,
      ticker: ASSET_META[assetOf(t)].ticker,
      // A trade whose exchange rate has not been fetched has no dollar price
      // per unit, and a dash is the honest answer rather than a euro figure
      // wearing a dollar sign.
      // A long's purchase price, a short's sale price, each named.
      basis: short ? 'sold' : 'paid',
      paid: Number.isFinite(short ? d.sellPriceUsd : d.buyPriceUsd) ? usd(short ? d.sellPriceUsd : d.buyPriceUsd) : MISSING,
      gain: g === null ? MISSING : signedUsd(g),
      days: `${Number.isFinite(d.elapsedDays) ? d.elapsedDays : 0}d`,
      bell: Number.isFinite(t.alert_goal) ? `\u{1F514} ${usd(t.alert_goal)}` : '',
    };
  });

  // Widths from the data, so a ledger of small numbers is not padded out to fit
  // a figure nobody has.
  const w = (key) => Math.max(...cells.map((c) => c[key].length));
  const wId = w('id');
  const wPlatform = w('platform');
  // The wallet column only once some trade held names a wallet: before then
  // it would be a column of dashes, and the line reads as it did before.
  const withWallet = rows.some((t) => t.wallet_id != null);
  const wWallet = w('wallet');
  const wQty = w('qty');
  const wTicker = w('ticker');
  const wPaid = w('paid');
  const wGain = w('gain');
  const wDays = w('days');

  const body = cells.map(
    (c) =>
      // "paid" sits at a fixed column with the figure padded after it, so the
      // dollar amounts line up under each other and a missing one is a dash in
      // the same place rather than a word adrift.
      // On a ledger of ETH alone the ticker column is "ETH" every time, and
      // the line reads exactly as it did before cbBTC.
      `${padRight(c.id, wId)}  ${padRight(c.platform, wPlatform)}  ${withWallet ? `${padRight(c.wallet, wWallet)}  ` : ''}${padLeft(c.qty, wQty)} ${padRight(c.ticker, wTicker)}  ${c.basis} ${padLeft(c.paid, wPaid)}  ` +
      // The bell goes last on purpose: an emoji is one character but takes
      // about two cells, so any column after it would sit crooked.
      `${padLeft(c.gain, wGain)}  ${padLeft(c.days, wDays)}${c.bell ? `  ${c.bell}` : ''}`,
  );

  // The tags are ours; only the values are escaped, and escaped where they are
  // interpolated rather than by a pass over the finished line, which would have
  // to be taught to leave the tags alone.
  // One total per asset held, each at its own market's price. A ledger of one
  // asset keeps it on the title line, as it always read; two take a line each,
  // since a single line carrying both ran past a phone's width.
  const totals = heldTotals(rows).map((h) => {
    const p = prices?.[h.market];
    const worth = Number.isFinite(p) ? ` · ${escHtml(usd(h.total * p))} at ${escHtml(usd(p))}` : '';
    return `${escHtml(totalText(h))}${worth}`;
  });
  // What the shorts owe, per asset and apart from what is held: the two are
  // never added, a quantity owed is not one held.
  for (const h of heldTotals(rows, shortNow)) {
    const p = prices?.[h.market];
    const cost = Number.isFinite(p) ? ` · ${escHtml(usd(h.total * p))} to buy back at ${escHtml(usd(p))}` : '';
    totals.push(`Short ${escHtml(totalText(h))}${cost}`);
  }
  const title = `<b>Holding ${rows.length} trade${rows.length === 1 ? '' : 's'}</b>`;
  const head = totals.length === 1 ? [`${title} · ${totals[0]}`] : [title, ...totals];
  // A price the service could not refresh is the cached one, possibly hours
  // old, and every figure below is worked out at it. /price said so; this
  // valued the positions at it in silence. Same threshold and words, naming
  // the market when there are two.
  for (const m of markets) {
    const age = ages?.[m];
    if (!Number.isFinite(prices?.[m]) || !worthSaying(age)) continue;
    const which = markets.length > 1 ? `${m} price` : 'price';
    head.push(`<i>At the ${which} last fetched ${escHtml(fetchedWhen(age))}.</i>`);
  }

  const unpricedCount = [...noPrice.values()].reduce((a, b) => a + b, 0);
  // Each absence named for what it is, in both branches below, and listed as a
  // sentence lists them (`inWords`): joined by commas alone, three read "1
  // without an exchange rate, 1 without a BTC price, 1 without a SOL price".
  const left = [
    ...(noRate ? [`${noRate} without an exchange rate`] : []),
    ...[...noPrice].map(([m, n]) => `${n} without ${m === 'ETH' ? 'an' : 'a'} ${m} price`),
  ];
  if (gainKnown > 0) {
    // Never a total over a subset without saying so. A gain missing a term is
    // not a smaller gain, it is a wrong one.
    const n = noRate + unpricedCount;
    const caveat = left.length ? ` (${inWords(left, 'and')} ${n === 1 ? 'is' : 'are'} not counted)` : '';
    // The estimate takes the fees already paid off too, and a figure has to
    // be described by what was actually taken from it: "after interest" alone
    // under a total that is also after fees named one deduction and hid one.
    // "Fees", not "gas": the swaps' figure carries the DEX's own fee as well.
    const less = gassed ? 'interest and fees' : 'interest';
    // A euro loan is marked at today's rate rather than the one it was bought
    // at, and a figure has to say how it was arrived at.
    const at = [...marked].map((c) => `${c} at ${fxNow[c].toFixed(4)}`).join(', ');
    const move =
      movedKnown && !moveGap ? ` (${signedUsd(moved / 100)} of it from the move since ${['purchase', 'sale'].filter((k) => since.has(k)).join(' or ')})` : '';
    head.push(
      `Unrealised ${escHtml(signedUsd(gain / 100))} after ${less}${caveat}${at ? `, ${escHtml(`${at} today${move}`)}` : ''}`,
    );
  } else if (noRate || unpricedCount) {
    // Two different absences. With no ETH price every ETH row is unpriced, a
    // dollar coin included, and blaming the exchange rate sat above a table
    // printing that trade's purchase price in dollars. With both - a euro ETH
    // row waiting on its rate beside a cbBTC row with no BTC price - each is
    // named: the price alone was blamed for the rate's absence too.
    head.push(
      noRate && unpricedCount
        ? `The gain is not known: ${inWords(left, 'and')}.`
        : unpricedCount
          ? `No ${inWords([...noPrice.keys()])} price right now, so the gain is not known.`
          : 'No exchange rate yet, so the gain is not known in dollars.',
    );
  }

  // A line per platform: its trades, what it holds of each asset (summed as
  // printed, as the totals above are) and its share of the Unrealised figure,
  // in whole cents so the lines add up to it. A platform with some gains
  // unknown says how many it is short, as the total does; with none known it
  // gives no figure. Only when the rows span two platforms or more: with one,
  // the line would repeat the totals above it, the rule the page's Open
  // positions grid keeps for a single position.
  const groupLines = (groups, keys, labelOf) => {
    if (keys.length < 2) return [];
    return keys.map((k) => {
      const { rows: mine, gain: g, known } = groups.get(k);
      const n = mine.length;
      const held = [
        ...heldTotals(mine).map(totalText),
        ...heldTotals(mine, shortNow).map((h) => `short ${totalText(h)}`),
      ].join(' · ');
      const short = n - known;
      const fig = known === 0 ? '' : ` · ${signedUsd(g / 100)}${short ? ` (${short} not counted)` : ''}`;
      return escHtml(`${labelOf(k, mine)}: ${n} trade${n === 1 ? '' : 's'}${held ? ` · ${held}` : ''}${fig}`);
    });
  };
  const platformLines = groupLines(
    byPlatform,
    [...PLATFORMS, null].filter((p) => byPlatform.has(p)),
    (p) => PLATFORM_META[p]?.label ?? 'Not recorded',
  );
  // Then a line per wallet, by the same rule and built the same way, so these
  // lines add up to Unrealised too: by name as the Wallets tab lists them,
  // No wallet last. Its name in full here, where the table cuts it short.
  const walletName = (id, mine) => (id === null ? 'No wallet' : (mine[0].wallet_name ?? `Wallet #${id}`));
  const walletKeys = [...byWallet.keys()].sort((a, b) => {
    if (a === null || b === null) return a === null ? 1 : -1;
    const [x, y] = [nocase(walletName(a, byWallet.get(a).rows)), nocase(walletName(b, byWallet.get(b).rows))];
    return x < y ? -1 : x > y ? 1 : a - b;
  });
  const walletLines = groupLines(byWallet, walletKeys, walletName);

  // The table gets what the lines above it leave. It used to have 3,900 of
  // its own whatever they took, and a long ledger at an old price, its
  // stale-price and move lines included, came to 4,102 and got no reply.
  //
  // The platform and wallet lines are a summary of the table, and the only
  // part of the head that grows with the ledger: one line per wallet, each as
  // long as its name and holdings. Unbounded, 32 wallets of long names pushed
  // the head alone past 4,096 and Telegram refused the reply, and fewer left
  // the table "… and 130 more" with no row in it. So they are kept only while
  // the whole table still fits beside them: the wallet lines go first, then
  // the platform lines, and only with neither is the table cut.
  const tableText = body.join('\n');
  const layouts = [
    // A blank line between the two sets, or "Frullino: 2 trades" read as a
    // fourth platform under "Kamino: 1 trade".
    [...platformLines, ...(platformLines.length && walletLines.length ? [''] : []), ...walletLines],
    platformLines,
    [],
  ];
  const topOf = (extra) => `${[...head, ...extra].join('\n')}\n\n`;
  const fits = (extra) => tableText.length <= TELEGRAM_MAX - visibleLength(topOf(extra)) - MARGIN;
  const top = topOf(layouts.find(fits) ?? []);
  return `${top}<pre>${escHtml(fit(body, TELEGRAM_MAX - visibleLength(top) - MARGIN))}</pre>`;
}

/**
 * Folded as the Wallets tab and SQLite's NOCASE fold a name - ASCII letters
 * only - so the lines come in the order the page lists the wallets.
 */
const nocase = (s) => String(s).replace(/[A-Z]/g, (c) => c.toLowerCase());

// A wallet's name in the table: a dash for none, and cut to 12 characters
// with an ellipsis, the line already carrying six columns on a phone. Its id
// when the name is not to hand, as the page says it.
const WALLET_COLUMN = 12;
function walletLabel(t) {
  if (t.wallet_id == null) return MISSING;
  const name = t.wallet_name ?? `Wallet #${t.wallet_id}`;
  const chars = [...name];
  return chars.length > WALLET_COLUMN ? `${chars.slice(0, WALLET_COLUMN - 1).join('')}…` : name;
}

/** Trim trailing rows rather than let Telegram refuse the whole message. */
function fit(lines, budget) {
  let out = lines.join('\n');
  if (out.length <= budget) return out;
  const kept = [];
  let size = 0;
  for (const line of lines) {
    // Room left for the "... and N more" line.
    if (size + line.length + 1 > budget - 40) break;
    kept.push(line);
    size += line.length + 1;
  }
  return `${kept.join('\n')}\n… and ${lines.length - kept.length} more`;
}

/* ----------------------------------------------------------------- summary */

/**
 * The four figures the page shows above the table on its All tab, from the same
 * function the page uses, so the two cannot drift apart - and under them what is
 * held of each asset, from `holdingTotals`, valued at its own market's price.
 * Over every trade, so headed "all time": the page opens on the current year,
 * and a bare "Summary" read +$2,500 of realized gain beside the page's +$500
 * for 2026, the other $2,000 closed in 2025, with nothing to say why.
 */
export function summaryText(s, held = [], owed = []) {
  const rows = [
    [
      'Realized net gain',
      // Not "$0.00" when nothing has a rate yet: those trades made a real gain
      // that is simply not known in dollars, the distinction the tile makes too.
      // Keyed on closed trades without a dollar result, as on the page:
      // `missingFx` counts open trades too, so it said "not known" with
      // nothing closed and said nothing under a total that was short.
      Number.isFinite(s.netGain)
        ? `${signedUsd(s.netGain)}${s.closedCount > s.valuedCount ? ' (some without a rate)' : ''}`
        : s.closedCount > s.valuedCount
          ? 'not known in dollars yet'
          : MISSING,
    ],
    ['Blended annualized', pct2(s.avgPct)],
    ['Closed trades', String(s.closedCount)],
    [
      'Open positions',
      s.openCount
        ? `${s.openCount}${Number.isFinite(s.deployed) ? ` (${usd(s.deployed)})` : ''}${
            s.deployedMissingFx ? ' (some without a rate)' : ''
          }${
            // Counted: "a short" read the same over three of them.
            s.deployedUnsized
              ? ` (${s.deployedUnsized === 1 ? 'a short' : `${s.deployedUnsized} shorts`} not sold yet left out)`
              : ''
          }`
        : '0',
    ],
    // ETH and cbBTC held now, a line each, totalled as /holding totals them.
    // Only an asset something is held of: a "cbBTC held: 0" line on an ETH
    // ledger would say nothing.
    ...held.map((h) => [
      `${h.ticker} held`,
      `${totalText(h)}${Number.isFinite(h.price) ? ` (${usd(h.total * h.price)})` : ''}`,
    ]),
    // And what the open shorts have to buy back, a line per asset, apart from
    // what is held as /holding keeps it (`shortNow`): listed under Open
    // positions, they had no line of their own here, only the longs' "held".
    // Named for what it is, as /holding's "Short ... to buy back": it is what
    // is owed less any of the loan never sold, and as "ETH owed" a short of 10
    // with 8 sold read "ETH owed: 8.0000 ETH" beside an alert's "Owed now:
    // 10.0000 ETH" for the same trade.
    ...owed.map((h) => [
      `${h.ticker} to buy back`,
      `${totalText(h)}${Number.isFinite(h.price) ? ` (${usd(h.total * h.price)})` : ''}`,
    ]),
  ];

  // Inside a `pre` for the same reason the holdings table is: Telegram draws
  // message text proportionally, so spaces between a label and a figure line
  // nothing up. Width from the longest label, so nothing is padded to fit a
  // column that is not there.
  const w = Math.max(...rows.map(([label]) => label.length)) + 2;
  const body = rows.map(([label, value]) => `${padRight(`${label}:`, w)}${value}`).join('\n');

  // A held line valued at a price the service could not refresh says so, as
  // /holding and /price do: it read "ETH held: 4.0000 ETH ($12,000.00)" at a
  // price three hours old, with nothing to tell it from a fresh one.
  // Over the shorts' lines too, valued at the same prices.
  const lines = [...held, ...owed];
  const markets = [...new Set(lines.filter((h) => Number.isFinite(h.price)).map((h) => h.market))];
  const notes = lines
    .filter((h, i) => Number.isFinite(h.price) && worthSaying(h.ageMs) && lines.findIndex((o) => o.market === h.market) === i)
    .map((h) => `<i>At the ${markets.length > 1 ? `${h.market} price` : 'price'} last fetched ${escHtml(fetchedWhen(h.ageMs))}.</i>`);

  return `<b>Summary, all time</b>\n<pre>${escHtml(body)}</pre>${notes.length ? `\n${notes.join('\n')}` : ''}`;
}

/* -------------------------------------------------------------------- help */

/**
 * `every` is the interval the bot actually sends `/watch` at, in words, which
 * `ETHROUNDTRIP_WATCH_MS` can change; this said "every 20 minutes" regardless.
 */
export function helpText(every = '20 minutes') {
  return [
    '<b>ETH Roundtrip</b>',
    '',
    `/price - ${TICKER_WORDS} now, with 24h, 7d and 30d change`,
    // Open shorts too: /holding lists what each owes, and /summary what they
    // have to buy back, which this left out.
    `/holding - trades still holding ${ASSET_WORDS}, and open shorts, one line each`,
    '/summary - realized gain, annualized, closed, open, held and to buy back',
    `/watch - send the ${TICKER_WORDS} prices every ${every}`,
    '/unwatch - stop the price updates',
  ].join('\n');
}

/* ---------------------------------------------------------------- wrappers */

const CLOSED = 'The ledger is not open.';

/** Someone is waiting on this one, so a minute old is fresh enough. */
export async function priceMessage() {
  return priceText(await marketPrices());
}

/**
 * The same report on the timer, where nobody is waiting. Five minutes is what
 * the alert sweep settles for too, so a report landing near a sweep costs no
 * call at all.
 */
/**
 * How many trades still hold what they bought, by the same test /holding uses.
 * /watch reports only while this is above zero: the prices every twenty
 * minutes is for deciding when to sell, and with nothing held there is
 * nothing to decide. Null when the ledger cannot be read, so a caller can
 * tell "none" from "unknown".
 */
export function holdingCount(userId) {
  if (!db.open) return null;
  try {
    return heldRows(userId).length;
  } catch (err) {
    console.error('Could not count the open positions:', err.message);
    return null;
  }
}

export async function watchMessage() {
  return priceText(await marketPrices({ maxAgeMs: 300_000 }));
}

export async function holdingMessage(userId) {
  if (!db.open) return CLOSED;
  let rows;
  try {
    rows = heldRows(userId);
  } catch (err) {
    // A refused statement is not a reason to say nothing back. The command was
    // asked in a chat, and silence there reads as a broken bot.
    console.error('Could not read the open positions:', err.message);
    return 'Could not read the ledger just now. Try again in a moment.';
  }
  // Only the markets held: an ETH-only ledger has no reason to wait on BTC.
  const markets = [...new Set(rows.map(marketOf))];
  const quotes = markets.length ? await marketPrices({ markets }) : {};
  const prices = Object.fromEntries(MARKETS.map((m) => [m, quotes[m]?.price ?? null]));
  const ages = Object.fromEntries(MARKETS.map((m) => [m, quotes[m]?.ageMs ?? null]));
  // Not asked for without a price: every figure is a dash then, and today's
  // rate is provisional until the ECB publishes, so asking goes to the network
  // and held the reply back for nothing.
  const priced = markets.some((m) => Number.isFinite(prices[m]));
  return holdingText(rows, prices, priced ? await ratesToday(rows) : {}, { ages });
}

/**
 * Today's rate for every coin the rows were borrowed in that is not a dollar,
 * from the same cached ECB lookup the page asks `/api/fx/rate` for. A coin
 * whose rate cannot be had is left out, and its trades fall back to their
 * stored rates.
 */
async function ratesToday(rows) {
  const coins = [...new Set(rows.map((t) => t.borrow_currency).filter((c) => !isUsdPegged(c)))];
  const today = todayISO();
  const out = {};
  for (const c of coins) {
    try {
      const hit = await resolveRate(c, today);
      if (Number.isFinite(hit?.rate) && hit.rate > 0) out[c] = hit.rate;
    } catch {
      // `resolveRate` answers null rather than throwing; this is belt and braces
      // so a chat command is never left without a reply.
    }
  }
  return out;
}

/**
 * Named for the message rather than the figures, because `lib/calc.js` already
 * exports a `summaryReport` that means something else.
 */
export async function summaryMessage(userId) {
  if (!db.open) return CLOSED;
  let summary;
  let held;
  let owed;
  try {
    summary = summarize(prepare('SELECT * FROM trades WHERE user_id = ?').all(userId));
    const rows = heldRows(userId);
    held = heldTotals(rows);
    owed = heldTotals(rows, shortNow);
  } catch (err) {
    console.error('Could not read the ledger for a summary:', err.message);
    return 'Could not read the ledger just now. Try again in a moment.';
  }
  // The price of each market something is held in, to value it; a market the
  // service cannot price leaves the quantity standing alone.
  const markets = [...new Set([...held, ...owed].map((h) => h.market))];
  const quotes = markets.length ? await marketPrices({ markets }) : {};
  const priced = (h) => ({ ...h, price: quotes[h.market]?.price ?? null, ageMs: quotes[h.market]?.ageMs });
  return summaryText(summary, held.map(priced), owed.map(priced));
}

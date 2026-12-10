/**
 * Finding a trade's transactions on Etherscan: the hash of each stage, for
 * Wallets > Onchain Data. Server-only, like the price and rate fetchers: it
 * holds an API key, and the browser is served `lib/` wholesale.
 *
 * Every stage of a loop moves the trade's stablecoin into or out of its
 * wallet - the loan arrives, the purchase spends it, the sale brings it back,
 * the repayment sends it - so a stage's transaction is the one carrying that
 * ERC-20 transfer, on or about the stage's day, for about its amount. One
 * request lists every token transfer of the wallet over the stage's days
 * (`account/tokentx`, between two blocks looked up by time) and the rest is
 * worked out here.
 *
 * A token is known by its contract, never its symbol. Wallets are sent fake
 * tokens named like real ones to plant look-alike entries in their history
 * (address poisoning): the wallet these were written against holds an
 * "ÚЅDС" transfer of 10,000 beside its real USDC ones.
 *
 * The amount alone does not settle it either. Two loops run the same evening
 * each borrowed exactly 30,000 EURC and each swapped exactly 30,000 EURC for
 * WETH. The purchase is told apart by the asset it brought in (12.649134 WETH
 * against a typed 12.6491), the loan by being the last one before that
 * purchase, the repayment by being the first after the sale, and a hash
 * already linked to that stage of another trade is never offered again.
 * Whatever is left tied is still answered, with how many others fitted, so
 * the card can say to check it.
 */
import { setting } from './env.js';
import { etherscanKey, solanaNode } from './config.js';
import { assetOf, parseDate, isShort, isUsdPegged, ASSET_META, cents, qtyAsPrinted } from './lib/calc.js';
import { NETWORK_META, networkOf, isSolana } from './lib/address.js';
import { NodeError, nodeFor, nodeReceipt, nodeTransfersBetween } from './chainnode.js';
import { SolanaError, NATIVE_SOL, solanaRows, solanaTx, hideSolana } from './solana.js';
import { n2, fmtDate } from './format.js';
import { keep } from './bounded.js';

export const TX_STAGES = ['borrow', 'buy', 'sell', 'repay'];

// Each chain's contracts, lowercase as Etherscan writes them; a coin can
// have two on a rollup (native USDC and the bridged USDC.e), and a coin with
// none there (EURC on Arbitrum) cannot be searched on it. Ethereum's and
// Arbitrum's were each checked against Etherscan's own token record (symbol
// and decimals) on 25 Nov 2026. Base's and Optimism's could not be: the free
// plan refuses those chains (`UNSUPPORTED` below), so they are the published
// addresses, to be checked the first time a plan that covers them is used.
const STABLE = {
  ethereum: {
    DAI: ['0x6b175474e89094c44da98b954eedeac495271d0f'],
    EURC: ['0x1abaea1f7c830bd89acc67ec4af516284b1bc33c'],
    GHO: ['0x40d16fc0246ad3160ccc09b8d0d3a2cd28ae6c2f'],
    USDC: ['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'],
    USDT: ['0xdac17f958d2ee523a2206206994597c13d831ec7'],
  },
  arbitrum: {
    DAI: ['0xda10009cbd5d07dd0cecc66161fc93d7c9000da1'],
    GHO: ['0x7dff72693f6a4149b17e7c6314655f6a9f7c8b33'],
    USDC: ['0xaf88d065e77c8cc2239327c5edb3a432268e5831', '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8'],
    USDT: ['0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9'],
  },
  base: {
    DAI: ['0x50c5725949a6f0c72e6c4a641f24049a917db0cb'],
    EURC: ['0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42'],
    USDC: ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'],
  },
  optimism: {
    DAI: ['0xda10009cbd5d07dd0cecc66161fc93d7c9000da1'],
    USDC: ['0x0b2c639c533813f4aa9d7837caf62653d097ff85', '0x7f5c764cbc14f9669b88837ca1490cca17c31607'],
    USDT: ['0x94b008aa00579c1307b0ef2c499ad98a8ce58e58'],
  },
  // Mints, in their own case: base58 is never folded. Each read on chain
  // (getAccountInfo: an SPL mint, 6 places) on 25 Nov 2026.
  solana: {
    USDC: ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
    USDT: ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'],
    EURC: ['HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr'],
  },
};

// What a purchase brings in and a sale sends out, per chain. ETH is swapped
// as WETH by the aggregators these loops use; a swap of native ETH moves no
// token, so it simply has no asset leg to compare, for every candidate alike.
const ASSET_TOKEN = {
  ethereum: {
    eth: ['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'],
    cbbtc: ['0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf'],
    wbtc: ['0x2260fac5e5542a773aa44fbcfedf7c193bc2c599'],
  },
  arbitrum: {
    eth: ['0x82af49447d8a07e3bd95bd0d56f35241523fbab1'],
    cbbtc: ['0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf'],
    wbtc: ['0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f'],
  },
  base: {
    eth: ['0x4200000000000000000000000000000000000006'],
    cbbtc: ['0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf'],
  },
  optimism: {
    eth: ['0x4200000000000000000000000000000000000006'],
    wbtc: ['0x68f180fcce6836688e9084f035309e29bf0a2095'],
  },
  // SOL is one row, `NATIVE_SOL`, its lamports and wSOL together (solana.js);
  // PSOL is its own mint, 9 places, CoinGecko's record of it and the chain
  // agreeing on 25 Nov 2026. ETH, cbBTC and WBTC are Solana tokens too, 8
  // places each, read on chain and in Jupiter's token list on 7 Dec 2026
  // (Portal's ETH and WBTC, Coinbase's cbBTC): without them a purchase of one
  // on Jupiter was no swap to the repayment search, which stored it as the
  // repayment.
  solana: {
    sol: [NATIVE_SOL],
    psol: ['pSo1f9nQXWgXibFtKf7NWYxb5enAM4qfP6UJSiXRQfL'],
    eth: ['7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs'],
    cbbtc: ['cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij'],
    wbtc: ['3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh'],
  },
};

// Places per contract, for transfers read from a node or a receipt, which
// carry none. Ethereum's and Arbitrum's as Etherscan's token records give
// them, Base's and Optimism's read from the contracts themselves (symbol and
// decimals), on 25 Nov 2026.
const DECIMALS = {
  '0x6b175474e89094c44da98b954eedeac495271d0f': 18, // DAI, Ethereum
  '0x1abaea1f7c830bd89acc67ec4af516284b1bc33c': 6, // EURC, Ethereum
  '0x40d16fc0246ad3160ccc09b8d0d3a2cd28ae6c2f': 18, // GHO, Ethereum
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 6, // USDC, Ethereum
  '0xdac17f958d2ee523a2206206994597c13d831ec7': 6, // USDT, Ethereum
  '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 18, // WETH, Ethereum
  '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599': 8, // WBTC, Ethereum
  '0x7dff72693f6a4149b17e7c6314655f6a9f7c8b33': 18, // GHO, Arbitrum
  '0xaf88d065e77c8cc2239327c5edb3a432268e5831': 6, // USDC, Arbitrum
  '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8': 6, // USDC.e, Arbitrum
  '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9': 6, // USDT, Arbitrum
  '0x82af49447d8a07e3bd95bd0d56f35241523fbab1': 18, // WETH, Arbitrum
  '0x2f2a2543b76a4166549f7aab2e75bef0aefc5b0f': 8, // WBTC, Arbitrum
  '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': 6, // USDC, Base
  '0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42': 6, // EURC, Base
  '0x50c5725949a6f0c72e6c4a641f24049a917db0cb': 18, // DAI, Base
  '0x0b2c639c533813f4aa9d7837caf62653d097ff85': 6, // USDC, Optimism
  '0x7f5c764cbc14f9669b88837ca1490cca17c31607': 6, // USDC.e, Optimism
  '0x94b008aa00579c1307b0ef2c499ad98a8ce58e58': 6, // USDT, Optimism
  '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1': 18, // DAI, Optimism
  '0x4200000000000000000000000000000000000006': 18, // WETH, Base and Optimism
  '0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf': 8, // cbBTC
  '0x68f180fcce6836688e9084f035309e29bf0a2095': 8, // WBTC, Optimism
};

// Chains Etherscan said the key's plan does not cover ("Free API access is not
// supported for this chain"), until when: asked again an hour on, so a plan
// upgraded meanwhile is noticed, and not on every stage of a scan before then.
const UNSUPPORTED = new Map();
const UNSUPPORTED_MS = 3_600_000;
const unsupportedReason = (network, why = null) =>
  `${why ?? `Etherscan's free plan does not cover ${NETWORK_META[network].label}, and no ${NETWORK_META[network].label} node is set (${network.toUpperCase()}_RPC_URL in config.env).`} ` +
  `Paste the hash from ${new URL(NETWORK_META[network].txExplorer).host} instead.`;

const RULE = {
  borrow: { dir: 'in', date: 'borrow_date', amount: 'borrow_amount', noun: 'loan' },
  buy: { dir: 'out', date: 'buy_date', amount: 'buy_amount', qty: 'buy_eth', qtyDir: 'in', noun: 'purchase' },
  sell: { dir: 'in', date: 'sell_date', amount: 'sell_amount', qty: 'sell_eth', qtyDir: 'out', noun: 'sale' },
  repay: { dir: 'out', date: 'repay_date', amount: 'repay_amount', noun: 'repayment' },
};

/** What a stage needs before it can be searched: its day and its amount. */
export const stageRecorded = (t, stage) => Boolean(t[RULE[stage].date]) && Number(t[RULE[stage].amount]) > 0;

/**
 * The stage whose transaction settles a tie for this one: the loan is the
 * last before its purchase, the repayment the first after its sale. A short's
 * run the other way: its loan is the last before its sale, its repayment the
 * first after its rebuy (`anchorsOf`).
 */
export const ANCHOR = { borrow: 'buy', repay: 'sell' };
const SHORT_ANCHOR = { borrow: 'sell', repay: 'buy' };

/** The anchors for this trade's side. */
export const anchorsOf = (t) => (isShort(t) ? SHORT_ANCHOR : ANCHOR);

/**
 * Whether a transaction's time is within a stage's own days: its date, a day
 * either side (the date typed is local, the chain keeps UTC). The search
 * reads a loan's window out to its purchase's day, to settle ties against
 * it, but a loan is only ever one of its own days; held to nothing, a loan
 * days off its date was linked, and the audit, holding it to this, called it
 * wrong.
 */
export function withinStageDays(t, stage, at) {
  const day = parseDate(t[RULE[stage].date]);
  return day !== null && at >= day - DAY && at < day + 2 * DAY;
}

/**
 * The fields a stored hash was found from: a change to any of them clears it.
 * A loan's or repayment's includes its anchor's, which set its window and
 * decided its ties: a loan found while the purchase's quantity was mistyped
 * stayed linked to the other loop's loan once the quantity was put right.
 */
export function txBasis(stage, t = null) {
  const own = (r) => [r.date, r.amount, r.qty].filter(Boolean);
  const anchor = anchorsOf(t)[stage];
  return [...own(RULE[stage]), ...(anchor ? own(RULE[anchor]) : []), 'wallet_id', 'borrow_currency', 'asset', 'side'];
}

const DAY = 86_400_000;
// The free tier allows three calls a second, and refused one call in three
// spaced 250 ms apart; 400 ms leaves room, and a refusal for the rate is
// tried again, twice, after a second.
const GAP_MS = 400;
const RATE_RETRIES = 2;
const TIMEOUT_MS = 10_000;
const PAGE = 1000;
const MAX_PAGES = 10;
// Within 1% of the typed amount, or a cent: the typed figure is the card's,
// and a transfer carries more places (30,001.094107 for 30,001.09).
const TOLERANCE = 0.01;
const NEAR = 0.0005;

const BASE = () => setting('ETHERSCAN_URL') || 'https://api.etherscan.io/v2/api';

/** Any text leaving this module, with the key taken out of it. */
const redact = (text, key) => {
  const s = String(text ?? '');
  return key ? s.split(key).join('<key>') : s;
};

/**
 * A search that could not be done, and what kind of failure it was, for the
 * page's Get onchain data to act on: `setup` (no key, or the key refused) ends
 * a scan at once, `busy` (the rate limit, a timeout, no answer, an answer that
 * is not Etherscan's) is waited out and tried again, and `unsupported` (a chain
 * the key's plan does not cover: Base and Optimism on the free one) skips that
 * wallet's stages. A stage simply not found is no error and has no kind.
 */
class EtherscanError extends Error {
  constructor(message, kind = 'busy') {
    super(message);
    this.kind = kind;
  }
}

// One request at a time, spaced: two cards searched at once would otherwise
// fire six calls in a burst and the free tier refuses the sixth.
let queue = Promise.resolve();
let lastAt = 0;

async function call(params, key) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await callOnce(params, key);
    } catch (err) {
      if (!(err instanceof RateLimited) || attempt >= RATE_RETRIES) throw err;
      await new Promise((r) => setTimeout(r, 1100));
    }
  }
}

class RateLimited extends EtherscanError {}

function callOnce(params, key) {
  const run = queue.then(async () => {
    const wait = lastAt + GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastAt = Date.now();
    const url = new URL(BASE());
    for (const [k, v] of Object.entries({ chainid: 1, ...params, apikey: key })) url.searchParams.set(k, String(v));
    let res;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new EtherscanError(
        err?.name === 'TimeoutError' ? 'Etherscan did not answer in time. Try again.' : 'Etherscan could not be reached. Try again.',
      );
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw new EtherscanError(`Etherscan answered ${res.status} with something that is not its JSON. Try again.`);
    }
    if (body?.status === '1') return body.result;
    // The proxy module (a receipt, a block) answers as JSON-RPC does.
    if (body && 'jsonrpc' in body) {
      if (body.error) throw new EtherscanError(`Etherscan answered: ${redact(body.error.message ?? 'an error', key).slice(0, 160)}`);
      return body.result;
    }
    // "No transactions found" is an empty answer, not a failure.
    if (Array.isArray(body?.result) && /no transactions found/i.test(body?.message ?? '')) return [];
    const said = String(body?.result ?? body?.message ?? `status ${res.status}`);
    if (/not supported for this chain|upgrade your api plan/i.test(said)) {
      throw new EtherscanError(said, 'unsupported');
    }
    if (/invalid api key|missing\/invalid api key/i.test(said)) {
      throw new EtherscanError('Etherscan refused the ETHERSCAN_API_KEY in config.env.', 'setup');
    }
    // Per second or per day: "Max calls per sec rate limit reached", "Max daily limit reached".
    if (/rate limit|limit reached/i.test(said)) throw new RateLimited("Etherscan's rate limit was reached. Try again in a moment.");
    throw new EtherscanError(`Etherscan answered: ${redact(said, key).slice(0, 160)}`);
  });
  queue = run.catch(() => {});
  return run;
}

const ts = (ms) => Math.floor(ms / 1000);

// A block for a time an hour or more past never changes, so it is asked for
// once per process. And a wallet's transfers over a window are kept for two
// minutes: the four stages of a trade mostly search the same days, and
// finding all four was twelve calls where it is now about five.
//
// What is kept of a wallet or a transaction is kept per account (`scope`, the
// trade's owner), never shared between accounts: two accounts can save the
// same address, and a search or a check served from another account's read
// answered in milliseconds and asked nothing, where one never made took the
// calls - which told an account that someone else holds that wallet, which
// days of it they search and which transactions they have checked. A block
// for a time is the chain's alone and stays shared.
const blocks = new Map();
// Capped (bounded.js): each new day searched on a chain added two for good.
const BLOCKS_MAX = 5000;
const transfers = new Map();
const TRANSFERS_MS = 120_000;

// Per chain: a block number on Arbitrum is no block on Ethereum.
async function blockAt(chainid, ms, closest, key) {
  const k = `${chainid}:${ts(ms)}:${closest}`;
  if (blocks.has(k)) return blocks.get(k);
  const n = Number(await call({ chainid, module: 'block', action: 'getblocknobytime', timestamp: ts(ms), closest }, key));
  if (!Number.isSafeInteger(n)) throw new EtherscanError('Etherscan gave no block for that day.');
  if (ms < Date.now() - 3_600_000) keep(blocks, k, n, BLOCKS_MAX);
  return n;
}

async function transfersBetween(chainid, address, fromMs, toMs, key, scope) {
  const startblock = await blockAt(chainid, fromMs, 'after', key);
  const endblock = await blockAt(chainid, toMs, 'before', key);
  const k = `${scope ?? ''}:${chainid}:${lower(address)}:${startblock}:${endblock}`;
  const kept = transfers.get(k);
  if (kept && Date.now() - kept.at < TRANSFERS_MS) return kept.rows;
  const out = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const rows = await call(
      { chainid, module: 'account', action: 'tokentx', address, startblock, endblock, sort: 'asc', page, offset: PAGE },
      key,
    );
    if (!Array.isArray(rows)) throw new EtherscanError('Etherscan answered without a list of transfers.');
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  for (const [old, v] of transfers) if (Date.now() - v.at >= TRANSFERS_MS) transfers.delete(old);
  transfers.set(k, { at: Date.now(), rows: out });
  return out;
}

/**
 * A wallet's transfers on a chain read from its node, of every contract this
 * file knows there, so the trade's other stages and the other trades on that
 * chain are served from the same read. Read a UTC day at a time and kept by
 * day: a day read an hour or more after it ended never changes, so it is read
 * once per process; any other read is kept two minutes, as Etherscan's
 * answers are. A trade's
 * four stages, searched one after another, share their days. Per account
 * (`scope`), as Etherscan's are.
 */
const nodeDays = new Map();
// Capped (bounded.js): a settled day was kept for good, one per wallet and
// day ever searched, with its transfers.
const NODE_DAYS_MAX = 5000;

async function nodeRows(network, address, fromMs, toMs, scope) {
  const contracts = [...new Set([...Object.values(STABLE[network] ?? {}), ...Object.values(ASSET_TOKEN[network] ?? {})].flat())];
  const rows = [];
  for (let day = Math.floor(fromMs / DAY) * DAY; day <= toMs; day += DAY) {
    const k = `${scope ?? ''}:${network}:${lower(address)}:${day}`;
    const kept = nodeDays.get(k);
    let dayRows;
    // Kept for good only if it was read once the day had settled. Judged by
    // the clock now, a day read at 10:00 - up to 09:59 - was kept from 01:00
    // the next morning on, and a sale made that afternoon was never seen: the
    // search said it found none, or took another transfer for it.
    if (kept && (kept.settled || Date.now() - kept.at < TRANSFERS_MS)) dayRows = kept.rows;
    else {
      const at = Date.now();
      dayRows = await nodeTransfersBetween(network, address, day, Math.min(day + DAY - 1000, at - 60_000), contracts, DECIMALS);
      keep(nodeDays, k, { at, settled: day + DAY < at - 3_600_000, rows: dayRows }, NODE_DAYS_MAX);
    }
    rows.push(...dayRows);
  }
  return rows.filter((r) => Number(r.timeStamp) * 1000 >= fromMs && Number(r.timeStamp) * 1000 <= toMs);
}

/**
 * A Solana wallet's rows over a window, kept two minutes as Etherscan's
 * answers are: a trade's four stages mostly search the same days, and each
 * listing of the wallet's signatures is a call of its own. The transactions
 * themselves are kept for good (solana.js). Per account (`scope`), as
 * Etherscan's are.
 */
const solanaWindows = new Map();

/** `{ rows, unread }`, as `solanaRows` answers. */
async function solanaWindow(address, fromMs, toMs, scope) {
  const k = `${scope ?? ''}:${address}:${fromMs}:${toMs}`;
  const kept = solanaWindows.get(k);
  if (kept && Date.now() - kept.at < TRANSFERS_MS) return kept.read;
  const read = await solanaRows(address, fromMs, toMs, scope);
  for (const [old, v] of solanaWindows) if (Date.now() - v.at >= TRANSFERS_MS) solanaWindows.delete(old);
  solanaWindows.set(k, { at: Date.now(), read });
  return read;
}

/**
 * What a Solana search could not read, as a sentence for its note: a
 * transaction newer than solana.js reads is skipped, and may be the one the
 * stage needs, so a stage not found says so rather than only "no transfer".
 */
function unreadText(unread, noun) {
  if (!unread.length) return '';
  const versions = [...new Set(unread.map((u) => u.version).filter((v) => v != null))].sort((a, b) => a - b);
  const which = versions.length ? `version ${versions.join(' and ')}` : 'a newer version';
  const count = unread.length === 1 ? 'One transaction' : `${unread.length} transactions`;
  return ` ${count} in those days could not be read (Solana transaction ${which}, newer than this app reads); ${unread.length === 1 ? 'it' : 'one'} may be this ${noun}.`;
}

/**
 * The days searched for a stage: its own, a day either side - the date typed
 * is the reader's local day and the chain keeps UTC - and, for the loan and
 * the repayment, the purchase or sale they are told apart by when it is
 * within a week. Never past now.
 */
function windowOf(t, stage) {
  const day = (iso) => parseDate(iso);
  const own = day(t[RULE[stage].date]);
  let from = own;
  let to = own;
  // Out to the anchor's day: a long's purchase or sale, a short's sale or rebuy.
  const anchorDay = day(t[RULE[anchorsOf(t)[stage]]?.date] ?? null);
  if (stage === 'borrow' && anchorDay !== null && anchorDay >= own && anchorDay - own <= 7 * DAY) to = anchorDay;
  if (stage === 'repay' && anchorDay !== null && anchorDay <= own && own - anchorDay <= 7 * DAY) from = anchorDay;
  return { from: from - DAY, to: Math.min(to + 2 * DAY - 1000, Date.now() - 60_000) };
}

const lower = (s) => String(s ?? '').toLowerCase();
// How a chain's hashes, addresses and contracts are compared: folded on the
// EVM chains, where Etherscan writes them lowercase and a checksum is only
// capitals; exactly on Solana, whose base58 capitals are part of the value.
const foldFor = (network) => (isSolana(network) ? (s) => String(s ?? '') : lower);
const amountOf = (row) => Number(row.value) / 10 ** Number(row.tokenDecimal);

/**
 * What a stage's transfer moves for this trade, and how it is told apart.
 * Every stage of a long, and a short's sale and rebuy, move the coin: matched
 * to the cent. A short's loan and repayment move its asset instead - WETH,
 * cbBTC, WBTC, SOL (one row, lamports and wSOL together), PSOL - matched to the asset's own last
 * place, and what ranks a transfer after a plain one is a stablecoin moving
 * in it (a sale or a rebuy), where for a long it is an asset.
 */
function legOf(t, stage, network) {
  if (shortLoanLeg(t, stage)) {
    const { ticker, dp } = ASSET_META[assetOf(t)];
    return {
      tokens: ASSET_TOKEN[network]?.[assetOf(t)] ?? [],
      label: ticker,
      floor: 10 ** -dp,
      shown: (v) => v.toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp }),
      others: Object.values(STABLE[network] ?? {}).flat(),
      asset: true,
    };
  }
  return {
    tokens: STABLE[network]?.[t.borrow_currency] ?? [],
    label: t.borrow_currency,
    floor: 0.01,
    shown: n2,
    others: Object.values(ASSET_TOKEN[network] ?? {}).flat(),
    asset: false,
  };
}

/**
 * How much of the coin one transaction moves the stage's way, as near the
 * typed amount as it can be read: its legs added up, or one of them. A swap
 * on a split route pays in more than one transfer - Uniswap's router took
 * 18,000 and 12,000 for a 30,000 purchase - and read leg by leg no leg fitted,
 * so the purchase was not found and the repayment was stored in its place.
 * One leg alone still counts, for a transaction that also pays someone else.
 */
function coinMoved(legs, want) {
  const amounts = legs.map(amountOf);
  if (!amounts.length) return null;
  const sum = amounts.reduce((a, b) => a + b, 0);
  return [sum, ...amounts].sort((a, b) => Math.abs(a - want) - Math.abs(b - want))[0];
}

/**
 * Every recorded purchase and sale on a wallet's trades, the trade's own
 * included, whether or not its hash is stored yet: what a loan or repayment
 * is ruled against (`recordedSwap`), by the search (server.js's
 * `walletSwaps`) and the audit alike. Pure.
 */
export function swapsOf(trades) {
  return trades.flatMap((t) =>
    ['buy', 'sell']
      .filter((st) => stageRecorded(t, st) && Number(t[`${st}_eth`]) > 0)
      .map((st) => ({
        stage: st, amount: Number(t[`${st}_amount`]), qty: Number(t[`${st}_eth`]), asset: assetOf(t), coin: t.borrow_currency, trade: t,
      })),
  );
}

/**
 * The recorded purchase or sale (`swapsOf`) a loan's or repayment's
 * transaction is, or null: coin out with the asset in, about a purchase's
 * amount and quantity, is that purchase. A repayment searched before its own
 * purchase stored the purchase as the repayment, and the purchase was then
 * never found; one searched before another loop's purchase, that loop's.
 * A short's loan brings its asset in, as a purchase does, and its repayment
 * sends it out, as a sale does: those are the swaps it could be taken for,
 * matched by quantity and then by the coin leg. `sameTx` is the transaction's
 * rows, `amount` its coin moved the stage's way, `at` its time. Pure.
 */
function recordedSwap(t, stage, network, w, sameTx, amount, at, swaps) {
  const r = RULE[stage];
  const lower = foldFor(network);
  const leg = legOf(t, stage, network);
  const swapStage = leg.asset ? (r.dir === 'in' ? 'buy' : 'sell') : r.dir === 'out' ? 'buy' : 'sell';
  const swapIn = RULE[swapStage].qtyDir === 'in';
  const sumOf = (list, inward) =>
    sameTx
      .filter((x) => list.includes(lower(x.contractAddress)))
      .filter((x) => (inward ? lower(x.to) === w : lower(x.from) === w))
      .reduce((sum, x) => sum + amountOf(x), 0);
  const cent = (a, b) => Math.abs(a - b) < 0.005;
  return (
    swaps.find((sw) => {
      if (sw.stage !== swapStage) return false;
      // Its coin leg in the swap's own coin, which may not be this trade's.
      if (leg.asset) {
        if (sw.asset !== assetOf(t) || Math.abs(amount - sw.qty) / sw.qty > 0.005) return false;
        const coin = sumOf(STABLE[network]?.[sw.coin ?? t.borrow_currency] ?? [], !swapIn);
        return coin > 0 && Math.abs(coin - sw.amount) <= Math.max(0.01, sw.amount * TOLERANCE);
      }
      // A long's loan or repayment moves its own coin: only a swap in it compares.
      if ((sw.coin ?? t.borrow_currency) !== t.borrow_currency) return false;
      if (Math.abs(amount - sw.amount) > Math.max(0.01, sw.amount * TOLERANCE)) return false;
      const theirs = sumOf(ASSET_TOKEN[network]?.[sw.asset] ?? [], swapIn);
      if (theirs > 0) return Math.abs(theirs - sw.qty) / sw.qty <= 0.005;
      // No asset token at all: ETH bought or sold as native ETH moves none
      // on its side, so a purchase paid out in ETH read as a plain transfer of
      // the coin - a repayment searched first stored it, the purchase was then
      // never found, and the audit called the repayment OK. Such a swap is
      // known by its coin to the cent on its own days instead - not by the
      // 1% a loan is matched within, which a repayment of the same loop meets
      // too - unless this stage says the same cent, when it may be either.
      return (
        sw.asset === 'eth' &&
        !isSolana(network) &&
        !sameTx.some((x) => leg.others.includes(lower(x.contractAddress))) &&
        cent(amount, sw.amount) &&
        !cent(amount, Number(t[r.amount])) &&
        withinStageDays(sw.trade, sw.stage, at)
      );
    }) ?? null
  );
}

/**
 * The transfers that could be this stage, best first. Ranked by the amount
 * first - anything within 0.05% or a cent of the typed one counts as exact
 * (`near`), the rest by how far off they are - and only then, for a purchase
 * or sale, by how far the asset leg of the same transaction is from the typed
 * quantity. Added into one score, a sale with no WETH leg at all (swapped
 * through aEthWETH, say) lost to another trade's sale 0.08% off whose WETH leg
 * happened to fit. Pure, over rows already fetched.
 */
function candidates(rows, t, stage, wallet, claimed, swaps = []) {
  const r = RULE[stage];
  const network = networkOf(wallet);
  const lower = foldFor(network);
  const leg = legOf(t, stage, network);
  const tokens = leg.tokens;
  const want = Number(t[r.amount]);
  const w = lower(wallet.address);
  const assetTokens = ASSET_TOKEN[network]?.[assetOf(t)] ?? [];
  const wantQty = r.qty ? Number(t[r.qty]) : null;
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    if (!tokens.includes(lower(row.contractAddress))) continue;
    if (r.dir === 'in' ? lower(row.to) !== w : lower(row.from) !== w) continue;
    // A transaction at a time, its legs read together (`coinMoved`).
    if (seen.has(lower(row.hash))) continue;
    seen.add(lower(row.hash));
    if (claimed.has(lower(row.hash))) continue;
    if (!withinStageDays(t, stage, Number(row.timeStamp) * 1000)) continue;
    const sameTx = rows.filter((x) => lower(x.hash) === lower(row.hash));
    const legs = sameTx
      .filter((x) => tokens.includes(lower(x.contractAddress)))
      .filter((x) => (r.dir === 'in' ? lower(x.to) === w : lower(x.from) === w));
    const amount = coinMoved(legs, want);
    const off = Math.abs(amount - want);
    if (!(off <= Math.max(leg.floor, want * TOLERANCE))) continue;
    const byAmount = off <= Math.max(leg.floor, want * NEAR) ? 0 : off / want;
    let byQty = 0;
    if (!r.qty) {
      // A loan or repayment moves the coin and nothing else back. A
      // transaction that also moves the same coin the other way is a swap
      // within it - USDC to USDC.e on a rollup, 20,001.5 out and 20,001.5 in -
      // and was taken for the repayment that followed it. One that moves the
      // asset ranks after a plain transfer rather than being ruled out: a
      // loan can be taken in the transaction that supplies its collateral,
      // and a repayment in the one that withdraws it.
      const back = sameTx
        .filter((x) => tokens.includes(lower(x.contractAddress)))
        .filter((x) => (r.dir === 'in' ? lower(x.from) === w : lower(x.to) === w))
        .reduce((sum, x) => sum + amountOf(x), 0);
      if (back >= amount / 2) continue;
      // But not a recorded purchase or sale, of this trade or another on the
      // wallet (`swaps`, read by the caller; one already stored is `claimed`).
      if (recordedSwap(t, stage, network, w, sameTx, amount, Number(row.timeStamp) * 1000, swaps)) continue;
      byQty = sameTx.some((x) => leg.others.includes(lower(x.contractAddress))) ? 1 : 0;
    }
    if (wantQty > 0) {
      // The asset leg of the same transaction, in the stage's direction; none
      // (a native ETH swap) ranks after any that has one.
      const leg = sameTx
        .filter((x) => assetTokens.includes(lower(x.contractAddress)))
        .filter((x) => (r.qtyDir === 'in' ? lower(x.to) === w : lower(x.from) === w))
        .reduce((s, x) => s + amountOf(x), 0);
      byQty = leg > 0 ? Math.abs(leg - wantQty) / wantQty : Infinity;
    }
    out.push({ hash: lower(row.hash), at: Number(row.timeStamp) * 1000, amount, byAmount, byQty });
  }
  return out.sort((a, b) => a.byAmount - b.byAmount || cmp(a.byQty, b.byQty) || a.at - b.at);
}

const cmp = (a, b) => (a === b ? 0 : a - b);
const same = (a, b) => a === b || Math.abs(a - b) <= SAME;

// Scores this close are the same fit: 1e-6 is a hundredth of a cent on 10,000.
const SAME = 1e-6;

/** The best fit for a stage, or null, with how many others fitted as well. */
function pick(rows, t, stage, wallet, claimed, own = {}, elsewhere = new Set(), swaps = []) {
  const lower = foldFor(networkOf(wallet));
  // Not the trade's own other stages (`elsewhere`) - its purchase was stored
  // as its repayment - but only here: the purchase or sale worked out below
  // to settle a tie is looked for among them, as it should be.
  const list = candidates(rows, t, stage, wallet, claimed, swaps).filter((c) => !elsewhere.has(c.hash));
  if (!list.length) return null;
  let tied = list.filter((c) => same(c.byAmount, list[0].byAmount) && same(c.byQty, list[0].byQty));
  if (tied.length > 1) {
    // The loan is the last one before its purchase, the repayment the first
    // after its sale; anything else, the one nearest the day typed. The
    // purchase or sale is the trade's own stored one when it has one - a hash
    // pasted after checking it is the purchase, where a fresh guess may be
    // the other loop's - and otherwise found here, and a guess it was passes
    // its doubt on: the loan it settles is no surer than it.
    const anchorStage = anchorsOf(t)[stage];
    let anchor = null;
    if (anchorStage && stageRecorded(t, anchorStage)) {
      const kept = own[anchorStage] && rows.find((x) => lower(x.hash) === own[anchorStage]);
      anchor = kept ? { at: Number(kept.timeStamp) * 1000, others: 0 } : pick(rows, t, anchorStage, wallet, claimed, own);
    }
    if (anchor) {
      const ordered =
        stage === 'borrow'
          ? tied.filter((c) => c.at <= anchor.at).sort((a, b) => b.at - a.at)
          : tied.filter((c) => c.at >= anchor.at).sort((a, b) => a.at - b.at);
      if (ordered.length) return { ...ordered[0], others: anchor.others };
    }
    const noon = parseDate(t[RULE[stage].date]) + DAY / 2;
    tied = [...tied].sort((a, b) => Math.abs(a.at - noon) - Math.abs(b.at - noon));
  }
  return { ...tied[0], others: tied.length - 1 };
}

/**
 * Search Etherscan for one stage of a trade. `wallet` is the trade's
 * (`{ name, address, network }`); `claimed` is the set of hashes other
 * trades hold, at any stage - a hash is one stage of one trade, and another
 * trade's purchase was offered as this one's repayment when only the same
 * stage was excluded; `own` the trade's own pasted hashes, by stage;
 * `elsewhere` every hash the trade holds at its other stages, never this
 * stage's answer; `swaps` the purchases and sales recorded on the wallet,
 * `{ stage, amount, qty, asset }`, none of which is a loan or repayment.
 * Answers `{ found: true, hash, at, amount, others }` or
 * `{ found: false, reason, kind }` (`kind` as `EtherscanError`'s, none for a
 * stage not found), never throws: a search that could not be done
 * is a result the card shows.
 */
export async function findStageTx(t, stage, wallet, claimed = new Set(), own = {}, elsewhere = new Set(), swaps = []) {
  const network = networkOf(wallet);
  const chain = NETWORK_META[network];
  const solana = isSolana(network);
  // A chain read from its node needs no Etherscan key; Solana needs its own.
  const node = nodeFor(network);
  const { key, reason } = solana ? { key: null, reason: solanaNode().reason } : etherscanKey();
  if (solana ? !solanaNode().url : !key && !node) return { found: false, reason, kind: 'setup' };
  // Not searchable, as an uncovered chain is not: tagged so, Get onchain data
  // counts it as not searched rather than as searched and not found. A
  // short's loan and repayment are looked for by its asset, the rest by the coin.
  const leg = legOf(t, stage, network);
  if (!leg.tokens.length) {
    return {
      found: false,
      reason: `${leg.label} has no known contract on ${chain.label} to search for. Paste the hash instead.`,
      kind: 'unsupported',
    };
  }
  const refused = UNSUPPORTED.get(network);
  if (refused && refused.until > Date.now()) return { found: false, reason: refused.reason, kind: 'unsupported' };
  const { from, to } = windowOf(t, stage);
  try {
    // Kept per account: the trade's owner (see `blocks`).
    const scope = t.user_id;
    const read = solana ? await solanaWindow(wallet.address, from, to, scope) : null;
    const unread = read?.unread ?? [];
    const rows = read
      ? read.rows
      : node
        ? await nodeRows(network, wallet.address, from, to, scope)
        : await transfersBetween(chain.chainId, wallet.address, from, to, key, scope);
    const best = pick(rows, t, stage, wallet, claimed, own, elsewhere, swaps);
    if (best) {
      return { found: true, hash: best.hash, at: new Date(best.at).toISOString(), amount: best.amount, others: best.others };
    }
    const r = RULE[stage];
    const span = `between ${fmtDate(new Date(from).toISOString().slice(0, 10))} and ${fmtDate(new Date(to).toISOString().slice(0, 10))}`;
    // ETH borrowed or repaid through a lending gateway moves as native ETH,
    // which is no token transfer: nothing here can see it. Not on Solana,
    // where ETH is only ever a token.
    const native = leg.asset && assetOf(t) === 'eth' && !solana ? ' Native ETH moves no token, so a loan taken or repaid as ETH is not seen here.' : '';
    const what =
      `${leg.label} transfer of about ${leg.shown(Number(t[r.amount]))} ` +
      `${r.dir === 'in' ? 'into' : 'out of'} ${wallet.name}${network === 'ethereum' ? '' : ` on ${chain.label}`} ${span}`;
    // One fits but was passed over: said as "no transfer fits", it sent the
    // reader looking for a transfer that is not missing.
    const passed = candidates(rows, t, stage, wallet, new Set(), [])[0];
    if (passed) {
      const short = `${passed.hash.slice(0, 10)}…${passed.hash.slice(-6)}`;
      const why = claimed.has(passed.hash)
        ? "is already another trade's"
        : elsewhere.has(passed.hash)
          ? 'is already stored for another stage of this trade'
          : `is a purchase or sale recorded on this wallet, not a ${r.noun}`;
      return {
        found: false,
        reason: `The ${what} that fits this ${r.noun}, ${short}, ${why}.${unreadText(unread, r.noun)} Paste its hash instead.`,
      };
    }
    return {
      found: false,
      reason: `No ${what} fits this ${r.noun}.${native}${unreadText(unread, r.noun)} Paste its hash instead.`,
    };
  } catch (err) {
    if (err instanceof SolanaError) {
      // No kind is a stage that cannot be found, as a search that found none.
      return { found: false, reason: hideSolana(err.message), ...(err.kind ? { kind: err.kind } : {}) };
    }
    const known = err instanceof EtherscanError || err instanceof NodeError;
    if (known && err.kind === 'unsupported') {
      const reason = unsupportedReason(network, err instanceof NodeError ? `${redact(err.message, key)}.` : null);
      UNSUPPORTED.set(network, { until: Date.now() + UNSUPPORTED_MS, reason });
      return { found: false, reason, kind: 'unsupported' };
    }
    return {
      found: false,
      reason: known ? redact(err.message, key) : 'The search failed. Try again.',
      kind: known ? err.kind : 'busy',
    };
  }
}

/* ------------------------------------------------------------------ audit */

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/**
 * A stored hash's transaction, for scripts/audit-hashes.mjs: `{ ok, at,
 * transfers }` with its ERC-20 transfers as Etherscan's rows, null when
 * Etherscan has no such transaction, `{ missing: true }` when a node knows
 * none - it may keep no history that far back, or not be synced, so a real
 * transaction read as WRONG and --apply forgot it - or `{ reason }` when it
 * could not be asked. From Etherscan's proxy calls, or the chain's node where
 * one is set.
 */
export async function txTransfers(network, hash, address = null, scope = null) {
  const chain = NETWORK_META[network];
  // Solana's rows are the wallet's own changes (solana.js), so its address is
  // needed to read them.
  if (isSolana(network)) {
    if (!solanaNode().url) return { reason: solanaNode().reason, kind: 'setup' };
    try {
      const tx = await solanaTx(hash, address, scope);
      return tx ? { ok: tx.ok, at: tx.at, transfers: tx.rows } : { missing: true };
    } catch (err) {
      return err instanceof SolanaError
        ? { reason: hideSolana(err.message), kind: err.kind ?? 'busy' }
        : { reason: 'It could not be fetched.', kind: 'busy' };
    }
  }
  let receipt;
  // Each `reason` carries the kind a search's failure does (`setup`, `busy`,
  // `unsupported`), for the page's check to act on as Get onchain data acts
  // on a search's; the audit script prints the reason alone.
  const { key, reason: noKey } = nodeFor(network) ? { key: null, reason: null } : etherscanKey();
  try {
    if (nodeFor(network)) {
      receipt = await nodeReceipt(network, hash);
      if (!receipt) return { missing: true };
    } else {
      if (!key) return { reason: noKey, kind: 'setup' };
      const r = await call({ chainid: chain.chainId, module: 'proxy', action: 'eth_getTransactionReceipt', txhash: hash }, key);
      if (!r) return null;
      const block = await call(
        { chainid: chain.chainId, module: 'proxy', action: 'eth_getBlockByNumber', tag: r.blockNumber, boolean: 'false' },
        key,
      );
      receipt = {
        ok: r.status === '0x1',
        at: Number(BigInt(block.timestamp)) * 1000,
        logs: r.logs ?? [],
        from: r.from,
        gasUsed: r.gasUsed,
        effectiveGasPrice: r.effectiveGasPrice,
        l1Fee: r.l1Fee,
      };
    }
  } catch (err) {
    if (err?.kind === 'unsupported') {
      return { reason: unsupportedReason(network, err instanceof NodeError ? `${redact(err.message, key)}.` : null), kind: 'unsupported' };
    }
    return err instanceof EtherscanError || err instanceof NodeError
      ? { reason: redact(err.message, key), kind: err.kind ?? 'busy' }
      : { reason: 'It could not be fetched.', kind: 'busy' };
  }
  if (!receipt) return null;
  const transfers = receipt.logs
    .filter((l) => l.topics?.[0] === TRANSFER_TOPIC && l.topics.length === 3)
    .map((l) => ({
      hash: lower(hash),
      timeStamp: String(Math.floor(receipt.at / 1000)),
      contractAddress: lower(l.address),
      from: `0x${String(l.topics[1]).slice(26).toLowerCase()}`,
      to: `0x${String(l.topics[2]).slice(26).toLowerCase()}`,
      value: BigInt(l.data === '0x' ? 0 : l.data).toString(),
      tokenDecimal: String(DECIMALS[lower(l.address)] ?? 18),
    }))
    .filter((r) => DECIMALS[r.contractAddress] !== undefined);
  return { ok: receipt.ok, at: receipt.at, transfers, gasEth: gasPaidEth(receipt, address) };
}

/**
 * What a transaction cost its sender in ETH - gas used at the price paid per
 * unit, plus a rollup's L1 data fee where the receipt states one (Base,
 * Optimism; Arbitrum's gas used includes it) - or null when the wallet did not
 * send it (a relayer or a solver paid, and nothing was the wallet's to record)
 * or the receipt does not say. Every chain here pays gas in ETH. A hint for
 * Costs & Fees only: a swap's also includes the DEX's fee, which no receipt
 * gives.
 */
export function gasPaidEth(receipt, address) {
  if (!address || lower(receipt?.from) !== lower(address)) return null;
  try {
    if (receipt.gasUsed == null || receipt.effectiveGasPrice == null) return null;
    const wei = BigInt(receipt.gasUsed) * BigInt(receipt.effectiveGasPrice) + BigInt(receipt.l1Fee ?? 0);
    return Number(wei) / 1e18;
  } catch {
    return null;
  }
}

/**
 * A short's loan and repayment move its asset, not the coin (`legOf`). Its
 * sale and rebuy move the coin as a long's swaps do, and are read as theirs are.
 */
function shortLoanLeg(t, stage) {
  return isShort(t) && (stage === 'borrow' || stage === 'repay');
}

/**
 * Whether a stored hash is the stage it is stored as, by the rules a search
 * goes by: `{ verdict: 'ok' | 'check' | 'wrong' | 'unchecked', notes }`, on
 * this trade alone; a hash other stages hold too is weighed across them by
 * the script. `tx` is `txTransfers`' answer, `swaps` the wallet's recorded
 * purchases and sales (`swapsOf`), which a loan or repayment never is. Pure.
 */
export function auditStage(t, stage, wallet, tx, swaps = []) {
  const r = RULE[stage];
  const network = networkOf(wallet);
  const chain = NETWORK_META[network].label;
  const fold = foldFor(network);
  const w = fold(wallet.address);
  const notes = [];
  // Each note with its level and what it is about: `amount`, `qty` and `date`
  // are the figures the page's check draws itself, from `stageFigures` and the
  // transaction's time, with a way to take the chain's; `other` is said as is.
  const issues = [];
  let verdict = 'ok';
  const flag = (level, note, kind = 'other') => {
    notes.push(note);
    issues.push({ level, kind, note });
    if (level === 'wrong' || verdict === 'ok') verdict = level;
  };
  const done = () => ({ verdict, notes, issues });
  // A stage blanked since: the hash stands for nothing the trade records.
  if (!stageRecorded(t, stage)) {
    flag('wrong', `the ${r.noun} is no longer recorded on the trade`);
    return done();
  }
  // The coin, or a short's asset for its loan and repayment (`legOf`).
  const leg = legOf(t, stage, network);
  const tokens = leg.tokens;
  const unit = leg.label;
  // No contract known for it there: nothing to judge it by, which is not the
  // same as wrong - a pasted EURC hash on Arbitrum read "moves no EURC".
  if (!tokens.length) {
    const note = `${unit} has no known contract on ${chain}, so it cannot be checked`;
    return { verdict: 'unchecked', notes: [note], issues: [{ level: 'unchecked', kind: 'other', note }] };
  }
  if (!tx.ok) flag('wrong', 'the transaction failed on chain');
  const want = Number(t[r.amount]);
  const moving = tx.transfers.filter(
    (x) => tokens.includes(x.contractAddress) && (r.dir === 'in' ? x.to === w : x.from === w),
  );
  // Its legs together, or one, as the search reads them (`coinMoved`): a
  // split-route purchase pasted by hand read "it moves 18,000.00 USDC".
  const moved = coinMoved(moving, want);
  const best = moved === null ? null : { amount: moved };
  if (!best && leg.asset && assetOf(t) === 'eth' && !isSolana(network)) {
    // ETH borrowed or repaid through a lending gateway moves as native ETH,
    // no token transfer, so the receipt shows none: not readable, not wrong,
    // as a native ETH swap is only checked (below).
    flag('check', `no WETH moves ${r.dir === 'in' ? 'into' : 'out of'} the wallet in it: native ETH, which cannot be read here?`);
  } else if (!best) {
    flag('wrong', `it moves no ${unit} ${r.dir === 'in' ? 'into' : 'out of'} ${wallet.name} on ${chain}`);
  } else {
    const off = Math.abs(best.amount - want);
    if (off > Math.max(leg.floor, want * TOLERANCE)) {
      flag('wrong', `it moves ${leg.shown(best.amount)} ${unit}; the ${r.noun} is ${leg.shown(want)}`, 'amount');
    } else if (off > Math.max(leg.floor, want * NEAR)) {
      flag('check', `it moves ${leg.shown(best.amount)} ${unit}; the ${r.noun} is ${leg.shown(want)}`, 'amount');
    }
  }
  const assetTokens = ASSET_TOKEN[network]?.[assetOf(t)] ?? [];
  if (!r.qty) {
    const back = tx.transfers
      .filter((x) => tokens.includes(x.contractAddress) && (r.dir === 'in' ? x.from === w : x.to === w))
      .reduce((sum, x) => sum + amountOf(x), 0);
    // A recorded purchase or sale, as the search rules it out: a repayment
    // searched before its purchase stored the purchase, and this said only
    // CHECK, so --apply kept it and the purchase was never found.
    const swap = best ? recordedSwap(t, stage, network, w, tx.transfers, best.amount, tx.at, swaps) : null;
    if (best && back >= best.amount / 2) flag('wrong', `a swap within ${unit}, not a ${r.noun}`);
    else if (swap) {
      const whose = swap.trade.id === t.id ? 'this trade' : `trade #${swap.trade.id}`;
      flag('wrong', `it is the ${RULE[swap.stage].noun} recorded on ${whose}, not a ${r.noun}`);
    } else if (tx.transfers.some((x) => leg.others.includes(x.contractAddress))) {
      flag('check', leg.asset
        ? `it also moves a stablecoin: a sale or rebuy, not a plain ${r.noun}?`
        : `it also moves the asset: a purchase or sale, not a plain ${r.noun}?`);
    }
  } else if (Number(t[r.qty]) > 0) {
    const leg = tx.transfers
      .filter((x) => assetTokens.includes(x.contractAddress) && (r.qtyDir === 'in' ? x.to === w : x.from === w))
      .reduce((sum, x) => sum + amountOf(x), 0);
    const wantQty = Number(t[r.qty]);
    // Native ETH, or an intent order settled by a solver (CoW Swap's ETH flow:
    // the ETH left the wallet in an earlier transaction), moves no asset token
    // from the wallet here, so its side of the swap cannot be read.
    if (!leg) flag('check', `no asset token moves ${r.qtyDir === 'in' ? 'into' : 'out of'} the wallet in it: native ETH, or an intent order (CoW Swap) settled for it?`);
    else if (Math.abs(leg - wantQty) / wantQty > 0.005) flag('check', `it moves ${leg} of the asset; the ${r.noun} says ${wantQty}`, 'qty');
  }
  if (!withinStageDays(t, stage, tx.at)) {
    flag('wrong', `it is dated ${fmtDate(new Date(tx.at).toISOString().slice(0, 10))}; the ${r.noun} says ${fmtDate(t[r.date])}`, 'date');
  }
  return done();
}

/* ------------------------------------------------- a stage against its chain */

/**
 * A stage's figures, beside what its transaction moved: for the amount (the
 * coin, or a short's loan and repayment in its asset) and a swap's asset
 * quantity, `{ field, chain, typed, unit, dp, differs }`, in the card's order.
 * `chain` is the figure as it would be stored - the coin to the cent, a
 * quantity to its asset's places - or null when the transaction does not show
 * it (native ETH moves no token; nothing moved the stage's way). The two
 * agree within one of the last place printed: a transfer of 30,001.094107 is
 * the 30,001.09 typed, and one of 30,001.095 is 30,001.09 truncated as a
 * wallet shows it or 30,001.10 rounded. Not the search's 0.05%: 30,021.40
 * typed for 30,012.40 is within it, and that typo is what this is for.
 *
 * `worthUsd` is what a difference is worth in dollars, and `small` marks one
 * under $1: a quantity typed as the swap's page rounded it (5.09 for 5.0879
 * SOL) or a dollar typed without its cents (32,293 for 32,293.23). The first
 * real check found 22 stages differing and most were these; counted, they hid
 * the three worth looking at. A coin is valued at its stage's rate, a quantity
 * at the price its own swap implies (a short's loan and repayment at its
 * sale's, else its buy-back's); with no rate or price it is not small. Pure.
 */
export function stageFigures(t, stage, wallet, tx) {
  const r = RULE[stage];
  const network = networkOf(wallet);
  const fold = foldFor(network);
  const w = fold(wallet.address);
  const leg = legOf(t, stage, network);
  const { ticker, dp: assetDp } = ASSET_META[assetOf(t)];
  const moving = (tokens, dir) =>
    tx.transfers.filter((x) => tokens.includes(fold(x.contractAddress)) && (dir === 'in' ? fold(x.to) === w : fold(x.from) === w));
  // In the last place printed: cents for the coin, the asset's places for a quantity.
  const units = (v, dp) => (dp === 2 ? cents(v) : Math.round(qtyAsPrinted(v, assetOf(t)) * 10 ** dp));
  // Dollars per coin at a stage, and per unit of the asset as a swap's own
  // figures price it; null where the row has no rate or no such swap.
  const rateAt = (st) => {
    if (isUsdPegged(t.borrow_currency)) return 1;
    const v = Number(t[`${st}_fx`]);
    return t[`${st}_fx`] != null && v > 0 ? v : null;
  };
  const unitUsd = (st) => {
    const coin = Number(t[RULE[st].amount]);
    const qty = Number(t[RULE[st].qty]);
    const rate = rateAt(st);
    return coin > 0 && qty > 0 && rate !== null ? (coin / qty) * rate : null;
  };
  const figure = (field, moved, dp, unit, perUnitUsd) => {
    const typed = Number(t[field]);
    const chain = moved === null || !(moved > 0) ? null : dp === 2 ? cents(moved) / 100 : qtyAsPrinted(moved, assetOf(t));
    const differs = chain !== null && Math.abs(units(chain, dp) - units(typed, dp)) > 1;
    const worthUsd = differs && perUnitUsd !== null ? cents(Math.abs(chain - typed) * perUnitUsd) / 100 : null;
    return { field, chain, typed, unit, dp, differs, worthUsd, small: worthUsd !== null && worthUsd < 1 };
  };
  const swapStage = r.qty ? stage : unitUsd('sell') !== null ? 'sell' : 'buy';
  const amountDp = leg.asset ? assetDp : 2;
  const amount = figure(
    r.amount,
    coinMoved(moving(leg.tokens, r.dir), Number(t[r.amount])),
    amountDp,
    leg.label,
    leg.asset ? unitUsd(swapStage) : rateAt(stage),
  );
  if (!r.qty || !(Number(t[r.qty]) > 0)) return [amount];
  const qtyLegs = moving(ASSET_TOKEN[network]?.[assetOf(t)] ?? [], r.qtyDir);
  const qty = figure(r.qty, qtyLegs.length ? qtyLegs.reduce((s, x) => s + amountOf(x), 0) : null, assetDp, ticker, unitUsd(stage));
  // As the cards print them: Spent then Bought, Sold then Received.
  return stage === 'sell' ? [qty, amount] : [amount, qty];
}

// A transaction read for a check, kept for the life of the process: a mined
// one never changes, so each costs its calls (Etherscan's receipt and block,
// or one from a node) once, and a check after an edit, or Get onchain data run
// again, asks nothing. Only a transaction read is kept: "no such transaction"
// may be one not mined yet, and a failure is asked again. Oldest out first.
//
// Kept per account (`scope`, the owner of the trade it was read for), as the
// searches' reads are (see `blocks`): shared, a check of a hash another
// account had checked on the same address answered in 2 ms with no call made,
// and that account's searched hash outlived an edit (`matchesChain`) that
// would otherwise have dropped it - either way, word of another account's
// wallet and its transactions.
const TX_CACHE = new Map();
const TX_CACHE_MAX = 5000;
const txReads = new Map();
const txKey = (network, hash, address, scope) =>
  `${scope ?? ''}:${network}:${foldFor(network)(hash)}:${foldFor(network)(address ?? '')}`;

/** A transaction already read by `readTx` for `scope`, or null: nothing is asked. */
export function cachedTx(network, hash, address, scope = null) {
  return TX_CACHE.get(txKey(network, hash, address, scope)) ?? null;
}

/**
 * `txTransfers`, read once per transaction (and wallet, on Solana, whose rows
 * are the wallet's own changes), and one read at a time per transaction: two
 * cards checking it together wait for the same answer.
 */
export function readTx(network, hash, address, scope = null) {
  const key = txKey(network, hash, address, scope);
  if (TX_CACHE.has(key)) return Promise.resolve(TX_CACHE.get(key));
  let run = txReads.get(key);
  if (!run) {
    run = txTransfers(network, hash, address, scope)
      .then((tx) => {
        if (tx?.transfers) {
          keep(TX_CACHE, key, tx, TX_CACHE_MAX);
        }
        return tx;
      })
      .finally(() => txReads.delete(key));
    txReads.set(key, run);
  }
  return run;
}

/**
 * Whether `fields` of a stage, as `t` holds them, are what its transaction
 * moved, by a read already made (`cachedTx`): what lets an edit that brings a
 * figure to the chain's keep the searched hash it came from. Only the fields
 * the edit wrote: a native ETH sale's quantity cannot be read, and its amount
 * put right is still the chain's. Unread, it is not known, and the edit drops
 * the hash as any other does.
 */
export function matchesChain(t, stage, wallet, hash, fields) {
  const tx = cachedTx(networkOf(wallet), hash, wallet.address, t.user_id);
  if (!tx || !tx.ok || !withinStageDays(t, stage, tx.at)) return false;
  const figures = stageFigures(t, stage, wallet, tx);
  return fields.every((k) => {
    const f = figures.find((x) => x.field === k);
    return f && f.chain !== null && !f.differs;
  });
}

/** The fields of a stage that `stageFigures` reads, which an edit may bring to the chain's. */
export const FIGURE_KEYS = {
  borrow: ['borrow_amount'],
  buy: ['buy_amount', 'buy_eth'],
  sell: ['sell_amount', 'sell_eth'],
  repay: ['repay_amount'],
};

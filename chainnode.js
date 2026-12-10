/**
 * A chain's token transfers read straight from one of its nodes, for the
 * chains Etherscan's free plan refuses (Base, Optimism). Server-only. Answers
 * rows in the shape Etherscan's `account/tokentx` gives - hash, timeStamp,
 * contractAddress, from, to, value, tokenDecimal - so etherscan.js matches
 * them by the same rules whatever they came from.
 *
 * Plain JSON-RPC: a block for a time is searched for with
 * `eth_getBlockByNumber`, and the transfers are `eth_getLogs` for the ERC-20
 * Transfer event on the coin's and the asset's contracts, the wallet as sender
 * and as receiver, in spans the node allows. Found on 25 Nov 2026:
 * mainnet.optimism.io answers old blocks, 10,000 at a time, with no key, so
 * Optimism is searched there unless OPTIMISM_RPC_URL names another node. No
 * free keyless node answers Base's old blocks (mainnet.base.org refuses log
 * queries, publicnode asks for a token for them, others cap a query at 50
 * blocks or sit behind a bot check), so Base is searched only once
 * BASE_RPC_URL names one, a token in its URL if it needs one.
 *
 * Base's blocks went from 2 s to 0.2 s, so a block is never worked out from a
 * block time: it is searched for, by the times of the blocks around it.
 */
import { nodeUrl } from './config.js';
import { keep } from './bounded.js';

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const GAP_MS = 250;
const TIMEOUT_MS = 20_000;

// How many blocks one eth_getLogs may span, to begin with: halved whenever a
// node says the range is too wide, so a node with a tighter limit still works.
const SPAN = { optimism: 10_000, base: 50_000 };

/** A node failure, tagged as etherscan.js tags its own (`kind`). */
export class NodeError extends Error {
  constructor(message, kind = 'busy') {
    super(message);
    this.kind = kind;
  }
}

/** The node a chain is searched on, or null: Etherscan is asked instead. */
export const nodeFor = (network) => nodeUrl(network);

// The node's URL can carry a token: nothing leaving here names it.
const hide = (text, url) => {
  let s = String(text ?? '');
  if (url) s = s.split(url).join('<node>');
  return s.replace(/https?:\/\/\S+/g, '<node>');
};

const queues = new Map();

/** One JSON-RPC call, one at a time per node, spaced. */
function rpc(url, method, params) {
  const prev = queues.get(url) ?? { chain: Promise.resolve(), lastAt: 0 };
  const run = prev.chain.then(async () => {
    const wait = prev.lastAt + GAP_MS - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    prev.lastAt = Date.now();
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new NodeError(err?.name === 'TimeoutError' ? 'The node did not answer in time.' : 'The node could not be reached.');
    }
    // Refused before its body is read: a node that wants a key (Infura's,
    // Alchemy's) answers 401 or 403 in plain text, which was read as "not
    // JSON-RPC" and so as busy - waited out, then the end of Get onchain data
    // for every wallet after it. A setup problem skips that chain only.
    if (res.status === 401 || res.status === 403) {
      throw new NodeError(`The node refused the request (${res.status}): check its URL and key in config.env.`, 'setup');
    }
    let body;
    try {
      body = await res.json();
    } catch {
      throw new NodeError(`The node answered ${res.status} with something that is not JSON-RPC.`);
    }
    if (body?.error) {
      const said = hide(body.error.message ?? `error ${body.error.code}`, url);
      if (/range|too large|too many (results|logs)|limited to|response size|exceed/i.test(said)) {
        throw new NodeError(said, 'range');
      }
      if (/archive|token|unauthori[sz]ed|authenticat|forbidden|api key/i.test(said)) {
        throw new NodeError(`The node refuses old blocks: ${said.slice(0, 120)}`, 'unsupported');
      }
      throw new NodeError(`The node answered: ${said.slice(0, 160)}`);
    }
    return body.result;
  });
  prev.chain = run.catch(() => {});
  queues.set(url, prev);
  return run;
}

const hex = (n) => `0x${n.toString(16)}`;
const num = (h) => Number(BigInt(h));

const blockTimes = new Map();
// Capped (bounded.js): it gained an entry for each block looked at, the
// latest of every call included, and `firstBlockFrom` walks it on every
// search, so a server left running searched ever more slowly.
const BLOCK_TIMES_MAX = 20_000;

async function blockTime(url, n) {
  const k = `${url}:${n}`;
  if (blockTimes.has(k)) return blockTimes.get(k);
  const b = await rpc(url, 'eth_getBlockByNumber', [hex(n), false]);
  if (!b?.timestamp) throw new NodeError('The node gave no block there.');
  const at = num(b.timestamp) * 1000;
  keep(blockTimes, k, at, BLOCK_TIMES_MAX);
  return at;
}

/**
 * The first block whose time is at or after `ms`, or the latest block plus
 * one when none is yet. A range of blocks is always [first(from),
 * first(to) - 1]: Base's 0.2 s blocks share their whole-second timestamps five
 * at a time, and a day that ended at the *last* block at or before 23:59:59
 * was found as the first of them, so the four after it fell between that day
 * and the next and a transfer in them was never read.
 *
 * Interpolated between the bracketing blocks' times and halved, by turns. By
 * interpolation alone a day's two boundaries on Base took 118 calls: its
 * blocks went from 2 s to 0.2 s, and on history that changes pace the guess
 * lands on the same side, a little nearer, time after time. Halving every
 * other step bounds it, and the guesses still cut most of the way.
 */
async function firstBlockFrom(url, ms) {
  const latest = num(await rpc(url, 'eth_blockNumber', []));
  const latestAt = await blockTime(url, latest);
  if (ms > latestAt) return latest + 1;
  if (ms <= (await blockTime(url, 0))) return 0;
  // Start between the nearest blocks already known on either side - the day
  // before's boundaries, as a scan reads day after day - not from genesis.
  let [lo, loAt, hi, hiAt] = [0, await blockTime(url, 0), latest, latestAt];
  const prefix = `${url}:`;
  for (const [k, at] of blockTimes) {
    if (!k.startsWith(prefix)) continue;
    const n = Number(k.slice(prefix.length));
    if (n > latest) continue;
    if (at < ms && n > lo) [lo, loAt] = [n, at];
    if (at >= ms && n < hi) [hi, hiAt] = [n, at];
  }
  for (let step = 0; hi - lo > 1; step += 1) {
    let mid =
      step % 2 === 0 && hi - lo > 64 && hiAt > loAt
        ? Math.round(lo + ((ms - loAt) * (hi - lo)) / (hiAt - loAt))
        : Math.floor((lo + hi) / 2);
    mid = Math.min(hi - 1, Math.max(lo + 1, mid));
    const at = await blockTime(url, mid);
    if (at < ms) [lo, loAt] = [mid, at];
    else [hi, hiAt] = [mid, at];
  }
  // lo is before ms, hi the first at or after it.
  return hi;
}

const pad = (address) => `0x${'0'.repeat(24)}${address.slice(2).toLowerCase()}`;
const unpad = (topic) => `0x${String(topic).slice(26).toLowerCase()}`;

/**
 * The wallet's transfers of `contracts` between two times, as Etherscan's
 * rows. `decimals` maps each contract to its places.
 */
export async function nodeTransfersBetween(network, address, fromMs, toMs, contracts, decimals) {
  const url = nodeUrl(network);
  if (!url) throw new NodeError(`No node is set for ${network}.`, 'unsupported');
  try {
    // Every block whose whole-second time is within [fromMs, toMs]: from the
    // first at or after fromMs to the one before the first past toMs's second.
    const start = await firstBlockFrom(url, fromMs);
    const end = (await firstBlockFrom(url, (Math.floor(toMs / 1000) + 1) * 1000)) - 1;
    const seen = new Map();
    let span = SPAN[network] ?? 10_000;
    for (let a = start; a <= end; ) {
      const b = Math.min(end, a + span - 1);
      let logs;
      try {
        logs = [];
        for (const topics of [[TRANSFER, pad(address)], [TRANSFER, null, pad(address)]]) {
          logs.push(...(await rpc(url, 'eth_getLogs', [{ address: contracts, fromBlock: hex(a), toBlock: hex(b), topics }])));
        }
      } catch (err) {
        if (err.kind === 'range' && span > 100) {
          span = Math.floor(span / 2);
          continue;
        }
        throw err;
      }
      for (const log of logs) seen.set(`${log.transactionHash}:${log.logIndex}`, log);
      a = b + 1;
    }
    const rows = [];
    for (const log of seen.values()) {
      const contract = String(log.address).toLowerCase();
      const at = log.blockTimestamp ? num(log.blockTimestamp) * 1000 : await blockTime(url, num(log.blockNumber));
      rows.push({
        hash: String(log.transactionHash).toLowerCase(),
        timeStamp: String(Math.floor(at / 1000)),
        contractAddress: contract,
        from: unpad(log.topics[1]),
        to: unpad(log.topics[2]),
        value: BigInt(log.data === '0x' ? 0 : log.data).toString(),
        tokenDecimal: String(decimals[contract] ?? 18),
      });
    }
    return rows.sort((x, y) => Number(x.timeStamp) - Number(y.timeStamp));
  } catch (err) {
    if (err instanceof NodeError) throw new NodeError(hide(err.message, url), err.kind === 'range' ? 'busy' : err.kind);
    throw new NodeError('The node search failed.');
  }
}

/**
 * A transaction's receipt from the chain's node, for scripts/audit-hashes.mjs:
 * `{ ok, at, logs }`, or null when the node knows no such transaction. `at` is
 * its block's time.
 */
export async function nodeReceipt(network, hash) {
  const url = nodeUrl(network);
  if (!url) throw new NodeError(`No node is set for ${network}.`, 'unsupported');
  try {
    const r = await rpc(url, 'eth_getTransactionReceipt', [hash]);
    if (!r) return null;
    return {
      ok: r.status === '0x1',
      at: await blockTime(url, num(r.blockNumber)),
      logs: r.logs ?? [],
      // Who sent it and what it cost them, for the gas hint (`gasPaidEth`).
      from: r.from,
      gasUsed: r.gasUsed,
      effectiveGasPrice: r.effectiveGasPrice,
      l1Fee: r.l1Fee,
    };
  } catch (err) {
    if (err instanceof NodeError) throw new NodeError(hide(err.message, url), err.kind === 'range' ? 'busy' : err.kind);
    throw new NodeError('The node could not be asked.');
  }
}

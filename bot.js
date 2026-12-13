/**
 * The bot answering back.
 *
 * Everything else here only ever sends. This reads, which brings two problems
 * that shape the whole file.
 *
 * The first is that Telegram hands each update to exactly one caller of
 * `getUpdates`, and a second caller gets an error rather than a copy. This app
 * can legitimately be running twice against one database - `runETHRoundTrip.sh`
 * starts a second copy on the next free port when the first one is in the way -
 * so one of them has to be the one that asks. That is the lease in `bot_state`,
 * taken with the same kind of conditional UPDATE the alerts use to claim a
 * firing. An instance without it never calls Telegram at all, so the ordinary
 * two-instance case costs nothing rather than a stream of conflicts.
 *
 * The second is that a long poll is a request that deliberately does not answer
 * for the best part of a minute. There is no `unref` for a fetch, so shutting
 * down means aborting it; without that, stopping the app would take up to fifty
 * seconds and look like a hang.
 *
 * Since 4.0.0 only a chat linked to an account is answered (tglinks.js), and
 * for that account alone: `/holding` in it lists that account's positions and
 * nobody else's. The bot can be found by anyone who knows its name, and
 * `/holding` is the whole of a position, so an unlinked chat is ignored -
 * except `/start <code>` or `/link <code>`, which is how a chat is linked, and
 * a bare `/start`, which gets one line saying how.
 */
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { db, prepare } from './db.js';
import { telegramConfig } from './config.js';
import { intervalMs, ASSET_WORDS } from './lib/calc.js';
import { priceMessage, watchMessage, holdingMessage, holdingCount, summaryMessage, helpText } from './report.js';
import { linkOfChat, useLinkCode, setWatch as setChatWatch, watches, moveChat, sendFollowing } from './tglinks.js';
import { setting, settingName } from './env.js';
import { authConfig } from './auth.js';
import { sendMail } from './mail.js';
import { keep, note } from './bounded.js';

const OFF = setting('BOT_OFF') === '1';

/**
 * Telegram holds a long poll open this long before answering with nothing.
 * Kept to 1-50 seconds: the abort guard below is a timer built from it, and a
 * huge value made that a 1 ms timer, so every poll was aborted as it left and
 * the loop - which does not wait after an abort - asked again at once, forever.
 * Any number is clamped; only a blank or a non-number is the default, 50. Read
 * as `|| 50`, a 0 - or anything rounding to it - fell through to 50 while -5
 * was clamped to 1.
 */
export function pollSeconds(raw) {
  const n = String(raw ?? '').trim() === '' ? NaN : Math.round(Number(raw));
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 50) : 50;
}
const POLL_S = pollSeconds(setting('BOT_POLL_S'));

/**
 * Long enough to outlive a whole poll several times over, so a holder that is
 * simply waiting is never mistaken for one that has died.
 */
const LEASE_MS = intervalMs(setting('BOT_LEASE_MS'), Math.max(POLL_S * 3000, 120_000));

/**
 * How long an instance without the lease waits before asking for it again.
 *
 * This is the window in which nobody is polling after a holder goes away, so
 * it is also how late a command can be answered when one of two instances is
 * restarted. Commands are not lost meanwhile - Telegram keeps them until
 * somebody asks - only delayed.
 */
// Through `intervalMs`, like every interval from the environment: it is a
// sleep, and a negative or huge value became a 1 ms one.
const LEASE_RETRY_MS = intervalMs(setting('BOT_LEASE_RETRY_MS'), 15_000);

/**
 * A command older than this is confirmed and not answered. Coming back from an
 * afternoon of downtime should not fire an afternoon of replies at once, and a
 * `/watch` from four hours ago is not a request for a report now.
 */
const MAX_AGE_S = Number(setting('BOT_MAX_AGE_S')) || 600;

// Added to the clock and written as a date, which throws past year 275760, so
// bounded the same way.
//
// And at least a minute: the price it quotes may be up to five minutes old
// (see `watchMessage`), and a chat message more often than that is noise.
const WATCH_MS = Math.max(intervalMs(setting('WATCH_MS'), 1_200_000), 60_000);

/**
 * The interval in words, for /help and the /watch reply alike. Rounded to whole
 * minutes, 90 seconds read "every 2 minutes", 20 seconds "every 0 minutes",
 * and the reply said "1 minutes".
 */
const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
const WATCH_EVERY =
  WATCH_MS % 60_000 === 0 ? plural(WATCH_MS / 60_000, 'minute') : plural(Math.round(WATCH_MS / 1000), 'second');

/**
 * A flood costs a bounded number of sends, however long the backlog.
 *
 * This is the only limit, deliberately. A minimum gap between replies was the
 * obvious other one, and it was wrong: the sends are sequential and take a
 * fraction of a second, so any gap worth having would silently swallow the
 * second of two commands typed one after the other - which is exactly how a
 * working bot comes to look broken.
 */
const MAX_PER_BATCH = 10;

const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60_000;

const API = (setting('TELEGRAM_URL') || 'https://api.telegram.org').replace(/\/+$/, '');

/** A pid alone is recycled, so a restart could look like the previous holder. */
const ME = `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

const redact = (text) => String(text ?? '').replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<token>');

const state = { lastError: null, stopped: false, seenForeign: new Set(), toldHow: new Set() };

let running = false;
let controller = null;
let sleepTimer = null;
let wake = null;
let backoff = BACKOFF_MIN_MS;

const nowISO = () => new Date().toISOString();

/* -------------------------------------------------------------------- state */

const seedRow = () =>
  prepare('INSERT OR IGNORE INTO bot_state (id, next_offset, watch, updated_at) VALUES (1, 0, 0, @now)');

const selectState = () => prepare('SELECT * FROM bot_state WHERE id = 1');

/**
 * Take the lease, or renew our own. The WHERE clause is the whole of the
 * mutual exclusion: a row held by someone else whose time has not run out
 * matches nothing and the UPDATE changes no rows.
 */
function takeLease() {
  if (!db.open) return false;
  const now = Date.now();
  const changed = prepare(`
    UPDATE bot_state
       SET holder = @me, lease_until = @until, updated_at = @now
     WHERE id = 1
       AND (holder IS NULL OR holder = @me OR lease_until IS NULL OR lease_until <= @now)
  `).run({ me: ME, until: new Date(now + LEASE_MS).toISOString(), now: new Date(now).toISOString() });
  return changed.changes === 1;
}

/**
 * Hand the lease back on the way out, so a restart takes over at once instead
 * of waiting out the clock. On `systemctl restart` that is the difference
 * between working and two minutes of silence.
 */
function releaseLease() {
  if (!db.open) return;
  try {
    prepare(
      'UPDATE bot_state SET holder = NULL, lease_until = NULL, updated_at = @now WHERE id = 1 AND holder = @me',
    ).run({ me: ME, now: nowISO() });
  } catch (err) {
    console.error('Could not release the bot lease:', err.message);
  }
}

/**
 * Move the offset on, and renew the lease, in one statement.
 *
 * Returns false when the lease has gone while we were away, and the caller then
 * drops the batch unhandled rather than answering updates it is no longer
 * entitled to. That is also why this runs before anything is sent: a crash here
 * loses a command, which costs six keystrokes, where the other order could put
 * the same message in the group twice.
 */
function commitOffset(nextOffset) {
  if (!db.open) return false;
  const now = Date.now();
  const changed = prepare(`
    UPDATE bot_state
       SET next_offset = @next, lease_until = @until, updated_at = @now
     WHERE id = 1 AND holder = @me AND lease_until > @now
  `).run({
    next: nextOffset,
    me: ME,
    until: new Date(now + LEASE_MS).toISOString(),
    now: new Date(now).toISOString(),
  });
  return changed.changes === 1;
}

export function botStatus() {
  const row = db.open ? selectState().get() : null;
  return {
    enabled: !OFF && telegramConfig().configured && !state.stopped,
    me: ME,
    holder: row?.holder ?? null,
    leaseUntil: row?.lease_until ?? null,
    nextOffset: row?.next_offset ?? 0,
    watching: watches().length,
    lastError: state.lastError,
  };
}

/* ------------------------------------------------------------------ sending */

/**
 * One reply. HTML, because the tables only line up inside a `pre`, with a
 * plain-text retry if Telegram will not parse it: a report that silently never
 * arrives is the failure nobody notices.
 *
 * `to` is the chat that asked, always: an answer belongs in the chat that
 * asked (before 4.0.0 a default sent a private chat's answer to the group).
 * The price report on the timer goes to the linked chat that sent /watch
 * (`telegram_watch`, keyed by its link), never to any other.
 */
async function reply(html, to = null) {
  const sent = await sendFollowing(html, { parseMode: 'HTML', chatId: to });
  if (sent.ok) return;

  if (!sent.retryable && /pars|entity|tag/i.test(sent.error || '')) {
    // The tags go, and the escapes `escHtml` made go back to what they were:
    // left in, plain text showed "&lt;" and "&amp;" where the values had them.
    // `&amp;` last, so an escaped "&lt;" in the value is not undone twice.
    const plain = html
      .replace(/<[^>]+>/g, '')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    const second = await sendFollowing(plain, { chatId: to });
    if (second.ok) {
      console.error('A bot reply would not parse as HTML and was sent as plain text.');
      return;
    }
  }
  state.lastError = sent.error;
  console.error('Could not send a bot reply:', redact(sent.error));
}

/* ------------------------------------------------------------------ parsing */

/**
 * The command in a message, or null.
 *
 * The slash has to be the first character, so "what about /price" says nothing.
 * A `@botname` suffix is how Telegram addresses one bot among several in a
 * group and is not part of the name. Arguments are ignored rather than refused:
 * `/price now` is a request for the price.
 */
export function commandOf(text, me = null) {
  if (typeof text !== 'string' || text[0] !== '/') return null;
  const first = text.trim().split(/\s+/)[0];
  const [raw, to] = first.slice(1).split('@');
  // Addressed to another bot, so not ours to answer. Stripped and ignored, the
  // suffix let `/holding@SomeOtherBot` in the group post the whole position.
  // Only judged once our own name is known; until then a suffixed command is
  // answered as before rather than refused on a lookup that failed.
  if (to && me && to.toLowerCase() !== me.toLowerCase()) return null;
  const name = raw.toLowerCase();
  return /^[a-z0-9_]{1,32}$/.test(name) ? name : null;
}

/**
 * This bot's own username, asked of Telegram once and kept. Null until that
 * has worked, and asked again on the next batch if it did not.
 */
let myName = null;
export async function botUsername() {
  if (myName) return myName;
  const { token } = telegramConfig();
  if (!token) return null;
  const controller = new AbortController();
  const guard = setTimeout(() => controller.abort(), 5_000);
  guard.unref?.();
  try {
    const res = await fetch(`${API}/bot${token}/getMe`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null);
    if (res.ok && body?.ok && typeof body.result?.username === 'string') myName = body.result.username;
  } catch {
    // Unknown for now. `commandOf` answers suffixed commands as it always did.
  } finally {
    clearTimeout(guard);
  }
  return myName;
}

/** The text after a command: `/start abc` -> 'abc'. */
export function argOf(text) {
  const parts = String(text ?? '').trim().split(/\s+/);
  return parts.length > 1 ? parts[1] : null;
}

// `link` is the chat's link (tglinks.js): whose positions are answered, and
// where /watch is kept.
async function textFor(command, link) {
  switch (command) {
    case 'price':
      return priceMessage();
    case 'holding':
      return holdingMessage(link.user_id);
    case 'summary':
      return summaryMessage(link.user_id);
    case 'watch':
      // The reports go to this chat (`tickWatch`), so "here" is where they
      // will arrive. Per chat since 4.0.0: each linked chat has its own.
      setChatWatch(link.id, true, WATCH_MS);
      return `${await watchMessage()}\n\n<i>Watching. The prices every ${WATCH_EVERY} here until /unwatch${
        // `holdingCount` counts open shorts too, which this left unsaid.
        holdingCount(link.user_id) === 0 ? `, sent while a trade holds ${ASSET_WORDS} or a short is open - none is now` : ''
      }.</i>`;
    case 'unwatch':
      setChatWatch(link.id, false);
      return 'Stopped. No more price updates.';
    default:
      // Including /help and /start. Telegram sends /start by itself when a chat
      // with a bot is first opened, and an unknown command in your own group
      // reads as a broken bot, so both get the list.
      return helpText(WATCH_EVERY);
  }
}

/* --------------------------------------------------------------- the polling */

async function getUpdates(offset, pollS = POLL_S) {
  controller = new AbortController();
  // A hard stop a little past Telegram's own, for a connection that dies
  // without saying so. Unreferenced, so it cannot hold the process open.
  const guard = setTimeout(() => controller?.abort(), pollS * 1000 + 10_000);
  guard.unref?.();

  try {
    const { token } = telegramConfig();
    const url =
      `${API}/bot${token}/getUpdates?timeout=${pollS}&offset=${offset}` +
      // Server-side filtering. Without it, editing an old message arrives as an
      // update of its own and would run the command a second time.
      `&allowed_updates=${encodeURIComponent('["message"]')}`;

    const res = await fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    const body = await res.json().catch(() => null);

    if (!res.ok || !body?.ok) {
      const described = redact(body?.description || `Telegram answered ${res.status}.`);
      return { ok: false, status: res.status, error: described };
    }
    return { ok: true, updates: Array.isArray(body.result) ? body.result : [] };
  } finally {
    clearTimeout(guard);
    controller = null;
  }
}

/** Interruptible, so shutting down does not wait out a backoff. */
const sleep = (ms) =>
  new Promise((resolve) => {
    wake = resolve;
    sleepTimer = setTimeout(resolve, ms);
    sleepTimer.unref?.();
  });

/**
 * A failure that will still be a failure next time is not worth repeating.
 * A wrong token answered every second forever is noise nobody will read.
 */
function handleFailure({ status, error }) {
  state.lastError = error;

  if (status === 401 || status === 404) {
    console.error(`Bot commands stopped: Telegram rejected the token (${status}). ${error}`);
    state.stopped = true;
    running = false;
    // Handed back rather than left to expire. `stopBotPoller` returns early
    // once running is false, so stopping this way used to sit on the lease for
    // its full term - during which the other instance could not take over and
    // a corrected token could not be picked up by a restart either.
    releaseLease();
    return;
  }

  if (status === 409) {
    const webhook = /webhook/i.test(error);
    console.error(
      webhook
        ? `Bot commands cannot run while a webhook is set: ${error} Remove it with ` +
            'curl "https://api.telegram.org/bot<token>/deleteWebhook" and restart.'
        : `Another getUpdates caller is active: ${error}`,
    );
    backoff = BACKOFF_MAX_MS;
    return;
  }

  backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
  console.error('Bot poll failed:', error);
}

/**
 * The price reports on their timers, checked while the lease is still ours:
 * one per watching chat (`telegram_watch`), each to its own chat and only
 * while its own account holds something.
 */
async function tickWatch() {
  if (!db.open) return;
  for (const w of watches()) {
    if (w.next_at > nowISO()) continue;
    // Written before the send, so a failure cannot turn into a message per
    // tick. And claimed: sent only if this write moved the deadline, while the
    // lease is still ours and the report still due. A tick that outlasted its
    // lease used to send regardless - its write matched nothing, the deadline
    // did not move, and the copy that took the lease over sent the same
    // report again. Nor to a switched-off account's chat: the list is read
    // once, before every send of the tick, and an account switched off
    // during an earlier one still got its report.
    if (!db.open) return;
    const now = nowISO();
    const claimed =
      prepare(`
        UPDATE telegram_watch SET next_at = @next
         WHERE link_id = @link AND next_at <= @now
           AND EXISTS (SELECT 1 FROM bot_state WHERE id = 1 AND holder = @me AND lease_until > @now)
           AND EXISTS (SELECT 1 FROM telegram_links l JOIN users u ON u.id = l.user_id
                        WHERE l.id = @link AND u.disabled_at IS NULL)
      `).run({ next: new Date(Date.now() + WATCH_MS).toISOString(), now, me: ME, link: w.link_id }).changes === 1;
    if (!claimed) continue;
    // Only while something is held: the report is for deciding when to sell.
    // Skipped, not stopped - the deadline above has already moved on, so the
    // next one is asked again in twenty minutes and resumes by itself once a
    // purchase is recorded. A count that cannot be read sends as before.
    if (holdingCount(w.user_id) === 0) continue;
    await reply(await watchMessage(), w.chat_id);
  }
}

/**
 * One pass: take the lease, ask, confirm, answer. Exported so it can be driven
 * a step at a time in testing, the way the alert sweep is.
 */
export async function runBotTick() {
  if (!db.open) return { polled: false };

  seedRow().run({ now: nowISO() });
  if (!takeLease()) return { polled: false, reason: 'lease held elsewhere' };

  const row = selectState().get();
  // The watch report goes out after a poll returns, so a poll is cut short to
  // end when the next report is due. Held for the full 50 seconds, a report
  // every minute came every 100.
  const due = watches()[0];
  const dueIn = due ? Date.parse(due.next_at) - Date.now() : Infinity;
  const pollS = Math.min(POLL_S, Math.max(1, Math.ceil(dueIn / 1000)));
  const answer = await getUpdates(row.next_offset, pollS);

  if (!answer.ok) {
    handleFailure(answer);
    return { polled: false, error: answer.error };
  }

  backoff = BACKOFF_MIN_MS;
  state.lastError = null;

  const updates = answer.updates;
  if (updates.length) {
    const next = Math.max(...updates.map((u) => u.update_id)) + 1;
    // The lease may have gone while we were waiting. Dropping the batch is the
    // safe half of that: they are still Telegram's to hand to whoever holds it.
    if (!commitOffset(next)) return { polled: true, handled: 0, reason: 'lease lost mid-poll' };
    committedNext = next;
    await handle(updates);
    committedNext = null;
  }

  await tickWatch();
  return { polled: true, handled: updates.length };
}

// Link codes tried per chat: a code is 22 random characters, so guessing is
// hopeless anyway, but a chat sending them in a loop is answered at most this
// often before it is ignored for the window.
const LINK_TRIES = 5;
const LINK_WINDOW_MS = 10 * 60_000;
const linkTries = new Map();
// The per-chat notes below are capped (bounded.js): each chat that ever wrote
// to the bot stayed in them for as long as the server ran. A chat dropped is
// at worst told how to link once more.
const CHATS_MAX = 10_000;
function linkAllowed(chat) {
  const now = Date.now();
  const t = linkTries.get(chat);
  if (!t || t.until <= now) {
    keep(linkTries, chat, { n: 1, until: now + LINK_WINDOW_MS }, CHATS_MAX);
    return true;
  }
  t.n += 1;
  return t.n <= LINK_TRIES;
}

const NOT_LINKED =
  'This chat is not linked to an ETH Roundtrip account. Sign in, open Settings > Telegram and press Link a chat.';

async function handle(updates) {
  // Pending from the first update: a shutdown during the wait for the bot's
  // name below must put the whole batch back, not none of it.
  pendingFrom = updates[0]?.update_id ?? null;
  // Each chat's link, read once for the batch: only to find each chat's last
  // word below. Every command is answered from a fresh read.
  const links = new Map();
  const linkOf = (chat) => {
    if (!links.has(chat)) links.set(chat, linkOfChat(chat));
    return links.get(chat);
  };
  // Only needed to tell our commands from another bot's, so only asked when
  // some message in the batch carries a suffix.
  const me = updates.some((u) => /^\/\S*@/.test(u.message?.text ?? '')) ? await botUsername() : null;
  let stale = 0;
  let dropped = 0;
  // The cap is per chat: shared, ten /price from one account's group dropped
  // another account's /holding for good, and a stranger's link attempts -
  // limited per chat already by `linkAllowed` - counted against it too.
  const handledIn = new Map();
  const handled = (chat) => handledIn.get(chat) ?? 0;

  // Each chat's last /watch or /unwatch in the batch: what that chat wants
  // now. An /unwatch is exempt from the age limit and the cap below only while
  // it is its chat's last word. Exempt whatever followed it, an old /unwatch
  // with a /watch typed after it - both waiting out a restart, or past the cap -
  // stopped the reports the user had asked for last, while the /watch was
  // skipped as stale or dropped. Per chat since /watch is: one for the whole
  // batch let another account's /watch make this chat's /unwatch stale.
  const lastWord = new Map();
  updates.forEach((u, i) => {
    const chat = String(u.message?.chat?.id);
    const c = linkOf(chat) ? commandOf(u.message?.text, me) : null;
    if (c === 'watch' || c === 'unwatch') lastWord.set(chat, i);
  });

  for (const [i, update] of updates.entries()) {
    const msg = update.message;
    if (!msg) continue;

    // Not ours. Confirmed already, so the queue is not blocked by it, and never
    // answered. One line per stranger per run, which is what makes two
    // otherwise baffling cases legible: messaging the bot privately, and a
    // group being upgraded to a supergroup, which changes its id.
    const from = String(msg.chat?.id);
    const command = commandOf(msg.text, me);

    // A group upgraded to a supergroup: Telegram says so in the old group
    // (`migrate_to_chat_id`) and the new one (`migrate_from_chat_id`), and the
    // link follows to the new id. Left behind, the new group's commands were
    // ignored and its alerts refused forever.
    if (msg.migrate_to_chat_id != null || msg.migrate_from_chat_id != null) {
      const [was, now] =
        msg.migrate_to_chat_id != null ? [from, String(msg.migrate_to_chat_id)] : [String(msg.migrate_from_chat_id), from];
      try {
        if (moveChat(was, now)) console.log(`Linked chat ${was} became supergroup ${now}.`);
      } catch (err) {
        console.error('Could not move a linked chat to its supergroup:', err.message);
      }
      links.delete(was);
      links.delete(now);
      continue;
    }

    // Linking a chat: the one thing an unlinked chat may ask. Fresh only - a
    // code is good for ten minutes, so one waiting out a long restart has
    // expired anyway - and counted per chat.
    if ((command === 'start' || command === 'link') && argOf(msg.text)) {
      if (stopping) break;
      if (Number.isFinite(msg.date) && Date.now() / 1000 - msg.date > MAX_AGE_S) {
        stale += 1;
        continue;
      }
      if (!linkAllowed(from)) continue;
      pendingFrom = update.update_id;
      let text;
      try {
        const result = useLinkCode(argOf(msg.text), msg.chat);
        text = result.text;
        // The owner hears of every chat linked, as of every passkey added:
        // a chat linked by whoever had the password answers for the account.
        const config = authConfig();
        if (result.linked && config) {
          const owner = prepare('SELECT email FROM users WHERE id = ?').get(result.userId);
          if (owner) {
            const when = new Date().toISOString().slice(0, 16).replace('T', ' ');
            sendMail('chatLinked', owner.email, { chat: result.linked.title, alerts: result.linked.alerts, when }, config);
          }
        }
      } catch (err) {
        console.error('Could not link a chat:', err.message);
        text = 'Could not link this chat just now. Try again in a moment.';
      }
      links.delete(from);
      await reply(text, from);
      continue;
    }

    // Read for this command, not once for the batch: a batch answers one
    // command after another, each send up to ten seconds, and a chat unlinked
    // (or its account switched off) partway through was still answered with
    // the account's positions from the batch's first look.
    const link = linkOfChat(from);
    if (!link) {
      if (!state.seenForeign.has(from)) {
        note(state.seenForeign, from, CHATS_MAX);
        console.log(`A bot command arrived from chat ${from}, which is not linked to an account. Ignored.`);
      }
      // One line saying how, to a bare /start - what Telegram sends when a
      // chat with the bot is first opened - once per chat per run. Its own
      // set, apart from the log's: inside that block, a chat that had sent
      // anything else first never got it.
      if (command === 'start' && !stopping && !state.toldHow.has(from)) {
        note(state.toldHow, from, CHATS_MAX);
        await reply(NOT_LINKED, from);
      }
      continue;
    }

    if (!command) continue;
    const stop = command === 'unwatch' && lastWord.get(from) === i;

    // Except /unwatch, while it is the last word (`stop`). An old request for a
    // report is not one for a report now, but an old request to stop is still
    // one to stop: skipped as stale after the app was down ten minutes, it was
    // confirmed to Telegram and dropped, and the reports went on coming every
    // twenty minutes.
    if (!stop && Number.isFinite(msg.date) && Date.now() / 1000 - msg.date > MAX_AGE_S) {
      stale += 1;
      continue;
    }

    // Past the cap they are dropped, and the offset covering them has already
    // been written, so they are gone rather than deferred. Rare enough to be
    // worth a line in the log rather than a second queue.
    //
    // Except /unwatch, while it is the last word, for the reason it is exempt
    // from the age limit above: dropped as the eleventh command of a batch, it
    // was confirmed to Telegram and lost, and the reports kept coming.
    if (handled(from) >= MAX_PER_BATCH && !stop) {
      dropped += 1;
      continue;
    }

    // Shutdown has begun: nothing more is answered here. `stopBotPoller` has
    // already put the offset back to this command (`rewindUnanswered`), so it
    // and the rest of the batch are handed out again after the restart.
    if (stopping) break;

    handledIn.set(from, handled(from) + 1);
    pendingFrom = update.update_id;
    try {
      const text = await textFor(command, link);
      // And again once the answer is written, which for /holding and /summary
      // waits on prices and rates: it goes only to a chat still linked to the
      // account it was written for.
      const still = linkOfChat(from);
      if (still?.id !== link.id || still.user_id !== link.user_id) continue;
      await reply(text, from);
    } catch (err) {
      console.error(`Could not answer /${command}:`, redact(err.message));
    }
  }
  pendingFrom = null;

  if (stale) {
    console.log(`Skipped ${stale} bot command${stale === 1 ? '' : 's'} older than ${MAX_AGE_S} seconds.`);
  }
  if (dropped) {
    console.log(`Dropped ${dropped} bot command${dropped === 1 ? '' : 's'} over the ${MAX_PER_BATCH} per chat per batch limit.`);
  }
}

/* ------------------------------------------------------------------- the loop */

/**
 * The tick under way, for shutdown to wait on. The offset is confirmed to
 * Telegram before a batch is answered, so a process that closed its database
 * mid-batch lost those commands for good: confirmed, never answered, never
 * handed out again. Settles, never rejects.
 */
let tickInFlight = null;
export function botTickDone() {
  return tickInFlight ?? Promise.resolve();
}

async function loop() {
  while (running) {
    try {
      const tick = runBotTick();
      tickInFlight = tick.catch(() => {});
      const out = await tick;
      tickInFlight = null;
      if (!running) break;
      // Without the lease there is nothing to do and nothing to ask, so this
      // instance costs one local UPDATE every half minute and no network at all.
      if (out.polled === false && out.reason === 'lease held elsewhere') await sleep(LEASE_RETRY_MS);
      else if (out.error) await sleep(backoff);
    } catch (err) {
      tickInFlight = null;
      // An aborted poll on the way out is not a fault.
      if (running && err.name !== 'AbortError') {
        state.lastError = redact(err.message);
        console.error('Bot loop error:', state.lastError);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
        await sleep(backoff);
      }
    }
  }
}

export function startBotPoller() {
  if (running) return;

  if (OFF) {
    console.log(`Bot commands are off: ${settingName('BOT_OFF')} is set.`);
    return;
  }
  const { configured, reason } = telegramConfig();
  if (!configured) {
    console.log(`Bot commands are off: ${reason}`);
    return;
  }

  running = true;
  stopping = false;
  state.stopped = false;
  console.log('Bot commands are listening in every chat linked to an account.');
  loop();
}

/**
 * Synchronous, because the shutdown path in server.js is, and the abort is what
 * makes it immediate: a fetch waiting on a fifty second long poll would
 * otherwise hold the process open for the rest of it.
 */
export function stopBotPoller() {
  if (!running) return;
  running = false;
  stopping = true;
  controller?.abort();
  clearTimeout(sleepTimer);
  wake?.();
  // Before the lease goes, which the rewind is conditional on.
  rewindUnanswered();
  releaseLease();
}

/**
 * The batch being answered: the offset written for it, and the first update
 * in it not yet answered. Telegram only forgets an update once getUpdates is
 * next called past it, and that call reads `next_offset`; so putting the
 * offset back is all it takes for a command confirmed here but never answered
 * to be handed out again.
 */
let committedNext = null;
let pendingFrom = null;

/**
 * Set once shutdown begins, and only by it, so a batch stops answering then.
 * Not `running`, which is false too for a tick driven by hand - the checks
 * run `runBotTick` with no poller started.
 */
let stopping = false;

/**
 * On the way out, put the offset back to the first command of this batch not
 * yet answered. Shutdown waits twelve seconds for a batch, and a batch answers
 * one command after another: with Telegram slow, the fourth /price of four was
 * cut off, its offset already written, and never answered at all. The command
 * whose reply is in flight is put back too, so it may be answered twice - a
 * repeat beats a silence. Only if nothing moved the offset since: written by
 * the holder of the lease, and still the one this batch wrote.
 */
function rewindUnanswered() {
  if (!db.open || committedNext === null || pendingFrom === null) return;
  try {
    prepare(`
      UPDATE bot_state SET next_offset = @from, updated_at = @now
       WHERE id = 1 AND holder = @me AND next_offset = @committed
    `).run({ from: pendingFrom, committed: committedNext, me: ME, now: nowISO() });
  } catch (err) {
    console.error('Could not put the bot offset back:', err.message);
  }
}

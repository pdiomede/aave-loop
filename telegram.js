/**
 * Sending a message to a Telegram group.
 *
 * One call, one message, and a result that says which of the two kinds of
 * failure happened. That distinction is the only interesting thing in here:
 * a timeout leaves us genuinely unsure whether the message arrived, so it is
 * worth trying again, while Telegram answering "no such chat" will say the
 * same thing forever and retrying it is just noise in the group's stead.
 */
import { telegramConfig } from './config.js';
import { setting } from './env.js';

const API = (setting('TELEGRAM_URL') || 'https://api.telegram.org').replace(/\/+$/, '');

// Longer than a price lookup. This runs on a timer nobody is waiting on, and
// a message worth sending is worth waiting a moment for.
const TIMEOUT_MS = 10_000;

/**
 * The token appears in the URL, and Node puts the URL in some of its network
 * errors. Every string leaving this module goes through here first, so a token
 * cannot reach a log file or a browser by accident.
 */
const redact = (text) => String(text ?? '').replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot<token>');

/**
 * Send one message. Never throws.
 *
 * Plain text by default, and every caller that carries a figure or a name from
 * outside this app leaves it that way. In HTML or Markdown a group name with an
 * underscore or a `<` in it fails the whole send, and the first anyone would
 * know is a message that never arrived.
 *
 * `parseMode` is opt-in for the one case that has earned it: a table of numbers
 * this app built itself. Telegram draws message text in a proportional font, so
 * columns only line up inside a `<pre>`, and a report nobody can read down is
 * not much of a report. Whatever asks for it escapes its own content and has a
 * plain-text fallback ready.
 *
 * `chatId` is required: the chat that asked, for a bot reply, or an account's
 * linked chat (tglinks.js) for an alert, a /watch report or a test. Before
 * 4.0.0 it defaulted to TELEGRAM_CHAT_ID; with several accounts on one bot a
 * default would be someone's chat, so a send that names none is refused as a
 * setup error, which the alert sweep waits out without counting a try.
 */
export async function sendTelegramMessage(text, { parseMode = null, chatId: to = null } = {}) {
  const { configured, token, reason } = telegramConfig();
  if (!configured) return { ok: false, retryable: false, setup: true, error: reason };
  // Since 4.0.0 every message names its chat: an account's linked chat
  // (tglinks.js), or the chat a command came from. There is no default chat
  // any more, so nothing can fall through to someone else's.
  if (to == null || to === '') {
    return { ok: false, retryable: false, setup: true, error: 'No Telegram chat is linked. Link one in Settings > Telegram.' };
  }

  try {
    const res = await fetch(`${API}/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        chat_id: to,
        text,
        disable_web_page_preview: true,
        ...(parseMode ? { parse_mode: parseMode } : {}),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const body = await res.json().catch(() => null);
    if (res.ok && body?.ok) return { ok: true, retryable: false, error: null };
    // A 200 that is not Telegram's answer - a captive portal's or a proxy's
    // HTML page, or Telegram's own reply cut off before its end - says nothing
    // about whether the message arrived. Read as a refusal it used a goal up
    // for good, never retried; it is an unknown outcome, counted like a timeout.
    if (res.ok && typeof body?.ok !== 'boolean') {
      return { ok: false, retryable: true, setup: false, error: 'Telegram sent back an answer that could not be read.' };
    }

    const described = redact(body?.description || `Telegram answered ${res.status}.`);
    // 5xx is Telegram having a bad minute, and 429 is it asking us to slow
    // down - both are worth trying again. Anything else it said about our
    // request will be just as true the next time we ask.
    //
    // 429 was the one this got wrong. Telegram rate limits a bot per chat, and
    // a flood controlled alert was filed under "it will never work", which left
    // the row marked fired and the message never sent. It is the one failure
    // that is certain to pass on its own.
    const retryable = res.status >= 500 || res.status === 429;
    // Wrong setup rather than a wrong message: a token Telegram does not know
    // (401), a chat the bot is not in or was removed from (403), a chat id that
    // names nothing, a group since upgraded to a supergroup, or a group whose
    // admins have not let the bot post (400, "not enough rights", "have no
    // rights to send a message"), or a channel it is not an admin of ("need
    // administrator rights in the channel chat") - those two were taken for a
    // refusal of the message and used the reached goal up for good. Fixing
    // config.env or the group cures these, so whatever was being sent is worth
    // sending again once it is - an alert waits for that rather than being
    // used up, which is what `setup` tells it.
    // A 404 too: sendMessage exists, so Telegram answering "Not Found" means
    // the token in the URL is malformed - pasted with its "bot" prefix, say.
    const setup =
      res.status === 401 ||
      res.status === 403 ||
      res.status === 404 ||
      (res.status === 400 &&
        /chat not found|upgraded to a supergroup|not a member|bot was kicked|not enough rights|have no rights to send|need administrator rights|CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|TOPIC_CLOSED/i.test(
          described,
        ));
    // A group upgraded to a supergroup has a new id, which Telegram names in
    // the refusal: `sendFollowing` (tglinks.js) moves the link and sends again.
    const movedTo = body?.parameters?.migrate_to_chat_id;
    return { ok: false, retryable, setup, error: described, ...(movedTo == null ? {} : { movedTo: String(movedTo) }) };
  } catch (err) {
    // No connection at all - refused, no DNS, no route - means the request
    // never reached Telegram, so it certainly did not arrive. `notSent` keeps
    // that from being counted as one of an alert's three tries, which are for
    // a send that may have got through: half an hour offline used a reached
    // goal up for good, as "fetch failed". A timeout or a reset mid-request
    // may have been delivered, and still counts.
    const code = err.cause?.code;
    const notSent = ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code);
    const message =
      err.name === 'TimeoutError'
        ? 'Telegram did not answer in time.'
        : notSent
          ? `Could not reach Telegram (${code}).`
          : redact(err.message);
    return { ok: false, retryable: true, notSent, error: message };
  }
}

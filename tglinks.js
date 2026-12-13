import crypto from 'node:crypto';
import { db, prepare } from './db.js';
import { escHtml } from './format.js';
import QRCode from 'qrcode';
import { sendTelegramMessage } from './telegram.js';

/**
 * Which Telegram chat belongs to which account, since 4.0.0.
 *
 * Until then the bot answered the one chat in config.env (`TELEGRAM_CHAT_ID`,
 * and `TELEGRAM_OWNER_ID`'s private chat) and every alert went there. With
 * several accounts on one bot, each links its own chats: Settings makes a
 * code (`newLinkCode`), and the chat that sends it to the bot - `/start
 * <code>`, which Telegram's t.me link sends by itself, or `/link <code>` - is
 * linked to that account (`useLinkCode`). A chat id alone links nothing: a
 * code is short-lived, single use, and stored only as its SHA-256, so knowing
 * someone's chat id, or reading the table, links no chat to their account.
 *
 * A chat belongs to one account (UNIQUE chat_id): `/holding` in it must have
 * one answer. One of an account's chats takes its alerts (`alerts = 1`, at
 * most one by the partial index); the first chat linked does, and Settings
 * can move it. Commands are answered in every linked chat.
 *
 * `/watch` is per link (`telegram_watch`), so unlinking a chat ends its
 * reports with it (ON DELETE CASCADE).
 *
 * Server-only.
 */

const CODE_TTL_MS = 10 * 60_000;
const nowISO = () => new Date().toISOString();
const hashCode = (code) => crypto.createHash('sha256').update(String(code)).digest('hex');

/** The link of a chat, with its account: `{ id, user_id, chat_id, alerts, name }`, or null. */
export function linkOfChat(chatId) {
  if (!db.open) return null;
  return (
    prepare(`
      SELECT l.*, u.name FROM telegram_links l JOIN users u ON u.id = l.user_id
       WHERE l.chat_id = ? AND u.disabled_at IS NULL
    `).get(String(chatId)) ?? null
  );
}

/** Where `userId`'s alerts go: their alerts chat, or null when none is linked. */
export function alertChatOf(userId) {
  if (!db.open || userId == null) return null;
  // Not for a switched-off account, whose chats the bot already treats as
  // unlinked: its alerts wait, uncounted, as with no chat at all.
  return (
    prepare(`
      SELECT l.* FROM telegram_links l JOIN users u ON u.id = l.user_id AND u.disabled_at IS NULL
       WHERE l.user_id = ? AND l.alerts = 1
    `).get(userId) ?? null
  );
}

/** An account's chats, alerts chat first, with whether each is watching. */
export function linksOf(userId) {
  return prepare(`
    SELECT l.id, l.chat_id, l.title, l.kind, l.alerts, l.created_at, (w.link_id IS NOT NULL) AS watching
      FROM telegram_links l LEFT JOIN telegram_watch w ON w.link_id = l.id
     WHERE l.user_id = ? ORDER BY l.alerts DESC, l.created_at
  `)
    .all(userId)
    .map((l) => ({
      id: l.id,
      title: l.title,
      kind: l.kind,
      alerts: Boolean(l.alerts),
      watching: Boolean(l.watching),
      createdAt: l.created_at,
    }));
}

/**
 * A t.me link as a QR code, for a phone's camera: groups mostly live on the
 * phone, and the page is read on a desktop. Answered as the modules - the
 * side and a '0'/'1' per module, row by row - not an SVG, so the page draws
 * it from data and inserts no markup it did not write. Null for no link.
 */
export function linkQr(url) {
  if (!url) return null;
  const { size, data } = QRCode.create(url, { errorCorrectionLevel: 'M' }).modules;
  return { size, bits: Array.from(data, (m) => (m ? '1' : '0')).join('') };
}

/**
 * A code for linking a chat to `userId`, valid ten minutes, once. Telegram's
 * deep links take letters, digits, `_` and `-` up to 64; this is 22 of them.
 * A new code voids the account's older unused ones.
 */
export function newLinkCode(userId) {
  const code = crypto.randomBytes(16).toString('base64url');
  // One time, stored and answered: the page tells its own code from one made
  // since in another tab by comparing it with what the server holds.
  const expiresAt = new Date(Date.now() + CODE_TTL_MS).toISOString();
  db.transaction(() => {
    prepare('DELETE FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL').run(userId);
    prepare('INSERT INTO telegram_link_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hashCode(code), userId, expiresAt);
  }).immediate();
  return { code, expiresAt, expiresInMs: CODE_TTL_MS };
}

/** When `userId`'s open link code expires, or null when none is waiting. */
export function openCodeExpiry(userId) {
  return (
    prepare('SELECT expires_at FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL AND expires_at > ?').get(userId, nowISO())
      ?.expires_at ?? null
  );
}

/**
 * A group upgraded to a supergroup gets a new chat id. The link follows it:
 * left on the old id, the new group's commands were ignored as not linked and
 * every alert was refused and put back, uncounted, forever. When the new id is
 * linked already, the old link goes, its alerts passed on as an unlink does.
 */
export function moveChat(fromId, toId) {
  if (!db.open || fromId == null || toId == null || String(fromId) === String(toId)) return false;
  return db.transaction(() => {
    const old = prepare('SELECT * FROM telegram_links WHERE chat_id = ?').get(String(fromId));
    if (!old) return false;
    const there = prepare('SELECT * FROM telegram_links WHERE chat_id = ?').get(String(toId));
    if (!there) {
      prepare("UPDATE telegram_links SET chat_id = ?, kind = 'supergroup' WHERE id = ?").run(String(toId), old.id);
      return true;
    }
    prepare('DELETE FROM telegram_links WHERE id = ?').run(old.id);
    if (old.alerts) {
      const next =
        there.user_id === old.user_id
          ? there
          : prepare('SELECT id FROM telegram_links WHERE user_id = ? ORDER BY created_at, id LIMIT 1').get(old.user_id);
      if (next) prepare('UPDATE telegram_links SET alerts = 1 WHERE id = ?').run(next.id);
    }
    return true;
  }).immediate();
}

/**
 * `sendTelegramMessage`, following a group upgraded to a supergroup: the link
 * is moved to the id Telegram names and the message sent there, once.
 */
export async function sendFollowing(text, options = {}) {
  const sent = await sendTelegramMessage(text, options);
  if (sent.ok || !sent.movedTo) return sent;
  try {
    moveChat(options.chatId, sent.movedTo);
  } catch (err) {
    console.error('Could not move a linked chat to its supergroup:', err.message);
  }
  console.log(`Linked chat ${options.chatId} became supergroup ${sent.movedTo}; sent there.`);
  return sendTelegramMessage(text, { ...options, chatId: sent.movedTo });
}

/**
 * Links `chat` (Telegram's chat object) to the account whose code `code` is.
 * Answers `{ ok, text }`: the sentence the bot replies with. The code is spent
 * only when the link is made, by a conditional UPDATE, so of two chats sending
 * one code exactly one is linked.
 */
export function useLinkCode(code, chat) {
  if (typeof code !== 'string' || !/^[\w-]{10,64}$/.test(code)) {
    return { ok: false, text: 'That is not a link code. Make a new one in ETH Roundtrip, under Settings > Telegram.' };
  }
  const chatId = String(chat?.id);
  const title = String(chat?.title || [chat?.first_name, chat?.last_name].filter(Boolean).join(' ') || chat?.username || 'Telegram chat').slice(0, 80);
  const kind = typeof chat?.type === 'string' ? chat.type : null;
  return db.transaction(() => {
    const now = nowISO();
    const row = prepare('SELECT user_id FROM telegram_link_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ?').get(
      hashCode(code),
      now,
    );
    if (!row) {
      return { ok: false, text: 'That code has expired or was already used. Make a new one in ETH Roundtrip, under Settings > Telegram.' };
    }
    const owner = prepare('SELECT name, disabled_at FROM users WHERE id = ?').get(row.user_id);
    if (!owner || owner.disabled_at) return { ok: false, text: 'That account cannot link a chat.' };
    let existing = prepare(
      'SELECT l.id, l.user_id, l.alerts, u.disabled_at FROM telegram_links l JOIN users u ON u.id = l.user_id WHERE l.chat_id = ?',
    ).get(chatId);
    // A switched-off account's link holds a chat nobody can unlink - its owner
    // cannot sign in - and the bot answers it as unlinked, so the new account
    // takes it (its /watch goes with it, by cascade).
    if (existing?.disabled_at && existing.user_id !== row.user_id) {
      prepare('DELETE FROM telegram_links WHERE id = ?').run(existing.id);
      // Its alerts move to its next chat, as unlink() does: left with none, the
      // account switched back on waited for alerts that were never sent.
      if (existing.alerts) {
        const next = prepare('SELECT id FROM telegram_links WHERE user_id = ? ORDER BY created_at, id LIMIT 1').get(existing.user_id);
        if (next) prepare('UPDATE telegram_links SET alerts = 1 WHERE id = ?').run(next.id);
      }
      existing = null;
    }
    if (existing && existing.user_id !== row.user_id) {
      // The code is left unspent, so it can still link another chat.
      return { ok: false, text: 'This chat is already linked to another ETH Roundtrip account. Unlink it there first.' };
    }
    prepare('UPDATE telegram_link_codes SET used_at = ? WHERE code_hash = ?').run(now, hashCode(code));
    if (existing) return { ok: true, userId: row.user_id, text: 'This chat was already linked to your account.' };
    const hasAlerts = Boolean(prepare('SELECT 1 FROM telegram_links WHERE user_id = ? AND alerts = 1').get(row.user_id));
    prepare('INSERT INTO telegram_links (user_id, chat_id, title, kind, alerts, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      row.user_id,
      chatId,
      title,
      kind,
      hasAlerts ? 0 : 1,
      now,
    );
    return {
      ok: true,
      userId: row.user_id,
      // A new link, for the owner's "chat linked" mail (bot.js).
      linked: { title, alerts: !hasAlerts },
      text:
        // Escaped: the reply goes out as HTML, and a name with < or & made Telegram
        // refuse the whole confirmation.
        `Linked to ${escHtml(owner.name)}'s ETH Roundtrip account.` +
        (hasAlerts ? ' Commands are answered here; alerts go to the chat chosen in Settings.' : ' Price alerts will arrive here.') +
        (kind && kind !== 'private' ? ' Anyone in this group can ask the bot for this account\'s positions.' : ''),
    };
  }).immediate();
}

/** Unlinks one of `userId`'s chats. When it took the alerts, the next oldest chat does. */
export function unlink(userId, linkId) {
  return db.transaction(() => {
    const link = prepare('SELECT * FROM telegram_links WHERE id = ? AND user_id = ?').get(linkId, userId);
    if (!link) return false;
    prepare('DELETE FROM telegram_links WHERE id = ?').run(linkId);
    if (link.alerts) {
      const next = prepare('SELECT id FROM telegram_links WHERE user_id = ? ORDER BY created_at, id LIMIT 1').get(userId);
      if (next) prepare('UPDATE telegram_links SET alerts = 1 WHERE id = ?').run(next.id);
    }
    return true;
  }).immediate();
}

/** Makes one of `userId`'s chats the one that takes alerts. */
export function chooseAlertChat(userId, linkId) {
  return db.transaction(() => {
    if (!prepare('SELECT 1 FROM telegram_links WHERE id = ? AND user_id = ?').get(linkId, userId)) return false;
    prepare('UPDATE telegram_links SET alerts = 0 WHERE user_id = ? AND alerts = 1').run(userId);
    prepare('UPDATE telegram_links SET alerts = 1 WHERE id = ?').run(linkId);
    return true;
  }).immediate();
}

/* -------------------------------------------------------------------- watch */

/** Starts or stops `/watch` in a linked chat; the first report is `everyMs` away. */
export function setWatch(linkId, on, everyMs) {
  if (!db.open) return;
  if (on) {
    prepare(
      'INSERT INTO telegram_watch (link_id, next_at) VALUES (?, ?) ON CONFLICT (link_id) DO UPDATE SET next_at = excluded.next_at',
    ).run(linkId, new Date(Date.now() + everyMs).toISOString());
  } else {
    prepare('DELETE FROM telegram_watch WHERE link_id = ?').run(linkId);
  }
}

/** Every watch, with its chat and account: what the bot's timer walks. */
export function watches() {
  if (!db.open) return [];
  return prepare(`
    SELECT w.link_id, w.next_at, l.chat_id, l.user_id
      FROM telegram_watch w JOIN telegram_links l ON l.id = w.link_id
      JOIN users u ON u.id = l.user_id AND u.disabled_at IS NULL
     ORDER BY w.next_at
  `).all();
}

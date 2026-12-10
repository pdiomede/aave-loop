#!/usr/bin/env node
/**
 * Give a ledger from before 4.0.0 to its owner's account.
 *
 *   node scripts/claim-legacy.mjs --email you@example.com [--name "Your name"]          # dry run
 *   node scripts/claim-legacy.mjs --email you@example.com [--name "Your name"] --apply  # write it
 *
 * Before 4.0.0 there was one reader and no accounts; since, every trade and
 * wallet belongs to one, and rows with none are shown to nobody. This makes
 * (or finds) the account for --email and gives it every trade and wallet that
 * has no owner - their alerts and stage hashes follow, as they hang off the
 * trades - and links the chats config.env named (TELEGRAM_CHAT_ID for alerts,
 * TELEGRAM_OWNER_ID for commands), carrying /watch across if it was on.
 *
 * Only rows with no owner are touched, so running it again changes nothing,
 * and another account's rows never move. On a ledger already claimed it makes
 * no new account: every row has an owner, and there is nothing to give it. All in one transaction: a dry run is
 * the same run rolled back, so it reports exactly what --apply would do, and
 * a check that fails at the end undoes everything.
 *
 * A new account has no password and is not confirmed. Then run
 *   node scripts/account.mjs setup-link --email you@example.com
 * and open the link it prints to choose one.
 *
 * Against ETHROUNDTRIP_DB (or the older MYAAVE_DB), or data/myaave.db. Take a
 * backup first (./backupDatabase.sh).
 */
import { argsOf, fail, openLedger } from './open-ledger.mjs';

const args = argsOf(process.argv.slice(2), { email: 'value', name: 'value', apply: 'flag', help: 'flag' });
if (args.help || args._.includes('-h')) {
  console.log('Usage: node scripts/claim-legacy.mjs --email <address> [--name "<name>"] [--apply]');
  process.exit(0);
}
if (args._.length) fail(`Unknown argument "${args._[0]}". Try --help.`);
if (!args.email) fail('Give the owner\'s address: --email you@example.com');

// A config.env that cannot be read reads as one that names no chat, and the
// claim went on and linked nothing; stopped here, before the ledger is opened.
const { telegramConfig } = await import('../config.js');
const { file: configFile } = telegramConfig();
if (configFile.problem) fail(`${configFile.problem} The claim links the chats it names, so nothing was done. (${configFile.path})`);

const { db } = await openLedger('claim-legacy.mjs', { preview: !args.apply });
const { normalEmail, cleanName } = await import('../auth.js');

const email = normalEmail(args.email);
if (!email) fail(`"${args.email}" is not an email address.`);
const name = cleanName(args.name ?? email.split('@')[0]);
if (!name) fail('Give a name of up to 80 characters: --name "Your name"');

const DRY = new Error('dry run');
const nowISO = () => new Date().toISOString();
const count = (sql, ...p) => db.prepare(sql).get(...p).n;

const report = [];
let outcome;
try {
  outcome = db
    .transaction(() => {
      const now = nowISO();
      let user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
      if (user?.disabled_at) throw new Error(`The account for ${email} is switched off. Turn it on first: node scripts/account.mjs enable --email ${email}`);
      const made = !user;
      // A ledger already claimed - every row has an owner, and accounts exist -
      // has nothing for a new account to take. Run there with another
      // address, it made that account and linked config.env's chats to it,
      // so whoever the address was got the bot's answers in those chats.
      const ownerless =
        count('SELECT COUNT(*) AS n FROM trades WHERE user_id IS NULL') + count('SELECT COUNT(*) AS n FROM wallets WHERE user_id IS NULL');
      if (made && !ownerless && count('SELECT COUNT(*) AS n FROM users')) {
        throw new Error(
          `Every trade and wallet already has an owner, so there is nothing for ${email} to claim, and no account was made or chat linked. To open an account: node scripts/account.mjs create --email ${email}`,
        );
      }
      if (made) {
        const id = db
          .prepare('INSERT INTO users (name, email, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run(name, email, now, now).lastInsertRowid;
        user = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
      }
      report.push(made ? `Account: new, #${user.id} ${email} (${name}), no password yet.` : `Account: #${user.id} ${email} (${user.name}), already there.`);
      // Signed up but never confirmed: its password, if any, was typed by
      // whoever signed up with this address, who may not be its owner.
      if (!made && !user.email_verified_at) {
        report.push('  It is not confirmed: its password, if it has one, was not necessarily chosen by you. Open it with a setup link.');
        if (args.name) db.prepare('UPDATE users SET name = ?, updated_at = ? WHERE id = ?').run(name, now, user.id);
      }
      // Links already broken before the claim (rows deleted with foreign keys
      // off) are the ledger's own: only new ones stop the claim.
      const fkKey = (r) => `${r.table}:${r.rowid}:${r.parent}`;
      const brokenBefore = new Set(db.pragma('foreign_key_check').map(fkKey));

      const n = {
        wallets: count('SELECT COUNT(*) AS n FROM wallets WHERE user_id IS NULL'),
        trades: count('SELECT COUNT(*) AS n FROM trades WHERE user_id IS NULL'),
        alerts: count('SELECT COUNT(*) AS n FROM alerts a JOIN trades t ON t.id = a.trade_id WHERE t.user_id IS NULL'),
        hashes: count('SELECT COUNT(*) AS n FROM stage_tx s JOIN trades t ON t.id = s.trade_id WHERE t.user_id IS NULL'),
      };

      // Wallets first: a trade may only name a wallet of its own owner (a
      // trigger holds it), so the trades follow wallets that are already the account's.
      // A wallet whose name or address the account already has (a rerun after
      // adding it again by hand) is a clash this cannot settle: it stops.
      try {
        db.prepare('UPDATE wallets SET user_id = ? WHERE user_id IS NULL').run(user.id);
      } catch (err) {
        if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
          const clash = db
            .prepare(`
              SELECT o.name, o.address, o.network FROM wallets o
               WHERE o.user_id IS NULL
                 AND EXISTS (SELECT 1 FROM wallets m WHERE m.user_id = ?
                              AND (m.name = o.name COLLATE NOCASE OR (m.network = o.network AND m.address = o.address)))
               LIMIT 1`)
            .get(user.id);
          const which = clash ? `"${clash.name}" (${clash.address} on ${clash.network})` : 'A wallet with no owner';
          throw new Error(`${which} has the same name or address as a wallet ${email} already has. Rename or delete one of them first.`);
        }
        throw err;
      }
      db.prepare('UPDATE trades SET user_id = ? WHERE user_id IS NULL').run(user.id);
      report.push(
        `Rows given to it: ${n.trades} trade${n.trades === 1 ? '' : 's'}, ${n.wallets} wallet${n.wallets === 1 ? '' : 's'},` +
          ` and with the trades ${n.alerts} alert${n.alerts === 1 ? '' : 's'} and ${n.hashes} stage hash${n.hashes === 1 ? '' : 'es'}.`,
      );

      // The chats config.env named, only on the run that gives the rows: a
      // rerun linked again a group its owner had since unlinked, whose
      // members could then ask for the owner's positions once more.
      const claiming = made || n.trades + n.wallets > 0;
      const { chatId, ownerId, chatName, chatNameSet } = claiming ? telegramConfig() : {};
      if (!claiming) report.push('Telegram: nothing was claimed, so no chat was linked.');
      const linkChat = (chat, title, wantAlerts) => {
        const held = db.prepare('SELECT * FROM telegram_links WHERE chat_id = ?').get(String(chat));
        if (held && held.user_id !== user.id) {
          report.push(`Telegram: chat ${chat} is linked to account #${held.user_id}; left as it is.`);
          return null;
        }
        if (held) {
          report.push(`Telegram: chat ${chat} was already linked to this account.`);
          return held;
        }
        const hasAlerts = Boolean(db.prepare('SELECT 1 FROM telegram_links WHERE user_id = ? AND alerts = 1').get(user.id));
        const alerts = wantAlerts && !hasAlerts ? 1 : 0;
        const kind = String(chat).startsWith('-') ? 'group' : 'private';
        const id = db
          .prepare('INSERT INTO telegram_links (user_id, chat_id, title, kind, alerts, created_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(user.id, String(chat), title, kind, alerts, now).lastInsertRowid;
        report.push(`Telegram: linked chat ${chat} (${title})${alerts ? ', for alerts' : ', for commands'}.`);
        return db.prepare('SELECT * FROM telegram_links WHERE id = ?').get(id);
      };
      // The group took the alerts before; it still does, unless the account
      // already chose an alerts chat. If the group is another account's, the
      // private chat takes them, or the owner had none.
      const links = {};
      // TELEGRAM_CHAT_NAME when it is set: unset, telegramConfig() answers its
      // own fallback ("your chat"), which became the group's stored title.
      if (chatId) links[chatId] = linkChat(chatId, String((chatNameSet && chatName) || 'Telegram group').slice(0, 80), true);
      if (ownerId && ownerId !== chatId) links[ownerId] = linkChat(ownerId, 'Private chat', !links[chatId]);
      if (claiming && !chatId && !ownerId) {
        report.push(
          configFile.found
            ? 'Telegram: config.env names no chat; link one later in Settings > Telegram.'
            : `Telegram: no config file at ${configFile.path} (ETHROUNDTRIP_CONFIG), so no chat was linked; link one later in Settings > Telegram.`,
        );
      }

      // /watch, which was one switch for the whole bot, and its chat (the
      // group when none was stored).
      const bot = claiming ? db.prepare('SELECT watch, watch_next_at, watch_chat FROM bot_state WHERE id = 1').get() : null;
      if (bot?.watch) {
        // A stored chat that left the config fell back to the group in the
        // old bot; so it does here.
        const chat = bot.watch_chat && [chatId, ownerId].includes(bot.watch_chat) ? bot.watch_chat : chatId;
        const link = chat ? links[chat] : null;
        if (link) {
          db.prepare('INSERT INTO telegram_watch (link_id, next_at) VALUES (?, ?) ON CONFLICT (link_id) DO NOTHING').run(
            link.id,
            bot.watch_next_at || now,
          );
          db.prepare('UPDATE bot_state SET watch = 0, watch_chat = NULL WHERE id = 1').run();
          report.push(`Telegram: /watch carried across to chat ${chat}.`);
        } else {
          report.push(
            chat
              ? `Telegram: /watch was on for chat ${chat}, which is another account's; send /watch from one of this account's chats.`
              : 'Telegram: /watch was on, but config.env names no chat; send /watch from a chat linked to this account.',
          );
        }
      }

      // Nothing left without an owner, and nothing pointing at a row that is
      // not there. Either fails: the whole run is undone.
      const orphans = count('SELECT COUNT(*) AS n FROM trades WHERE user_id IS NULL') + count('SELECT COUNT(*) AS n FROM wallets WHERE user_id IS NULL');
      if (orphans) throw new Error(`${orphans} row${orphans === 1 ? '' : 's'} still had no owner after the claim; nothing was written.`);
      const broken = db.pragma('foreign_key_check').filter((r) => !brokenBefore.has(fkKey(r)));
      if (broken.length) {
        throw new Error(
          `The claim would break the ledger's links (${broken.map((r) => `${r.table} row ${r.rowid} -> ${r.parent}`).join(', ')}); nothing was written.`,
        );
      }
      if (brokenBefore.size) report.push(`Note: ${brokenBefore.size} link${brokenBefore.size === 1 ? ' was' : 's were'} already broken before the claim (PRAGMA foreign_key_check) and left alone.`);

      if (!args.apply) throw DRY;
      return { user, made };
    })
    .immediate();
} catch (err) {
  // Only the account line: "Rows given to it" above a refusal read as done.
  if (err !== DRY) fail(`${report.filter((l) => !l.startsWith('Rows given to it')).join('\n')}${report.length ? '\n' : ''}Stopped: ${err.message} Nothing was written.`);
}

console.log(report.join('\n'));
if (!args.apply) {
  console.log('\nDry run: nothing was written. Run again with --apply to do it.');
} else {
  console.log('\nDone.');
  if (outcome.made || !outcome.user.password_hash || !outcome.user.email_verified_at) {
    console.log(`Next: node scripts/account.mjs setup-link --email ${email}`);
  }
}

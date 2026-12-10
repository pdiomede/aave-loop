#!/usr/bin/env node
/**
 * Accounts, from the server's own terminal.
 *
 *   node scripts/account.mjs list
 *   node scripts/account.mjs create --email <address> --name "<name>"
 *   node scripts/account.mjs setup-link --email <address>
 *   node scripts/account.mjs disable --email <address>
 *   node scripts/account.mjs enable --email <address>
 *   node scripts/account.mjs revoke-sessions --email <address>
 *
 * `setup-link` prints a one-time link, good for a day, to choose a password:
 * how the owner's account, made by claim-legacy.mjs with none, is first
 * opened, and how anyone locked out is let back in without email. Whoever
 * holds it can take the account, so it is printed here and sent nowhere; the
 * address counts as confirmed once it is used, as whoever ran this has the
 * server. A newer link voids an older one.
 *
 * `create` makes an account with no password, for a ledger whose sign-up is
 * closed (REGISTRATION_ENABLED off), and prints its setup link.
 *
 * `disable` switches an account off: it is signed out everywhere, cannot sign
 * in, its bot chats go quiet and its alerts wait. Its data is kept; `enable`
 * turns it back on.
 *
 * Against ETHROUNDTRIP_DB (or the older MYAAVE_DB), or data/myaave.db. Links
 * use APP_BASE_URL from config.env.
 */
import { argsOf, fail, openLedger } from './open-ledger.mjs';

const COMMANDS = ['list', 'create', 'setup-link', 'disable', 'enable', 'revoke-sessions'];
const args = argsOf(process.argv.slice(2), { email: 'value', name: 'value', help: 'flag' });
const [command, ...extra] = args._;
if (args.help || !command) {
  console.log(`Usage: node scripts/account.mjs <${COMMANDS.join('|')}> [--email <address>] [--name "<name>"]`);
  process.exit(args.help ? 0 : 1);
}
if (!COMMANDS.includes(command)) fail(`Unknown command "${command}". Try --help.`);
if (extra.length) fail(`Unknown argument "${extra[0]}". Try --help.`);

const { db } = await openLedger('account.mjs', { preview: command === 'list' });
const { normalEmail, cleanName, issueToken, revokeSessions } = await import('../auth.js');
const { accountConfig } = await import('../config.js');

const nowISO = () => new Date().toISOString();
const base = accountConfig(Number(process.env.PORT) || 3000).baseUrl;
// Without APP_BASE_URL a link names localhost on PORT or 3000, whatever port
// the server is on; said, so a link that leads nowhere is not a surprise. Set,
// the address does not depend on the port asked with.
const baseSet = accountConfig(1).baseUrl === accountConfig(2).baseUrl;
const setupLink = (userId) => {
  if (!baseSet) console.error(`APP_BASE_URL is not set, so this link assumes the server is at ${base}. Set APP_BASE_URL (or PORT) to its address if it is not.`);
  return `${base}/login#setup=${issueToken(userId, 'setup')}`;
};

function userOf() {
  if (!args.email) fail(`Give the account's address: --email you@example.com`);
  const email = normalEmail(args.email);
  if (!email) fail(`"${args.email}" is not an email address.`);
  return { email, user: db.prepare('SELECT * FROM users WHERE email = ?').get(email) };
}

function needUser() {
  const { email, user } = userOf();
  if (!user) fail(`No account for ${email}. "list" shows them all.`);
  return user;
}

const n = (sql, id) => db.prepare(sql).get(id).n;
const voidLinkCodes = (userId) => db.prepare('DELETE FROM telegram_link_codes WHERE user_id = ? AND used_at IS NULL').run(userId);
const pl = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

switch (command) {
  case 'list': {
    const users = db.prepare('SELECT * FROM users ORDER BY id').all();
    // Said whether or not there are accounts: a ledger not claimed yet, the
    // cutover's own state, answered only "No accounts yet.".
    const ownerless = ['trade', 'wallet']
      .map((t) => [t, db.prepare(`SELECT COUNT(*) AS n FROM ${t}s WHERE user_id IS NULL`).get().n])
      .filter(([, k]) => k)
      .map(([t, k]) => pl(k, t));
    const orphanLine = ownerless.length ? `\n${ownerless.join(' and ')} with no owner: run scripts/claim-legacy.mjs.` : '';
    if (!users.length) {
      console.log(`No accounts yet.${orphanLine}`);
      break;
    }
    const now = nowISO();
    for (const u of users) {
      // An account made here or by the claim waits for its setup link; one
      // with a password and no confirmation is a sign-up waiting for its mail.
      // Both read "not confirmed", a claimed owner like a stranger's sign-up.
      const state = u.disabled_at
        ? 'switched off'
        : !u.email_verified_at
          ? u.password_hash
            ? 'signed up, not confirmed'
            : 'waiting for its setup link'
          : !u.password_hash
            ? 'no password'
            : 'active';
      console.log(
        `#${u.id} ${u.email} (${u.name}) - ${state}; ` +
          `${pl(n('SELECT COUNT(*) AS n FROM trades WHERE user_id = ?', u.id), 'trade')}, ` +
          `${pl(n('SELECT COUNT(*) AS n FROM wallets WHERE user_id = ?', u.id), 'wallet')}, ` +
          `${pl(n('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?', u.id), 'passkey')}, ` +
          `${pl(n('SELECT COUNT(*) AS n FROM telegram_links WHERE user_id = ?', u.id), 'chat')}, ` +
          `${db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?').get(u.id, now).n} signed in`,
      );
    }
    if (orphanLine) console.log(orphanLine);
    break;
  }
  case 'create': {
    const { email, user } = userOf();
    if (user) fail(`${email} already has an account (#${user.id}). For a new password: setup-link --email ${email}`);
    const name = cleanName(args.name ?? '');
    if (!name) fail('Give a name of up to 80 characters: --name "Their name"');
    const now = nowISO();
    let id;
    try {
      id = db.prepare('INSERT INTO users (name, email, created_at, updated_at) VALUES (?, ?, ?, ?)').run(name, email, now, now).lastInsertRowid;
    } catch (err) {
      // A sign-up for the same address landed between the look above and
      // this insert: said in a sentence, not SQLite's stack trace.
      if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') fail(`${email} already has an account, made just now. For a new password: setup-link --email ${email}`);
      throw err;
    }
    console.log(`Made account #${id} for ${email}. Its link to choose a password, good for a day and once:\n${setupLink(id)}`);
    break;
  }
  case 'setup-link': {
    const u = needUser();
    if (u.disabled_at) fail(`${u.email} is switched off. Turn it on first: enable --email ${u.email}`);
    console.log(`A link to choose a password for ${u.email}, good for a day and once. Anyone who has it can take the account:\n${setupLink(u.id)}`);
    break;
  }
  case 'disable': {
    const u = needUser();
    if (u.disabled_at) {
      console.log(`${u.email} was already switched off.`);
      break;
    }
    const ended = db
      .transaction(() => {
        db.prepare('UPDATE users SET disabled_at = ?, updated_at = ? WHERE id = ?').run(nowISO(), nowISO(), u.id);
        // Every link it had is void, so one that leaked is no way back in
        // after `enable` either.
        db.prepare('UPDATE auth_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL').run(nowISO(), u.id);
        // And its Telegram link code: refused while it is off, it linked a
        // chat again once `enable` came inside its ten minutes.
        voidLinkCodes(u.id);
        return revokeSessions(u.id);
      })
      .immediate();
    console.log(`${u.email} is switched off; ${ended} session${ended === 1 ? '' : 's'} ended.`);
    break;
  }
  case 'enable': {
    const u = needUser();
    db.prepare('UPDATE users SET disabled_at = NULL, updated_at = ? WHERE id = ?').run(nowISO(), u.id);
    console.log(u.disabled_at ? `${u.email} is switched on again.` : `${u.email} was not switched off.`);
    break;
  }
  case 'revoke-sessions': {
    const u = needUser();
    // As Settings' "sign out the other devices" does: a link code asked for
    // on a device signed out here could otherwise still link a chat.
    const ended = db.transaction(() => {
      voidLinkCodes(u.id);
      return revokeSessions(u.id);
    }).immediate();
    console.log(`${ended} session${ended === 1 ? '' : 's'} of ${u.email} ended.`);
    break;
  }
}

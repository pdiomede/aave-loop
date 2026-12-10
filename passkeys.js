/**
 * Passkeys (WebAuthn): sign in without a password, prove it is you again
 * without one, and the list under Settings > Passkeys. Server-only, beside
 * auth.js, whose sessions and limits it uses. Verified by
 * @simplewebauthn/server; the browser half is public/webauthn.js.
 *
 * A passkey is discoverable and asks for user verification (a fingerprint,
 * a face, a PIN), so signing in needs no email: the credential names its
 * account, and the device has already asked who is holding it.
 *
 * Challenges live in the ledger (`webauthn_challenges`), not in memory, so
 * one started on one copy of the app is finished on the other, and each is
 * spent by a conditional UPDATE: of two answers to one challenge, one wins.
 */

import crypto from 'node:crypto';
import express from 'express';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { db, prepare } from './db.js';
import {
  authConfig,
  clientOf,
  deviceOf,
  forgetTries,
  giveBack,
  limit,
  logEvent,
  needRecentAuth,
  publicUser,
  refreshSession,
  requireUser,
  signedOut,
  startSession,
  stillSignedIn,
} from './auth.js';
import { sendMail } from './mail.js';

const CHALLENGE_MS = 5 * 60_000;
const NAME_MAX = 60;
const PER_USER_MAX = 20;

export const passkeyRouter = express.Router();

const route = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function refuse(message, status = 400, field = undefined) {
  const err = new Error(message);
  err.status = status;
  err.field = field;
  err.public = true;
  return err;
}

const nowISO = () => new Date().toISOString();
const when = () => new Date().toISOString().slice(0, 16).replace('T', ' ');

/** A stable, opaque handle for the account on the authenticator. */
const userHandle = (userId) => new Uint8Array(crypto.createHash('sha256').update(`ethroundtrip-user:${userId}`).digest().subarray(0, 16));

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * A name as typed, less what no one can see: control and format characters
 * (zero-width, bidi overrides) made a blank-looking name, or one that read
 * backwards in the list and in the mail. Cut on whole characters as a reader
 * sees them, so an emoji or an accent is never cut in half.
 */
function cleanPasskeyName(raw, fallback) {
  const name = typeof raw === 'string' ? raw.normalize('NFC').replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim() : '';
  if (!name) return fallback;
  return [...graphemes.segment(name)].slice(0, NAME_MAX).map((g) => g.segment).join('').trim();
}

// What WebAuthn defines; anything else in a request is dropped, so a crafted
// list cannot be stored and handed back to the browser in every prompt.
const TRANSPORTS = new Set(['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']);
const knownTransports = (list) => (Array.isArray(list) ? [...new Set(list.filter((t) => TRANSPORTS.has(t)))] : []);
// Read back through the same filter: a row stored before it may hold anything.
function storedTransports(raw) {
  try {
    const list = knownTransports(JSON.parse(raw));
    return list.length ? list : undefined;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------ challenges */

function newChallenge(kind, userId, challenge) {
  prepare('INSERT INTO webauthn_challenges (user_id, kind, challenge, expires_at) VALUES (?, ?, ?, ?)').run(
    userId,
    kind,
    challenge,
    new Date(Date.now() + CHALLENGE_MS).toISOString(),
  );
}

/**
 * The challenge a browser's answer signed, read from its clientDataJSON, and
 * spent here if it is one of ours, of this kind, for this account, unused and
 * unexpired. Spent before the signature is checked: an answer that fails
 * still costs its challenge, so it cannot be tried again.
 */
function spendChallenge(response, kind, userId) {
  let challenge;
  try {
    challenge = JSON.parse(Buffer.from(String(response?.response?.clientDataJSON ?? ''), 'base64url').toString('utf8')).challenge;
  } catch {
    return null;
  }
  if (typeof challenge !== 'string' || !/^[\w-]{16,200}$/.test(challenge)) return null;
  const won = prepare(`
    UPDATE webauthn_challenges SET used_at = ?
     WHERE challenge = ? AND kind = ? AND user_id IS ? AND used_at IS NULL AND expires_at > ?
  `).run(nowISO(), challenge, kind, userId, nowISO()).changes;
  return won === 1 ? challenge : null;
}

// Read when asked, not at load: server.js sets the config (initAuth) after
// importing this module.
const wa = () => authConfig().webauthn;

/* -------------------------------------------------------- signing in */

/** A credential's stored row, as the verifier wants it. */
const credentialOf = (row) => ({
  id: row.credential_id,
  publicKey: new Uint8Array(row.public_key),
  counter: row.counter,
  transports: storedTransports(row.transports),
});

/**
 * Checks an assertion against the stored credential it names, and moves its
 * counter. Answers the passkey's row, or throws the one sentence every failure
 * gets, so an answer says nothing about which part did not match.
 */
async function assertionOf(response, kind, userId, allowed = () => {}) {
  const FAILED = refuse('That passkey was not accepted. Try again, or use your password.', 401);
  const challenge = spendChallenge(response, kind, userId);
  if (!challenge) throw FAILED;
  const row = typeof response?.id === 'string' ? prepare('SELECT * FROM passkeys WHERE credential_id = ?').get(response.id) : null;
  if (!row || (userId !== null && row.user_id !== userId)) throw FAILED;
  let result;
  try {
    result = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: wa().origins,
      expectedRPID: wa().rpId,
      credential: credentialOf(row),
      requireUserVerification: true,
    });
  } catch {
    throw FAILED;
  }
  if (!result.verified) throw FAILED;
  // A counter that does not move forward is a cloned key - except 0 to 0,
  // which is what synced passkeys (iCloud, Google) always send.
  const next = result.authenticationInfo.newCounter;
  if ((next > 0 || row.counter > 0) && next <= row.counter) {
    console.warn(`passkeys: counter went back for passkey ${row.id}; refused`);
    throw FAILED;
  }
  // The caller's own refusal (an account switched off), before anything is
  // written: refused after, the passkey showed a use that never signed in.
  allowed(row);
  // Moved only if it is still where it was read: two assertions verified at
  // once both passed the test above, and the later write took the counter
  // back to the smaller one, which let a cloned key's next use through. One
  // deleted meanwhile is refused too.
  const moved = prepare(
    'UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ? AND counter = ? AND (counter < ? OR (counter = 0 AND ? = 0))',
  ).run(next, nowISO(), row.id, row.counter, next, next).changes;
  if (moved !== 1) throw FAILED;
  return row;
}

passkeyRouter.post(
  '/auth/passkey/options',
  route(async (req, res) => {
    limit('passkey:ip', clientOf(req));
    const options = await generateAuthenticationOptions({ rpID: wa().rpId, userVerification: 'required', allowCredentials: [] });
    newChallenge('signin', null, options.challenge);
    res.json(options);
  }),
);

passkeyRouter.post(
  '/auth/passkey/verify',
  route(async (req, res) => {
    limit('passkey:ip', clientOf(req));
    let u;
    try {
      await assertionOf(req.body?.response, 'signin', null, (row) => {
        u = prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
        if (!u || u.disabled_at) throw refuse("This account is switched off. Ask the ledger's owner.", 403);
        if (!u.email_verified_at) throw refuse('Confirm your email first: use the link we sent you.', 403);
      });
    } catch (err) {
      // As a wrong password is.
      logEvent(req, 'signin_failed', u?.id ?? null, 'passkey');
      throw err;
    }
    // Switched off between the check above and now: no session (startSession).
    if (!startSession(req, res, u.id, Boolean(req.body?.remember))) {
      throw refuse("This account is switched off. Ask the ledger's owner.", 403);
    }
    // Both of its calls, the options' and this one, back to the address: a
    // sign-in that worked is not what the limit counts (`giveBack`).
    giveBack('passkey:ip', clientOf(req), 2);
    logEvent(req, 'signin', u.id, 'passkey');
    res.json({ user: publicUser(u) });
  }),
);

/* ---------------------------------------------------- the signed-in reader */

passkeyRouter.use('/me', requireUser);

/** Proving it again with a passkey, as /me/reauth does with the password. */
passkeyRouter.post(
  '/me/reauth/passkey/options',
  route(async (req, res) => {
    // Asking costs no try: each proof by passkey counted two of the eight,
    // and a cancelled prompt one more.
    limit('passkey:user', req.user.id);
    const mine = prepare('SELECT credential_id, transports FROM passkeys WHERE user_id = ?').all(req.user.id);
    if (!mine.length) throw refuse('This account has no passkey yet.', 400);
    const options = await generateAuthenticationOptions({
      rpID: wa().rpId,
      userVerification: 'required',
      allowCredentials: mine.map((p) => ({ id: p.credential_id, transports: storedTransports(p.transports) })),
    });
    newChallenge('reauth', req.user.id, options.challenge);
    res.json(options);
  }),
);

passkeyRouter.post(
  '/me/reauth/passkey',
  route(async (req, res) => {
    limit('reauth:user', req.user.id);
    try {
      await assertionOf(req.body?.response, 'reauth', req.user.id);
    } catch (err) {
      logEvent(req, 'reauth_failed', req.user.id, 'passkey');
      throw err;
    }
    refreshSession(req, res);
    forgetTries('reauth:user', req.user.id);
    logEvent(req, 'reauth', req.user.id, 'passkey');
    res.json({ ok: true });
  }),
);

const listOf = (userId) =>
  prepare('SELECT id, name, device_type, backed_up, created_at, last_used_at FROM passkeys WHERE user_id = ? ORDER BY created_at, id')
    .all(userId)
    .map((p) => ({
      id: p.id,
      name: p.name,
      synced: Boolean(p.backed_up),
      createdAt: p.created_at,
      lastUsedAt: p.last_used_at,
    }));

passkeyRouter.get('/me/passkeys', (req, res) => {
  res.json(listOf(req.user.id));
});

/**
 * Asking for the options needs no recent proof; saving the passkey does
 * (below). So the device's prompt always follows the Add click at once, and a
 * proof asked for after it posts the same answer again: asked first, the
 * prompt came after the Confirm window and two calls, which Safari may refuse
 * for want of a recent click, and the ten minutes running out during the
 * prompt asked the device twice.
 */
passkeyRouter.post(
  '/me/passkeys/options',
  route(async (req, res) => {
    limit('passkey:user', req.user.id);
    const mine = prepare('SELECT credential_id, transports FROM passkeys WHERE user_id = ?').all(req.user.id);
    if (mine.length >= PER_USER_MAX) throw refuse(`An account can keep up to ${PER_USER_MAX} passkeys. Remove one first.`);
    const options = await generateRegistrationOptions({
        rpName: wa().rpName,
      rpID: wa().rpId,
      userName: req.user.email,
      userDisplayName: req.user.name,
      userID: userHandle(req.user.id),
      attestationType: 'none',
      // A device that already holds one of this account's passkeys says so,
      // rather than making a second one beside it.
      excludeCredentials: mine.map((p) => ({ id: p.credential_id, transports: storedTransports(p.transports) })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    newChallenge('register', req.user.id, options.challenge);
    res.json(options);
  }),
);

passkeyRouter.post(
  '/me/passkeys',
  route(async (req, res) => {
    // Before the challenge is spent, so the same answer can be sent again
    // once the reader has proved it is them.
    needRecentAuth(req);
    limit('passkey:user', req.user.id);
    const response = req.body?.response;
    const challenge = spendChallenge(response, 'register', req.user.id);
    const FAILED = refuse('That passkey could not be added. Try again.');
    if (!challenge) throw FAILED;
    let result;
    try {
      result = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge,
        expectedOrigin: wa().origins,
        expectedRPID: wa().rpId,
        requireUserVerification: true,
      });
    } catch {
      throw FAILED;
    }
    if (!result.verified) throw FAILED;
    const info = result.registrationInfo;
    const name = cleanPasskeyName(req.body?.name, deviceOf(req.get('user-agent')));
    try {
      db.transaction(() => {
        // A passkey is a way back in, so not from a session signed out (or an
        // account switched off) while its answer was checked, as a password
        // change is not (`stillSignedIn`).
        if (!stillSignedIn(req)) throw signedOut();
        const count = prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ?').get(req.user.id).n;
        if (count >= PER_USER_MAX) throw refuse(`An account can keep up to ${PER_USER_MAX} passkeys. Remove one first.`);
        prepare(`
          INSERT INTO passkeys (user_id, credential_id, public_key, counter, transports, device_type, backed_up, name, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          req.user.id,
          info.credential.id,
          Buffer.from(info.credential.publicKey),
          info.credential.counter,
          knownTransports(info.credential.transports).length ? JSON.stringify(knownTransports(info.credential.transports)) : null,
          info.credentialDeviceType,
          info.credentialBackedUp ? 1 : 0,
          name,
          nowISO(),
        );
      }).immediate();
    } catch (err) {
      if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') throw refuse('That passkey is already saved.', 409);
      throw err;
    }
    sendMail('passkeyAdded', req.user.email, { passkey: name, when: when() }, authConfig());
    logEvent(req, 'passkey_added', req.user.id);
    res.status(201).json(listOf(req.user.id));
  }),
);

const passkeyId = (raw) => {
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};

passkeyRouter.patch('/me/passkeys/:id', (req, res) => {
  const id = passkeyId(req.params.id);
  const name = cleanPasskeyName(req.body?.name, '');
  if (!name) throw refuse('Give the passkey a name.', 400, 'name');
  const n = id === null ? 0 : prepare('UPDATE passkeys SET name = ? WHERE id = ? AND user_id = ?').run(name, id, req.user.id).changes;
  if (!n) return res.status(404).json({ error: 'No such passkey.' });
  res.json(listOf(req.user.id));
});

passkeyRouter.delete('/me/passkeys/:id', (req, res) => {
  needRecentAuth(req);
  const id = passkeyId(req.params.id);
  // The look and the delete hold the write lock together: run apart, two
  // copies of the app removing the last two passkeys at once each counted
  // the other still there, and both went.
  const row = db
    .transaction(() => {
      const found = id === null ? null : prepare('SELECT name FROM passkeys WHERE id = ? AND user_id = ?').get(id, req.user.id);
      if (!found) return null;
      // The last way in stays: an account with no password (made by a script,
      // never set up) left with no passkey could only be reached by a setup link.
      const u = prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
      const others = prepare('SELECT COUNT(*) AS n FROM passkeys WHERE user_id = ? AND id != ?').get(req.user.id, id).n;
      if (!u.password_hash && !others) throw refuse('This is your only way to sign in. Set a password first.', 409);
      prepare('DELETE FROM passkeys WHERE id = ? AND user_id = ?').run(id, req.user.id);
      return found;
    })
    .immediate();
  if (!row) return res.status(404).json({ error: 'No such passkey.' });
  sendMail('passkeyRemoved', req.user.email, { passkey: row.name, when: when() }, authConfig());
  logEvent(req, 'passkey_removed', req.user.id);
  res.json(listOf(req.user.id));
});

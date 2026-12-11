import fs from 'node:fs';
import path from 'node:path';
import nodemailer from 'nodemailer';
import { setting } from './env.js';

/**
 * The email the app sends about an account, since 4.0.0: confirm an address,
 * reset a password, and the notices that follow a change to how an account
 * signs in. Gmail's SMTP with an App Password (`GMAIL_USER`,
 * `GMAIL_APP_PASSWORD` in config.env), on port 587 with STARTTLS required
 * (`smtpOptions`).
 *
 * Server-only. Every mail carries an HTML part in the app's colours and a
 * plain-text part that says the same, for a client that shows no HTML.
 *
 * Sent in the background, never awaited by the request that asked: how long
 * a send takes would otherwise tell a stranger whether an address has an
 * account (register, forgot and resend answer the same either way, and must
 * take the same time too). A transient failure is tried twice more; a final
 * one is logged, and the reader has Resend.
 *
 * Nothing logged here carries a link: a link holds a one-time token, and a
 * log is read by more people than the inbox is. Nor the Gmail password, which
 * nodemailer would put in an authentication error.
 *
 * `ETHROUNDTRIP_MAIL_DIR` writes each mail to that folder as JSON instead of
 * sending it, for the checks and for running the app on a laptop.
 */

const MAIL_DIR = setting('MAIL_DIR');
const RETRIES = 2;
const RETRY_WAIT_MS = 3000;

let transport = null;
let transportFor = null;

/**
 * How Gmail is reached. Port 587, upgraded by STARTTLS: port 465 timed out
 * from the VPS over IPv4 and IPv6 alike while 587 connected, so not one mail
 * left production on it.
 *
 * `requireTLS` sends STARTTLS whether or not the server offers it and stops
 * (ETLS) when the upgrade fails, before AUTH. Without it nodemailer goes on in
 * plain text when STARTTLS is not advertised, and anyone between the VPS and
 * Gmail who strips that line from the EHLO reply reads the App Password. No
 * `tls` key: the certificate is verified, as nodemailer does by default.
 * scripts/check-auth.mjs holds both against a server that refuses STARTTLS.
 */
export function smtpOptions(mail) {
  return {
    host: 'smtp.gmail.com',
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: mail.user, pass: mail.password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
  };
}

function transportOf(mail) {
  const key = `${mail.user}\u0000${mail.password}`;
  if (transport && transportFor === key) return transport;
  transport = nodemailer.createTransport(smtpOptions(mail));
  transportFor = key;
  return transport;
}

// SMTP 4xx is "try again later"; so is a connection that never got through.
const transient = (err) =>
  (err?.responseCode >= 400 && err.responseCode < 500) ||
  ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ECONNRESET'].includes(err?.code);

const redact = (text, mail) => {
  let out = String(text ?? '');
  for (const secret of [mail.password]) if (secret) out = out.split(secret).join('[redacted]');
  return out.replace(/#(verify|reset|setup)=[\w-]+/g, '#$1=[redacted]');
};

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * The frame every mail is drawn in. Inline styles only: mail clients strip a
 * stylesheet. The colours are the app's light theme, the one every client
 * can be trusted to show.
 */
function frame({ title, intro, action, after, base }) {
  const button = action
    ? `<p style="margin:28px 0"><a href="${esc(action.href)}" style="background:#6d4aff;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:600;display:inline-block">${esc(action.label)}</a></p>
       <p style="color:#6b6b7b;font-size:13px;margin:0 0 18px">Or paste this address into your browser:<br><span style="word-break:break-all">${esc(action.href)}</span></p>`
    : '';
  return `<!doctype html><html><body style="margin:0;background:#f4f3fb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1d1b2e">
  <div style="max-width:520px;margin:0 auto;padding:32px 20px">
    <p style="font-weight:700;font-size:17px;margin:0 0 20px;color:#1d1b2e">ETH Roundtrip</p>
    <div style="background:#ffffff;border:1px solid #e4e2f0;border-radius:14px;padding:26px 24px">
      <h1 style="font-size:19px;margin:0 0 14px">${esc(title)}</h1>
      ${intro.map((p) => `<p style="margin:0 0 12px;line-height:1.5">${esc(p)}</p>`).join('')}
      ${button}
      ${(after || []).map((p) => `<p style="margin:0 0 10px;line-height:1.5;color:#6b6b7b;font-size:14px">${esc(p)}</p>`).join('')}
    </div>
    <p style="color:#8a889a;font-size:12px;margin:18px 4px 0">Sent by ETH Roundtrip, ${esc(base.replace(/^https?:\/\//, ''))}. You get this email because of your account there.</p>
  </div></body></html>`;
}

function plain({ title, intro, action, after }) {
  return [title, '', ...intro, ...(action ? ['', `${action.label}: ${action.href}`] : []), ...(after?.length ? ['', ...after] : [])].join('\n');
}

const NOT_YOU = 'If this was not you, sign in and change your password, or reset it from the sign-in page.';

/** Subject and body of each kind of mail. `link` is built by the caller. */
const KINDS = {
  verify: (d) => ({
    subject: 'Confirm your email for ETH Roundtrip',
    // No name: it is whatever the sign-up form was given, and echoing it made
    // this mail a relay for any sentence a stranger typed to any address.
    title: 'Confirm your email',
    intro: ['Confirm this email address to finish creating your ETH Roundtrip account. You will be asked for the password you chose when you signed up.'],
    action: { label: 'Confirm my email', href: d.link },
    after: ['The link works once and for 24 hours. If you did not sign up, ignore this email.'],
  }),
  already: (d) => ({
    subject: 'You already have an ETH Roundtrip account',
    title: 'You already have an account',
    intro: ['Someone - probably you - tried to sign up with this email address, which already has an account.'],
    action: { label: 'Sign in', href: d.link },
    after: ['Forgot your password? Use "Forgot password" on the sign-in page. If this was not you, ignore this email.'],
  }),
  reset: (d) => ({
    subject: 'Reset your ETH Roundtrip password',
    title: 'Reset your password',
    intro: ['Use the button below to choose a new password.'],
    action: { label: 'Choose a new password', href: d.link },
    after: [
      // The chats too, since a reset unlinks them (auth.js): told only of the
      // passkeys, the reader heard of the chats after the fact, from the
      // "password was changed" mail.
      'The link works once and for 30 minutes. Every device signed in to the account will be signed out, and its passkeys and linked Telegram chats removed. If you did not ask for this, ignore this email.',
    ],
  }),
  passwordChanged: (d) => ({
    subject: 'Your ETH Roundtrip password was changed',
    title: 'Your password was changed',
    intro: [
      `The password of your account was changed on ${d.when} (UTC).`,
      ...(d.passkeysRemoved
        ? [`Its ${d.passkeysRemoved === 1 ? 'passkey was' : `${d.passkeysRemoved} passkeys were`} removed with it; add yours again in Settings.`]
        : []),
      ...(d.chatsRemoved
        ? [`Its ${d.chatsRemoved === 1 ? 'Telegram chat was' : `${d.chatsRemoved} Telegram chats were`} unlinked too; link yours again in Settings.`]
        : []),
    ],
    after: [NOT_YOU],
  }),
  passkeyAdded: (d) => ({
    subject: 'A passkey was added to your ETH Roundtrip account',
    title: 'A passkey was added',
    intro: [`The passkey "${d.passkey}" was added to your account on ${d.when} (UTC). It can now sign in without your password.`],
    after: [`If this was not you, sign in, remove it under Settings > Passkeys, and change your password.`],
  }),
  chatLinked: (d) => ({
    subject: 'A Telegram chat was linked to your ETH Roundtrip account',
    title: 'A Telegram chat was linked',
    intro: [
      `The Telegram chat "${d.chat}" was linked to your account on ${d.when} (UTC). It can now ask the bot for your positions${d.alerts ? ', and your price alerts go there' : ''}.`,
    ],
    after: ['If this was not you, unlink it in Settings > Telegram and change your password.'],
  }),
  passkeyRemoved: (d) => ({
    subject: 'A passkey was removed from your ETH Roundtrip account',
    title: 'A passkey was removed',
    intro: [`The passkey "${d.passkey}" was removed from your account on ${d.when} (UTC).`],
    after: [NOT_YOU],
  }),
};

export const MAIL_KINDS = Object.keys(KINDS);

/**
 * Whether a mail can go anywhere at all: written to MAIL_DIR, or sent through
 * Gmail. The same for every address, so saying no tells nobody which
 * addresses have accounts.
 */
export const canSendMail = (config) => Boolean(MAIL_DIR) || Boolean(config?.mail?.configured);

let fileSeq = 0;

async function deliver(message, mail) {
  if (MAIL_DIR) {
    fs.mkdirSync(MAIL_DIR, { recursive: true, mode: 0o700 });
    const name = `${Date.now()}-${String(++fileSeq).padStart(4, '0')}-${message.kind}.json`;
    fs.writeFileSync(path.join(MAIL_DIR, name), JSON.stringify(message, null, 2), { mode: 0o600 });
    return;
  }
  await transportOf(mail).sendMail({
    from: { name: mail.fromName, address: mail.user },
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Send one mail of `kind` to `to`, in the background. Resolves to
 * `{ ok, error }` for whoever wants to know (the checks); the routes do not
 * wait for it.
 */
export function sendMail(kind, to, data, config) {
  const build = KINDS[kind];
  if (!build) throw new Error(`No mail of kind ${kind}`);
  const mail = config.mail;
  const parts = build(data);
  const message = {
    kind,
    to,
    subject: parts.subject,
    text: plain(parts),
    html: frame({ ...parts, base: config.baseUrl }),
    link: parts.action?.href ?? null,
  };
  if (!MAIL_DIR && !mail.configured) {
    console.warn(`Email is not configured (GMAIL_USER, GMAIL_APP_PASSWORD), so a "${kind}" email was not sent.`);
    return Promise.resolve({ ok: false, error: 'not configured' });
  }
  return (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await deliver(message, mail);
        return { ok: true };
      } catch (err) {
        if (attempt < RETRIES && transient(err)) {
          await wait(RETRY_WAIT_MS * (attempt + 1));
          continue;
        }
        const why = redact(err?.message || err, mail);
        console.error(`Could not send a "${kind}" email: ${why}`);
        return { ok: false, error: why };
      }
    }
  })();
}

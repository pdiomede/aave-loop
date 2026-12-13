/**
 * The sign-in page: sign in, sign up, confirm an email, forgot and reset a
 * password, and an account's first password from a setup link. One page and
 * one mount; the screen is picked from the address.
 *
 * Links in emails carry their token in the fragment (`/login#verify=...`),
 * which no server and no proxy log ever sees. It is read once, then wiped from
 * the address bar and the history entry, so Back or a shared screenshot does
 * not hold a working link.
 */

import { passkeysSupported, usePasskey, passkeyProblem } from '/webauthn.js';

const mount = document.getElementById('auth-mount');
const links = document.getElementById('auth-links');

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// A view of the ledger, carried here in the fragment by the server's redirect
// from /app#stats (a redirect keeps the fragment, but sends no `next`). With
// the old names app.js still reads (`VIEW_ALIASES`): a bookmark to
// /app#settings, Wallets' first name, came back from signing in on Trades.
const LEDGER_VIEWS = ['trades', 'stats', 'alerts', 'wallets', 'account', 'summary', 'settings'];
let viewAsked = null;

/** Where to go once signed in: only a page of this ledger, never another site. */
function nextPath() {
  const raw = new URLSearchParams(location.search).get('next') || (viewAsked ? `/app#${viewAsked}` : '');
  // `/app` or `/`, with an optional view (#stats). Anything else - another
  // origin, `//evil.example`, a path with a query - falls back to /app, or the
  // sign-in page became a way to bounce a reader anywhere.
  return /^\/(app)?(#[a-z]{1,20})?$/.test(raw) ? raw : '/app';
}

let token = null;
let tokenKind = null;
let registration = false;
let busy = false;
// Which drawing of the screen a request was sent from (`show` counts them).
let drawn = 0;
// Set once a request has sent the page on to the ledger.
let leaving = false;

/**
 * One request at a time, shown on every button of the screen. Sign in and
 * the passkey sit side by side as equal buttons: dimming only the one
 * pressed left the other looking live while it ignored clicks, and the
 * passkey's and Send a new link's own requests dimmed nothing at all.
 * `aria-disabled`, not `disabled`, so focus stays on the button pressed.
 */
function setBusy(on) {
  busy = on;
  for (const b of mount.querySelectorAll('.auth__submit')) {
    if (on) b.setAttribute('aria-disabled', 'true');
    else b.removeAttribute('aria-disabled');
  }
}

/** Busy for a request sent from the screen as drawn now; `done` with its answer. */
function begin() {
  setBusy(true);
  return drawn;
}

/**
 * The end of a request begun on drawing `at`. Nothing once the page is
 * leaving: buttons back on while the ledger loaded took a second Enter as a
 * second sign-in, and left an extra session open. Nothing either once the
 * screen has been drawn again: that one started idle (`show`), and the old
 * request clearing busy would have cut across a new one's.
 */
function done(at) {
  if (leaving || at !== drawn) return;
  setBusy(false);
}

/**
 * On to the ledger, the buttons left dimmed until the page is gone. A
 * replace, so Back never returns to this page as it was left.
 */
function leave(path) {
  leaving = true;
  location.replace(path);
}

async function post(path, body) {
  let res;
  try {
    res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      cache: 'no-store',
      body: JSON.stringify(body),
    });
  } catch {
    // No answer: the browser's "Failed to fetch" (or Safari's "Load failed")
    // was printed under the form as the reason a sign-in did not work.
    throw new Error('Could not reach the server. Check your connection, then try again.');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Something went wrong. Try again.');
    err.field = data.field;
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/* ---------------------------------------------------------------- markup */

function input({ name, label, type = 'text', autocomplete = 'off', value = '', hint = '' }) {
  const id = `a-${name}`;
  return `<div class="field" data-field="${name}">
    <div class="field__head"><label class="field__label" for="${id}">${esc(label)}</label></div>
    <div class="control"><input id="${id}" name="${name}" type="${type}" value="${esc(value)}"
      autocomplete="${autocomplete}" aria-describedby="${id}-hint" spellcheck="false" required /></div>
    <div class="field__hint" id="${id}-hint" data-hint="${name}" data-base="${esc(hint)}">${esc(hint)}</div>
  </div>`;
}

/**
 * The buttons' icons, drawn as the account menu's are (public/index.html):
 * strokes in `currentColor`, so they follow the button and the theme, and
 * hidden from a screen reader, which reads the label beside them.
 */
const ICONS = {
  // The menu's Log out arrow turned around: into the door, not out of it.
  signin: '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" /><path d="M10 17l5-5-5-5" /><path d="M15 12H3" />',
  key: '<circle cx="7.5" cy="15.5" r="4.5" /><path d="M10.7 12.3 21 2" /><path d="M16 7l3 3" /><path d="M18.5 4.5l2.5 2.5" />',
  // A fingerprint for the passkey, as the Mac's Touch ID prompt draws one:
  // arches inside one another, each leg its own length.
  fingerprint:
    '<path d="M3.2 8.4a9.5 9.5 0 0 1 17.6 0" /><path d="M5.5 16v-4a6.5 6.5 0 0 1 13 0v1.5" /><path d="M18.5 16.5v2" />' +
    '<path d="M8.5 21v-9a3.5 3.5 0 0 1 7 0v3.5" /><path d="M15.5 18.5 15 21.5" /><path d="M12 12.5v9" />',
  userPlus: '<path d="M15 20v-1.5a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4V20" /><circle cx="8.5" cy="7.5" r="3.5" /><path d="M19 8v6" /><path d="M22 11h-6" />',
  check: '<path d="M20 6 9 17l-5-5" />',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" />',
};

// Strokes thinner than the rest where lines sit close: the fingerprint's
// arches ran together at 1.9.
const STROKE = { fingerprint: 1.5 };

function icon(name) {
  return `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${STROKE[name] ?? 1.9}"
    stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}

/** A screen's button: sized to its label, with its icon before it. */
function button(label, iconName, { type = 'submit', primary = true, attrs = '' } = {}) {
  return `<button class="btn${primary ? ' btn--primary' : ''} auth__submit" type="${type}"${attrs ? ` ${attrs}` : ''}>${icon(
    iconName,
  )}<span>${esc(label)}</span></button>`;
}

const PASSWORD_HINT = 'At least 10 characters.';

const SCREENS = {
  signin: () => `
    <div class="card__head"><h1 class="card__title">Sign in</h1></div>
    <form class="card__body auth__form" data-form="signin" novalidate>
      ${input({ name: 'email', label: 'Email', type: 'email', autocomplete: 'username' })}
      ${input({ name: 'password', label: 'Password', type: 'password', autocomplete: 'current-password' })}
      <label class="auth__check"><input type="checkbox" name="remember" /> Remember me on this device for 30 days</label>
      <p class="form__error" data-form-error role="alert"></p>
      <div class="auth__actions">
        ${button('Sign in', 'signin')}
        ${passkeysSupported() ? button('Sign in with a passkey', 'fingerprint', { type: 'button', primary: false, attrs: 'data-passkey' }) : ''}
      </div>
    </form>`,
  register: () => `
    <div class="card__head"><h1 class="card__title">Create an account</h1></div>
    <form class="card__body auth__form" data-form="register" novalidate>
      ${input({ name: 'name', label: 'Name', autocomplete: 'name' })}
      ${input({ name: 'email', label: 'Email', type: 'email', autocomplete: 'email' })}
      ${input({ name: 'password', label: 'Password', type: 'password', autocomplete: 'new-password', hint: PASSWORD_HINT })}
      ${input({ name: 'confirm', label: 'Password again', type: 'password', autocomplete: 'new-password' })}
      <p class="form__error" data-form-error role="alert"></p>
      ${button('Create account', 'userPlus')}
    </form>`,
  inbox: (d = {}) => `
    <div class="card__head"><h1 class="card__title">Check your inbox</h1></div>
    <div class="card__body auth__form">
      <p>${esc(d.message || 'If that address can be used, an email is on its way. It can take a minute; check spam too.')}</p>
      <p class="muted">The link works once.</p>
    </div>`,
  verify: () => `
    <div class="card__head"><h1 class="card__title">Confirm your email</h1></div>
    <form class="card__body auth__form" data-form="verify" novalidate>
      <p class="muted">Enter the password you chose when you signed up. It confirms this sign-up is yours.</p>
      ${input({ name: 'password', label: 'Password', type: 'password', autocomplete: 'current-password' })}
      <p class="form__error" data-form-error role="alert"></p>
      ${button('Confirm and sign in', 'check')}
    </form>`,
  forgot: () => `
    <div class="card__head"><h1 class="card__title">Forgot your password?</h1></div>
    <form class="card__body auth__form" data-form="forgot" novalidate>
      <p class="muted">We will email you a link to choose a new one. It works for 30 minutes.</p>
      ${input({ name: 'email', label: 'Email', type: 'email', autocomplete: 'username' })}
      <p class="form__error" data-form-error role="alert"></p>
      ${button('Send the link', 'mail')}
    </form>`,
  reset: () => `
    <div class="card__head"><h1 class="card__title">${tokenKind === 'setup' ? 'Choose your password' : 'Choose a new password'}</h1></div>
    <form class="card__body auth__form" data-form="reset" novalidate>
      ${
        tokenKind === 'reset'
          ? '<p class="muted">Every device signed in to this account will be signed out, and its passkeys and linked Telegram chats removed.</p>'
          : ''
      }
      ${input({ name: 'password', label: 'New password', type: 'password', autocomplete: 'new-password', hint: PASSWORD_HINT })}
      ${input({ name: 'confirm', label: 'New password again', type: 'password', autocomplete: 'new-password' })}
      <p class="form__error" data-form-error role="alert"></p>
      ${button('Save password', 'check')}
    </form>`,
  unverified: (d = {}) => `
    <div class="card__head"><h1 class="card__title">Confirm your email first</h1></div>
    <div class="card__body auth__form">
      <p>Your account is waiting for you to confirm <strong>${esc(d.email)}</strong>, with the link we emailed you.</p>
      <p class="muted">No email? We can send a new link.</p>
      <p class="form__error" data-form-error role="alert"></p>
      ${button('Send a new link', 'mail', { type: 'button', attrs: 'data-resend' })}
    </div>`,
};

/* Each screen's links, drawn under the card (the first at its left edge,
   the second at its right) rather than inside it under the buttons. */
const BACK = '<a href="#signin" data-go="signin">Back to sign in</a>';
const LINKS = {
  signin: () =>
    `<a href="#forgot" data-go="forgot">Forgot password?</a>${
      registration ? '<a href="#register" data-go="register">Create an account</a>' : ''
    }`,
  register: () => '<a href="#signin" data-go="signin">I have an account</a>',
  inbox: () => BACK,
  verify: () => BACK,
  forgot: () => BACK,
  reset: () => `<a href="#forgot" data-go="forgot">Ask for a new link</a>${BACK}`,
  unverified: () => BACK,
};

let screen = 'signin';
let screenData = {};

function show(name, data = {}, { note = '' } = {}) {
  screen = name;
  screenData = data;
  // A new screen starts idle. Forgot password? pressed while a sign-in was
  // still out drew a screen whose Send the link looked live and did nothing,
  // since the old request's busy flag swallowed the click.
  drawn += 1;
  busy = false;
  mount.innerHTML = SCREENS[name](data);
  links.innerHTML = LINKS[name]?.(data) ?? '';
  if (note) {
    const body = mount.querySelector('.card__body');
    body?.insertAdjacentHTML('afterbegin', `<p class="auth__note" role="status">${esc(note)}</p>`);
  }
  document.title = `${mount.querySelector('.card__title')?.textContent ?? 'Sign in'} - ETH Roundtrip`;
  // A screen with no field or button (Check your inbox) puts focus on its
  // heading, or it fell to the page and a screen reader heard nothing.
  const first = mount.querySelector('input:not([type="checkbox"]), button');
  if (first) first.focus();
  else {
    const title = mount.querySelector('.card__title');
    title?.setAttribute('tabindex', '-1');
    title?.focus();
  }
}

/* ----------------------------------------------------------------- errors */

function clearErrors(form) {
  for (const wrap of form.querySelectorAll('.field.is-invalid')) {
    wrap.classList.remove('is-invalid');
    wrap.querySelector('input')?.removeAttribute('aria-invalid');
  }
  // Every hint back to the words it was drawn with (`data-base`, from
  // `input`): read off a hint only once it had been overwritten, a password's
  // "At least 10 characters." was wiped by the first submit of the form.
  for (const hint of form.querySelectorAll('[data-hint]')) hint.textContent = hint.dataset.base ?? '';
  const general = form.querySelector('[data-form-error]');
  if (general) general.textContent = '';
}

/** On the field the server named, else under the form. */
function showError(form, err) {
  const wrap = err.field ? form.querySelector(`[data-field="${err.field}"]`) : null;
  if (wrap) {
    const hint = wrap.querySelector('[data-hint]');
    hint.textContent = err.message;
    wrap.classList.add('is-invalid');
    const control = wrap.querySelector('input');
    control.setAttribute('aria-invalid', 'true');
    control.focus();
  } else {
    const general = form.querySelector('[data-form-error]');
    if (general) general.textContent = err.message;
  }
}

const values = (form) => Object.fromEntries(new FormData(form));

/* ---------------------------------------------------------------- actions */

const ACTIONS = {
  async signin(form) {
    const v = values(form);
    try {
      await post('/api/auth/signin', { email: v.email, password: v.password, remember: Boolean(v.remember) });
    } catch (err) {
      if (err.data?.unverified) {
        // Kept for the resend, which asks for the password a new link carries.
        show('unverified', { email: v.email, password: v.password });
        return;
      }
      throw err;
    }
    leave(nextPath());
  },
  async register(form) {
    const v = values(form);
    const r = await post('/api/auth/register', v);
    show('inbox', { message: r.message });
    // Left as #register, a reload opened the sign-up form again.
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  },
  async verify(form) {
    const v = values(form);
    const r = await post('/api/auth/verify', { token, password: v.password });
    token = null;
    if (r.user) leave(nextPath());
    else show('signin', {}, { note: 'Your email is confirmed. Sign in.' });
  },
  async forgot(form) {
    const r = await post('/api/auth/forgot', values(form));
    show('inbox', { message: r.message });
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  },
  async reset(form) {
    const v = values(form);
    await post('/api/auth/reset', { token, password: v.password, confirm: v.confirm });
    token = null;
    show('signin', {}, { note: 'Your password is saved. Sign in with it.' });
  },
};

mount.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  if (busy) return;
  const at = begin();
  clearErrors(form);
  try {
    await ACTIONS[form.dataset.form](form);
  } catch (err) {
    if (form.isConnected) showError(form, err);
  } finally {
    done(at);
  }
});

// On the whole page, not the card: a screen's links sit under it.
document.querySelector('.auth').addEventListener('click', (e) => {
  // A screen's link (`data-go`) is followed as the link it is: its fragment
  // is a history entry, drawn by the hashchange listener below. Drawn here
  // and wiped from the address, Back on Forgot password or Create an account
  // left the page altogether, and a reload went back to Sign in. A link to
  // the fragment already in the address changes nothing, so no event comes:
  // Back to sign in from the screen a sign-in led to (Confirm your email
  // first, still at #signin) is drawn here.
  const go = e.target.closest('[data-go]');
  if (go) {
    if (go.getAttribute('href') === location.hash) {
      e.preventDefault();
      show(go.dataset.go);
    }
  }
});

mount.addEventListener('click', async (e) => {
  // A passkey names its own account, so no email is asked for; Remember me is
  // read from the box above it.
  if (e.target.closest('[data-passkey]') && !busy) {
    const at = begin();
    const form = mount.querySelector('form[data-form="signin"]');
    clearErrors(form);
    try {
      const options = await post('/api/auth/passkey/options', {});
      let response;
      try {
        response = await usePasskey(options);
      } catch (err) {
        throw new Error(passkeyProblem(err));
      }
      await post('/api/auth/passkey/verify', { response, remember: Boolean(form.elements.remember?.checked) });
      leave(nextPath());
    } catch (err) {
      if (form.isConnected) showError(form, { message: err.message });
    } finally {
      done(at);
    }
    return;
  }
  if (e.target.closest('[data-resend]') && !busy) {
    const at = begin();
    const box = mount.querySelector('.card__body');
    try {
      const r = await post('/api/auth/resend', { email: screenData.email, password: screenData.password });
      show('inbox', { message: r.message });
    } catch (err) {
      if (box.isConnected) showError(box, err);
    } finally {
      done(at);
    }
  }
});

/* ------------------------------------------------------------------ start */

/**
 * Reads the fragment: a link's token, a screen, or the ledger view to return
 * to. Run on load and on every change of fragment, since a link from an email
 * pasted into a tab already on this page changes only the fragment, and the
 * page went on showing Sign in with the token left in the address bar.
 */
function readFragment() {
  // Any link of ours, whole or not: one cut short by a mail client (fewer
  // than the 20 characters a token has at least) opened Sign in with the
  // stub left in the address and not a word about the link.
  const m = /^#(verify|reset|setup)=(.*)$/.exec(location.hash);
  if (m) {
    [, tokenKind, token] = m;
    // Off the address bar and out of the history entry before anything else.
    history.replaceState(null, '', `${location.pathname}${location.search}`);
    return 'token';
  }
  const asked = location.hash.replace(/^#/, '');
  if (LEDGER_VIEWS.includes(asked)) viewAsked = asked;
  return asked;
}

/**
 * The screen a link opens. A token that is not one in shape (`[\w-]{20,100}`,
 * as the server reads it) is said to be incomplete at once, rather than after
 * a password typed for nothing and then "expired or already used".
 */
function showLink() {
  show(tokenKind === 'verify' ? 'verify' : 'reset');
  if (!/^[\w-]{20,100}$/.test(token)) {
    const general = mount.querySelector('[data-form-error]');
    if (general) general.textContent = 'This link is not complete. Open it again from the email, copying the whole address, or ask for a new one.';
  }
}

window.addEventListener('hashchange', () => {
  const asked = readFragment();
  if (asked === 'token') showLink();
  else if (asked === 'forgot' || asked === 'signin' || (asked === 'register' && registration)) show(asked);
  // Back to the entry before a screen's link: the page as it opened.
  else if (asked === '' || LEDGER_VIEWS.includes(asked)) show('signin');
});

async function start() {
  const asked = readFragment();
  let state = { registration: false, signedIn: false };
  try {
    const res = await fetch('/api/auth/state', { cache: 'no-store' });
    if (res.ok) state = await res.json();
  } catch {
    /* drawn as closed; signing in still works */
  }
  registration = Boolean(state.registration);
  if (token !== null) {
    showLink();
    return;
  }
  if (state.signedIn) {
    location.replace(nextPath());
    return;
  }
  show(asked === 'forgot' || (asked === 'register' && registration) ? asked : 'signin');
}

start();

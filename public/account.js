/**
 * The signed-in reader: the header's account menu and the Settings view
 * (`#account`). Its own module, so app.js only adds a view and a call.
 *
 * Settings is drawn once per visit and each card then redraws only itself
 * (`card(...)`): app.js calls `render` on every price, and a view redrawn
 * wholesale on a price wiped a half-typed password.
 */

import { passkeysSupported, createPasskey, usePasskey, passkeyProblem, forgetOnDevice, FINGERPRINT } from '/webauthn.js';

let api;
let toast;
// The app's own Cancel-or-yes window, and whether Unlink's question is in it.
let confirmDialog;
let settleConfirm;
let askingUnlink = false;
// app.js's setView, for the menu's Wallets and Settings.
let showView;
let me = null;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const when = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? '-'
    : d.toLocaleString(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

/* ------------------------------------------------------------ the reader */

/**
 * Browser storage another account left: sort, filters, folded cards. Kept
 * per browser, not per account, so the next reader of a shared computer
 * opened on the last one's choices - and they say what was looked at. The
 * theme is the browser's, not the account's, and stays. So does privacy
 * mode (`ethroundtrip-privacy`): it says nothing of what was looked at, it is
 * meant to hold across a sign-out and back in, and kept by mistake it only
 * hides figures; forgotten here, Log out showed them all on the next sign-in.
 */
function forgetSavedChoices() {
  try {
    for (const key of Object.keys(localStorage)) {
      if (/^(ethroundtrip|myaave)-/.test(key) && !/-(theme|privacy)$/.test(key)) localStorage.removeItem(key);
    }
  } catch {
    /* blocked storage holds nothing to forget */
  }
}

/**
 * Reads who is signed in and fills the menu. Answers false when the page
 * must start over: another account used this browser last, and app.js had
 * already read that account's saved choices into its state.
 */
export async function initAccount(helpers) {
  ({ api, toast, setView: showView, confirmDialog, settleConfirm } = helpers);
  // Wired first: a boot whose /api/me failed left a menu that never opened,
  // with no way to sign out.
  wireMenu();
  watchStorage();
  try {
    me = await api('/api/me');
  } catch (err) {
    if (err.status === 401) return false;
    // Asked again until it answers; the ledger is drawn meanwhile.
    document.getElementById('account-name').textContent = 'Account';
    document.getElementById('account-email').textContent = 'Could not read your account. Trying again.';
    setTimeout(() => initAccount(helpers).then((fine) => fine && toast('Account read again.')), 10_000);
    return true;
  }
  return adopt();
}

/**
 * The account this page was drawn for, sent with every request (app.js):
 * /api/me's, or while that has not answered, the one the first answer that
 * landed named (`noteAccount`). With neither, a page whose /api/me failed at
 * boot sent no X-Account until a retry worked, and a sign-in to another
 * account in the next tab meanwhile took this page's writes.
 */
export const accountId = () => me?.id ?? seenId;
let seenId = null;

/** Every gated answer's `X-Account`; the first one is kept (app.js's api). */
export function noteAccount(id) {
  if (seenId === null && id) seenId = String(id);
}

function adopt() {
  let last = null;
  try {
    last = localStorage.getItem('ethroundtrip-user');
  } catch {
    /* nothing saved, nothing to compare */
  }
  if (last !== null && last !== String(me.id)) {
    forgetSavedChoices();
    try {
      localStorage.setItem('ethroundtrip-user', String(me.id));
    } catch {
      /* ignore */
    }
    location.reload();
    return false;
  }
  try {
    localStorage.setItem('ethroundtrip-user', String(me.id));
  } catch {
    /* ignore */
  }
  drawWho();
  if (drawnAccountView()) card('profile');
  return true;
}

/**
 * Another tab signing in or out changes the stored reader: this page then
 * starts over as whoever is signed in now (or goes to sign in), rather than
 * go on writing its saved choices for the next reader to inherit. Listened
 * for from the start, not once /api/me answers: a page whose boot read failed
 * never heard another tab's sign-in. Until it knows its account, any change
 * starts it over.
 */
function watchStorage() {
  if (watchingStorage) return;
  watchingStorage = true;
  window.addEventListener('storage', (e) => {
    if ((e.key === 'ethroundtrip-user' || e.key === null) && e.newValue !== String(accountId())) location.reload();
  });
}

let watchingStorage = false;
let menuWired = false;

function drawWho() {
  document.getElementById('account-name').textContent = me?.name ?? '';
  document.getElementById('account-email').textContent = me?.email ?? '';
}

async function signOut() {
  try {
    await api('/api/auth/signout', { method: 'POST', body: '{}' });
  } catch (err) {
    // Another account signed in on another tab: the server signed nobody out
    // and api() is reloading this page as that one. Its saved choices are not
    // this page's to forget.
    if (err.switched) return;
    // No answer, or the server failing: nothing was signed out, and the
    // cookie, HttpOnly, is not the page's to drop. Gone to sign in anyway,
    // the reader took it as done and walked away from a shared computer
    // whose next reader was let straight back into the ledger.
    if (!err.status || err.status >= 500) {
      toast(`You are still signed in: ${err.status ? 'the server could not sign you out' : 'the server did not answer'}. Try again.`);
      // Where Log out is reached from: the menu closed under the item.
      document.getElementById('account-button')?.focus();
      return;
    }
    /* a 4xx: the cookie may already be gone; the sign-in page is the place either way */
  }
  forgetSavedChoices();
  location.replace('/login');
}

/* ------------------------------------------------------------------ menu */

function wireMenu() {
  if (menuWired) return;
  menuWired = true;
  const button = document.getElementById('account-button');
  const menu = document.getElementById('account-menu');
  const items = () => [...menu.querySelectorAll('[role="menuitem"]')];

  const open = (focusAt = 0) => {
    menu.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    const list = items();
    list.at(focusAt)?.focus();
  };
  const close = ({ focus = true } = {}) => {
    if (menu.hidden) return;
    menu.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    if (focus) button.focus();
  };

  button.addEventListener('click', () => (menu.hidden ? open() : close()));
  button.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      open(e.key === 'ArrowUp' ? -1 : 0);
    }
  });
  menu.addEventListener('keydown', (e) => {
    const list = items();
    const i = list.indexOf(document.activeElement);
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      list[(i + step + list.length) % list.length].focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      list.at(e.key === 'Home' ? 0 : -1).focus();
    } else if (e.key === 'Tab') {
      close({ focus: false });
    }
  });
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-account-item]');
    if (!item) return;
    if (item.dataset.accountItem === 'signout') {
      e.preventDefault();
      close({ focus: false });
      signOut();
    } else if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
      // A Cmd, Ctrl, Shift or middle click opens the link's own hash in a new
      // tab or window, as the nav's links do.
      close({ focus: false });
    } else {
      // Shown by setView, as a nav link's view is, and focus goes back to the
      // account button, the place of these views in the header, as Back into
      // them leaves it. Followed as a link, the menu hid the item that had
      // focus and it fell to the page, so the next Tab started from the logo;
      // and #account, also the id of the menu's own wrapper, is a fragment
      // the browser navigated to, which took focus off the button again.
      e.preventDefault();
      close();
      showView(item.getAttribute('href').slice(1));
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !e.target.closest('#account')) close({ focus: false });
  });
}

/**
 * Says which of the menu's views is showing, as the nav's underline does for
 * its own: the item gets aria-current and the account button reads active.
 * Without it, nothing in the header said where Wallets or Settings was.
 */
export function markAccountView(view) {
  let any = false;
  for (const item of document.querySelectorAll('#account-menu a[data-account-item]')) {
    const current = item.getAttribute('href') === `#${view}`;
    any ||= current;
    if (current) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  document.getElementById('account-button')?.classList.toggle('is-active', any);
}

/* -------------------------------------------------------------- Settings */

// Each card: its key, its title, and the shorter label of its shortcut
// beside the view's title.
const CARDS = [
  ['profile', 'Profile', 'Profile'],
  ['password', 'Password', 'Password'],
  ['passkeys', 'Passkeys', 'Passkeys'],
  ['telegram', 'Telegram', 'Telegram'],
  ['sessions', 'Signed-in devices', 'Devices'],
];

const state = { telegram: null, sessions: null, code: null, passkeys: null, renaming: null, removing: null };
let drawn = false;

/** app.js's `render` for this view: draws the cards once per visit. */
export function renderAccountView() {
  const mount = document.getElementById('account-mount');
  if (drawn && mount.childElementCount) return;
  drawn = true;
  mount.innerHTML = CARDS.map(
    ([key, title]) => `<section class="card" aria-labelledby="acct-${key}-title">
      <div class="card__head"><h3 class="card__title" id="acct-${key}-title" tabindex="-1">${title}</h3></div>
      <div class="card__body" id="acct-${key}"></div>
    </section>`,
  ).join('');
  // Buttons, not #acct-... links: a hash goes through app.js's hashchange,
  // which reads it as no view and switches to Trades.
  const jumps = document.getElementById('account-jumps');
  if (jumps) {
    jumps.innerHTML = CARDS.map(
      ([key, , label]) => `<button class="fchip fchip--all" type="button" data-acct-jump="${key}">${label}</button>`,
    ).join('');
  }
  for (const [key] of CARDS) card(key);
  shownJump = null;
  followJump();
  // A code asked for on an earlier visit is watched again: left unwatched it
  // stayed on screen after its chat was linked, and past its ten minutes.
  if (state.code) watchCode();
  loadPasskeys();
  loadTelegram();
  loadSessions();
}

/**
 * The shortcut of the card being read is marked (`aria-current`): the last
 * card whose top has gone under the shortcuts' bar (sticky on a desktop) or
 * the header, the last card once the page is at its bottom, since the short
 * ones there can never reach the bar. A shortcut pressed holds its mark
 * while its card scrolls in (`jumpHeldUntil`), or the cards passing on the
 * way would each take it in turn.
 */
let shownJump = null;
let jumpHeldUntil = 0;
let jumpFrame = 0;

function markJump(key) {
  if (key === shownJump) return;
  shownJump = key;
  for (const b of document.querySelectorAll('#account-jumps [data-acct-jump]')) {
    if (b.dataset.acctJump === key) b.setAttribute('aria-current', 'location');
    else b.removeAttribute('aria-current');
  }
}

function followJump() {
  if (!drawnAccountView() || document.getElementById('view-account')?.hidden || Date.now() < jumpHeldUntil) return;
  const headerH = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--header-h')) || 0;
  const bar = document.querySelector('#view-account > .toolbar')?.getBoundingClientRect().bottom ?? 0;
  // A card scrolled to sits a scroll-margin below the bar (about 20px).
  const line = Math.max(headerH, bar) + 48;
  const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
  let key = CARDS[0][0];
  for (const [k] of CARDS) {
    const top = document.getElementById(`acct-${k}-title`)?.closest('section')?.getBoundingClientRect().top;
    if (Number.isFinite(top) && top <= line) key = k;
  }
  markJump(atBottom ? CARDS.at(-1)[0] : key);
}

/** Called when the view is left, so the next visit reads everything again. */
const drawnAccountView = () => drawn && document.getElementById('acct-profile');

export function leaveAccountView() {
  drawn = false;
  state.renaming = null;
  state.removing = null;
  stopCodeWatch();
  // Back with Confirm it is you open left the window over the view behind,
  // and confirming it still ran the action; a link code made that way was
  // then watched with no Settings on screen.
  closeReauth?.(false);
  // As Unlink's question: answered yes over another view, it still unlinked.
  if (askingUnlink) settleConfirm(false);
}

/** Drops a link code the server has voided, and the card's offer of it. */
function forgetCode() {
  if (!state.code) return;
  state.code = null;
  stopCodeWatch();
  card('telegram');
}

const DRAW = {
  profile: () => `
    <form class="acct-form" data-acct-form="profile" novalidate>
      ${input({ form: 'profile', name: 'name', label: 'Name', value: me?.name ?? '', autocomplete: 'name' })}
      <div class="field">
        <div class="field__head"><span class="field__label">Email</span></div>
        <div>${esc(me?.email)}</div>
        <div class="field__hint">Your email cannot be changed here yet.</div>
      </div>
      ${actions('Save name')}
    </form>`,
  password: () => `
    <p class="acct-note">Changing it signs out every other device signed in to this account. We email you to say it changed.</p>
    <form class="acct-form" data-acct-form="password" novalidate>
      ${input({ form: 'password', name: 'current', label: 'Current password', type: 'password', autocomplete: 'current-password' })}
      ${input({ form: 'password', name: 'password', label: 'New password', type: 'password', autocomplete: 'new-password', hint: 'At least 10 characters.' })}
      ${input({ form: 'password', name: 'confirm', label: 'New password again', type: 'password', autocomplete: 'new-password' })}
      ${actions('Change password')}
    </form>`,
  passkeys: () => {
    const list = state.passkeys;
    const intro = `<p class="acct-note">A passkey signs you in with this device's fingerprint, face or PIN instead of your password. Synced passkeys (iCloud Keychain, Google Password Manager) work on your other devices too.</p>`;
    if (!list) return `${intro}<p class="muted">Reading your passkeys...</p>`;
    if (list.error) return `${intro}<p class="form__error">${esc(list.error)}</p>`;
    const rows = list
      .map((p) => {
        if (state.renaming === p.id) {
          return `<li class="acct-row" data-passkey-row="${p.id}">
            <form class="acct-row__main acct-form" data-acct-form="rename" data-passkey-id="${p.id}" novalidate>
              ${input({ form: 'rename', name: 'name', label: 'Passkey name', value: p.name })}
              <div class="form__actions">
                <span class="form__error" data-form-error role="alert"></span>
                <button class="btn btn--ghost btn--sm" type="button" data-passkey-cancel="${p.id}">Cancel</button>
                <button class="btn btn--primary btn--sm" type="submit">Save name</button>
              </div>
            </form>
          </li>`;
        }
        const actions =
          state.removing === p.id
            ? `<span class="acct-row__meta">Remove this passkey?</span>
               <button class="btn btn--ghost btn--sm" type="button" data-passkey-cancel="${p.id}">Keep</button>
               <button class="btn btn--danger btn--sm" type="button" data-passkey-remove-yes="${p.id}">Remove</button>`
            : `<button class="btn btn--ghost btn--sm" type="button" data-passkey-rename="${p.id}">Rename</button>
               <button class="btn btn--ghost btn--sm" type="button" data-passkey-remove="${p.id}">Remove</button>`;
        return `<li class="acct-row" data-passkey-row="${p.id}">
          <div class="acct-row__main">
            <div class="acct-row__title">${esc(p.name)} <span class="chip">${p.synced ? 'Synced' : 'This device only'}</span></div>
            <div class="acct-row__meta">Added ${esc(when(p.createdAt))}; ${p.lastUsedAt ? `last used ${esc(when(p.lastUsedAt))}` : 'not used yet'}</div>
          </div>
          <div class="acct-row__actions">${actions}</div>
        </li>`;
      })
      .join('');
    return `${intro}${list.length ? `<ul class="acct-list">${rows}</ul>` : '<p class="acct-note">No passkey yet.</p>'}
      <div class="form__actions">
        <span class="form__error" data-form-error role="alert"></span>
        ${
          passkeysSupported()
            ? '<button class="btn btn--primary btn--sm" type="button" data-passkey-add>Add a passkey</button>'
            : '<span class="muted">This browser cannot make passkeys.</span>'
        }
      </div>`;
  },
  telegram: () => {
    const t = state.telegram;
    if (!t) return '<p class="muted">Reading your chats...</p>';
    if (t.error) return `<p class="form__error">${esc(t.error)}</p>`;
    if (!t.bot) return `<p class="acct-note">${esc(t.reason || 'Telegram is not set up on this server.')}</p>`;
    const chats = t.chats.length
      ? `<ul class="acct-list">${t.chats
          .map(
            (c) => `<li class="acct-row" data-chat="${c.id}">
          <div class="acct-row__main">
            <div class="acct-row__title">${esc(c.title)}</div>
            <div class="acct-row__meta">${c.kind === 'private' ? 'Private chat' : 'Group'}, linked ${esc(when(c.createdAt))}${
              c.watching ? ' - /watch is on' : ''
            }</div>
          </div>
          ${c.alerts ? '<span class="chip chip--alerts">Alerts go here</span>' : ''}
          <div class="acct-row__actions">
            ${c.alerts ? '' : `<button class="btn btn--sm btn--outline" type="button" data-chat-alerts="${c.id}">Send alerts here</button>`}
            <button class="btn btn--sm btn--outline" type="button" data-chat-unlink="${c.id}">Unlink</button>
          </div>
        </li>`,
          )
          .join('')}</ul>`
      : '<p class="acct-note">No chat is linked yet. Link one to get price alerts and to ask the bot about your positions.</p>';
    // The QR codes alone when there are some: the typed code, two buttons and
    // two codes side by side read as five ways to do one thing. A code is a
    // link too, so on the phone itself it is tapped. The typed code stays as
    // the way when no QR code could be made (the bot's name not known yet).
    const qrs =
      state.code?.privateQr && state.code?.groupQr
        ? `${qrFigure(state.code.privateUrl, state.code.privateQr, 'Private chat', 'Just you')}${qrFigure(
            state.code.groupUrl,
            state.code.groupQr,
            'Group',
            'Pick one, the bot joins it',
          )}`
        : '';
    const code = !state.code
      ? ''
      : qrs
        ? `<div class="acct-code" role="status">
          <div>Scan one with your phone's camera within 10 minutes:</div>
          <div class="acct-code__qrs">${qrs}</div>
          <div class="muted">On the phone itself, tap one. This page updates when the chat is linked.</div>
        </div>`
        : `<div class="acct-code" role="status">
          <div>Send this to ${t.botName ? `<strong>@${esc(t.botName)}</strong>` : 'the bot'} within 10 minutes:</div>
          <code>/start ${esc(state.code.code)}</code>
          <div class="muted">This page updates when the chat is linked.</div>
        </div>`;
    return `${code}${chats}
      <p class="acct-note">In a linked group, anyone in it can ask the bot for this account's positions.</p>
      <div class="form__actions">
        <span class="form__error" data-form-error role="alert"></span>
        <button class="btn btn--primary btn--sm" type="button" data-chat-code>${t.chats.length ? 'Link another chat' : 'Link a chat'}</button>
      </div>`;
  },
  sessions: () => {
    const list = state.sessions;
    if (!list) return '<p class="muted">Reading your devices...</p>';
    if (list.error) return `<p class="form__error">${esc(list.error)}</p>`;
    const others = list.filter((s) => !s.current).length;
    // This device first, and in use now: its last use is written at most
    // every five minutes (TOUCH_MS in auth.js), so the device being read on
    // was listed under the others as "Last used" minutes ago.
    const ordered = [...list.filter((s) => s.current), ...list.filter((s) => !s.current)];
    return `<ul class="acct-list">${ordered
      .map(
        (s) => `<li class="acct-row" data-session="${s.id}">
        <div class="acct-row__main">
          <div class="acct-row__title">${esc(s.device)}${s.current ? ' <span class="chip">This device</span>' : ''}</div>
          <div class="acct-row__meta">${s.current ? 'In use now' : `Last used ${esc(when(s.lastSeenAt))}`}${s.ip ? `, from ${esc(s.ip)}` : ''}; signed in ${esc(
            when(s.createdAt),
          )}${s.remember ? ', remembered' : ''}</div>
        </div>
        <div class="acct-row__actions">
          <button class="btn btn--ghost btn--sm" type="button" data-session-revoke="${s.id}">${s.current ? 'Sign out' : 'Sign out device'}</button>
        </div>
      </li>`,
      )
      .join('')}</ul>
      <div class="form__actions">
        <span class="form__error" data-form-error role="alert"></span>
        ${
          others
            ? `<button class="btn btn--ghost btn--sm" type="button" data-session-others>Sign out ${others} other device${others === 1 ? '' : 's'}</button>`
            : '<span class="muted">No other device is signed in.</span>'
        }
      </div>`;
  },
};

/** Redraws one card's body, putting focus back on the same kind of control. */
function card(key) {
  const body = document.getElementById(`acct-${key}`);
  if (!body) return;
  const had = body.contains(document.activeElement) ? document.activeElement : null;
  const keyOf = had && [...had.attributes].find((a) => a.name.startsWith('data-') && a.name !== 'data-hint');
  body.innerHTML = DRAW[key]();
  if (!had) return;
  // The control itself, else the card's heading. Not the card's first
  // control: once a device was signed out, its button gone, focus fell on
  // the first one left, and when that was this device's own Sign out, one
  // more Enter - a double press - signed the reader out of their session.
  const back =
    (keyOf && body.querySelector(`[${keyOf.name}="${CSS.escape(keyOf.value)}"]`)) ||
    (had.name && body.querySelector(`input[name="${CSS.escape(had.name)}"]`)) ||
    document.getElementById(`acct-${key}-title`);
  back?.focus();
}

// The id names the form as well as the field: by name alone, the passkey
// rename's "name" and the Confirm it is you window's "password" took the ids
// of Profile's and the Password card's fields, so their labels and hints
// belonged to those (getElementById finds the first). The rename box and the
// window's password had no name for a screen reader, the window's error was
// read as "At least 10 characters.", and a click on "Passkey name" put the
// cursor in Profile's Name.
function input({ form, name, label, type = 'text', value = '', autocomplete = 'off', hint = '' }) {
  const id = `acct-f-${form}-${name}`;
  return `<div class="field" data-field="${name}">
    <div class="field__head"><label class="field__label" for="${id}">${esc(label)}</label></div>
    <div class="control"><input id="${id}" name="${name}" type="${type}" value="${esc(value)}"
      autocomplete="${autocomplete}" aria-describedby="${id}-hint" spellcheck="false" /></div>
    <div class="field__hint" id="${id}-hint" data-hint="${name}" data-base="${esc(hint)}">${esc(hint)}</div>
  </div>`;
}

const actions = (label) => `<div class="form__actions">
    <span class="form__error" data-form-error role="alert"></span>
    <button class="btn btn--primary btn--sm" type="submit">${esc(label)}</button>
  </div>`;

function clearErrors(box) {
  for (const wrap of box.querySelectorAll('.field.is-invalid')) {
    wrap.classList.remove('is-invalid');
    wrap.querySelector('input')?.removeAttribute('aria-invalid');
    const hint = wrap.querySelector('[data-hint]');
    hint.textContent = hint.dataset.base ?? '';
  }
  const general = box.querySelector('[data-form-error]');
  if (general) general.textContent = '';
}

function showError(box, err) {
  const wrap = err.field ? box.querySelector(`[data-field="${err.field}"]`) : null;
  if (wrap) {
    wrap.classList.add('is-invalid');
    wrap.querySelector('[data-hint]').textContent = err.message;
    const control = wrap.querySelector('input');
    control.setAttribute('aria-invalid', 'true');
    control.focus();
  } else {
    const general = box.querySelector('[data-form-error]');
    if (general) general.textContent = err.message;
    else toast(err.message);
  }
}

/* ----------------------------------------------------------------- loads */

async function loadPasskeys() {
  try {
    state.passkeys = await api('/api/me/passkeys');
  } catch (err) {
    state.passkeys = { error: err.message };
  }
  card('passkeys');
}

/* ---------------------------------------------------- confirm it is you */

/**
 * Adding or removing a passkey asks for proof from the last ten minutes. On
 * the server's 403 (`reauth`), this window asks for the password - or a
 * passkey - and the action runs again once it is given. Answers false when
 * the reader closes it.
 */
/**
 * Asked before a chat is unlinked: one click stopped its alerts and commands,
 * and getting it back means linking again from the phone. Says where the
 * alerts go next, as the server moves them (`unlink` in tglinks.js).
 */
async function askUnlink(id) {
  const chats = state.telegram?.chats ?? [];
  const chat = chats.find((c) => c.id === id);
  const rest = chats.filter((c) => c.id !== id);
  const alerts = !chat?.alerts
    ? ''
    : rest.length
      ? ' Your price alerts go to it now; they will move to another linked chat.'
      : ' Your price alerts go to it now; they will wait until you link a chat again.';
  askingUnlink = true;
  try {
    return await confirmDialog({
      title: 'Unlink this chat?',
      body: `<strong>${esc(chat?.title ?? 'This chat')}</strong> will stop getting answers from the bot about this account.${alerts}`,
      confirmLabel: 'Unlink',
    });
  } finally {
    askingUnlink = false;
  }
}

function askReauth() {
  const dlg = document.getElementById('account-dialog');
  const withKey = passkeysSupported() && Array.isArray(state.passkeys) && state.passkeys.length > 0;
  dlg.innerHTML = `<div class="modal__head"><h3 class="modal__title" id="account-dialog-title">Confirm it is you</h3></div>
    <div class="modal__body">
      <p class="acct-note">For your account's safety, enter your password${withKey ? ' or use a passkey' : ''} to go on.</p>
      <form class="acct-form" data-reauth-form novalidate>
        ${input({ form: 'reauth', name: 'password', label: 'Password', type: 'password', autocomplete: 'current-password' })}
        <div class="form__actions">
          <span class="form__error" data-form-error role="alert"></span>
          <button class="btn btn--ghost btn--sm" type="button" data-reauth-cancel>Cancel</button>
          ${withKey ? `<button class="btn btn--ghost btn--sm" type="button" data-reauth-passkey>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${FINGERPRINT}</svg>
            <span>Use a passkey</span></button>` : ''}
          <button class="btn btn--primary btn--sm" type="submit">Confirm</button>
        </div>
      </form>
    </div>`;
  const back = document.activeElement;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      closeReauth = null;
      dlg.removeEventListener('cancel', onCancel);
      dlg.removeEventListener('click', onClick);
      dlg.removeEventListener('submit', onSubmit);
      if (dlg.open) dlg.close();
      if (back?.isConnected) back.focus();
      resolve(ok);
    };
    const form = dlg.querySelector('form');
    let working = false;
    const attempt = async (fn) => {
      if (working) return;
      working = true;
      clearErrors(form);
      try {
        await fn();
        finish(true);
      } catch (err) {
        showError(form, err);
      } finally {
        working = false;
      }
    };
    const onCancel = (e) => {
      e.preventDefault();
      finish(false);
    };
    const onSubmit = (e) => {
      e.preventDefault();
      const password = new FormData(form).get('password');
      attempt(() => api('/api/me/reauth', { method: 'POST', body: JSON.stringify({ password }) }));
    };
    const onClick = (e) => {
      if (e.target.closest('[data-reauth-cancel]')) finish(false);
      else if (e.target.closest('[data-reauth-passkey]')) {
        attempt(async () => {
          const options = await api('/api/me/reauth/passkey/options', { method: 'POST', body: '{}' });
          let response;
          try {
            response = await usePasskey(options);
          } catch (err) {
            throw new Error(passkeyProblem(err));
          }
          await api('/api/me/reauth/passkey', { method: 'POST', body: JSON.stringify({ response }) });
        });
      }
    };
    dlg.addEventListener('cancel', onCancel);
    dlg.addEventListener('click', onClick);
    dlg.addEventListener('submit', onSubmit);
    closeReauth = finish;
    dlg.showModal();
    form.querySelector('input')?.focus();
  });
}

let closeReauth = null;

/** Runs `fn`, and once more after the reader confirms it is them, if asked. */
async function withReauth(fn) {
  try {
    return await fn();
  } catch (err) {
    if (!(err.status === 403 && err.reauth)) throw err;
    if (!(await askReauth())) return undefined;
    return fn();
  }
}

async function loadTelegram() {
  try {
    state.telegram = await api('/api/me/telegram');
  } catch (err) {
    state.telegram = { error: err.message };
  }
  card('telegram');
}

async function loadSessions() {
  try {
    state.sessions = await api('/api/me/sessions');
  } catch (err) {
    state.sessions = { error: err.message };
  }
  card('sessions');
}

/**
 * A QR code from the modules the server sent (`qrOf` in server.js): one path
 * of a unit square per dark module, on a white quiet zone of two modules, so
 * it reads dark on light in either theme, as phones expect. Drawn from data,
 * inline: no markup from the reply, and no image for the CSP to admit.
 */
function qrSvg({ size, bits }, label) {
  const n = Number(size);
  if (!Number.isInteger(n) || n < 21 || typeof bits !== 'string' || bits.length !== n * n) return '';
  let d = '';
  for (let i = 0; i < bits.length; i += 1) if (bits[i] === '1') d += `M${i % n} ${Math.floor(i / n)}h1v1h-1z`;
  return `<svg class="acct-qr__img" viewBox="-2 -2 ${n + 4} ${n + 4}" shape-rendering="crispEdges" role="img" aria-label="${esc(label)}">
    <rect x="-2" y="-2" width="${n + 4}" height="${n + 4}" fill="#fff"/><path fill="#000" d="${d}"/></svg>`;
}

/** A link's QR code, itself a link to it, under its caption and what it does. */
function qrFigure(url, qr, caption, note) {
  const svg = qrSvg(qr, `QR code: link a ${caption.toLowerCase()}`);
  if (!svg) return '';
  return `<figure class="acct-qr">
    <a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${svg}</a>
    <figcaption><strong>${esc(caption)}</strong><span>${esc(note)}</span></figcaption>
  </figure>`;
}

/**
 * While a link code is on screen, asks every few seconds whether a chat came
 * in with it, and stops at its expiry or on leaving the view.
 */
let codeTimer = null;
function stopCodeWatch() {
  clearInterval(codeTimer);
  codeTimer = null;
}
function watchCode() {
  stopCodeWatch();
  // A chat is new if it was not among those linked when the code was made
  // (`known`), not if the list grew: one unlinked meanwhile - the old chat,
  // replaced by the new one - left the count where it was, and the page went
  // on offering the spent code over "No chat is linked yet" for ten minutes.
  // `known` comes with the code, from the server: the page's own list lags a
  // tick, and a chat linked just before "Link another chat" was taken for the
  // new code's, which was dropped as "Linked" while still waiting.
  const mine = state.code;
  const known = new Set(mine?.known ?? []);
  codeTimer = setInterval(async () => {
    // Timed on this computer's clock from when the code came (`until`): the
    // server's `expiresAt` against a clock ten minutes fast dropped every code
    // at the first tick.
    if (!mine || state.code !== mine || Date.now() > mine.until) {
      if (state.code === mine) {
        state.code = null;
        card('telegram');
      }
      stopCodeWatch();
      return;
    }
    try {
      // A timer's question, not the reader's (`background` in app.js).
      const t = await api('/api/me/telegram', { background: true });
      // Another code since, here or in another tab: this tick is not its own.
      if (state.code !== mine) return;
      const added = t.chats.filter((c) => !known.has(c.id));
      if (added.length) {
        state.telegram = t;
        state.code = null;
        stopCodeWatch();
        card('telegram');
        toast(`Linked ${added.at(-1).title ?? 'the chat'}.`);
      } else if (t.codeOpen === false || (t.codeExpiresAt && t.codeExpiresAt !== mine.expiresAt)) {
        // Spent with no new chat - sent from one already linked - or voided
        // (a password change, a device signed out, a newer code made in
        // another tab): no longer worth offering.
        state.telegram = t;
        forgetCode();
      }
    } catch {
      /* asked again on the next tick */
    }
  }, 4000);
}

/* --------------------------------------------------------------- actions */

const busy = new Set();

async function once(key, el, fn) {
  if (busy.has(key)) return;
  busy.add(key);
  el?.setAttribute('aria-disabled', 'true');
  try {
    await fn();
  } finally {
    busy.delete(key);
    el?.removeAttribute('aria-disabled');
  }
}

const FORMS = {
  async rename(form) {
    const id = form.dataset.passkeyId;
    const name = new FormData(form).get('name');
    state.passkeys = await api(`/api/me/passkeys/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
    state.renaming = null;
    card('passkeys');
    // Back on the row's own Rename, as Cancel leaves it.
    document.querySelector(`[data-passkey-rename="${CSS.escape(id)}"]`)?.focus();
    toast('Passkey renamed.');
  },
  async profile(form) {
    const name = new FormData(form).get('name');
    me = { ...me, ...(await api('/api/me', { method: 'PATCH', body: JSON.stringify({ name }) })) };
    drawWho();
    // The name as saved: the server trims it and drops what cannot be seen
    // (cleanName), and the field went on showing what was typed - spaces, a
    // zero-width character - as if that were the name.
    form.elements.name.value = me.name;
    toast('Name saved.');
  },
  async password(form) {
    const v = Object.fromEntries(new FormData(form));
    await api('/api/me/password', { method: 'POST', body: JSON.stringify(v) });
    form.reset();
    // The change voided any link code not used yet.
    forgetCode();
    toast('Password changed. Other devices are signed out.');
    loadSessions();
  },
};

/** Wired once by app.js: Settings' own submits and clicks. */
export function wireAccountView() {
  const mount = document.getElementById('account-mount');
  // A shortcut scrolls its card under the sticky header (the page's
  // scroll-padding-top) and puts focus on its heading, so the next Tab goes on
  // inside that card rather than back at the shortcuts.
  document.getElementById('account-jumps')?.addEventListener('click', (e) => {
    const key = e.target.closest('[data-acct-jump]')?.dataset.acctJump;
    const heading = key && document.getElementById(`acct-${key}-title`);
    if (!heading) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    heading.closest('section').scrollIntoView({ block: 'start', behavior: still ? 'auto' : 'smooth' });
    heading.focus({ preventScroll: true });
    markJump(key);
    jumpHeldUntil = Date.now() + 1000;
  });
  window.addEventListener(
    'scroll',
    () => {
      if (jumpFrame) return;
      jumpFrame = requestAnimationFrame(() => {
        jumpFrame = 0;
        followJump();
      });
    },
    { passive: true },
  );
  // A wheel or a key while a pressed shortcut's card scrolls in is the
  // reader taking over: the mark follows them again at once.
  for (const type of ['wheel', 'touchstart', 'keydown']) {
    window.addEventListener(type, () => (jumpHeldUntil = 0), { passive: true });
  }
  mount.addEventListener('submit', (e) => {
    const form = e.target.closest('[data-acct-form]');
    if (!form) return;
    e.preventDefault();
    const button = form.querySelector('[type="submit"]');
    once(`form:${form.dataset.acctForm}`, button, async () => {
      clearErrors(form);
      try {
        await FORMS[form.dataset.acctForm](form);
      } catch (err) {
        if (form.isConnected) showError(form, err);
      }
    });
  });

  mount.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    const box = t.closest('.card__body');
    const fail = (err) => {
      if (box?.isConnected) showError(box, err);
    };
    // A chat unlinked meanwhile, elsewhere: the list is read again, or the card
    // went on showing it, and every try answered "No such chat." until a reload.
    const gone = (err) => {
      if (err.status !== 404) return fail(err);
      toast('That chat was already unlinked.');
      loadTelegram();
    };

    if (t.matches('[data-passkey-add]')) {
      once('passkey-add', t, async () => {
        let options;
        let response;
        try {
          // The device first, straight after the click; the proof, if the
          // server asks for one, after it, and then the same answer is sent
          // again. Run whole again after the proof, the add asked the device
          // twice, and its prompt came after the window and two calls, which
          // Safari may refuse for want of a recent click.
          options = await api('/api/me/passkeys/options', { method: 'POST', body: '{}' });
          try {
            response = await createPasskey(options);
          } catch (err) {
            throw new Error(passkeyProblem(err));
          }
          const list = await withReauth(() => api('/api/me/passkeys', { method: 'POST', body: JSON.stringify({ response }) }));
          if (!list) {
            // Confirm it is you closed: the device holds a passkey this
            // account does not, and the card said nothing at all.
            forgetOnDevice(options, response);
            fail({ message: 'The passkey was not added: confirm it is you to add one.' });
            return;
          }
          state.passkeys = list;
          card('passkeys');
          toast('Passkey added. You can sign in with it now.');
        } catch (err) {
          // Refused, so not kept here: the device lets it go too. Not on no
          // answer or a server failure, which may have saved it, nor on "already
          // saved" (409), which did.
          if (response && err.status && err.status < 500 && err.status !== 409) forgetOnDevice(options, response);
          fail(err);
        }
      });
      return;
    }
    if (t.dataset.passkeyRename || t.dataset.passkeyRemove || t.dataset.passkeyCancel) {
      state.renaming = t.dataset.passkeyRename ? Number(t.dataset.passkeyRename) : null;
      state.removing = t.dataset.passkeyRemove ? Number(t.dataset.passkeyRemove) : null;
      card('passkeys');
      const row = document.querySelector(`[data-passkey-row="${CSS.escape(t.dataset.passkeyRename || t.dataset.passkeyRemove || t.dataset.passkeyCancel)}"]`);
      row?.querySelector(state.renaming ? 'input' : 'button')?.focus();
      return;
    }
    if (t.dataset.passkeyRemoveYes) {
      const id = t.dataset.passkeyRemoveYes;
      once(`passkey:${id}`, t, async () => {
        try {
          const list = await withReauth(() => api(`/api/me/passkeys/${id}`, { method: 'DELETE' }));
          if (!list) return;
          state.passkeys = list;
          state.removing = null;
          card('passkeys');
          toast('Passkey removed.');
        } catch (err) {
          fail(err);
        }
      });
      return;
    }
    if (t.matches('[data-chat-code]')) {
      once('chat-code', t, async () => {
        try {
          const code = await withReauth(() => api('/api/me/telegram/code', { method: 'POST', body: '{}' }));
          if (!code) return;
          state.code = {
            ...code,
            known: code.known ?? (state.telegram?.chats ?? []).map((c) => c.id),
            until: Date.now() + (code.expiresInMs ?? 10 * 60_000),
          };
          card('telegram');
          watchCode();
        } catch (err) {
          fail(err);
        }
      });
    } else if (t.dataset.chatAlerts) {
      once(`chat:${t.dataset.chatAlerts}`, t, async () => {
        try {
          const view = await withReauth(() => api(`/api/me/telegram/${t.dataset.chatAlerts}/alerts`, { method: 'PUT', body: '{}' }));
          if (!view) return;
          state.telegram = { ...state.telegram, ...view };
          card('telegram');
          toast('Alerts will go to that chat.');
        } catch (err) {
          gone(err);
        }
      });
    } else if (t.dataset.chatUnlink) {
      once(`chat:${t.dataset.chatUnlink}`, t, async () => {
        if (!(await askUnlink(Number(t.dataset.chatUnlink)))) return;
        try {
          state.telegram = { ...state.telegram, ...(await api(`/api/me/telegram/${t.dataset.chatUnlink}`, { method: 'DELETE' })) };
          card('telegram');
          toast('Chat unlinked.');
        } catch (err) {
          gone(err);
        }
      });
    } else if (t.dataset.sessionRevoke) {
      const id = Number(t.dataset.sessionRevoke);
      const current = state.sessions?.find?.((s) => s.id === id)?.current;
      once(`session:${id}`, t, async () => {
        try {
          await api(`/api/me/sessions/${id}`, { method: 'DELETE' });
          if (current) {
            forgetSavedChoices();
            location.replace('/login');
            return;
          }
          // Signing a device out voids the link code not used yet.
          forgetCode();
          await loadSessions();
          toast('That device is signed out.');
        } catch (err) {
          fail(err);
        }
      });
    } else if (t.matches('[data-session-others]')) {
      once('session-others', t, async () => {
        try {
          const r = await api('/api/me/sessions', { method: 'DELETE' });
          forgetCode();
          await loadSessions();
          toast(`${r.revoked} device${r.revoked === 1 ? '' : 's'} signed out.`);
        } catch (err) {
          fail(err);
        }
      });
    }
  });
}

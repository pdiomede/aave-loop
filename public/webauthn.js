/**
 * The browser half of passkeys (passkeys.js is the server's): turns the
 * server's JSON options into what `navigator.credentials` takes, and the
 * credential it gives back into JSON. Written out rather than bundled, as
 * everything on these pages is; the browser's own `parse...FromJSON` and
 * `toJSON` are used where it has them.
 */

const fromB64u = (s) => {
  const b64 = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};

const toB64u = (buf) => {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

/**
 * A fingerprint for the passkey, as the Mac's Touch ID prompt draws one:
 * arches inside one another, each leg its own length. Here because the sign-in
 * page and the Confirm it is you window both draw it. Drawn thinner than the
 * other icons (1.5): the arches ran together at 1.9.
 */
export const FINGERPRINT =
  '<path d="M3.2 8.4a9.5 9.5 0 0 1 17.6 0" /><path d="M5.5 16v-4a6.5 6.5 0 0 1 13 0v1.5" /><path d="M18.5 16.5v2" />' +
  '<path d="M8.5 21v-9a3.5 3.5 0 0 1 7 0v3.5" /><path d="M15.5 18.5 15 21.5" /><path d="M12 12.5v9" />';

export const passkeysSupported = () => typeof window.PublicKeyCredential === 'function' && Boolean(navigator.credentials);

const withIds = (list) => (list ?? []).map((c) => ({ ...c, id: fromB64u(c.id) }));

function creationOptions(json) {
  if (typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function') {
    return PublicKeyCredential.parseCreationOptionsFromJSON(json);
  }
  return {
    ...json,
    challenge: fromB64u(json.challenge),
    user: { ...json.user, id: fromB64u(json.user.id) },
    excludeCredentials: withIds(json.excludeCredentials),
  };
}

function requestOptions(json) {
  if (typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function') {
    return PublicKeyCredential.parseRequestOptionsFromJSON(json);
  }
  return { ...json, challenge: fromB64u(json.challenge), allowCredentials: withIds(json.allowCredentials) };
}

function credentialJSON(cred) {
  // Safari's toJSON on some versions throws on a credential it made itself;
  // the hand-written one below is what it falls back to.
  try {
    if (typeof cred.toJSON === 'function') return cred.toJSON();
  } catch {
    /* fall through */
  }
  const r = cred.response;
  const response = { clientDataJSON: toB64u(r.clientDataJSON) };
  if (r.attestationObject) {
    response.attestationObject = toB64u(r.attestationObject);
    response.transports = r.getTransports?.() ?? [];
  } else {
    response.authenticatorData = toB64u(r.authenticatorData);
    response.signature = toB64u(r.signature);
    if (r.userHandle) response.userHandle = toB64u(r.userHandle);
  }
  return {
    id: cred.id,
    rawId: toB64u(cred.rawId),
    type: cred.type,
    response,
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
    authenticatorAttachment: cred.authenticatorAttachment ?? undefined,
  };
}

/**
 * Why a passkey prompt ended without one, in words for the reader. A cancel
 * (NotAllowedError, which is also what a timeout reads as) is not an error
 * to shout about.
 */
export function passkeyProblem(err) {
  if (err?.name === 'NotAllowedError') return 'The passkey prompt was closed. Try again when you are ready.';
  if (err?.name === 'InvalidStateError') return 'This device already holds a passkey for this account.';
  if (err?.name === 'SecurityError') return 'Passkeys do not work on this address. Use the ledger at its usual address.';
  return err?.message || 'The passkey did not work. Try again.';
}

/** Makes a passkey with the server's creation options; answers its JSON. */
export async function createPasskey(optionsJSON) {
  const cred = await navigator.credentials.create({ publicKey: creationOptions(optionsJSON) });
  return credentialJSON(cred);
}

/**
 * Tells the device that a passkey it has just made was not saved here, so it
 * drops it (WebAuthn's signalUnknownCredential, where the browser has it).
 * The device makes a passkey before the server sees it; one the server then
 * never kept - Confirm it is you cancelled, the save refused - stayed on the
 * device and was offered at every passkey sign-in, only to be refused.
 */
export function forgetOnDevice(optionsJSON, credential) {
  try {
    PublicKeyCredential.signalUnknownCredential?.({ rpId: optionsJSON?.rp?.id, credentialId: credential?.id })?.catch?.(() => {});
  } catch {
    /* an older browser: nothing more can be done from here */
  }
}

/** Signs the server's challenge with a passkey; answers the assertion's JSON. */
export async function usePasskey(optionsJSON) {
  const cred = await navigator.credentials.get({ publicKey: requestOptions(optionsJSON) });
  return credentialJSON(cred);
}

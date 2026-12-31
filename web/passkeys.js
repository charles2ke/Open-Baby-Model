/** Passkeys travel as base64url text in JSON, and the browser's own API takes and gives bytes. */
function toBytes(text) {
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0));
}

function toText(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function describe(credential, response) {
  return {
    id: credential.id,
    rawId: toText(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults(),
    response,
  };
}

/** Browsers word these errors for developers, so they are put plainly here. */
async function plainly(ceremony) {
  try {
    return await ceremony();
  } catch (error) {
    if (error.name === 'InvalidStateError') {
      throw new Error('This device already has a passkey for your account.');
    }
    throw new Error('No passkey was used. It may have been cancelled, or this device has none for this site.');
  }
}

export function passkeysSupported() {
  return window.PublicKeyCredential !== undefined && navigator.credentials !== undefined;
}

/** Asks the device to make a passkey, and returns it as the server reads it. */
export async function createPasskey(options) {
  const credential = await plainly(() =>
    navigator.credentials.create({
      publicKey: {
        ...options,
        challenge: toBytes(options.challenge),
        user: { ...options.user, id: toBytes(options.user.id) },
        excludeCredentials: options.excludeCredentials.map((entry) => ({ ...entry, id: toBytes(entry.id) })),
      },
    }),
  );
  return describe(credential, {
    clientDataJSON: toText(credential.response.clientDataJSON),
    attestationObject: toText(credential.response.attestationObject),
  });
}

/** Asks the device to sign in with one of its passkeys for this site. */
export async function usePasskey(options) {
  const credential = await plainly(() =>
    navigator.credentials.get({
      publicKey: { challenge: toBytes(options.challenge), rpId: options.rpId, timeout: options.timeout, userVerification: options.userVerification },
    }),
  );
  const { clientDataJSON, authenticatorData, signature, userHandle } = credential.response;
  return describe(credential, {
    clientDataJSON: toText(clientDataJSON),
    authenticatorData: toText(authenticatorData),
    signature: toText(signature),
    ...(userHandle ? { userHandle: toText(userHandle) } : {}),
  });
}

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { Express, Request, RequestHandler, Response } from 'express';
import net from 'node:net';
import { renderSVG } from 'uqr';
import { z } from 'zod';

import type { AuthenticatedRequest } from './app.js';
import type { AppConfig } from './lib/config.js';
import { hashToken } from './lib/crypto.js';
import { MAX_PASSKEYS, type Security } from './lib/security.js';
import type { Store, UserRow } from './lib/store.js';
import { totpUri } from './lib/totp.js';

const passwordSchema = z.object({ password: z.string().min(1).max(200) });
const codeSchema = z.object({ code: z.string().trim().min(1).max(100) });
/** Only what is read here is checked; @simplewebauthn/server checks the rest. */
const credentialSchema = z.object({ response: z.looseObject({ id: z.string().min(1).max(2000) }) });
const passkeySchema = credentialSchema.extend({ name: z.string().trim().min(1).max(80) });

export interface RelyingParty {
  id: string;
  origins: string[];
}

/**
 * The site that passkeys belong to: `PUBLIC_ORIGIN`, or else the host the
 * request was sent to. The browser states the origin it was really on and
 * the authenticator signs it, so a passkey made for this portal does not work
 * on another site whatever host that site claims. Browsers do not allow
 * passkeys on a bare IP address, for which this is `undefined`.
 */
export function relyingParty(req: Request, config: AppConfig): RelyingParty | undefined {
  const { hostname, origin } = config.publicOrigin
    ? new URL(config.publicOrigin)
    : { hostname: req.hostname, origin: undefined };
  if (!hostname || net.isIP(hostname.replace(/^\[|\]$/g, ''))) {
    return undefined;
  }
  // A proxy may end TLS in front of this server, which then only sees HTTP.
  return { id: hostname, origins: origin ? [origin] : [`https://${req.host}`, `http://${req.host}`] };
}

export interface SecurityDeps {
  config: AppConfig;
  store: Store;
  security: Security;
  requireAuth: RequestHandler;
  authLimiter: RequestHandler;
  /** Signs the user in on this response and returns the body to answer with. */
  startSession: (res: Response, user: UserRow) => { email: string; csrfToken: string };
}

/** Second steps for signing in: authenticator apps, passkeys and recovery codes. */
export function registerSecurityRoutes(app: Express, deps: SecurityDeps): void {
  const { config, store, security, requireAuth, authLimiter, startSession } = deps;

  /** Confirms the password, so that a session left open cannot change how its owner signs in. */
  function confirmPassword(req: AuthenticatedRequest, res: Response): UserRow | undefined {
    const user = req.user as UserRow;
    const parsed = passwordSchema.safeParse(req.body);
    if (parsed.success && store.authenticate(user.email, parsed.data.password)) {
      return user;
    }
    store.audit(user.id, 'auth.confirm_failed');
    res.status(403).json({ error: 'Your current password is incorrect' });
    return undefined;
  }

  /**
   * Signs out other sessions once a second step is added, since they were
   * started without one, and hands out recovery codes with the first one.
   */
  function secondFactorAdded(req: AuthenticatedRequest): { signedOutSessions: number; recoveryCodes?: string[] } {
    const { id } = req.user as UserRow;
    const signedOutSessions = store.deleteOtherSessions(id, req.sessionToken as string);
    return {
      signedOutSessions,
      ...(security.recoveryCodesLeft(id) === 0 ? { recoveryCodes: security.createRecoveryCodes(id) } : {}),
    };
  }

  app.get('/api/account/security', requireAuth, (req: AuthenticatedRequest, res) => {
    const { id } = req.user as UserRow;
    res.json({
      totp: security.secondFactor(id)?.totp ?? false,
      passkeys: security.passkeys(id).map((passkey) => ({
        id: passkey.id,
        name: passkey.name,
        createdAt: passkey.createdAt,
      })),
      recoveryCodesLeft: security.recoveryCodesLeft(id),
    });
  });

  app.post('/api/account/totp/setup', authLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const user = confirmPassword(req, res);
    if (!user) {
      return;
    }
    const secret = security.setupTotp(user);
    if (!secret) {
      res.status(409).json({ error: 'An authenticator app is already set up. Remove it first.' });
      return;
    }
    const svg = renderSVG(totpUri(secret, user.email));
    res.json({ secret, qr: `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}` });
  });

  app.post('/api/account/totp/enable', authLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const parsed = codeSchema.safeParse(req.body);
    if (!parsed.success || !security.enableTotp(req.user as UserRow, parsed.data.code.replace(/\s/g, ''))) {
      res.status(400).json({ error: 'That code is not right. Check the clock on your phone and try the next one.' });
      return;
    }
    res.json(secondFactorAdded(req));
  });

  app.delete('/api/account/totp', authLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const user = confirmPassword(req, res);
    if (!user) {
      return;
    }
    if (!security.removeTotp(user.id)) {
      res.status(404).json({ error: 'No authenticator app is set up' });
      return;
    }
    res.json({ ok: true });
  });

  app.post('/api/account/recovery-codes', authLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const user = confirmPassword(req, res);
    if (!user) {
      return;
    }
    if (!security.secondFactor(user.id)) {
      res.status(409).json({ error: 'Set up an authenticator app or a passkey first' });
      return;
    }
    res.json({ recoveryCodes: security.createRecoveryCodes(user.id) });
  });

  const NO_PASSKEYS = 'Passkeys need the portal to be opened at a host name rather than an IP address';

  app.post('/api/account/passkeys/options', authLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    const user = confirmPassword(req, res);
    if (!user) {
      return;
    }
    const party = relyingParty(req, config);
    if (!party) {
      res.status(409).json({ error: NO_PASSKEYS });
      return;
    }
    const existing = security.passkeys(user.id);
    if (existing.length >= MAX_PASSKEYS) {
      res.status(409).json({ error: `You can have up to ${MAX_PASSKEYS} passkeys` });
      return;
    }
    const options = await generateRegistrationOptions({
      rpName: 'baby-model',
      rpID: party.id,
      userName: user.email,
      // An opaque handle, as the specification asks: it must not say who the user is.
      userID: Uint8Array.from(Buffer.from(hashToken(`${user.id}:${user.wrapped_key}`), 'hex')),
      excludeCredentials: existing.map(({ credentialId }) => ({ id: credentialId })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    security.saveChallenge(options.challenge, user.id);
    res.json(options);
  });

  app.post('/api/account/passkeys', authLimiter, requireAuth, async (req: AuthenticatedRequest, res) => {
    const user = req.user as UserRow;
    const parsed = passkeySchema.safeParse(req.body);
    const party = relyingParty(req, config);
    const verification =
      parsed.success && party
        ? await verifyRegistrationResponse({
            response: parsed.data.response as unknown as RegistrationResponseJSON,
            expectedChallenge: (challenge) => security.useChallenge(challenge, user.id),
            expectedOrigin: party.origins,
            expectedRPID: party.id,
          }).catch(() => undefined)
        : undefined;
    const credential = verification?.registrationInfo?.credential;
    if (!store.getSession(req.sessionToken as string)) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (!parsed.success || !credential || !store.getUserById(user.id) || security.findPasskey(credential.id)) {
      res.status(400).json({ error: 'That passkey could not be added. Please try again.' });
      return;
    }
    const passkey = security.addPasskey(user.id, parsed.data.name, credential);
    if (!passkey) {
      res.status(409).json({ error: `You can have up to ${MAX_PASSKEYS} passkeys` });
      return;
    }
    res.status(201).json({ passkey, ...secondFactorAdded(req) });
  });

  app.delete('/api/account/passkeys/:id', authLimiter, requireAuth, (req: AuthenticatedRequest, res) => {
    const user = confirmPassword(req, res);
    if (!user) {
      return;
    }
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || !security.removePasskey(user.id, id)) {
      res.status(404).json({ error: 'Passkey not found' });
      return;
    }
    res.json({ ok: true });
  });

  /**
   * Starts a sign-in with a passkey. It names no account, so that it says
   * nothing about who has one: the browser offers the passkeys it holds.
   */
  app.post('/api/auth/passkey/options', authLimiter, async (req, res) => {
    const party = relyingParty(req, config);
    if (!party) {
      res.status(409).json({ error: NO_PASSKEYS });
      return;
    }
    const options = await generateAuthenticationOptions({ rpID: party.id, userVerification: 'required' });
    security.saveChallenge(options.challenge, null);
    res.json(options);
  });

  /**
   * Signs in with a passkey alone. It is two steps in one: the device holds
   * the key, and only signs after checking a PIN, a fingerprint or a face.
   */
  app.post('/api/auth/passkey', authLimiter, async (req, res) => {
    const parsed = credentialSchema.safeParse(req.body);
    const party = relyingParty(req, config);
    const passkey = parsed.success ? security.findPasskey(parsed.data.response.id) : undefined;
    const verification =
      parsed.success && party && passkey
        ? await verifyAuthenticationResponse({
            response: parsed.data.response as unknown as AuthenticationResponseJSON,
            expectedChallenge: (challenge) => security.useChallenge(challenge, null),
            expectedOrigin: party.origins,
            expectedRPID: party.id,
            credential: { id: passkey.credentialId, publicKey: passkey.publicKey, counter: passkey.counter },
          }).catch(() => undefined)
        : undefined;
    // Read again, because the account or the passkey may have been removed meanwhile.
    const user = passkey && security.findPasskey(passkey.credentialId) && store.getUserById(passkey.userId);
    if (!passkey || !user || !verification?.verified) {
      store.audit(null, 'auth.failed');
      res.status(401).json({ error: 'That passkey could not be used to sign in' });
      return;
    }
    if (!security.updateCounter(passkey.id, passkey.counter, verification.authenticationInfo.newCounter)) {
      store.audit(null, 'auth.failed');
      res.status(401).json({ error: 'That passkey could not be used to sign in' });
      return;
    }
    store.audit(user.id, 'auth.login', `passkey=${passkey.id}`);
    res.json(startSession(res, user));
  });
}

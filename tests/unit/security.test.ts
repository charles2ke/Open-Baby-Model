import type { Express } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../server/src/app.js';
import { openDatabase, type Db } from '../../server/src/lib/db.js';
import { LOCK_MS, MAX_FAILURES, MAX_PASSKEYS, Security } from '../../server/src/lib/security.js';
import { toBase32, totpCode, totpUri, verifyTotp } from '../../server/src/lib/totp.js';
import { createPasskey } from '../authenticator.js';
import { authed, login, PASSWORD, register, sessionFrom, testConfig, type Session } from './api-helpers.js';

const EMAIL = 'ada@example.com';
const STEP_MS = 30_000;

describe('one-time passwords', () => {
  // RFC 6238, appendix B, shortened to the 6 digits authenticator apps show.
  const secret = toBase32(Buffer.from('12345678901234567890'));

  it.each([
    [59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130'],
  ])('matches the RFC 6238 test vector at %i seconds', (seconds, code) => {
    expect(totpCode(secret, seconds * 1000)).toBe(code);
  });

  it('allows a clock one step off and never the same step twice', () => {
    const now = 1_700_000_000_000;
    const step = Math.floor(now / STEP_MS);
    expect(verifyTotp(secret, totpCode(secret, now), 0, now)).toBe(step);
    expect(verifyTotp(secret, totpCode(secret, now - STEP_MS), 0, now)).toBe(step - 1);
    expect(verifyTotp(secret, totpCode(secret, now + STEP_MS), 0, now)).toBe(step + 1);
    expect(verifyTotp(secret, totpCode(secret, now - 2 * STEP_MS), 0, now)).toBeUndefined();
    expect(verifyTotp(secret, totpCode(secret, now), step, now)).toBeUndefined();
  });

  it('encodes any number of bytes and names the account', () => {
    expect(toBase32(new Uint8Array())).toBe('');
    expect(toBase32(Buffer.from('f'))).toBe('MY');
    expect(totpUri('ABC', 'a+b@example.com')).toBe(
      'otpauth://totp/baby-model:a%2Bb%40example.com?secret=ABC&issuer=baby-model',
    );
  });
});

describe('second step of signing in', () => {
  let app: Express;
  let db: Db;
  let ada: Session;

  beforeEach(async () => {
    vi.stubEnv('AUTH_RATE_LIMIT', '1000');
    // Only the clock is replaced, so that requests still run.
    vi.useFakeTimers({ toFake: ['Date'] });
    db = openDatabase(':memory:');
    app = createApp({ config: testConfig({ sessionTtlMs: 60 * 60 * 1000 }), db });
    ada = await register(app, EMAIL);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  const signIn = (code?: string) => request(app).post('/api/auth/login').send({ email: EMAIL, password: PASSWORD, code });

  function call(method: 'get' | 'post' | 'delete', url: string, body: object = { password: PASSWORD }, session = ada) {
    const sent = authed(app, method, url, session).set('Host', 'localhost');
    return method === 'get' ? sent : sent.send(body);
  }

  async function enableTotp(session = ada): Promise<{ secret: string; recoveryCodes: string[] }> {
    const { secret } = (await call('post', '/api/account/totp/setup', undefined, session).expect(200)).body;
    const enabled = await call('post', '/api/account/totp/enable', { code: totpCode(secret) }, session).expect(200);
    vi.setSystemTime(Date.now() + 2 * STEP_MS);
    return { secret, recoveryCodes: enabled.body.recoveryCodes };
  }

  async function addPasskey(name = 'Laptop', passkey = createPasskey()) {
    const { challenge } = (await call('post', '/api/account/passkeys/options').expect(200)).body;
    const response = await call('post', '/api/account/passkeys', { name, response: passkey.register(challenge) }).expect(201);
    return { passkey, body: response.body };
  }

  async function passkeySignIn(passkey: ReturnType<typeof createPasskey>) {
    const { challenge } = (await request(app).post('/api/auth/passkey/options').set('Host', 'localhost').expect(200)).body;
    return request(app).post('/api/auth/passkey').set('Host', 'localhost').send({ response: passkey.sign(challenge) });
  }

  it('is off until an authenticator app is confirmed', async () => {
    expect((await call('get', '/api/account/security')).body).toEqual({ totp: false, passkeys: [], recoveryCodesLeft: 0 });
    await call('post', '/api/account/totp/enable', { code: '123456' }).expect(400);
    await call('post', '/api/account/totp/setup', { password: 'wrong' }).expect(403);
    await call('post', '/api/account/totp/setup', {}).expect(403);
    const setup = await call('post', '/api/account/totp/setup').expect(200);
    expect(setup.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(setup.body.qr).toMatch(/^data:image\/svg\+xml;base64,/);
    // The secret is encrypted at rest, and an unfinished setup asks for nothing.
    expect(JSON.stringify(db.prepare('SELECT * FROM totp').all())).not.toContain(setup.body.secret);
    await signIn().expect(200);
    await call('post', '/api/account/totp/enable', {}).expect(400);
    await call('post', '/api/account/totp/enable', { code: 'letters' }).expect(400);
    await call('post', '/api/account/totp/enable', { code: totpCode(setup.body.secret, 0) }).expect(400);
    await call('delete', '/api/account/totp').expect(404);
    await call('post', '/api/account/recovery-codes').expect(409);
  });

  it('asks for a code once an authenticator app is on, and signs out other sessions', async () => {
    const other = await login(app, EMAIL);
    const { secret } = (await call('post', '/api/account/totp/setup')).body;
    const code = totpCode(secret);
    const enabled = await call('post', '/api/account/totp/enable', { code: `${code.slice(0, 3)} ${code.slice(3)}` }).expect(200);
    expect(enabled.body.signedOutSessions).toBe(1);
    expect(enabled.body.recoveryCodes).toHaveLength(10);
    await authed(app, 'get', '/api/auth/me', other).expect(401);
    await call('get', '/api/auth/me').expect(200);
    expect((await call('get', '/api/account/security')).body).toEqual({ totp: true, passkeys: [], recoveryCodesLeft: 10 });

    const refused = await signIn().expect(401);
    expect(refused.body).toEqual({
      error: 'This account needs a second step to sign in',
      secondFactor: { totp: true, passkey: false },
    });
    expect(refused.headers['set-cookie']).toBeUndefined();
    // Without the right password nothing says that there is a second step.
    const wrong = await request(app).post('/api/auth/login').send({ email: EMAIL, password: 'not-the-password' }).expect(401);
    expect(wrong.body).toEqual({ error: 'Invalid credentials' });

    await signIn(code).expect(401);
    vi.setSystemTime(Date.now() + 2 * STEP_MS);
    const fresh = totpCode(secret);
    await signIn(fresh).expect(200);
    expect((await signIn(fresh).expect(401)).body.error).toContain('used already');

    await call('post', '/api/account/totp/setup').expect(409);
    await call('post', '/api/account/totp/enable', { code: fresh }).expect(400);
  });

  it('accepts each recovery code once, and new ones replace them', async () => {
    const { recoveryCodes } = await enableTotp();
    const stored = JSON.stringify(db.prepare('SELECT * FROM recovery_codes').all());
    expect(stored).not.toContain(recoveryCodes[0]);
    await signIn(recoveryCodes[0].toLowerCase().replaceAll('-', ' ')).expect(200);
    await signIn(recoveryCodes[0]).expect(401);
    expect((await call('get', '/api/account/security')).body.recoveryCodesLeft).toBe(9);

    await call('post', '/api/account/recovery-codes', { password: 'wrong' }).expect(403);
    const renewed = (await call('post', '/api/account/recovery-codes').expect(200)).body.recoveryCodes;
    await signIn(recoveryCodes[1]).expect(401);
    await signIn(renewed[1]).expect(200);
  });

  it('locks the second step after too many wrong codes', async () => {
    const { secret } = await enableTotp();
    for (let attempt = 0; attempt < MAX_FAILURES; attempt += 1) {
      await signIn('000').expect(401);
    }
    await signIn(totpCode(secret)).expect(429);
    vi.setSystemTime(Date.now() + LOCK_MS + 1000);
    await signIn('000').expect(401);
    await signIn(totpCode(secret)).expect(200);
    expect(db.prepare('SELECT * FROM second_factor_failures').all()).toEqual([]);
  });

  it('goes back to the password alone when the last second step is removed', async () => {
    await enableTotp();
    await call('delete', '/api/account/totp', { password: 'wrong' }).expect(403);
    await call('delete', '/api/account/totp').expect(200);
    await signIn().expect(200);
    expect((await call('get', '/api/account/security')).body.recoveryCodesLeft).toBe(0);
  });

  it('adds a passkey and signs in with it alone', async () => {
    const other = await login(app, EMAIL);
    const { passkey, body } = await addPasskey();
    expect(body).toEqual({
      passkey: { id: 1, name: 'Laptop', createdAt: expect.any(String) },
      signedOutSessions: 1,
      recoveryCodes: expect.any(Array),
    });
    await authed(app, 'get', '/api/auth/me', other).expect(401);
    // The password alone is no longer enough, or the passkey would protect nothing.
    expect((await signIn().expect(401)).body.secondFactor).toEqual({ totp: false, passkey: true });
    await signIn('123456').expect(401);
    await signIn(body.recoveryCodes[0]).expect(200);

    const signedIn = await passkeySignIn(passkey);
    expect(signedIn.status).toBe(200);
    expect(signedIn.body.email).toBe(EMAIL);
    await authed(app, 'get', '/api/auth/me', sessionFrom(signedIn)).expect(200);

    // Recovery codes stay while an authenticator app still needs them.
    await enableTotp();
    await call('delete', '/api/account/passkeys/1').expect(200);
    expect((await call('get', '/api/account/security')).body.recoveryCodesLeft).toBe(9);
    expect((await passkeySignIn(passkey)).status).toBe(401);
  });

  it('refuses passkeys that are replayed, unverified, from elsewhere or already used', async () => {
    const { passkey } = await addPasskey();
    const { challenge } = (await request(app).post('/api/auth/passkey/options').set('Host', 'localhost')).body;
    const response = passkey.sign(challenge);
    const send = (body: object, host = 'localhost') => request(app).post('/api/auth/passkey').set('Host', host).send(body);
    await send({ response }).expect(200);
    await send({ response }).expect(401);
    await send({}).expect(401);
    await send({ response: createPasskey().sign(challenge) }).expect(401);

    const late = (await request(app).post('/api/auth/passkey/options').set('Host', 'localhost')).body.challenge;
    vi.setSystemTime(Date.now() + 6 * 60 * 1000);
    await send({ response: passkey.sign(late) }).expect(401);
    const elsewhere = (await request(app).post('/api/auth/passkey/options').set('Host', 'localhost')).body.challenge;
    await send({ response: passkey.sign(elsewhere) }, 'evil.example').expect(401);

    const attempt = async (key: ReturnType<typeof createPasskey>, body: object = {}) => {
      const options = (await call('post', '/api/account/passkeys/options').expect(200)).body;
      return call('post', '/api/account/passkeys', { name: 'Key', response: key.register(options.challenge), ...body });
    };
    expect((await attempt(passkey)).status).toBe(400);
    expect((await attempt(createPasskey('http://evil.example'))).status).toBe(400);
    expect((await attempt(createPasskey('http://localhost', false))).status).toBe(400);
    expect((await attempt(createPasskey(), { name: '' })).status).toBe(400);
    expect((await call('get', '/api/account/security')).body.passkeys).toHaveLength(1);
  });

  it('rejects stale counter snapshots and never moves a counter backwards', async () => {
    await addPasskey();
    const security = new Security(db, app.locals.store);

    expect(security.updateCounter(1, 0, 2)).toBe(true);
    expect(security.updateCounter(1, 0, 1)).toBe(false);
    expect(security.updateCounter(1, 0, 3)).toBe(false);
    expect(security.updateCounter(1, 2, 2)).toBe(false);
    expect(security.updateCounter(1, 2, 0)).toBe(false);
    expect(db.prepare('SELECT counter FROM passkeys').get()).toEqual({ counter: 2 });
    expect(security.updateCounter(1, 2, 3)).toBe(true);
    expect(security.updateCounter(999, 0, 1)).toBe(false);
  });

  it('does not issue a session if the counter advances during passkey verification', async () => {
    const { passkey } = await addPasskey();
    const { challenge } = (await request(app).post('/api/auth/passkey/options').set('Host', 'localhost').expect(200)).body;
    const security = new Security(db, app.locals.store);
    const advance = Security.prototype.updateCounter;
    const update = vi.spyOn(Security.prototype, 'updateCounter').mockImplementation((id, previous, counter) => {
      expect([previous, counter]).toEqual([0, 1]);
      expect(advance.call(security, id, previous, 2)).toBe(true);
      return advance.call(security, id, previous, counter);
    });
    const sessionsBefore = db.prepare('SELECT COUNT(*) AS count FROM sessions').get();
    try {
      const response = await request(app).post('/api/auth/passkey').set('Host', 'localhost')
        .send({ response: passkey.sign(challenge) }).expect(401);
      expect(update).toHaveBeenCalledOnce();
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(db.prepare('SELECT COUNT(*) AS count FROM sessions').get()).toEqual(sessionsBefore);
      expect(db.prepare('SELECT counter FROM passkeys').get()).toEqual({ counter: 2 });
    } finally {
      update.mockRestore();
    }
  });

  it('allows passkeys whose authenticator counter remains zero', async () => {
    const { passkey } = await addPasskey();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const { challenge } = (await request(app).post('/api/auth/passkey/options').set('Host', 'localhost').expect(200)).body;
      await request(app).post('/api/auth/passkey').set('Host', 'localhost')
        .send({ response: passkey.sign(challenge, 0) }).expect(200);
    }
    expect(db.prepare('SELECT counter FROM passkeys').get()).toEqual({ counter: 0 });
  });

  it('keeps a challenge to the account and the purpose it was made for', async () => {
    const eve = await register(app, 'eve@example.com');
    const { challenge } = (await call('post', '/api/account/passkeys/options')).body;
    const body = { name: 'Key', response: createPasskey().register(challenge) };
    await call('post', '/api/account/passkeys', body, eve).expect(400);
    await call('post', '/api/account/passkeys', body).expect(201);
    await call('delete', '/api/account/passkeys/1', undefined, eve).expect(404);
    await call('delete', '/api/account/passkeys/x').expect(404);
    await call('delete', '/api/account/passkeys/1', { password: 'wrong' }).expect(403);
  });

  it('rechecks the session after awaiting passkey work', async () => {
    const getSession = app.locals.store.getSession.bind(app.locals.store);
    const { challenge } = (await call('post', '/api/account/passkeys/options').expect(200)).body;
    const response = createPasskey().register(challenge);
    const registrationSession = vi.spyOn(app.locals.store, 'getSession')
      .mockImplementationOnce((token) => getSession(token))
      .mockImplementation(() => undefined);
    try {
      await call('post', '/api/account/passkeys', { name: 'Key', response }).expect(401);
      expect(db.prepare('SELECT * FROM passkeys').all()).toHaveLength(0);
    } finally {
      registrationSession.mockRestore();
    }
  });

  it('limits how many passkeys an account has', async () => {
    const insert = db.prepare(
      "INSERT INTO passkeys (user_id, credential_id, public_key, counter, name, created_at) VALUES (1, ?, '', 0, 'x', '')",
    );
    for (let index = 0; index < MAX_PASSKEYS; index += 1) {
      insert.run(`id-${index}`);
    }
    await call('post', '/api/account/passkeys/options').expect(409);
    await call('post', '/api/account/passkeys/options', {}).expect(403);
  });

  it('enforces the passkey limit again when registration finishes', async () => {
    const insert = db.prepare(
      "INSERT INTO passkeys (user_id, credential_id, public_key, counter, name, created_at) VALUES (1, ?, '', 0, 'x', '')",
    );
    for (let index = 0; index < MAX_PASSKEYS - 1; index += 1) {
      insert.run(`id-${index}`);
    }
    const { challenge } = (await call('post', '/api/account/passkeys/options').expect(200)).body;
    insert.run(`id-${MAX_PASSKEYS - 1}`);
    const response = createPasskey().register(challenge);
    await call('post', '/api/account/passkeys', { name: 'Last key', response }).expect(409, {
      error: `You can have up to ${MAX_PASSKEYS} passkeys`,
    });
    expect(db.prepare('SELECT * FROM passkeys').all()).toHaveLength(MAX_PASSKEYS);
  });

  it('offers passkeys only at a host name', async () => {
    const features = (host: string) => request(app).get('/api/features').set('Host', host);
    expect((await features('localhost')).body).toEqual({ files: true, secondFactor: true, passkeys: true, backup: true });
    expect((await features('127.0.0.1:3000')).body.passkeys).toBe(false);
    expect((await features('[::1]:3000')).body.passkeys).toBe(false);
    await request(app).post('/api/auth/passkey/options').expect(409);
    await request(app).post('/api/auth/passkey').send({ response: { id: 'x' } }).expect(401);
    await authed(app, 'post', '/api/account/passkeys/options', ada).send({ password: PASSWORD }).expect(409);
  });

  it('binds passkeys to PUBLIC_ORIGIN when it is set', async () => {
    const vault = createApp({ config: testConfig({ publicOrigin: 'https://vault.example' }), db: openDatabase(':memory:') });
    const session = await register(vault, EMAIL);
    const options = await authed(vault, 'post', '/api/account/passkeys/options', session).send({ password: PASSWORD }).expect(200);
    expect(options.body.rp.id).toBe('vault.example');
    expect(options.body.user.name).toBe(EMAIL);
    const response = createPasskey('https://vault.example').register(options.body.challenge);
    await authed(vault, 'post', '/api/account/passkeys', session).send({ name: 'Key', response }).expect(201);
  });

  it('still requires a session and a CSRF token', async () => {
    await request(app).get('/api/account/security').expect(401);
    await request(app).post('/api/account/totp/setup').set('Cookie', ada.cookie).send({ password: PASSWORD }).expect(403);
  });
});

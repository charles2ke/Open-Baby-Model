import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDemoBackend, memoryStorage, STORAGE_KEY } from '../../demo/backend.js';

const EMAIL = 'visitor@example.com';
const PASSWORD = 'a-very-long-password';

async function start(storage: object): Promise<typeof fetch> {
  vi.resetModules();
  vi.stubGlobal('sessionStorage', storage);
  vi.stubGlobal('window', { fetch: vi.fn() });
  vi.stubGlobal('document', { addEventListener: vi.fn() });
  await import('../../demo/main.js');
  return window.fetch;
}

function post(body: object, csrfToken = ''): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('demo storage selection', () => {
  it('keeps an existing vault readable when storage is full', async () => {
    const saved = memoryStorage();
    const backend = createDemoBackend({ storage: saved, iterations: 1000 });
    const registered = await backend.handle('/api/auth/register', post({ email: EMAIL, password: PASSWORD }));
    const { csrfToken } = await registered.json();
    await backend.handle('/api/documents', post({ title: 'Kept', category: 'other', content: 'Keep this document.' }, csrfToken));
    const before = saved.getItem(STORAGE_KEY);
    const storage = {
      getItem: vi.fn((key: string) => saved.getItem(key)),
      setItem: vi.fn((key: string, value: string) => {
        if (key !== STORAGE_KEY || value.length > before!.length) throw new DOMException('Full', 'QuotaExceededError');
        saved.setItem(key, value);
      }),
      removeItem: vi.fn(),
    };
    const fetch = await start(storage);
    expect(storage.setItem).not.toHaveBeenCalled();
    const login = await fetch('/api/auth/login', post({ email: EMAIL, password: PASSWORD }));
    expect(login.status).toBe(200);
    const token = (await login.json()).csrfToken;
    const exported = await fetch('/api/account/export');
    expect((await exported.json()).documents).toEqual(expect.arrayContaining([expect.objectContaining({ title: 'Kept' })]));
    const added = await fetch('/api/documents', post({ title: 'New', category: 'other', content: 'Another document.' }, token));
    expect(added.status).toBe(507);
    expect(saved.getItem(STORAGE_KEY)).toBe(before);
    expect((await fetch('/api/documents/1', { method: 'DELETE', headers: { 'X-CSRF-Token': token } })).status).toBe(200);
    expect((await (await fetch('/api/account/export')).json()).documents).toEqual([]);
  });

  it('uses session storage after a successful probe when no vault exists', async () => {
    const saved = memoryStorage();
    const storage = {
      getItem: vi.fn((key: string) => saved.getItem(key)),
      setItem: vi.fn((key: string, value: string) => saved.setItem(key, value)),
      removeItem: vi.fn(),
    };
    const fetch = await start(storage);
    expect(storage.setItem).toHaveBeenCalledWith('baby-model-demo-probe', '');
    expect(storage.removeItem).toHaveBeenCalledWith('baby-model-demo-probe');
    expect((await fetch('/api/auth/register', post({ email: EMAIL, password: PASSWORD }))).status).toBe(201);
    expect(saved.getItem(STORAGE_KEY)).not.toBeNull();
  });

  it.each(['unreadable', 'unwritable'])('falls back to memory when storage is %s and no vault can be read', async (failure) => {
    const storage = {
      getItem: vi.fn(() => {
        if (failure === 'unreadable') throw new DOMException('Blocked', 'SecurityError');
        return null;
      }),
      setItem: vi.fn(() => { throw new DOMException('Full', 'QuotaExceededError'); }),
      removeItem: vi.fn(),
    };
    const fetch = await start(storage);
    expect((await fetch('/api/auth/register', post({ email: EMAIL, password: PASSWORD }))).status).toBe(201);
    expect((await fetch('/api/auth/me')).status).toBe(200);
  });
});

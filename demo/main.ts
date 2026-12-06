/**
 * Turns the portal into the demo website. Loaded before `web/app.js`, it
 * answers every `/api` request the portal makes from the demo backend in this
 * tab, so the portal runs unchanged and nothing it is given leaves the browser.
 */
import { createDemoBackend, memoryStorage, SAMPLE_EMAIL, SAMPLE_PASSWORD, STORAGE_KEY, type DemoStorage } from './backend.js';

/** The tab's session storage, or memory when the browser does not allow it. */
function tabStorage(): DemoStorage {
  try {
    if (sessionStorage.getItem(STORAGE_KEY) !== null) {
      return sessionStorage;
    }
    sessionStorage.setItem('baby-model-demo-probe', '');
    sessionStorage.removeItem('baby-model-demo-probe');
    return sessionStorage;
  } catch {
    return memoryStorage();
  }
}

const backend = createDemoBackend({ storage: tabStorage() });
const network = window.fetch.bind(window);

window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
  typeof input === 'string' && input.startsWith('/api/') ? backend.handle(input, init) : network(input, init);

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

document.addEventListener('DOMContentLoaded', () => {
  const button = element<HTMLButtonElement>('demo-sample-button');
  button.addEventListener('click', async () => {
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Opening…';
    try {
      await backend.ensureSample();
      element<HTMLInputElement>('email').value = SAMPLE_EMAIL;
      element<HTMLInputElement>('password').value = SAMPLE_PASSWORD;
      element<HTMLFormElement>('auth-form').requestSubmit();
    } catch (error) {
      const status = element('status');
      status.textContent = (error as Error).message;
      status.classList.add('error');
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  });
});

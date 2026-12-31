import { expect, test, type Page } from '@playwright/test';

import { totpCode } from '../../server/src/lib/totp.js';
import { sampleDocx, sampleImage, samplePdf } from '../sample-files.js';

const SHOTS = 'docs/screenshots';
const PASSWORD = 'correct-horse-battery-staple';
const PASSPHRASE = 'a long backup passphrase';
const E2E_PORT = Number(process.env.E2E_PORT ?? 4173);
/** Browsers allow passkeys on localhost but not on an IP address. */
const LOCALHOST = `http://localhost:${E2E_PORT}/`;
const ERGO_PORTAL = `http://127.0.0.1:${E2E_PORT + 2}/`;
const DEMO = `http://127.0.0.1:${E2E_PORT + 3}/Open-Baby-Model/`;

type BackupTestWindow = Window & {
  holdBackupBlob?: boolean;
  backupBlobStarted?: boolean;
  releaseBackupBlob?: () => Promise<void>;
  backupBlobResumed?: boolean;
  backupFetchFinished?: Record<string, boolean>;
};

type AuthTestWindow = Window & {
  holdPasskeyPrompt?: boolean;
  passkeyPromptPending?: boolean;
  cancelPasskeyPrompt?: () => void;
};

type SideEffectTestWindow = Window & {
  sideEffectFetchFinished?: Record<string, boolean>;
};

function uniqueEmail(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
}

async function signUp(page: Page, email: string, url = '/'): Promise<void> {
  await page.goto(url);
  await signUpHere(page, email);
}

async function signUpHere(page: Page, email: string): Promise<void> {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password (minimum 12 characters)').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();
}

async function signInHere(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password (minimum 12 characters)').fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();
}

async function openTab(page: Page, name: string): Promise<void> {
  await page.locator('#tabbar').getByRole('link', { name }).click();
}

/** Stores a document, pasted as text or uploaded as a file. */
async function add(page: Page, title: string, category: string, content: string | { name: string; data: Buffer }): Promise<void> {
  await openTab(page, 'Add');
  await page.locator('#title').fill(title);
  await page.locator('#category').selectOption(category);
  if (typeof content === 'string') {
    await page.locator('#content').fill(content);
  } else {
    await page.locator('#file').setInputFiles({ name: content.name, mimeType: 'application/octet-stream', buffer: content.data });
  }
  await page.locator('#save-button').click();
  await expect(page.locator('#document-list').getByRole('link', { name: title, exact: true })).toBeVisible({ timeout: 45_000 });
}

async function ask(page: Page, question: string): Promise<void> {
  await openTab(page, 'Ask');
  await page.locator('#question').fill(question);
  await page.locator('#ask-button').click();
  // The button says so while the question is being answered.
  await expect(page.locator('#ask-button')).toHaveText('Ask');
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true, animations: 'disabled' });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function holdResponse(page: Page, path: string, method?: string) {
  const pattern = `**${path}`;
  const fetched = deferred();
  const release = deferred();
  let captured = false;
  await page.route(pattern, async (route) => {
    if (method && (route.request().method() !== method || captured)) {
      await route.continue();
      return;
    }
    captured = true;
    const response = await route.fetch();
    fetched.resolve();
    await release.promise;
    await route.fulfill({ response });
  });
  return {
    ready: fetched.promise,
    release: release.resolve,
    remove: () => page.unroute(pattern),
  };
}

async function enableAuthenticator(page: Page): Promise<string> {
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Set up authenticator app' }).click();
  await expect(page.locator('#totp-secret')).not.toBeEmpty();
  const secret = ((await page.locator('#totp-secret').textContent()) ?? '').replace(/\s/g, '');
  await page.getByLabel('Code from the app').fill(totpCode(secret));
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.locator('#recovery-codes li')).toHaveCount(10);
  return secret;
}

test('a PDF, a Word document and a scan are read here, and answers cite their page', async ({ page }) => {
  await signUp(page, uniqueEmail('files'));
  await add(page, 'Home insurance', 'finance', {
    name: 'policy.pdf',
    data: samplePdf([
      ['Home insurance policy for Ada.', 'The premium is reviewed yearly.'],
      ['The premium is reviewed yearly.', 'The excess for water damage is 350 EUR.'],
    ]),
  });
  await add(page, 'Contract', 'professional', {
    name: 'contract.docx',
    data: sampleDocx(['The notice period is three months.'], [['Benefit', 'Days'], ['Annual leave', '27']]),
  });
  await add(page, 'Vaccination card', 'health', {
    name: 'scan.png',
    data: sampleImage(['Vaccination certificate', 'The tetanus booster was given on 4 May 2023.']),
  });
  await expect(page.locator('#document-list')).toContainText('read from a scan');

  await ask(page, 'What is the excess for water damage?');
  await expect(page.locator('#answer')).toContainText('350 EUR');
  await expect(page.locator('#answer .citations')).toContainText('page 2');
  await shot(page, '22-answer-from-pdf-page');
  await page.locator('#answer .citations a').first().click();
  await expect(page.locator('#reader-content .page-break').first()).toHaveText('Page 2');
  await expect(page.locator('#reader-content .page-break')).toHaveCount(1);
  // What the second page quotes is marked there, not where page 1 says the same.
  const marks = page.locator('#reader-content mark');
  await expect(marks.filter({ hasText: '350 EUR' })).toBeVisible();
  expect(
    await marks.first().evaluate((mark) => {
      const line = document.querySelector('#reader-content .page-break') as Element;
      return Boolean(line.compareDocumentPosition(mark) & Node.DOCUMENT_POSITION_FOLLOWING);
    }),
  ).toBe(true);

  await ask(page, 'When was the tetanus booster given?');
  await expect(page.locator('#answer')).toContainText('4 May 2023');
  await ask(page, 'How long is the notice period?');
  await expect(page.locator('#answer')).toContainText('three months');

  await openTab(page, 'Add');
  await page.locator('#title').fill('Archive');
  await page.locator('#file').setInputFiles({ name: 'x.bin', mimeType: 'application/octet-stream', buffer: Buffer.from([0, 159, 146, 150]) });
  await page.locator('#save-button').click();
  await expect(page.locator('#status')).toHaveClass(/error/);
});

test('a deleted selected document does not widen the question scope', async ({ page }) => {
  await signUp(page, uniqueEmail('deleted-scope'));
  await add(page, 'Selected', 'finance', 'The policy ends in 2030.');
  await add(page, 'Other', 'finance', 'The policy ends in 2040.');
  await openTab(page, 'Ask');
  await page.locator('#ask-scope-summary').click();
  await page.locator('#ask-scope').getByLabel('Selected', { exact: true }).check();
  await openTab(page, 'Documents');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete Selected' }).click();
  await expect(page.getByRole('button', { name: 'Delete Selected' })).toHaveCount(0);
  await openTab(page, 'Ask');
  await expect(page.locator('#ask-scope-summary')).toContainText('Deleted document');
  const response = page.waitForResponse((response) =>
    response.url().endsWith('/api/ask') && response.request().method() === 'POST');
  await page.locator('#question').fill('When does the policy end?');
  await page.locator('#ask-button').click();
  expect((await response).status()).toBe(404);
  await expect(page.locator('#answer')).not.toContainText('2040');
  await page.locator('#ask-scope-clear').click();
  await expect(page.locator('#ask-scope-summary')).toHaveText('Choose what to answer from');
});

test('questions keep to the documents chosen, follow each other up, and are kept as notes', async ({ page }) => {
  await signUp(page, uniqueEmail('scope'));
  await add(page, 'Mortgage', 'finance', 'The mortgage rate is 3.1 percent.\nThe mortgage ends in March 2041.');
  await add(page, 'Car loan', 'finance', 'The car loan rate is 6.4 percent.');

  await ask(page, 'What is the rate of the mortgage?');
  await expect(page.locator('#answer')).toContainText('3.1 percent');
  await ask(page, 'And when does it end?');
  await expect(page.locator('#answer')).toContainText('March 2041');
  await expect(page.locator('#answer')).toContainText('Read as a follow-up to: What is the rate of the mortgage?');
  await expect(page.locator('#earlier-list summary')).toHaveText(['What is the rate of the mortgage?']);

  await page.locator('#ask-scope-summary').click();
  await page.locator('#ask-scope').getByLabel('Car loan').check();
  await expect(page.locator('#ask-scope-summary')).toHaveText('Answering only from Car loan');
  await shot(page, '23-follow-up-and-scope');
  await ask(page, 'What is the rate of the mortgage?');
  await expect(page.locator('#answer')).not.toContainText('3.1 percent');
  await expect(page.locator('#answer .citations').filter({ hasText: 'Mortgage' })).toHaveCount(0);
  await ask(page, 'When does the mortgage end?');
  await expect(page.locator('#answer')).toContainText('No grounded answer');
  await expect(page.locator('#save-note-button')).toBeHidden();
  await page.locator('#ask-scope-clear').click();

  await page.locator('#new-conversation-button').click();
  await expect(page.locator('#answer')).toBeHidden();
  await expect(page.locator('#earlier')).toBeHidden();
  await ask(page, 'When does the mortgage end?');
  await page.locator('#save-note-button').click();
  await expect(page.locator('#status')).toHaveText('Saved to your notes.');

  await page.getByRole('link', { name: 'Saved notes and briefings' }).click();
  await expect(page.locator('#note-list')).toContainText('March 2041');
  await page.locator('#note-title').fill('Borrowing');
  await page.locator('#note-questions').fill('What is the rate of the mortgage?\nWho won the 1998 world cup?');
  await page.locator('#create-note-button').click();
  await expect(page.locator('#note-list > li')).toHaveCount(2);
  const briefing = page.locator('#note-list > li').first();
  await expect(briefing).toContainText('3.1 percent');
  await expect(briefing.locator('.citations')).toContainText('Mortgage');
  await shot(page, '24-notes');

  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete note Borrowing' }).click();
  await expect(page.locator('#note-list > li')).toHaveCount(1);
  await openTab(page, 'Documents');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete Mortgage' }).click();
  await expect(page.locator('#status')).toContainText('1 note that quoted it was deleted.');
});

test('finds words inside documents, lists dates to act on and points out repeats', async ({ page }) => {
  await signUp(page, uniqueEmail('search'));
  const now = new Date();
  const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const monthOnly = (offset: number) => {
    const date = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    return `${monthNames[date.getMonth()] } ${date.getFullYear()}`;
  };
  const statement =
    'The boiler was serviced in spring. The engineer found no leaks.\n' +
    'The boiler warranty expires on 31 March 2099.\n' +
    `The past certificate expires in ${monthOnly(-1)}.\n` +
    `The current certificate expires in ${monthOnly(0)}.\n` +
    `The future certificate expires in ${monthOnly(1)}.`;
  await add(page, 'Boiler', 'other', statement);
  await add(page, 'Passport', 'other', 'The passport expired on 2 May 2020. <b>Not markup</b> boiler.');
  await add(page, 'Boiler, June', 'other', `${statement}\nA new valve was fitted.`);
  await expect(page.locator('#status')).toContainText('It repeats most of “Boiler”');

  await page.getByRole('link', { name: 'Search inside documents' }).click();
  await page.locator('#search-query').fill('service boilers');
  await page.locator('#search-button').click();
  await expect(page.locator('#search-summary')).toHaveText('Found 2 passages.');
  await expect(page.locator('#search-results mark').first()).toHaveText('boiler');
  await expect(page.locator('#search-results p').first()).toContainText('in spring. [...] The boiler warranty');
  await shot(page, '25-search-inside-documents');
  await page.locator('#search-results a').first().click();
  await expect(page.locator('#reader-note')).toHaveText('The passage your search found is highlighted.');
  await expect(page.locator('#reader-content mark').first()).toContainText('serviced in spring');

  await openTab(page, 'Documents');
  await page.getByRole('link', { name: 'Dates to act on' }).click();
  await expect(page.locator('#date-list > li')).toHaveCount(9);
  const exactFuture = page.locator('#date-list > li').filter({ hasText: 'The boiler warranty expires on 31 March 2099.' }).first();
  await expect(exactFuture).toContainText(/in [\d.,\s]+ days/);
  const exactPast = page.locator('#date-list > li').filter({ hasText: 'The passport expired on 2 May 2020.' });
  await expect(exactPast).toContainText('days ago');

  const pastMonth = page.locator('#date-list > li').filter({ hasText: 'The past certificate expires in' }).first();
  await expect(pastMonth.locator('.badge')).toContainText(/in the past/);
  await expect(pastMonth.locator('.badge')).toHaveClass(/pending/);
  const currentMonth = page.locator('#date-list > li').filter({ hasText: 'The current certificate expires in' }).first();
  await expect(currentMonth.locator('.badge')).toContainText(/this month/);
  await expect(currentMonth.locator('.badge')).not.toHaveClass(/pending/);
  const futureMonth = page.locator('#date-list > li').filter({ hasText: 'The future certificate expires in' }).first();
  await expect(futureMonth.locator('.badge')).toContainText(/upcoming/);
  await expect(futureMonth.locator('.badge')).not.toHaveClass(/pending/);
  await expect(page.locator('#date-list b')).toHaveCount(0);
  // No new page is wider than a phone.
  await page.setViewportSize({ width: 360, height: 740 });
  for (const route of ['ask', 'add', 'documents', 'notes', 'search', 'dates', 'account']) {
    await page.goto(`/#/${route}`);
    await expect(page.locator(`#${route}-page`)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
    await page.screenshot({ path: `test-results/phone-${route}.png`, fullPage: true, animations: 'disabled' });
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto('/#/dates');
  await shot(page, '26-dates-to-act-on');

  // Nothing of it is left on the page for whoever signs in next.
  await openTab(page, 'Account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Sign in or create your private vault' })).toBeVisible();
  for (const id of ['#search-results', '#date-list', '#note-list', '#earlier-list', '#answer']) {
    await expect(page.locator(id)).toBeEmpty();
  }
});

test('an authenticator app, a passkey and recovery codes sign in, and a password alone does not', async ({ page }) => {
  test.setTimeout(120_000);
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('WebAuthn.enable');
  await devtools.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });
  const email = uniqueEmail('second-step');
  await signUp(page, email, LOCALHOST);
  await openTab(page, 'Account');
  await page.getByLabel('Confirm with your password').fill('not the password');
  await page.getByRole('button', { name: 'Set up authenticator app' }).click();
  await expect(page.locator('#status')).toHaveText('Your current password is incorrect');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Set up authenticator app' }).click();
  await expect(page.locator('#totp-qr')).toBeVisible();
  expect(await page.locator('#totp-qr').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
  const secret = ((await page.locator('#totp-secret').textContent()) ?? '').replace(/\s/g, '');
  await page.getByLabel('Code from the app').fill(totpCode(secret));
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.locator('#recovery-codes li')).toHaveCount(10);
  const recoveryCode = (await page.locator('#recovery-codes li').first().textContent()) ?? '';
  await expect(page.locator('#security-summary')).toContainText('10 recovery codes left');

  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.locator('#passkey-list')).toContainText('My passkey');
  // Leaving the page takes the codes off it.
  await openTab(page, 'Ask');
  await openTab(page, 'Account');
  await expect(page.locator('#recovery-codes')).toBeEmpty();
  await expect(page.locator('#security-summary')).toContainText('An authenticator app is set up.');
  await shot(page, '27-two-step-sign-in');

  const signOut = async (): Promise<void> => {
    await openTab(page, 'Account');
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  };
  const signIn = page.getByRole('button', { name: 'Sign in', exact: true });
  await signOut();
  await page.getByRole('button', { name: 'Use a passkey' }).click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();

  await signOut();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password (minimum 12 characters)').fill(PASSWORD);
  await signIn.click();
  await expect(page.locator('#second-step-hint')).toContainText('authenticator app');
  await expect(page.getByLabel('Code', { exact: true })).toHaveAccessibleDescription(/authenticator app/);
  await page.getByLabel('Code', { exact: true }).fill('000000');
  await signIn.click();
  await expect(page.locator('#status')).toContainText('That code is not right');
  // The next step's code, because the one that turned it on cannot be used again.
  await page.getByLabel('Code', { exact: true }).fill(totpCode(secret, Date.now() + 30_000));
  await signIn.click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();

  await signOut();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password (minimum 12 characters)').fill(PASSWORD);
  await signIn.click();
  await page.getByLabel('Code', { exact: true }).fill(recoveryCode);
  await signIn.click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();

  await openTab(page, 'Account');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Remove authenticator app' }).click();
  await expect(page.locator('#status')).toHaveText('Authenticator app removed.');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Remove passkey My passkey' }).click();
  await expect(page.locator('#security-summary')).toContainText('Off:');
});

test('delayed security actions stay scoped to the session that started them', async ({ page }) => {
  test.setTimeout(120_000);
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('WebAuthn.enable');
  await devtools.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });

  await signUp(page, uniqueEmail('delayed-security-a'), LOCALHOST);
  await openTab(page, 'Account');
  const setup = await holdResponse(page, '/api/account/totp/setup');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Set up authenticator app' }).click();
  await setup.ready;
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await signUpHere(page, uniqueEmail('delayed-security-b'));
  await openTab(page, 'Account');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await expect(page.locator('#totp-setup-button')).toBeDisabled();
  setup.release();
  await expect(page.locator('#totp-setup-button')).toBeEnabled();
  await expect(page.locator('#totp-form')).toBeHidden();
  await expect(page.locator('#totp-secret')).toBeEmpty();
  await expect(page.locator('#security-password')).toHaveValue(PASSWORD);
  await setup.remove();

  await page.getByRole('button', { name: 'Set up authenticator app' }).click();
  await expect(page.locator('#totp-secret')).not.toBeEmpty();
  const configuredSecret = ((await page.locator('#totp-secret').textContent()) ?? '').replace(/\s/g, '');
  const enable = await holdResponse(page, '/api/account/totp/enable');
  await page.getByLabel('Code from the app').fill(totpCode(configuredSecret));
  await page.getByRole('button', { name: 'Turn on' }).click();
  await enable.ready;
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await signUpHere(page, uniqueEmail('delayed-security-c'));
  await openTab(page, 'Account');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await expect(page.locator('#totp-enable-button')).toBeDisabled();
  enable.release();
  await expect(page.locator('#totp-enable-button')).toBeEnabled();
  await expect(page.locator('#recovery-codes')).toBeEmpty();
  await expect(page.locator('#security-password')).toHaveValue(PASSWORD);
  await expect(page.locator('#status')).not.toContainText('Two-step sign-in is on');
  await enable.remove();

  await enableAuthenticator(page);
  const recoveryCodes = await holdResponse(page, '/api/account/recovery-codes');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'New recovery codes' }).click();
  await recoveryCodes.ready;
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await signUpHere(page, uniqueEmail('delayed-security-d'));
  await openTab(page, 'Account');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await expect(page.locator('#recovery-codes-button')).toBeDisabled();
  recoveryCodes.release();
  await expect(page.locator('#recovery-codes-button')).toBeEnabled();
  await expect(page.locator('#recovery-codes')).toBeEmpty();
  await expect(page.locator('#security-password')).toHaveValue(PASSWORD);
  await recoveryCodes.remove();

  const options = await holdResponse(page, '/api/account/passkeys/options');
  let passkeyRegistrations = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/api/account/passkeys') && request.method() === 'POST') {
      passkeyRegistrations += 1;
    }
  });
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await options.ready;
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await signUpHere(page, uniqueEmail('delayed-security-e'));
  await openTab(page, 'Account');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await expect(page.locator('#passkey-add-button')).toBeDisabled();
  options.release();
  await expect(page.locator('#passkey-add-button')).toBeEnabled();
  expect(passkeyRegistrations).toBe(0);
  await expect(page.locator('#recovery-codes')).toBeEmpty();
  await options.remove();
});

test('a delayed briefing cannot reset the next session’s draft', async ({ page }) => {
  await page.addInitScript(() => {
    const testWindow = window as SideEffectTestWindow;
    testWindow.sideEffectFetchFinished = {};
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const url = args[0] instanceof Request ? args[0].url : String(args[0]);
      const method = args[0] instanceof Request ? args[0].method : args[1]?.method ?? 'GET';
      const response = await nativeFetch(...args);
      if (!url.includes('/api/notes') || method !== 'POST') return response;
      return new Proxy(response, {
        get(target, property) {
          if (property === 'json') {
            return async () => {
              const data = await target.json();
              setTimeout(() => { testWindow.sideEffectFetchFinished!.briefing = true; }, 0);
              return data;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
  });
  const nextEmail = uniqueEmail('briefing-next');
  await signUp(page, nextEmail);
  await openTab(page, 'Account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await signUp(page, uniqueEmail('briefing-first'));
  await add(page, 'Private source', 'health', 'The private briefing code is 314159.');
  await openTab(page, 'Ask');
  await page.getByRole('link', { name: 'Saved notes and briefings' }).click();
  const briefingReady = deferred();
  const releaseBriefing = deferred();
  let briefingStatus: number | undefined;
  await page.route('**/api/notes', async (route) => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    briefingStatus = response.status();
    briefingReady.resolve();
    await releaseBriefing.promise;
    await route.fulfill({ response });
  });
  await page.getByLabel('Heading').fill('Private original');
  await page.getByLabel('What it should cover, one per line, up to 10').fill('What is the private briefing code?');
  await page.getByRole('button', { name: 'Write briefing' }).click();
  await briefingReady.promise;
  expect(briefingStatus).toBe(201);
  await openTab(page, 'Account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await page.getByLabel('Email').fill(nextEmail);
  await page.getByLabel('Password (minimum 12 characters)').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();
  await openTab(page, 'Ask');
  await page.getByRole('link', { name: 'Saved notes and briefings' }).click();
  await page.getByLabel('Heading').fill('Next draft');
  await page.getByLabel('What it should cover, one per line, up to 10').fill('Next question');
  releaseBriefing.resolve();
  await page.waitForFunction(() => (window as SideEffectTestWindow).sideEffectFetchFinished?.briefing === true);
  await expect(page.getByRole('button', { name: 'Write briefing' })).toBeEnabled();
  await expect(page.getByLabel('Heading')).toHaveValue('Next draft');
  await expect(page.getByLabel('What it should cover, one per line, up to 10')).toHaveValue('Next question');
  await expect(page.locator('#status')).not.toContainText('Briefing saved');
  await page.unroute('**/api/notes');
});

test('a delayed restore cannot reset the next session’s account form', async ({ page }) => {
  await page.addInitScript(() => {
    const testWindow = window as SideEffectTestWindow;
    testWindow.sideEffectFetchFinished = {};
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const url = args[0] instanceof Request ? args[0].url : String(args[0]);
      const method = args[0] instanceof Request ? args[0].method : args[1]?.method ?? 'GET';
      const response = await nativeFetch(...args);
      if (!url.includes('/api/account/restore') || method !== 'POST') return response;
      return new Proxy(response, {
        get(target, property) {
          if (property === 'json') {
            return async () => {
              const data = await target.json();
              setTimeout(() => { testWindow.sideEffectFetchFinished!.restore = true; }, 0);
              return data;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
  });
  await signUp(page, uniqueEmail('restore-source'));
  await add(page, 'Backup source', 'finance', 'This document is in the backup.');
  await openTab(page, 'Account');
  await page.getByLabel('Backup passphrase (minimum 12 characters)').fill(PASSPHRASE);
  await page.getByLabel('Repeat the passphrase').fill(PASSPHRASE);
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download backup' }).click();
  const backup = await downloading;
  const backupPath = await backup.path();
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  const nextEmail = uniqueEmail('restore-next');
  await signUp(page, nextEmail);
  await openTab(page, 'Account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await signUp(page, uniqueEmail('restore-first'));
  await openTab(page, 'Account');
  const restore = await holdResponse(page, '/api/account/restore', 'POST');
  await page.locator('#restore-file').setInputFiles(backupPath);
  await page.locator('#restore-passphrase').fill(PASSPHRASE);
  await page.getByRole('button', { name: 'Restore backup' }).click();
  await restore.ready;
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await page.getByLabel('Email').fill(nextEmail);
  await page.getByLabel('Password (minimum 12 characters)').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();
  await openTab(page, 'Account');
  await page.locator('#restore-file').setInputFiles({
    name: 'next-session.bmbackup',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from('next session restore file'),
  });
  await page.locator('#restore-passphrase').fill('next restore passphrase');
  restore.release();
  await page.waitForFunction(() => (window as SideEffectTestWindow).sideEffectFetchFinished?.restore === true);
  await expect(page.getByRole('button', { name: 'Restore backup' })).toBeEnabled();
  await expect(page.locator('#restore-passphrase')).toHaveValue('next restore passphrase');
  expect(await page.locator('#restore-file').evaluate((input: HTMLInputElement) =>
    input.files?.[0]?.name)).toBe('next-session.bmbackup');
  await expect(page.locator('#status')).not.toContainText('Restored ');
  await restore.remove();
});

test('a delayed upload cannot affect the next session', async ({ page }) => {
  const nextEmail = uniqueEmail('upload-next');
  await signUp(page, nextEmail);
  await add(page, 'Next document', 'finance', 'A different account owns this document.');
  await openTab(page, 'Account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await signUp(page, uniqueEmail('upload-first'));
  const content = 'This private statement belongs to the first account.';
  await add(page, 'Private original', 'health', content);
  await openTab(page, 'Add');
  const upload = await holdResponse(page, '/api/documents', 'POST');
  await page.locator('#title').fill('Private copy');
  await page.locator('#content').fill(content);
  await page.locator('#save-button').click();
  await upload.ready;
  await openTab(page, 'Account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await page.getByLabel('Email').fill(nextEmail);
  await page.getByLabel('Password (minimum 12 characters)').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();
  await openTab(page, 'Documents');
  await expect(page.locator('#document-list')).toContainText('Next document');
  await openTab(page, 'Add');
  await page.locator('#title').fill('Next draft');
  upload.release();
  await expect(page.locator('#save-button')).toBeEnabled();
  await expect(page.locator('#title')).toHaveValue('Next draft');
  await expect(page.locator('#add-page')).toBeVisible();
  await expect(page.locator('#status')).not.toContainText('Private original');
  await upload.remove();
});

test('a delayed document refresh cannot replace the next session’s documents', async ({ page }) => {
  const nextEmail = uniqueEmail('refresh-next');
  await signUp(page, nextEmail);
  await add(page, 'Next document', 'finance', 'A different account owns this document.');
  await openTab(page, 'Account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await signUp(page, uniqueEmail('refresh-first'));
  const content = 'This private statement belongs to the first account.';
  await add(page, 'Private original', 'health', content);
  await openTab(page, 'Add');
  const refresh = await holdResponse(page, '/api/documents', 'GET');
  await page.locator('#title').fill('Private copy');
  await page.locator('#category').selectOption('health');
  await page.locator('#content').fill(content);
  await page.locator('#save-button').click();
  await refresh.ready;
  await openTab(page, 'Account');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  await page.getByLabel('Email').fill(nextEmail);
  await page.getByLabel('Password (minimum 12 characters)').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();
  await openTab(page, 'Documents');
  await expect(page.locator('#document-list')).toContainText('Next document');
  refresh.release();
  await expect(page.locator('#save-button')).toBeEnabled();
  await expect(page.locator('#document-count')).toHaveText('1 document stored');
  await expect(page.locator('#document-list')).toContainText('Next document');
  await expect(page.locator('#document-list')).not.toContainText('Private');
  await expect(page.locator('#status')).not.toContainText('Private original');
  await openTab(page, 'Ask');
  await page.locator('#ask-scope-summary').click();
  await expect(page.locator('#ask-scope')).toContainText('Next document');
  await expect(page.locator('#ask-scope')).not.toContainText('Private');
  await refresh.remove();
});

test('a backup restores into another server, and passkeys are not offered on an IP address', async ({ page }) => {
  await signUp(page, uniqueEmail('backup'));
  await expect(page.locator('#passkey-login-button')).toBeHidden();
  await add(page, 'Mortgage', 'finance', 'The mortgage ends in March 2041.');
  await openTab(page, 'Account');
  await expect(page.getByRole('button', { name: 'Add a passkey' })).toBeHidden();
  await page.getByLabel('Backup passphrase (minimum 12 characters)').fill(PASSPHRASE);
  await page.getByLabel('Repeat the passphrase').fill(`${PASSPHRASE}!`);
  await page.getByRole('button', { name: 'Download backup' }).click();
  await expect(page.locator('#status')).toHaveText('The two passphrases do not match.');
  await page.getByLabel('Repeat the passphrase').fill(PASSPHRASE);
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Download backup' }).click();
  const backup = await downloading;
  expect(backup.suggestedFilename()).toMatch(/^baby-model-\d{4}-\d\d-\d\d\.bmbackup$/);

  // The Ergo portal has a data directory, and so a master key, of its own.
  await signUp(page, uniqueEmail('restored'), ERGO_PORTAL);
  await openTab(page, 'Account');
  await page.locator('#restore-file').setInputFiles(await backup.path());
  await page.locator('#restore-passphrase').fill('not the passphrase');
  await page.getByRole('button', { name: 'Restore backup' }).click();
  await expect(page.locator('#status')).toHaveClass(/error/);
  await page.locator('#restore-passphrase').fill(PASSPHRASE);
  await page.getByRole('button', { name: 'Restore backup' }).click();
  await expect(page.locator('#status')).toHaveText('Restored 1 document, 0 models and 0 notes.');
  await shot(page, '28-backup-and-restore');
  await openTab(page, 'Documents');
  await page.locator('#document-list').getByRole('link', { name: 'Mortgage' }).click();
  await expect(page.locator('#reader-content')).toContainText('March 2041');
});

test('one sign-in attempt at a time covers password and passkey ceremonies', async ({ page }) => {
  const devtools = await page.context().newCDPSession(page);
  await devtools.send('WebAuthn.enable');
  await devtools.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });
  await page.addInitScript(() => {
    const testWindow = window as AuthTestWindow;
    const nativeGet = navigator.credentials.get.bind(navigator.credentials);
    Object.defineProperty(navigator.credentials, 'get', {
      configurable: true,
      value: (options: CredentialRequestOptions) => {
        if (!testWindow.holdPasskeyPrompt) {
          return nativeGet(options);
        }
        testWindow.passkeyPromptPending = true;
        return new Promise((_resolve, reject) => {
          testWindow.cancelPasskeyPrompt = () => reject(new DOMException('Cancelled for the test.', 'AbortError'));
        });
      },
    });
  });

  const email = uniqueEmail('serialized-auth');
  await signUp(page, email, LOCALHOST);
  await openTab(page, 'Account');
  await page.getByLabel('Confirm with your password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Add a passkey' }).click();
  await expect(page.locator('#passkey-list')).toContainText('My passkey');
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();

  let loginRequests = 0;
  let passkeyOptionRequests = 0;
  page.on('request', (request) => {
    if (request.method() !== 'POST') {
      return;
    }
    if (request.url().endsWith('/api/auth/login')) {
      loginRequests += 1;
    }
    if (request.url().endsWith('/api/auth/passkey/options')) {
      passkeyOptionRequests += 1;
    }
  });

  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password (minimum 12 characters)').fill(PASSWORD);
  const heldLogin = await holdResponse(page, '/api/auth/login', 'POST');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await heldLogin.ready;
  await page.getByRole('button', { name: 'Use a passkey' }).click();
  await page.waitForTimeout(100);
  expect(passkeyOptionRequests).toBe(0);
  heldLogin.release();
  await expect(page.locator('#second-step-hint')).toContainText('passkey');
  heldLogin.remove();

  await page.evaluate(() => {
    (window as AuthTestWindow).holdPasskeyPrompt = true;
  });
  await page.getByRole('button', { name: 'Use a passkey' }).click();
  await page.waitForFunction(() => (window as AuthTestWindow).passkeyPromptPending === true);
  const requestsBeforePasswordRetry = loginRequests;
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForTimeout(100);
  expect(loginRequests).toBe(requestsBeforePasswordRetry);

  await page.evaluate(() => (window as AuthTestWindow).cancelPasskeyPrompt?.());
  await expect(page.locator('#status')).toContainText('No passkey was used.');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect.poll(() => loginRequests).toBe(requestsBeforePasswordRetry + 1);
  await expect(page.locator('#status')).toContainText('second step');
});

test('stale backup responses and errors cannot affect a later session', async ({ page }) => {
  await page.addInitScript(() => {
    const testWindow = window as BackupTestWindow;
    testWindow.backupFetchFinished = {};
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const url = args[0] instanceof Request ? args[0].url : String(args[0]);
      const passphrase = url.includes('/api/account/backup') && typeof args[1]?.body === 'string'
        ? (JSON.parse(args[1].body) as { passphrase: string }).passphrase
        : undefined;
      const markFinished = () => {
        if (passphrase) {
          // A task runs after the fetch consumer's promise continuations have drained.
          setTimeout(() => { testWindow.backupFetchFinished![passphrase] = true; }, 0);
        }
      };
      let response: Response;
      try {
        response = await nativeFetch(...args);
      } catch (error) {
        markFinished();
        throw error;
      }
      markFinished();
      if (!testWindow.holdBackupBlob || !url.includes('/api/account/backup') || !response.ok) {
        return response;
      }
      let resolveBlob!: (blob: Blob) => void;
      const blob = new Promise<Blob>((resolve) => {
        resolveBlob = resolve;
      });
      testWindow.releaseBackupBlob = async () => {
        resolveBlob(await response.blob());
        setTimeout(() => { testWindow.backupBlobResumed = true; }, 0);
      };
      return new Proxy(response, {
        get(target, property) {
          if (property === 'blob') {
            return () => {
              testWindow.backupBlobStarted = true;
              return blob;
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    };
  });
  const email = uniqueEmail('stale-backup');
  await signUp(page, email);
  await openTab(page, 'Account');
  let downloads = 0;
  page.on('download', () => {
    downloads += 1;
  });

  const staleResponseReady = deferred();
  const releaseStaleResponse = deferred();
  const currentResponseReady = deferred();
  const releaseCurrentResponse = deferred();
  await page.route('**/api/account/backup', async (route) => {
    const { passphrase } = route.request().postDataJSON() as { passphrase: string };
    const response = await route.fetch();
    if (passphrase === 'original backup phrase') {
      staleResponseReady.resolve();
      await releaseStaleResponse.promise;
    } else if (passphrase === 'current session phrase') {
      currentResponseReady.resolve();
      await releaseCurrentResponse.promise;
    }
    await route.fulfill({ response });
  });
  await page.getByLabel('Backup passphrase (minimum 12 characters)').fill('original backup phrase');
  await page.getByLabel('Repeat the passphrase').fill('original backup phrase');
  await page.getByRole('button', { name: 'Download backup' }).click();
  await staleResponseReady.promise;
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await signInHere(page, email, PASSWORD);
  await openTab(page, 'Account');
  await page.getByLabel('Backup passphrase (minimum 12 characters)').fill('current session phrase');
  await page.getByLabel('Repeat the passphrase').fill('current session phrase');
  await expect(page.getByRole('button', { name: 'Download backup' })).toBeEnabled();
  await page.getByRole('button', { name: 'Download backup' }).click();
  await currentResponseReady.promise;
  releaseStaleResponse.resolve();
  await page.waitForFunction(() => (window as BackupTestWindow).backupFetchFinished?.['original backup phrase'] === true);
  await expect(page.locator('#backup-button')).toBeDisabled();
  await expect(page.locator('#backup-button')).toHaveText('Encrypting…');
  await expect(page.getByLabel('Backup passphrase (minimum 12 characters)')).toHaveValue('current session phrase');
  expect(downloads).toBe(0);
  const currentDownload = page.waitForEvent('download');
  releaseCurrentResponse.resolve();
  const backup = await currentDownload;
  expect(backup.suggestedFilename()).toMatch(/^baby-model-\d{4}-\d\d-\d\d\.bmbackup$/);
  await expect(page.locator('#backup-button')).toBeEnabled();
  await expect(page.locator('#backup-button')).toHaveText('Download backup');
  await expect(page.locator('#status')).toContainText('Backup downloaded.');
  expect(downloads).toBe(1);
  await page.unroute('**/api/account/backup');

  await page.evaluate(() => {
    (window as BackupTestWindow).holdBackupBlob = true;
  });
  await page.getByLabel('Backup passphrase (minimum 12 characters)').fill('stale blob phrase');
  await page.getByLabel('Repeat the passphrase').fill('stale blob phrase');
  await page.getByRole('button', { name: 'Download backup' }).click();
  await page.waitForFunction(() => (window as BackupTestWindow).backupBlobStarted === true);
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await signInHere(page, email, PASSWORD);
  await openTab(page, 'Account');
  await page.evaluate(() => { (window as BackupTestWindow).holdBackupBlob = false; });
  await page.getByLabel('Backup passphrase (minimum 12 characters)').fill('later session phrase');
  await page.getByLabel('Repeat the passphrase').fill('later session phrase');
  const laterBackup = await holdResponse(page, '/api/account/backup', 'POST');
  await page.getByRole('button', { name: 'Download backup' }).click();
  await laterBackup.ready;
  await page.evaluate(async () => {
    const testWindow = window as BackupTestWindow;
    if (!testWindow.releaseBackupBlob) throw new Error('The old blob was not held.');
    await testWindow.releaseBackupBlob();
  });
  await page.waitForFunction(() => (window as BackupTestWindow).backupBlobResumed === true);
  await expect(page.locator('#backup-button')).toBeDisabled();
  await expect(page.locator('#backup-button')).toHaveText('Encrypting…');
  expect(downloads).toBe(1);
  await expect(page.getByLabel('Backup passphrase (minimum 12 characters)')).toHaveValue('later session phrase');
  const laterDownload = page.waitForEvent('download');
  laterBackup.release();
  expect((await laterDownload).suggestedFilename()).toMatch(/^baby-model-\d{4}-\d\d-\d\d\.bmbackup$/);
  await expect(page.locator('#backup-button')).toBeEnabled();
  await expect(page.locator('#status')).toContainText('Backup downloaded.');
  expect(downloads).toBe(2);
  await laterBackup.remove();

  const failed = deferred();
  const releaseFailure = deferred();
  const finalResponseReady = deferred();
  const releaseFinalResponse = deferred();
  await page.route('**/api/account/backup', async (route) => {
    const { passphrase } = route.request().postDataJSON() as { passphrase: string };
    if (passphrase === 'failing backup phrase') {
      failed.resolve();
      await releaseFailure.promise;
      await route.abort();
    } else {
      const response = await route.fetch();
      finalResponseReady.resolve();
      await releaseFinalResponse.promise;
      await route.fulfill({ response });
    }
  });
  await page.getByLabel('Backup passphrase (minimum 12 characters)').fill('failing backup phrase');
  await page.getByLabel('Repeat the passphrase').fill('failing backup phrase');
  await page.getByRole('button', { name: 'Download backup' }).click();
  await failed.promise;
  await page.getByRole('button', { name: 'Sign out', exact: true }).click();
  await signInHere(page, email, PASSWORD);
  await openTab(page, 'Account');
  await page.getByLabel('Backup passphrase (minimum 12 characters)').fill('final session phrase');
  await page.getByLabel('Repeat the passphrase').fill('final session phrase');
  await page.getByRole('button', { name: 'Download backup' }).click();
  await finalResponseReady.promise;
  const statusBeforeFailure = await page.locator('#status').textContent();
  const statusClassBeforeFailure = await page.locator('#status').getAttribute('class');
  releaseFailure.resolve();
  await page.waitForFunction(() => (window as BackupTestWindow).backupFetchFinished?.['failing backup phrase'] === true);
  await expect(page.locator('#backup-button')).toBeDisabled();
  await expect(page.locator('#backup-button')).toHaveText('Encrypting…');
  await expect(page.locator('#status')).toHaveText(statusBeforeFailure ?? '');
  expect(await page.locator('#status').getAttribute('class')).toBe(statusClassBeforeFailure);
  await expect(page.getByLabel('Backup passphrase (minimum 12 characters)')).toHaveValue('final session phrase');
  expect(downloads).toBe(2);
  const finalDownload = page.waitForEvent('download');
  releaseFinalResponse.resolve();
  expect((await finalDownload).suggestedFilename()).toMatch(/^baby-model-\d{4}-\d\d-\d\d\.bmbackup$/);
  await expect(page.locator('#backup-button')).toBeEnabled();
  await expect(page.locator('#status')).toContainText('Backup downloaded.');
  expect(downloads).toBe(3);
  await page.unroute('**/api/account/backup');
});

test('the demo offers search, notes and scope, and hides what needs a server', async ({ page }) => {
  await signUp(page, uniqueEmail('demo'), DEMO);
  await add(page, 'Mortgage', 'finance', 'The mortgage ends in March 2041.');
  await ask(page, 'When does the mortgage end?');
  await page.locator('#save-note-button').click();
  await expect(page.locator('#status')).toHaveText('Saved to your notes.');
  await openTab(page, 'Documents');
  await page.getByRole('link', { name: 'Search inside documents' }).click();
  await page.locator('#search-query').fill('mortgages');
  await page.locator('#search-button').click();
  await expect(page.locator('#search-summary')).toHaveText('Found 1 passage.');
  await openTab(page, 'Account');
  await expect(page.locator('#sessions-heading')).toBeVisible();
  await expect(page.locator('#security-section')).toBeHidden();
  await expect(page.locator('#backup-section')).toBeHidden();
  await openTab(page, 'Add');
  await expect(page.locator('#file-label')).toHaveText('…or upload a UTF-8 text file');
});

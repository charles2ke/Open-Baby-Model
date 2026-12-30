import { expect, test } from '@playwright/test';

const SHOTS = 'docs/screenshots';
const E2E_PORT = Number(process.env.E2E_PORT ?? 4173);
/** The demo website, served from `site/` under the repository's path as GitHub Pages does. */
const DEMO = `http://127.0.0.1:${E2E_PORT + 3}/Open-Baby-Model/`;
const DEMO_URL = new URL(DEMO);

function isDemoSiteRequest(requestUrl: string): boolean {
  const url = new URL(requestUrl);
  return url.origin === DEMO_URL.origin && url.pathname.startsWith(DEMO_URL.pathname);
}

test('the demo network check rejects requests outside the site', () => {
  expect(isDemoSiteRequest(`${DEMO}app.js`)).toBe(true);
  expect(isDemoSiteRequest('https://example.com/Open-Baby-Model/collect?question=test')).toBe(false);
  expect(isDemoSiteRequest(`http://127.0.0.1:${E2E_PORT + 4}/Open-Baby-Model/app.js`)).toBe(false);
  expect(isDemoSiteRequest(new URL('/other/app.js', DEMO).href)).toBe(false);
});

test('the built demo converts ordinary CSV and rejects output amplification in the browser', async ({ page }) => {
  await page.goto(DEMO);
  await page.getByLabel('Email').fill(`csv-${Date.now()}@example.com`);
  await page.getByLabel('Password (minimum 12 characters)').fill('correct-horse-battery-staple');
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible();

  const addCsv = async (title: string, csv: string): Promise<void> => {
    await page.locator('#tabbar').getByRole('link', { name: 'Add' }).click();
    await page.getByLabel('Title', { exact: true }).fill(title);
    await page.getByLabel('Category', { exact: true }).selectOption('other');
    await page.locator('#file').setInputFiles({
      name: `${title}.csv`,
      mimeType: 'text/csv',
      buffer: Buffer.from(csv),
    });
    await page.getByRole('button', { name: 'Save securely' }).click();
  };

  await addCsv('small-csv', 'A,B\nx,y');
  await expect(page.locator('#status')).toContainText('Document stored and encrypted.');
  await expect(page.locator('#document-list').getByText('small-csv')).toBeVisible();

  const amplified = `${'A'.repeat(4096)},B\n${Array(513).fill('x,y').join('\n')}`;
  await addCsv('amplified-csv', amplified);
  await expect(page.locator('#status')).toHaveText('That file holds too much text. Split it into smaller files.');
  await expect(page.locator('#status')).toHaveClass(/error/);
  await expect(page.locator('#document-list').getByText('amplified-csv')).toHaveCount(0);
});

test('the demo website runs the portal in the browser with a sample vault', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto(DEMO);
  await expect(page).toHaveTitle('baby-model · live demo');
  await expect(page.getByRole('complementary', { name: 'About this demo' })).toContainText(
    'runs entirely in your browser',
  );

  await page.getByRole('button', { name: 'Open the sample vault' }).click();
  await expect(page.getByRole('heading', { name: 'Ask your documents' })).toBeVisible({ timeout: 30_000 });

  await page.getByLabel('Question').fill('What is my monthly mortgage repayment?');
  await page.getByRole('button', { name: 'Ask' }).click();
  await expect(page.locator('#answer')).toContainText('1450 EUR');
  await expect(page.locator('.citations')).toContainText('Mortgage notes');
  await page.screenshot({ path: `${SHOTS}/21-live-demo.png`, fullPage: true, animations: 'disabled' });

  // Nothing is fetched from anywhere but the site's own files, so nothing asked leaves the browser.
  expect(requests.filter((url) => !isDemoSiteRequest(url))).toEqual([]);
  expect(requests.filter((url) => new URL(url).pathname.includes('/api/'))).toEqual([]);
  expect(errors).toEqual([]);
});

import { expect, test } from '@playwright/test';

const SHOTS = 'docs/screenshots';
const E2E_PORT = Number(process.env.E2E_PORT ?? 4173);
/** The demo website, served from `site/` under the repository's path as GitHub Pages does. */
const DEMO = `http://127.0.0.1:${E2E_PORT + 3}/Open-Baby-Model/`;

test('the demo website runs the portal in the browser with a sample vault', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(new URL(request.url()).pathname));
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
  expect(requests.filter((pathname) => !pathname.startsWith('/Open-Baby-Model/'))).toEqual([]);
  expect(requests.filter((pathname) => pathname.includes('/api/'))).toEqual([]);
  expect(errors).toEqual([]);
});

const { test, expect } = require('@playwright/test');

test('phone preview survives polling and revokes access on close', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  for (const path of ['topics', 'config/agents', 'processes', 'queue', 'watch-status']) {
    await page.route('**/' + path, r => r.fulfill({ json: [] }));
  }
  await page.route('**/health', r => r.fulfill({ json: { status: 'ok' } }));
  await page.route('**/previews?*', r => r.fulfill({ json: [{ name: 'demo', port: 5173 }, { name: '', port: 8080 }] }));
  await page.route('**/previews/5173*', r => r.fulfill({ json: { prefix: '/preview/test' } }));
  await page.route('**/preview/test/**', r => r.fulfill({ contentType: 'text/html', body: '<h1>Demo</h1>' }));
  let closed = false;
  await page.route('**/previews/test', r => {
    closed = r.request().method() === 'DELETE';
    return r.fulfill({ status: 204 });
  });
  await page.goto('/');
  await page.locator('#proc-status').click();
  await page.locator('[data-proc-view="flows"] + [data-proc-view="preview"]').click();
  await page.getByLabel('Local port', { exact: true }).fill('5173');
  await page.evaluate(() => pollProcs());
  await expect(page.locator('#preview-ports input')).toHaveValue('5173');
  await expect(page.getByRole('button', { name: 'localhost:8080', exact: true })).toBeVisible();
  await expect(page.getByText('demo  :5173')).toBeVisible();
  expect(await page.locator('#proc-status').evaluate(el => getComputedStyle(el, '::after').outlineStyle)).toBe('none');
  await page.getByText('demo  :5173').click();
  await expect(page.frameLocator('#local-preview iframe').locator('h1')).toHaveText('Demo');
  await expect(page.locator('#local-preview iframe')).toHaveAttribute('sandbox', 'allow-scripts');
  await page.locator('#local-preview [aria-label="Close"]').click();
  await expect.poll(() => closed).toBe(true);
  await page.evaluate(() => {
    const bubble = document.createElement('div');
    document.getElementById('messages').append(bubble);
    setAssistantMarkdown(bubble, '[demo](http://localhost:5173/intro.html?q=1#part)');
  });
  const preview = page.getByRole('button', { name: 'Open web preview' });
  await expect(preview).toHaveText('visibility');
  await preview.click();
  await expect(page.locator('#local-preview iframe')).toHaveAttribute('src', '/preview/test/intro.html?q=1#part');
  await page.locator('#local-preview [aria-label="Back"]').click();
  await expect(page.locator('#preview-ports')).toContainText('Recent · localhost:5173/intro.html');
});

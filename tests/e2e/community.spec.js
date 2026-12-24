const { test, expect } = require('@playwright/test');

test('community view keeps the small mobile gap below the nav', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('https://agentsquid.ai/community.html?embed=1&theme=dark', route =>
    route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Community</title>' })
  );
  await page.goto('/');

  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByRole('button', { name: 'Community' }).click();

  const community = page.locator('#view-community');
  await expect(community).toHaveClass(/active/);
  await expect(community).toHaveCSS('padding-top', '2px');
});

async function mockCommunity(page, waiting = Promise.resolve()) {
  await page.route('https://agentsquid.ai/community.html?embed=1&theme=dark', async route => {
    await waiting;
    await route.fulfill({ contentType: 'text/html', body: `<!doctype html><body><script>
      window.addEventListener('message', ({ data }) => {
        if (data.type === 'squid-theme') document.body.dataset.theme = data.theme;
      });
    </script></body>` });
  });
}

test('embedded Community follows Squid theme changes without reloading', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: 'light' });
  await mockCommunity(page);
  await page.goto('/');
  await page.evaluate(() => switchView('community'));
  const frame = page.frameLocator('#community-iframe').locator('body');
  await expect(frame).toHaveAttribute('data-theme', 'dark');
  await frame.evaluate(body => body.dataset.loaded = 'once');
  await page.evaluate(() => squidTheme.set('light'));
  await expect(frame).toHaveAttribute('data-theme', 'light');
  await page.evaluate(() => squidTheme.set('system'));
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(frame).toHaveAttribute('data-theme', 'dark');
  await expect(frame).toHaveAttribute('data-loaded', 'once');
});

test('Community receives the latest theme when loading finishes after a switch', async ({ page }) => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  await mockCommunity(page, waiting);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => squidTheme.set('light'));
  release();
  await expect(page.frameLocator('#community-iframe').locator('body')).toHaveAttribute('data-theme', 'light');
});

const { test, expect } = require('@playwright/test');

const PYPI_PROJECT_URL = 'https://pypi.org/pypi/agentsquid/json';

async function mockApp(page, { version = '0.1.0', installOnRestart = 'ask', canInstallOnRestart = true, manager = 'pipx', pinned = false } = {}) {
  await page.route('**/health', r => r.fulfill({
    json: {
      status: 'ok',
      version,
      updates: { manager, version_pinned: pinned, install_on_restart: installOnRestart, can_install_on_restart: canInstallOnRestart },
      harnesses: [],
      providers: {},
    },
  }));
  await page.route('**/config/agents', r => r.fulfill({ json: [] }));
  await page.route('**/history**', r => r.fulfill({ json: { items: [], has_more: false } }));
  await page.route('**/queue', r => r.fulfill({ json: [] }));
  await page.route('**/processes', r => r.fulfill({ json: [] }));
  await page.route('**/topics', r => r.fulfill({ json: [] }));
  await page.route('**/topics/**', r => r.fulfill({ json: {} }));
  await page.route('**/config/yaml', r => r.fulfill({
    json: { content: 'agents: []\n', revision: 'rev-1', path: '/tmp/squid/config.yaml' },
  }));
}

function mockLatestVersion(page, version) {
  return page.route(PYPI_PROJECT_URL, r => r.fulfill({
    json: { info: { version } },
  }));
}

async function openSettings(page) {
  await page.locator('#hamburger-btn').click();
  await page.locator('.hmenu-item[data-view="settings"]').click();
}

test('unknown installations get no package manager command', async ({ page }) => {
  await mockApp(page, { manager: null, canInstallOnRestart: false });
  await mockLatestVersion(page, '0.2.0');
  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await openSettings(page);
  await expect(page.locator('#settings-update-text')).toContainText('original installation method');
  await expect(page.locator('#settings-update-cmd')).toBeHidden();
  await expect(page.locator('#settings-update-copy')).toBeHidden();
});

test('exact uv pins require an explicit switch to latest', async ({ page }) => {
  await mockApp(page, { manager: 'uv', pinned: true, installOnRestart: 'always' });
  await mockLatestVersion(page, '0.2.0');
  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await openSettings(page);
  await expect(page.locator('#settings-update-text')).toContainText('remove the pin');
  await expect(page.locator('#settings-update-cmd')).toHaveText('uv tool install --reinstall-package agentsquid --prerelease disallow agentsquid@latest');
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.locator('#settings-update-copy')).toBeInViewport();
  for (const id of ['settings-update-notice', 'settings-update-cmd']) {
    await expect.poll(() => page.locator('#' + id).evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await expect(page.locator('#hmenu-restart')).not.toHaveClass(/has-update/);
});

test('Settings shows the uv command for uv tools', async ({ page }) => {
  await mockApp(page, { manager: 'uv', installOnRestart: 'always' });
  await mockLatestVersion(page, '0.2.0');
  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await openSettings(page);
  await expect(page.locator('#settings-update-text')).toContainText('automatically');
  await expect(page.locator('#settings-update-cmd')).toHaveText('uv tool upgrade agentsquid');
});

test('hamburger, Settings, and Restart get a dot, and Settings explains restart upgrade', async ({ page }) => {
  await mockApp(page, { version: '0.1.0' });
  await mockLatestVersion(page, '0.2.0');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);

  await page.locator('#hamburger-btn').click();
  await expect(page.locator('.hmenu-item[data-view="settings"]')).toHaveClass(/has-update/);
  await expect(page.locator('#hmenu-restart')).toHaveClass(/has-update/);
  await page.locator('.hmenu-item[data-view="settings"]').click();

  const notice = page.locator('#settings-update-notice');
  await expect(page.locator('#settings-version-info')).toHaveText('v0.1.0');
  const headerBox = await page.locator('#config-editor-header').boundingBox();
  const versionBox = await page.locator('#settings-version-info').boundingBox();
  const actionsBox = await page.locator('#config-editor-actions').boundingBox();
  const noticeBox = await notice.boundingBox();
  expect(Math.abs(versionBox.x - headerBox.x)).toBeLessThan(2);
  expect(Math.abs((actionsBox.x + actionsBox.width) - (headerBox.x + headerBox.width))).toBeLessThan(2);
  expect(noticeBox.y).toBeGreaterThan(headerBox.y + headerBox.height - 1);
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('AgentSquid v0.1.0 → v0.2.0');
  await expect(notice).toContainText('Choose Restart Server, then Upgrade and Restart');
  await expect(page.locator('#settings-update-cmd')).toContainText('pipx upgrade agentsquid');
});

test('Settings refreshes the running version each time the view opens', async ({ page }) => {
  let version = '0.1.6rc8';
  await mockApp(page, { version });
  await page.unroute('**/health');
  await page.route('**/health', r => r.fulfill({
    json: {
      status: 'ok', version,
      updates: { manager: 'pipx', install_on_restart: 'ask', can_install_on_restart: true },
      harnesses: [], providers: {},
    },
  }));
  await mockLatestVersion(page, '0.1.6rc9');

  await page.goto('/');
  await openSettings(page);
  await expect(page.locator('#settings-version-info')).toHaveText('v0.1.6rc8');

  version = '0.1.6rc9';
  await page.evaluate(() => switchView('chat'));
  await page.evaluate(() => switchView('settings'));
  await expect(page.locator('#settings-version-info')).toHaveText('v0.1.6rc9');
});

test('manual update check is text-only on desktop and matches action button height', async ({ page }) => {
  await mockApp(page, { version: '0.1.1' });
  await mockLatestVersion(page, '0.1.1');

  await page.goto('/');
  await openSettings(page);

  const button = page.locator('#settings-update-check');
  await expect(button.locator('.settings-update-check-label')).toBeVisible();
  await expect(button.locator('.material-symbols-outlined')).toBeHidden();

  const heights = await page.evaluate(() => {
    const ids = ['settings-update-check', 'config-editor-reload', 'config-editor-save'];
    return ids.map(id => Math.round(document.getElementById(id).getBoundingClientRect().height));
  });
  expect(new Set(heights).size).toBe(1);
});

test('successful manual update check temporarily shows check icon', async ({ page }) => {
  await mockApp(page, { version: '0.1.1' });
  await mockLatestVersion(page, '0.1.1');

  await page.goto('/');
  await openSettings(page);

  const button = page.locator('#settings-update-check');
  await expect(button.locator('.material-symbols-outlined')).toBeHidden();
  await button.click();
  await expect(button.locator('.material-symbols-outlined')).toHaveText('check_circle');
  await expect(button.locator('.material-symbols-outlined')).toBeVisible();
  await expect(button.locator('.settings-update-check-label')).toHaveText('Up to Date');
});

test('no dot when already on the latest version', async ({ page }) => {
  await mockApp(page, { version: '0.1.0' });
  await mockLatestVersion(page, '0.1.0');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
});

test('no-update cache is reused for 24 hours', async ({ page }) => {
  let pypiHits = 0;
  await mockApp(page, { version: '0.1.1' });
  await page.route(PYPI_PROJECT_URL, r => {
    pypiHits += 1;
    return r.fulfill({ json: { info: { version: '0.1.1' } } });
  });

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
  expect(pypiHits).toBe(1);

  await page.reload();
  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
  expect(pypiHits).toBe(1);
});

test('manual update check bypasses no-update cache', async ({ page }) => {
  await mockApp(page, { version: '0.1.1' });
  await mockLatestVersion(page, '0.1.1');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);

  await page.unroute(PYPI_PROJECT_URL);
  await mockLatestVersion(page, '0.1.2');
  await openSettings(page);
  await page.locator('#settings-update-check').click();

  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await expect(page.locator('#settings-update-notice')).toContainText('AgentSquid v0.1.1 → v0.1.2');
});

test('manual update check is icon-only on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApp(page, { version: '0.1.1' });
  await mockLatestVersion(page, '0.1.1');

  await page.goto('/');
  await openSettings(page);

  const button = page.locator('#settings-update-check');
  await expect(button).toHaveAttribute('aria-label', 'Check Updates');
  await expect(button.locator('.material-symbols-outlined')).toHaveText('deployed_code_update');
  await expect(button.locator('.settings-update-check-label')).toBeHidden();

  const box = await button.boundingBox();
  const reloadBox = await page.locator('#config-editor-reload').boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(30);
  expect(box.width).toBe(box.height);
  expect((await page.locator('#config-editor-save').boundingBox()).height).toBe(box.height);
  expect(Math.round(box.height)).toBe(Math.round(reloadBox.height));
});

test('version notice still appears when restart-time install is unavailable', async ({ page }) => {
  await mockApp(page, { version: '0.1.0', canInstallOnRestart: false });
  await mockLatestVersion(page, '0.2.0');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await page.locator('#hamburger-btn').click();
  await expect(page.locator('.hmenu-item[data-view="settings"]')).toHaveClass(/has-update/);
  await expect(page.locator('#hmenu-restart')).not.toHaveClass(/has-update/);
  await page.locator('.hmenu-item[data-view="settings"]').click();
  await expect(page.locator('#settings-update-notice')).toBeVisible();
  await expect(page.locator('#settings-update-notice')).toContainText('AgentSquid v0.1.0 → v0.2.0');
  await expect(page.locator('#settings-update-notice')).not.toContainText('Choose Restart Server, then Upgrade and Restart');
});

test('restart does not prompt for upgrade when restart-time install is unavailable', async ({ page }) => {
  const cmdBodies = [];
  await mockApp(page, { version: '0.1.0', canInstallOnRestart: false });
  await mockLatestVersion(page, '0.2.0');
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/');
  await openSettings(page);
  await expect(page.locator('#settings-update-notice')).toBeVisible();
  await page.locator('#hamburger-btn').click();
  await page.locator('#hmenu-restart').click();

  await expect.poll(() => cmdBodies.length).toBe(1);
  expect(cmdBodies[0]).toMatchObject({ command: 'restart' });
  expect(cmdBodies[0]).not.toHaveProperty('upgrade', true);
});

test('dismissing clears the dot and stays cleared on reload for that version', async ({ page }) => {
  await mockApp(page, { version: '0.1.0' });
  await mockLatestVersion(page, '0.2.0');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await openSettings(page);
  await page.locator('#settings-update-dismiss').click();

  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
  await page.locator('#hamburger-btn').click();
  await expect(page.locator('#hmenu-restart')).not.toHaveClass(/has-update/);
  await expect(page.locator('#settings-update-notice')).toBeHidden();

  await page.reload();
  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
});

test('a further version bump re-shows the dot even after a prior dismissal', async ({ page }) => {
  await mockApp(page, { version: '0.1.0' });
  await mockLatestVersion(page, '0.2.0');

  await page.goto('/');
  await openSettings(page);
  await page.locator('#settings-update-dismiss').click();
  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);

  await page.unroute(PYPI_PROJECT_URL);
  await mockLatestVersion(page, '0.3.0');
  // simulate the 24h cache TTL elapsing so the next boot re-fetches instead of reusing 0.2.0
  await page.evaluate(() => localStorage.removeItem('squid_update_check_cache'));
  await page.reload();

  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await openSettings(page);
  await expect(page.locator('#settings-update-notice')).toContainText('AgentSquid v0.1.0 → v0.3.0');
});

test('release candidates do not outrank the matching final release', async ({ page }) => {
  await mockApp(page, { version: '0.1.2' });
  await mockLatestVersion(page, '0.1.2rc1');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
});

test('release candidates do not trigger updates for stable installs', async ({ page }) => {
  await mockApp(page, { version: '0.1.3' });
  await mockLatestVersion(page, '0.1.4rc1');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
});

test('newer release candidates trigger updates for release candidate installs', async ({ page }) => {
  await mockApp(page, { version: '0.1.3rc4' });
  await mockLatestVersion(page, '0.1.4rc1');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
});

test('newer release candidates trigger updates for v-prefixed release candidate installs', async ({ page }) => {
  await mockApp(page, { version: 'v0.1.3rc1' });
  await mockLatestVersion(page, '0.1.4rc1');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
});

test('older release candidates do not trigger updates for v-prefixed release candidate installs', async ({ page }) => {
  await mockApp(page, { version: 'v0.1.13rc1' });
  await mockLatestVersion(page, '0.1.4rc1');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
});

test('the matching final release outranks an installed release candidate', async ({ page }) => {
  await mockApp(page, { version: '0.1.2rc1' });
  await mockLatestVersion(page, '0.1.2');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
});

test('restart asks whether to upgrade when an update is available', async ({ page }) => {
  const cmdBodies = [];
  await mockApp(page, { version: '0.1.0', installOnRestart: 'ask' });
  await mockLatestVersion(page, '0.2.0');
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await page.locator('#hamburger-btn').click();
  await page.locator('#hmenu-restart').click();
  await expect(page.locator('#restart-modal-title')).toHaveText('AgentSquid v0.2.0 is available');
  await page.locator('#restart-modal-confirm').click();

  expect(cmdBodies[0]).toMatchObject({ command: 'restart', upgrade: true });
});

test('restart can skip an available update from the prompt', async ({ page }) => {
  const cmdBodies = [];
  await mockApp(page, { version: '0.1.0', installOnRestart: 'ask' });
  await mockLatestVersion(page, '0.2.0');
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await page.locator('#hamburger-btn').click();
  await page.locator('#hmenu-restart').click();
  await page.locator('#restart-modal-secondary').click();

  expect(cmdBodies[0]).toMatchObject({ command: 'restart', upgrade: false });
});

test('always mode upgrades on restart without asking', async ({ page }) => {
  const cmdBodies = [];
  await mockApp(page, { version: '0.1.0', installOnRestart: 'always' });
  await mockLatestVersion(page, '0.2.0');
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await page.locator('#hamburger-btn').click();
  await page.locator('#hmenu-restart').click();

  await expect.poll(() => cmdBodies.length).toBe(1);
  await expect(page.locator('#restart-modal')).not.toHaveClass(/open/);
  expect(cmdBodies[0]).toMatchObject({ command: 'restart', upgrade: true });
});

for (const trigger of ['periodic', 'foreground']) {
  test(`${trigger} check detects updates after cache expiry without reloading`, async ({ page }) => {
    await page.clock.install();
    await mockApp(page, { version: '0.1.1' });
    let latest = '0.1.1';
    let pypiHits = 0;
    await page.route(PYPI_PROJECT_URL, r => {
      pypiHits += 1;
      return r.fulfill({ json: { info: { version: latest } } });
    });
    await page.goto('/');
    await expect.poll(() => page.evaluate(() => !!localStorage.getItem('squid_update_check_cache'))).toBe(true);
    latest = '0.1.2';
    await page.clock.fastForward(60 * 60 * 1000);
    await page.evaluate(() => window.dispatchEvent(new Event('pageshow')));
    expect(pypiHits).toBe(1);
    await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
    if (trigger === 'periodic') {
      await page.clock.fastForward(24 * 60 * 60 * 1000);
    } else {
      // Advance wall time without firing timers, as when a PWA is suspended.
      await page.clock.setSystemTime(Date.now() + 25 * 60 * 60 * 1000);
      await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    }
    await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
    expect(pypiHits).toBe(2);
  });
}

for (const failure of ['network', 'http']) {
  test(`${failure} failure preserves a confirmed update and manual check reports failure`, async ({ page }) => {
    await mockApp(page, { version: '0.1.1' });
    await mockLatestVersion(page, '0.1.2');
    await page.goto('/');
    await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
    await openSettings(page);
    await page.unroute(PYPI_PROJECT_URL);
    await page.route(PYPI_PROJECT_URL, r => failure === 'network'
      ? r.abort('internetdisconnected')
      : r.fulfill({ status: 503, body: 'Unavailable' }));
    await page.evaluate(() => localStorage.setItem('squid_update_check_cache', JSON.stringify({
      version: '0.1.2', checkedAt: Date.now() - 25 * 60 * 60 * 1000,
    })));
    const result = await page.evaluate(() => checkForSquidUpdate(_squidVersion));
    expect(result.checked).toBe(false);
    await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
    await expect(page.locator('#settings-update-notice')).toContainText('v0.1.1 → v0.1.2');
    await page.locator('#settings-update-check').click();
    await expect(page.locator('#settings-update-check')).toHaveText(/Check Failed/);
    await expect(page.locator('#settings-update-check')).not.toHaveClass(/is-success/);
    await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);

    // A successful retry can still clear the notice when already up to date.
    await page.unroute(PYPI_PROJECT_URL);
    await mockLatestVersion(page, '0.1.1');
    await page.evaluate(() => checkForSquidUpdate(_squidVersion, { force: true }));
    await expect(page.locator('#hamburger-btn')).not.toHaveClass(/has-update/);
  });
}

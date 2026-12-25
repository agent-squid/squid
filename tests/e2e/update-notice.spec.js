const { test, expect } = require('@playwright/test');

const PYPI_PROJECT_URL = 'https://pypi.org/pypi/agentsquid/json';

async function mockApp(page, { version = '0.1.0', canManage = true, manager = 'pipx', pinned = false } = {}) {
  await page.route('**/health', r => r.fulfill({
    json: {
      status: 'ok', boot_time: 1,
      version,
      updates: { manager, version_pinned: pinned, can_manage: canManage },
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
  await mockApp(page, { manager: null, canManage: false });
  await mockLatestVersion(page, '0.2.0');
  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await openSettings(page);
  await expect(page.locator('#settings-upgrade')).toBeHidden();
  await expect(page.locator('#settings-update-notice')).toHaveCount(0);
});

for (const [manager, pinned, command] of [
  ['uv', true, 'uv tool install --reinstall-package agentsquid --prerelease disallow agentsquid@latest'],
  ['uv', false, 'uv tool upgrade agentsquid'],
  ['pipx', false, 'pipx upgrade agentsquid'],
]) {
  test(`${manager} manual instructions appear only after clicking Update (pinned=${pinned})`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await mockApp(page, { manager, pinned, canManage: false });
    await mockLatestVersion(page, '0.2.0');
    await page.goto('/');
    await openSettings(page);
    await expect(page.locator('#view-settings')).not.toContainText(command);
    await page.locator('#settings-upgrade').click();
    await expect(page.locator('#restart-modal-copy')).toContainText(command);
    if (pinned) await expect(page.locator('#restart-modal-copy')).toContainText('removes your version pin');
    await expect(page.locator('#restart-modal-confirm')).toHaveText('Copy command');
    await page.locator('#restart-modal-cancel').click();
  });
}

test('Settings offers explicit upgrades without marking Restart', async ({ page }) => {
  await mockApp(page, { version: '0.1.0' });
  await mockLatestVersion(page, '0.2.0');

  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);

  await page.locator('#hamburger-btn').click();
  await expect(page.locator('.hmenu-item[data-view="settings"]')).toHaveClass(/has-update/);
  await expect(page.locator('#hmenu-restart')).not.toHaveClass(/has-update/);
  await page.locator('.hmenu-item[data-view="settings"]').click();

  await expect(page.locator('#settings-update-notice')).toHaveCount(0);
  await expect(page.locator('#settings-version-info')).toHaveText('v0.1.0');
  const headerBox = await page.locator('#config-editor-header').boundingBox();
  const versionBox = await page.locator('#settings-version-info').boundingBox();
  const actionsBox = await page.locator('#config-editor-actions').boundingBox();
  expect(Math.abs(versionBox.x - headerBox.x)).toBeLessThan(2);
  expect(Math.abs((actionsBox.x + actionsBox.width) - (headerBox.x + headerBox.width))).toBeLessThan(2);
  await expect(page.locator('#settings-upgrade')).toHaveText('Update to v0.2.0');
});

test('Settings refreshes the running version each time the view opens', async ({ page }) => {
  let version = '0.1.6rc8';
  await mockApp(page, { version });
  await page.unroute('**/health');
  await page.route('**/health', r => r.fulfill({
    json: {
      status: 'ok', boot_time: 1, version,
      updates: { manager: 'pipx', can_manage: true },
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
  await expect(page.locator('#settings-upgrade')).toContainText('v0.1.2');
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

test('restart does not prompt for upgrade when restart-time install is unavailable', async ({ page }) => {
  const cmdBodies = [];
  await mockApp(page, { version: '0.1.0', canManage: false });
  await mockLatestVersion(page, '0.2.0');
  await page.route('**/cmd', async route => {
    cmdBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto('/');
  await openSettings(page);
  await expect(page.locator('#settings-upgrade')).toBeVisible();
  await page.locator('#hamburger-btn').click();
  await page.locator('#hmenu-restart').click();

  await expect.poll(() => cmdBodies.length).toBe(1);
  expect(cmdBodies[0]).toMatchObject({ command: 'restart' });
  expect(cmdBodies[0]).not.toHaveProperty('upgrade', true);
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

test('restart never requests package changes', async ({ page }) => {
  await mockApp(page);
  await mockLatestVersion(page, '0.2.0');
  await page.route('**/cmd', r => r.fulfill({ json: { ok: true } }));
  await page.goto('/');
  await expect(page.locator('#hamburger-btn')).toHaveClass(/has-update/);
  await page.locator('#hamburger-btn').click();
  const request = page.waitForRequest('**/cmd');
  await page.locator('#hmenu-restart').click();
  expect((await request).postDataJSON()).toEqual({ command: 'restart', topic: 'default' });
});

test('Update requires confirmation and handles failure', async ({ page }) => {
  await mockApp(page, { manager: 'uv', pinned: true });
  await mockLatestVersion(page, '0.2.0');
  const bodies = [];
  await page.route('**/cmd', route => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: false, error: 'Installer busy' } });
  });
  await page.goto('/');
  await openSettings(page);
  await page.locator('#settings-upgrade').click();
  await expect(page.locator('#restart-modal-copy')).toContainText('removes your version pin');
  await page.locator('#restart-modal-cancel').click();
  expect(bodies).toEqual([]);
  await page.locator('#settings-upgrade').click();
  await page.locator('#restart-modal-confirm').click();
  await expect(page.locator('#settings-install-status')).toHaveText('Installer busy');
  await expect(page.locator('#settings-upgrade')).toBeVisible();
  await expect(page.locator('#settings-install-status')).not.toHaveClass(/is-busy/);
  expect(bodies).toEqual([{ command: 'upgrade', remove_pin: true }]);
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
    await expect(page.locator('#settings-upgrade')).toContainText('v0.1.2');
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

test('upgrade checks the new boot and rejects an unchanged version', async ({ page }) => {
  await mockApp(page);
  await mockLatestVersion(page, '0.2.0');
  await page.route('**/cmd', async route => {
    await page.route('**/health', r => r.fulfill({ json: {
      status: 'ok', version: '0.1.0', boot_time: 2, harnesses: [], providers: {},
      updates: { manager: 'uv', can_manage: true, job: { id: 'test', phase: 'done' } },
    } }));
    await route.fulfill({ json: { ok: true, job: 'test' } });
  });
  await page.goto('/');
  await openSettings(page);
  await page.locator('#settings-upgrade').click();
  await page.locator('#restart-modal-confirm').click();
  await expect(page.locator('#settings-install-status')).toContainText('Expected v0.2.0');
});

test('mobile Update sits between Check Updates and Reload', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockApp(page, { version: '0.1.8rc1' });
  await mockLatestVersion(page, '0.1.8');
  await page.goto('/');
  await openSettings(page);
  const update = page.locator('#settings-version-row #settings-upgrade');
  await expect(update).toHaveText('Update', { useInnerText: true });
  await expect(update).toBeVisible();
  const check = await page.locator('#settings-update-check').boundingBox();
  const box = await update.boundingBox();
  const reload = await page.locator('#config-editor-reload').boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(check.x + check.width);
  expect(box.x + box.width).toBeLessThanOrEqual(reload.x);
  await update.click();
  await expect(page.locator('#restart-modal-title')).toHaveText('Update v0.1.8rc1 to v0.1.8?');
});

test('upgrade replaces Update with progress and confirms the new version after reload', async ({ page }) => {
  await mockApp(page, { manager: 'uv', pinned: true });
  await mockLatestVersion(page, '0.2.0');
  let done = false;
  await page.route('**/cmd', async route => {
    await page.route('**/health', r => r.fulfill({ json: {
      status: 'ok', version: done ? '0.2.0' : '0.1.0', boot_time: done ? 2 : 1,
      harnesses: [], providers: {},
      updates: { manager: 'uv', can_manage: true, job: { id: 'test', phase: done ? 'done' : 'installing' } },
    } }));
    await route.fulfill({ json: { ok: true, job: 'test' } });
  });
  await page.goto('/');
  await openSettings(page);
  const update = page.locator('#settings-upgrade');
  const status = page.locator('#settings-install-status');
  await update.click();
  await page.locator('#restart-modal-confirm').click();
  await expect(status).toHaveText('Updating AgentSquid…');
  await expect(status).toHaveClass(/is-busy/);
  await expect(update).toBeHidden();
  const reload = page.waitForEvent('domcontentloaded');
  done = true;
  await reload;
  await expect(page.locator('#view-settings')).toBeVisible();
  await expect(status).toBeVisible();
  await expect(status).toHaveClass(/is-success/);
  await expect(status).toContainText('Updated to v0.2.0');
  await expect(update).toBeHidden();
});

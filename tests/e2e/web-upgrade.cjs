const { chromium, expect } = require('@playwright/test');
const { execFileSync } = require('node:child_process');
const { mkdtempSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

async function run(container, origin) {
  const dir = mkdtempSync(join(tmpdir(), 'squid-web-upgrade-'));
  console.log('Screenshots:', dir);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 740 } });
    const capture = name => page.screenshot({ path: join(dir, name + '.png') });
    const health = () => page.evaluate(() => fetch('/health').then(r => r.json()));
    const link = execFileSync('docker', ['exec', '-u', 'tester', container,
      '/home/tester/.local/bin/agentsquid', 'pair-browser'], { encoding: 'utf8' });
    const code = link.match(/code=([\w-]+)/)[1];
    const target = '9999.0.0';
    await page.route('https://pypi.org/pypi/agentsquid/json', route =>
      route.fulfill({ json: { info: { version: target } } }));
    await page.goto(origin + '/instance/pair#code=' + code, { waitUntil: 'commit' });
    await page.waitForURL(origin + '/');
    const before = await health();
    expect(before.version).toBe(target + 'rc1');
    expect(before.updates.version_pinned).toBe(true);
    await page.click('#hamburger-btn');
    await page.click('.hmenu-item[data-view=settings]');
    const update = page.locator('#settings-upgrade');
    const status = page.locator('#settings-install-status');
    await expect(update).toBeVisible();
    await capture('before');
    await update.click();
    await expect(page.locator('#restart-modal-confirm')).toHaveText('Remove Pin & Upgrade');
    await capture('confirm');
    await page.click('#restart-modal-confirm');
    await expect(status).toHaveText('Updating AgentSquid…');
    await expect(status).toHaveClass(/is-busy/);
    await expect(update).toBeHidden();
    await capture('progress');
    await expect(status).toHaveText('Updated to v' + target + '. AgentSquid is running.', { timeout: 90000 });
    await expect(status).toBeVisible();
    await expect(status).toHaveClass(/is-success/);
    await expect(update).toBeHidden();
    await expect(page.locator('#settings-version-info')).toHaveText('v' + target);
    const after = await health();
    expect(after.version).toBe(target);
    expect(after.boot_time).not.toBe(before.boot_time);
    expect(after.updates.version_pinned).toBe(false);
    expect(after.updates.job.phase).toBe('done');
    await capture('after');
    console.log('Upgrade passed', before.version, before.boot_time, '→', after.version, after.boot_time);
  } finally {
    await browser.close();
  }
}

run(...process.argv.slice(2)).catch(error => {
  console.error(error.message.replace(/code=[\w-]+/g, 'code=REDACTED'));
  process.exitCode = 1;
});

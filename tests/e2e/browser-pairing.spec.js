const { test, expect } = require('@playwright/test');
const { execFileSync } = require('node:child_process');
const { resolve } = require('node:path');

const key = 'a'.repeat(41) + '_-';
const origin = 'https://squid.example';

test.beforeEach(async ({ page }) => {
  const body = execFileSync(process.env.PYTHON || '.venv/bin/python', [
    '-c', 'from agent.instance_auth import pairing_page; print(pairing_page().body.decode())',
  ], { cwd: resolve(__dirname, '../..') });
  await page.route(origin + '/instance/pair', route =>
    route.fulfill({ contentType: 'text/html', body }));
  await page.route(origin + '/', route => route.fulfill({ body: 'Connected' }));
});

for (const [name, value] of [
  ['raw key', ' ' + key + ' '],
  ['localhost link', 'http://127.0.0.1:7010/instance/pair#code=' + key],
  ['Tailscale IP', 'http://100.70.80.90/other#code=' + key + '&extra=1'],
  ['Tailscale domain', 'https://host.example.ts.net/instance/pair#code=' + key],
  ['opened link', null],
]) {
  test('browser pairing exchanges only the key on the current host for ' + name, async ({ page }) => {
    const requests = [];
    await page.route(origin + '/instance/exchange', route => {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ status: 204 });
    });
    await page.goto(origin + '/instance/pair' + (value ? '' : '#code=' + key));
    if (value) {
      await page.getByLabel('Pairing key or link').fill(value);
      await page.getByRole('button', { name: 'Connect' }).click();
    }
    await expect(page).toHaveURL(origin + '/');
    expect(requests).toEqual([{ code: key }]);
  });
}

test('incomplete keys are rejected locally', async ({ page }) => {
  await page.goto(origin + '/instance/pair');
  await page.getByLabel('Pairing key or link').fill('short');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.getByRole('status')).toHaveText('Paste a Squid pairing key or link.');
});
